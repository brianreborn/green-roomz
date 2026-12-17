import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fieldVote, similarityVote, resolveJudgeChoice, judgePrompt } from './council.mjs';
import { AGENCY_ROLE, DEFAULT_FAITH, DEFAULT_FEAR, FALLBACK_ALIAS, HANDOFF_PEEK_CHARS, HANDOFF_PEEK_TIMEOUT_MS, MAX_SPECIALIST_HOPS, MONITOR_ALIAS, NEXUS_ALIAS, NEXUS_CHAT_SYSTEM, NEXUS_MAX_TOKENS, REBUKE_OP, UPSTREAM_MAX_BUFFER_BYTES, UPSTREAM_TIMEOUT_MS, YOLO_TOKEN } from './constants.mjs';
import { loadDeclaredKernel, readApiKeyFile } from './config.mjs';
import { backendPorts, redactKey, upstreamApiKey, withUpstreamKey } from './upstream-auth.mjs';
import { compileStockPrompt } from './compile-prompt.mjs';
import { Mailbox } from './mailbox.mjs';
import { CAP, MonitorIpc } from './monitor/ipc.mjs';
import { createLogger } from './monitor/logger.mjs';
import { GreenRoomzError, UnavailableError, UpstreamProtocolError, UpstreamTimeoutError, ValidationError } from './errors.mjs';
import { deliverPeek, peekSpecialist } from './handoff.mjs';
import { consultNexus, preferResidentChat } from './nexus.mjs';
import { planRoute } from './logical-router.mjs';
import { isIntrospectionProbe, introspectionFacts } from './introspect.mjs';
import { proxyJson } from './proxy.mjs';
import { aliasCanAdmit, audioDataFromBody, detectModalities, hardRuleRoute, isGenericChatRequest, isRoutableAlias, latestUserMessageText, NATIVE_CHAT, parseSlashCommand, stripSlashCommand } from './routing.mjs';
import { contentChars, contextCharBudget, formatMemoryHeader, injectWorkingSet, memoryBounds } from './session-memory.mjs';
import { assertModalityGate, modalityGateViolation } from './modality-gate.mjs';
import { deadlineSignal, headerSafe, isTimeoutAbort, jsonResponse, readCappedText, redact, secureEquals, sleep, stripControls, stripEscapes } from './util.mjs';
import { scanMedia } from './media-scan.mjs';
import { holdMs, resolveTimingPrivacy } from './timing-quant.mjs';

const EXPLICIT_ROUTES = new Set([
  '/',
  '/unicorn',
  '/llama-ui',
  '/hermes',
  '/health',
  '/v1/health',
  '/v1/models',
  '/v1/weights',
  '/props',
  '/metrics',
  '/v1/monitor/recent',
  '/v1/chat/completions',
  '/v1/chat/completions/route',
  '/v1/embeddings',
  '/v1/rerank',
  '/v1/moderations',
  '/v1/images/generations',
]);

const UNICORN_PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'unicorn.html');

/** 8080 may post/observe hops. No vote / lockdown / reboot / respond rights. */
export const GATEWAY_IPC_RIGHTS = (CAP.POST | CAP.OBSERVE | CAP.SNAPSHOT) >>> 0;

// SD-23: api_key_file from the validated host override (path checked at load; content via one fd).
function readOverrideApiKey(manifest) {
  const file = manifest?._meta?.hostOverride?.api_key_file;
  if (!file) return '';
  return readApiKeyFile(file, { HOME: manifest._meta.hostHome ?? process.env.HOME }); // one O_NOFOLLOW open: fstat + read through the same fd
}

function identityFrom(request, apiKey) {
  const header = request.headers.authorization ?? '';
  const remote = normalizeAddr(request.socket?.remoteAddress);
  const loopback = !remote || LOOPBACK.has(remote);
  if (apiKey) {
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!secureEquals(token, apiKey)) return null;
    return 'authenticated';
  }
  if (!loopback) return 'allowlisted-peer';
  return 'loopback-dev';
}

function hashTicket(ticket) {
  if (ticket == null || ticket === '') return '';
  const raw = typeof ticket === 'string' ? ticket : JSON.stringify(ticket);
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function publicEvent(event) {
  if (!event || typeof event !== 'object') return event;
  return { ...event, ticket: hashTicket(event.ticket) };
}

const GET_ONLY = new Set(['/', '/unicorn', '/llama-ui', '/hermes', '/health', '/v1/health', '/v1/models', '/v1/weights', '/props', '/metrics', '/v1/monitor/recent']);

function modelsRoute(pathname) {
  if (pathname === '/v1/models') return { list: true };
  if (pathname === '/v1/weights') return { weights: true, id: null };
  if (!pathname.startsWith('/v1/models/')) return null;
  const rest = pathname.slice('/v1/models/'.length);
  if (!rest) return { list: true };
  if (rest.endsWith('/weights')) {
    const id = decodeURIComponent(rest.slice(0, -'/weights'.length).replace(/\/$/, ''));
    return { id, weights: true };
  }
  return { id: decodeURIComponent(rest) };
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1', 'localhost']);
const COUNCIL_JUDGES = new Set(['field-vote', 'judge-model', 'similarity']);

function acceptsHtml(value) {
  if (!value) return true;
  return String(value).split(',').some((entry) => {
    const [type, ...params] = entry.trim().toLowerCase().split(';');
    const q = params.find((param) => param.trim().startsWith('q='));
    return (type === 'text/html' || type === '*/*')
      && (!q || Number(q.trim().slice(2)) > 0);
  });
}

/**
 * A council request, from either:
 *   - JSON: `{ "council": true | { of, variants, judge, parallel } }`
 *   - slash: `/council [targets] [judge] [serial|parallel] <prompt>`
 * Resolves the alias set to run: an explicit `variants` list, all variants of
 * `of` / `body.model` / the modality target, or null when there is nothing to
 * fan out to (< 2 aliases).
 */
export function parseCouncilRequest(body, registry) {
  let slashCouncil = null;
  try { slashCouncil = parseSlashCommand(body)?.council ?? null; } catch { slashCouncil = null; }

  const raw = slashCouncil ?? body?.council;
  if (!raw) return null;
  const spec = raw === true ? {} : (typeof raw === 'object' ? raw : null);
  if (!spec) return null;
  const judge = COUNCIL_JUDGES.has(spec.judge) ? spec.judge : 'field-vote';

  const explicit = Array.isArray(spec.variants) ? spec.variants
    : (Array.isArray(spec.targets) && spec.targets.length > 1 ? spec.targets : null);
  let aliases = explicit ? explicit.filter((a) => registry.agents.has(a)) : null;
  if (!aliases || aliases.length < 2) {
    const mod = detectModalities(body);
    const modalityBase = mod.image ? 'vision-layout-agent' : mod.audio ? 'audio-transcription-agent' : null;
    const base = String(
      spec.of || (Array.isArray(spec.targets) ? spec.targets[0] : spec.targets) || body.model || modalityBase || '',
    ).replace(/@.*$/, '');
    if (base && registry.agents.has(base)) {
      aliases = [base, ...[...registry.agents.keys()].filter((a) => a.startsWith(`${base}@`))];
    }
  }
  if (!aliases || aliases.length < 2) return null;
  return { aliases: [...new Set(aliases)], judge, parallel: spec.parallel };
}

/** Normalize a Node remoteAddress (drops the v4-in-v6 prefix). */
export function normalizeAddr(addr) {
  const a = String(addr ?? '').trim();
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

function ipToLong(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    const o = Number(p);
    if (!Number.isInteger(o) || o < 0 || o > 255) return null;
    n = (n * 256) + o;
  }
  return n >>> 0;
}

/** True if `addr` is loopback, listed exactly, or inside a listed IPv4 CIDR. */
export function peerAllowed(addr, allowPeers = []) {
  const ip = normalizeAddr(addr);
  if (!ip || LOOPBACK.has(ip)) return true;
  for (const rule of allowPeers) {
    const r = String(rule).trim();
    if (r === ip) return true;
    if (r.includes('/')) {
      const [net, bitsRaw] = r.split('/');
      const bits = Number(bitsRaw);
      const a = ipToLong(ip);
      const b = ipToLong(net);
      if (a != null && b != null && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
        if ((a & mask) === (b & mask)) return true;
      }
    }
  }
  return false;
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        request.destroy();
        reject(new ValidationError('Request body exceeds configured limit', { limit }));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function corsHeaders(manifest, origin) {
  const allowed = (manifest.gateway?.cors_origins ?? []).filter((item) => item && item !== '*');
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-headers': 'authorization, content-type, x-session-id, idempotency-key',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    vary: 'origin',
  };
}

/** The compiled stock prompt (frames + kernel); the raw kernel if frames are unavailable. */
export function stockSystemPrompt(agent) {
  const kernelText = loadDeclaredKernel(agent);
  if (!kernelText) return null;
  try {
    return compileStockPrompt(agent, { kernelText });
  } catch {
    return kernelText; // frames dir missing, or nexus kernel over-bound: fail safe to the kernel
  }
}

export function injectSystemPolicy(body, agent) {
  const payload = { ...body };
  const policy = stockSystemPrompt(agent);
  if (!policy) return payload;
  const messages = Array.isArray(payload.messages) ? [...payload.messages] : [];
  const marker = policy.trim().slice(0, 24);
  if (messages.some((message) => message?.role === 'system' && String(message.content ?? '').includes(marker))) {
    payload.messages = messages;
    return payload;
  }
  payload.messages = [{ role: 'system', content: policy }, ...messages];
  return payload;
}

/** Tiny chat prompt for the resident 0.5B. Never compileStockPrompt / tool-router.md. */
function injectNexusChatPrompt(body) {
  const payload = { ...body };
  const messages = Array.isArray(payload.messages) ? [...payload.messages] : [];
  if (messages.some((message) => message?.role === 'system' && String(message.content ?? '').includes(NEXUS_CHAT_SYSTEM))) {
    payload.messages = messages;
    return payload;
  }
  payload.messages = [{ role: 'system', content: NEXUS_CHAT_SYSTEM }, ...messages];
  return payload;
}

export function prepareInferenceBody(body, agent, extras = {}) {
  const stripped = stripSlashCommand(body);
  // dogfood asks for a diff. The stock kernel tells the model to hand off, which
  // swallows that diff. Keep the caller's own system message.
  const dogfood = stripped.dogfood === true;
  const base = { ...stripped, model: agent.alias };
  delete base.dogfood;
  // `reasoning_effort` is an OpenAI-client control, not a llama-server
  // /v1/chat/completions field. Hermes and other clients may include it;
  // consume it at the gateway boundary instead of forwarding a request that
  // the backend rejects. Model-specific thinking controls use
  // `enable_thinking`/`chat_template_kwargs` below.
  delete base.reasoning_effort;
  // Nexus routing kernel (tool-router.md) is only for consultNexus via withNexusPolicy.
  // User-facing resident completions get a tiny chat prompt so the 0.5B does not dump baked identity.
  const payload = dogfood
    ? base
    : (agent.alias === NEXUS_ALIAS
      ? injectNexusChatPrompt(base)
      : injectSystemPolicy(base, agent));
  delete payload.route_plan_only;
  delete payload.lock_alias;
  delete payload.session_id;
  if (!dogfood && agent.alias !== NEXUS_ALIAS) {
    const systemChars = contentChars(payload.messages?.[0]);
    const maxChars = contextCharBudget(agent, { maxTokens: payload.max_tokens, systemChars });
    payload.messages = injectWorkingSet(payload.messages ?? [], extras.session, { maxChars });
  }
  if (agent.alias === NEXUS_ALIAS) {
    payload.enable_thinking = false;
    payload.chat_template_kwargs = { ...(payload.chat_template_kwargs ?? {}), enable_thinking: false };
    return payload;
  }
  const explicit = payload.enable_thinking ?? payload.chat_template_kwargs?.enable_thinking;
  if (explicit === true) return payload;
  payload.enable_thinking = false;
  payload.chat_template_kwargs = { ...(payload.chat_template_kwargs ?? {}), enable_thinking: false };
  return payload;
}

// BND-01: the only route-plan path, and a fixed gateway-route -> upstream-path map.
// The client pathname is never forwarded to a backend.
const ROUTE_PLAN_PATH = '/v1/chat/completions/route';
const CHAT_PATHS = new Set(['/v1/chat/completions', ROUTE_PLAN_PATH]);
const UPSTREAM_PATHS = Object.freeze({
  '/v1/chat/completions': '/v1/chat/completions',
  [ROUTE_PLAN_PATH]: '/v1/chat/completions',
  '/v1/embeddings': '/v1/embeddings',
  '/v1/rerank': '/v1/rerank',
  '/v1/moderations': '/v1/moderations',
  '/v1/images/generations': '/v1/images/generations',
});

export function upstreamPathFor(pathname) {
  const path = Object.prototype.hasOwnProperty.call(UPSTREAM_PATHS, pathname) ? UPSTREAM_PATHS[pathname] : null;
  if (!path) throw new ValidationError('Route has no upstream mapping');
  return path;
}

export function wantsRoutePlan(body, pathname) {
  return body?.route_plan_only === true || pathname === ROUTE_PLAN_PATH;
}

export function isChatPath(pathname) {
  return CHAT_PATHS.has(pathname);
}

function wrapNativeAsChat(alias, nativeJson, kind) {
  let content;
  if (typeof nativeJson === 'string') content = stripEscapes(nativeJson);
  else if (kind === 'whisper' && typeof nativeJson?.text === 'string') content = stripEscapes(nativeJson.text.trim());
  else if (kind === 'image') {
    const item = nativeJson?.data?.[0] ?? {};
    let url = item.url ?? null;
    if (!url && item.b64_json) {
      const bytes = Buffer.from(String(item.b64_json), 'base64');
      const scanned = scanMedia(bytes, { alias: 'image-generation-agent', declaredMime: 'image/png' });
      if (!scanned.ok) throw new ValidationError(scanned.reason || 'media rejected');
      url = `data:image/png;base64,${scanned.bytes.toString('base64')}`;
    } else if (typeof url === 'string' && url.toLowerCase().startsWith('data:image/')) {
      const decoded = decodeDataUrl(url);
      if (!decoded) throw new ValidationError('image part is not a decodable data: URL');
      const scanned = scanMedia(decoded.bytes, { alias: 'image-generation-agent', declaredMime: decoded.mime });
      if (!scanned.ok) throw new ValidationError(scanned.reason || 'media rejected');
      url = `data:${scanned.mime};base64,${scanned.bytes.toString('base64')}`;
    }
    content = url
      ? [{ type: 'image_url', image_url: { url } }]
      : JSON.stringify(nativeJson);
  }
  else if (kind === 'moderation') {
    const res = nativeJson?.results?.[0];
    const flagged = res?.flagged ? 'FLAGGED: Content violates safety policy' : 'PASSED: Content adheres to safety policy';
    content = `${flagged}\n\n${JSON.stringify(nativeJson, null, 2)}`;
  }
  else content = JSON.stringify(nativeJson);
  return {
    id: `grz-native-${alias}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: alias,
    choices: [{
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function nativePayload(kind, body, alias) {
  const text = latestUserMessageText(stripSlashCommand(body));
  if (kind === 'embeddings') return { model: alias, input: text };
  if (kind === 'rerank') {
    const lines = String(text).split(/\n+/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 2) {
      throw new ValidationError('/rerank needs a query line then one document per following line');
    }
    return { model: alias, query: lines[0], documents: lines.slice(1) };
  }
  if (kind === 'whisper') {
    const audio = audioDataFromBody(body);
    if (!audio) throw new ValidationError('/audio requires an attached audio part');
    return { audio_data: audio };
  }
  if (kind === 'image') {
    const prompt = String(text ?? '').trim();
    if (!prompt) throw new ValidationError('image generation needs a text prompt');
    return { prompt, n: 1, response_format: 'b64_json' };
  }
  if (kind === 'moderation') {
    const input = typeof body.input === 'string' ? body.input : text;
    return { model: alias, input };
  }
  return body;
}

/** data:audio/wav;base64,AAAA  ->  { bytes: Buffer, mime: 'audio/wav', ext: 'wav' } */
export function decodeDataUrl(dataUrl) {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/.exec(String(dataUrl ?? ''));
  if (!m) return null;
  const mime = m[1] || 'application/octet-stream';
  const bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]));
  const ext = (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
  return { bytes, mime, ext };
}

/** Scan data:image parts against the vision media policy before a llama vision hop. */
export function assertInboundImageMedia(body, alias = 'vision-layout-agent') {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const message of messages) {
    if (!Array.isArray(message?.content)) continue;
    for (const part of message.content) {
      if (!part || typeof part !== 'object') continue;
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      if (typeof url !== 'string' || !url.toLowerCase().startsWith('data:image/')) continue;
      const decoded = decodeDataUrl(url);
      if (!decoded) throw new ValidationError('image part is not a decodable data: URL');
      const scanned = scanMedia(decoded.bytes, { alias, declaredMime: decoded.mime });
      if (!scanned.ok) throw new ValidationError(scanned.reason || 'media rejected');
    }
  }
}

/** Shape the outbound request per native backend: whisper wants multipart, the rest JSON. */
function nativeRequestInit(kind, payload, signal) {
  if (kind === 'whisper') {
    const decoded = decodeDataUrl(payload.audio_data);
    if (!decoded) throw new ValidationError('audio part is not a decodable data: URL');
    const scanned = scanMedia(decoded.bytes, { alias: 'audio-transcription-agent', declaredMime: decoded.mime });
    if (!scanned.ok) throw new ValidationError(scanned.reason || 'media rejected');
    const form = new FormData();
    form.set('file', new Blob([scanned.bytes], { type: scanned.mime }), `audio.${(scanned.mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '') || 'bin'}`);
    form.set('response_format', 'json');
    form.set('temperature', '0');
    return { method: 'POST', body: form, signal, headers: { connection: 'close' } };
  }
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(payload),
    signal,
  };
}

/** Boundary: if a llama upstream key is configured, refuse keyless client modes. */
export function requireClientKeyWhenUpstreamKeyed(apiKey, upstreamKey) {
  if (upstreamKey && !apiKey) {
    throw new ValidationError('llama upstream key is set but gateway has no API key; refusing keyless client mode');
  }
}

export class Gateway {
  constructor({ manifest, registry, processes, sessions, policy, hostAdapter, fetchImpl, mailbox, ipc, logger, interrupts, brainz }) {
    this.manifest = manifest;
    this.registry = registry;
    this.processes = processes;
    this.sessions = sessions;
    this.policy = policy;
    this.hostAdapter = hostAdapter;
    // Client auth (edge) and upstream auth (llama-server) are separate: SD-32.
    this.apiKey = process.env.GREEN_ROOMZ_API_KEY || readOverrideApiKey(manifest);
    this.upstreamKey = upstreamApiKey(manifest);
    // If llama is keyed, clients must authenticate too (no loopback-dev / allowlisted-peer).
    requireClientKeyWhenUpstreamKeyed(this.apiKey, this.upstreamKey);
    this.fetchImpl = withUpstreamKey(fetchImpl ?? fetch, this.upstreamKey, backendPorts(manifest));
    this.startedAt = Date.now();
    this.mailbox = mailbox ?? new Mailbox();
    this.ipc = ipc ?? new MonitorIpc({
      rightsMask: GATEWAY_IPC_RIGHTS,
      role: 'green-roomz',
    });
    this.logger = logger ?? createLogger();
    this.extraPeers = [];
    this.councilDir = this.manifest.gateway?.council_dir ?? process.env.GREEN_ROOMZ_COUNCIL_DIR ?? null;
    this.timingPrivacy = resolveTimingPrivacy(this.manifest.gateway) ?? { mode: 'off', q: 0, dither: false, holdBeforeResponse: false };
    this.interrupts = interrupts ?? null;
    this.brainz = brainz ?? null;
  }

  serveHtml(response, cors, method, html, headers = {}) {
    const data = Buffer.from(html);
    response.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-length': data.length,
      ...headers,
      ...cors,
    });
    return response.end(method === 'HEAD' ? undefined : data);
  }

  serveUnicorn(response, cors, method = 'GET') {
    let html;
    if (existsSync(UNICORN_PAGE)) {
      html = readFileSync(UNICORN_PAGE, 'utf8');
    } else {
      html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Green Unicorn</title></head>
<body><h1>Green Unicorn</h1><p>Missing <code>web/unicorn.html</code> next to the gateway. Use <code>scripts\\chat-mvp.cmd</code> until that file is restored.</p></body></html>`;
    }
    const nonce = randomBytes(16).toString('base64');
    html = html.replace(/<style>/g, `<style nonce="${nonce}">`)
      .replace(/<script>/g, `<script nonce="${nonce}">`);
    return this.serveHtml(response, cors, method, html, {
      'cache-control': 'no-store',
      'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      'x-content-type-options': 'nosniff',
    });
  }

  async attachCognitiveTurn(request, issuedSession, identity, body) {
    let payload = body;
    if (this.interrupts) {
      const lease = this.interrupts.begin(issuedSession, { signal: request.abortSignal });
      request.abortSignal = lease.signal;
      request._irqLease = lease;
      const applied = this.interrupts.applyPending(issuedSession, payload);
      payload = applied.body;
    }
    if (this.brainz) {
      const recalled = await this.brainz.injectBoundedRecall(payload, {
        readerAgentId: identity ?? 'green-roomz',
      });
      payload = recalled.body;
      await this.brainz.observeTurn({
        sessionId: issuedSession,
        text: latestUserMessageText(payload),
        action: { kind: 'chat' },
        actorAgentId: identity ?? 'green-roomz',
      });
    }
    return payload;
  }

  releaseCognitiveTurn(request) {
    request._irqLease?.end();
    request._irqLease = null;
  }

  memoryBounds() {
    return memoryBounds(this.manifest.gateway);
  }

  prepareTurn(body, agent, issuedSession) {
    if (agent?.alias === 'vision-layout-agent') assertInboundImageMedia(body, agent.alias);
    const session = issuedSession ? this.sessions.workingSet(issuedSession) : null;
    const payload = prepareInferenceBody(body, agent, { session });
    if (issuedSession) {
      this.sessions.rememberTurn(issuedSession, {
        userText: latestUserMessageText(body),
        agentAlias: agent.alias,
      }, this.memoryBounds());
    }
    return payload;
  }

  noteAssistant(issuedSession, text) {
    if (!issuedSession || text == null || text === '') return false;
    return this.sessions.rememberTurn(issuedSession, { assistantText: String(text) }, this.memoryBounds());
  }

  recordProxy(issuedSession, proxied) {
    const ok = Number(proxied?.status) >= 200 && Number(proxied?.status) < 400;
    if (ok) this.noteAssistant(issuedSession, proxied?.content);
    return ok;
  }

  async applyTimingHold(startedAt, beforeResponse) {
    const p = this.timingPrivacy;
    if (!p || p.q < 1) return;
    if (Boolean(beforeResponse) !== Boolean(p.holdBeforeResponse)) return;
    const wait = holdMs(startedAt, Date.now(), p.q, Math.random, p);
    if (wait > 0) { try { await sleep(wait); } catch {} }
  }

  beforeClientWrite(startedAt) {
    return () => this.applyTimingHold(startedAt, true);
  }

  /** Static manifest allow_peers plus any injected at launch (e.g. by the adb harness). */
  effectivePeers() {
    return [...(this.manifest.gateway.allow_peers ?? []), ...this.extraPeers];
  }

  /** Launch harness hook: trust these peer IPs/CIDRs for this process only. */
  addPeers(peers = []) {
    for (const p of peers) if (p && !this.extraPeers.includes(p)) this.extraPeers.push(String(p));
    return this.effectivePeers();
  }

  bindAddress(host) {
    const requested = host ?? this.manifest.gateway.host ?? '127.0.0.1';
    const loopback = requested === '127.0.0.1' || requested === 'localhost' || requested === '::1';
    const bindAll = requested === '0.0.0.0' || requested === '::' || requested === '::0' || requested === '';
    const allowPeers = this.manifest.gateway.allow_peers ?? [];
    if (!loopback) {
      // Binding to a specific LAN address is allowed when an explicit peer
      // allowlist is set (the allowlist is the gate) OR an API key is configured.
      // Binding to 0.0.0.0/:: (every interface) still needs the explicit override.
      const gated = allowPeers.length > 0 || this.extraPeers.length > 0 || Boolean(this.apiKey);
      if (bindAll && process.env.GREEN_ROOMZ_ALLOW_PUBLIC !== '1') {
        throw new ValidationError('Binding to all interfaces requires GREEN_ROOMZ_ALLOW_PUBLIC=1; prefer a specific host + gateway.allow_peers');
      }
      if (!bindAll && !gated) {
        throw new ValidationError('Non-loopback binding requires gateway.allow_peers (a peer IP list) or GREEN_ROOMZ_API_KEY');
      }
    }
    return requested;
  }

  async handle(request, response) {
    const origin = request.headers.origin;
    const cors = corsHeaders(this.manifest, origin);
    const abort = new AbortController();
    response.once('close', () => {
      if (!response.writableFinished) abort.abort();
    });
    request.abortSignal = abort.signal;
    const url = new URL(request.url, 'http://127.0.0.1');
    const method = String(request.method ?? 'GET').toUpperCase();
    try {
      const remote = request.socket?.remoteAddress;
      if (!peerAllowed(remote, this.effectivePeers())) {
        return jsonResponse(response, 403, { error: { message: 'Peer not allowed', type: 'forbidden_peer' } }, cors);
      }
      if (method === 'OPTIONS') {
        if (url.pathname === '/') {
          return jsonResponse(response, 405, { error: { message: 'Method not allowed' } }, { allow: 'GET, HEAD', ...cors });
        }
        response.writeHead(204, cors);
        return response.end();
      }
      if (method === 'GET' || method === 'HEAD') {
        const cl = request.headers['content-length'];
        const te = request.headers['transfer-encoding'];
        if ((cl != null && String(cl) !== '' && String(cl) !== '0') || te) {
          throw new ValidationError('GET-family requests must not include a body');
        }
      }
      if (url.pathname === '/' || url.pathname === '/unicorn'
          || url.pathname === '/llama-ui' || url.pathname === '/hermes') {
        if (method !== 'GET' && method !== 'HEAD') {
          return jsonResponse(response, 405, { error: { message: 'Method not allowed' } }, { allow: 'GET, HEAD', ...cors });
        }
        if (url.pathname === '/' && !acceptsHtml(request.headers.accept)) {
          response.writeHead(406, { 'content-type': 'text/plain; charset=utf-8', ...cors });
          return response.end(method === 'HEAD' ? undefined : 'Browser UI is at /; use /v1/ for APIs.\n');
        }
        if (url.pathname === '/' || url.pathname === '/unicorn') {
          return this.serveUnicorn(response, cors, method);
        }
        return jsonResponse(response, 503, { error: { message: `${url.pathname} browser UI is unavailable`, type: 'unavailable_ui' } }, cors);
      }
      const identity = identityFrom(request, this.apiKey);
      if (!identity) return jsonResponse(response, 401, { error: { message: 'Unauthorized', type: 'auth_error' } }, cors);
      const modelRoute = modelsRoute(url.pathname);
      if (!EXPLICIT_ROUTES.has(url.pathname) && !modelRoute) {
        return jsonResponse(response, 404, { error: { message: 'Not found', type: 'not_found' } }, cors);
      }
      const headJson = (status, body) => {
        if (method === 'HEAD') {
          response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': 0, ...cors });
          return response.end();
        }
        return jsonResponse(response, status, body, cors);
      };
      if (GET_ONLY.has(url.pathname) || modelRoute) {
        if (method !== 'GET' && method !== 'HEAD') {
          return jsonResponse(response, 405, { error: { message: 'Method not allowed' } }, { allow: 'GET, HEAD, OPTIONS', ...cors });
        }
        if (url.pathname === '/health' || url.pathname === '/v1/health') {
          return headJson(200, this.health());
        }
        if (url.pathname === '/v1/monitor/recent') {
          return headJson(200, {
            object: 'list',
            data: this.mailbox.recent().map(publicEvent),
            stats: this.mailbox.stats(),
            ipc: { data: this.ipc.recent().map(publicEvent), stats: this.ipc.stats() },
          });
        }
        if (url.pathname === '/v1/models' || modelRoute?.list) {
          return headJson(200, { object: 'list', data: this.registry.listModels() });
        }
        if (url.pathname === '/v1/weights' || modelRoute?.weights) {
          return this.serveWeights(headJson, modelRoute?.id || url.searchParams.get('model'), url.searchParams);
        }
        if (modelRoute?.id) {
          const row = this.registry.getModel(modelRoute.id);
          if (!row) {
            return headJson(404, { error: { message: `Unknown agent alias: ${modelRoute.id}`, type: 'not_found' } });
          }
          return headJson(200, row);
        }
        if (url.pathname === '/props') {
          return headJson(200, {
            product: 'Green-Roomz',
            policy: this.policy.policy,
            capability_reporting: {
              native_capabilities: 'declared',
              callable_capabilities: 'runtime_checked',
              ready_capabilities: 'loaded_now',
            },
            models: this.registry.listModels(),
          });
        }
        if (url.pathname === '/metrics') {
          if (this.apiKey && identity !== 'authenticated') return headJson(401, { error: { message: 'Unauthorized' } });
          return headJson(200, this.metrics());
        }
      }
      if (method !== 'POST') return jsonResponse(response, 405, { error: { message: 'Method not allowed' } }, { allow: 'POST', ...cors });
      const ct = String(request.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (ct !== 'application/json') {
        throw new ValidationError('Content-Type must be application/json');
      }
      const raw = await readBody(request, this.manifest.gateway.request_body_limit_bytes ?? 16 * 1024 * 1024);
      let body = {};
      if (raw.length) {
        try {
          body = JSON.parse(raw.toString('utf8'));
        } catch {
          throw new ValidationError('Request body is not valid JSON');
        }
      }
      if (body == null || typeof body !== 'object' || Array.isArray(body)) {
        throw new ValidationError('Request body must be a JSON object');
      }
      if (body.messages != null && !Array.isArray(body.messages)) {
        throw new ValidationError('messages must be an array');
      }
      if (url.pathname === '/v1/embeddings') body.model = body.model ?? 'semantic-embedding-agent';
      if (url.pathname === '/v1/rerank') body.model = body.model ?? 'retrieval-rerank-agent';
      if (url.pathname === '/v1/moderations') body.model = body.model ?? 'safety-policy-agent';
      if (url.pathname === '/v1/images/generations') body.model = body.model ?? 'image-generation-agent';
      return await this.handleInference(request, response, body, identity, cors, url.pathname);
    } catch (error) {
      if (request.abortSignal?.aborted || response.destroyed || response.writableEnded) return;
      if (response.headersSent) {
        try { if (!response.writableEnded) response.destroy(); } catch {}
        return;
      }
      const status = error instanceof GreenRoomzError ? error.status : 500;
      const retryAfter = (error instanceof UnavailableError || error instanceof UpstreamTimeoutError)
        ? { 'retry-after': '2' }
        : {};
      const extraHeaders = (error && typeof error === 'object' && error.headers && typeof error.headers === 'object')
        ? error.headers
        : {};
      return jsonResponse(response, status, {
        error: {
          message: redactKey(redact(error.message), this.upstreamKey),
          type: error.code ?? 'internal_error',
          details: error.details === undefined ? undefined : JSON.parse(redactKey(JSON.stringify(error.details), this.upstreamKey)),
        },
      }, { ...cors, ...retryAfter, ...extraHeaders });
    }
  }

  serveWeights(headJson, requestedAlias, searchParams) {
    const alias = String(requestedAlias || NEXUS_ALIAS).trim() || NEXUS_ALIAS;
    const row = this.registry.getModel(alias);
    if (!row) {
      return headJson(404, { error: { message: `Unknown agent alias: ${alias}`, type: 'not_found' } });
    }
    const params = searchParams ?? new URLSearchParams();
    const maxRaw = Number(params.get('max_params') || 4096);
    const disclosed = this.registry.discloseWeights(alias, {
      hash: true,
      values: params.get('include') === 'values',
      maxParams: Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : 4096,
      tensorName: params.get('tensor') || null,
    });
    if (!disclosed) {
      return headJson(404, { error: { message: `Unknown agent alias: ${alias}`, type: 'not_found' } });
    }
    if (disclosed.missing) {
      return headJson(404, {
        error: {
          message: `No checkpoint on disk for ${alias}`,
          type: 'not_found',
          checkpoint_path: disclosed.checkpoint_path,
        },
      });
    }
    if (disclosed.tooLarge) {
      return headJson(413, {
        error: {
          message: `Tensor ${disclosed.tensor} exceeds max_params (${disclosed.max_params}). Read checkpoint_path instead of inlining it.`,
          type: 'payload_too_large',
          checkpoint_path: disclosed.checkpoint_path,
          tensor: disclosed.tensor,
          max_params: disclosed.max_params,
        },
      });
    }
    return headJson(200, disclosed);
  }

  serveIntrospection(response, body, identity, session, cors) {
    const requested = typeof body.model === 'string' ? body.model.trim() : '';
    const alias = requested && this.registry.agents.has(requested) ? requested : NEXUS_ALIAS;
    if (!this.registry.agents.has(alias)) {
      return jsonResponse(response, 404, { error: { message: `Unknown agent alias: ${alias}`, type: 'not_found' } }, cors);
    }
    const issuedSession = session?.id ?? this.sessions.create({
      identity,
      agentAlias: alias,
      modality: ['text'],
    });
    const facts = introspectionFacts(this.registry.getModel(alias));
    const routed = { requestedAlias: body.model ?? null, effectiveAlias: alias, reason: 'introspection' };
    return jsonResponse(response, 200, {
      id: `grz-introspect-${issuedSession}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: alias,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: JSON.stringify(facts) },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }, this.routeHeaders(issuedSession, routed, cors, { hops: alias }));
  }

  health() {
    const models = this.registry.listModels();
    const need = Array.isArray(this.manifest.gateway.health_aliases)
      ? this.manifest.gateway.health_aliases
      : [];
    const down = need.filter((alias) => {
      const row = models.find((model) => model.id === alias);
      return !row || row.availability === 'unavailable';
    });
    return {
      status: down.length ? 'degraded' : 'ok',
      product: 'Green-Roomz',
      uptime_ms: Date.now() - this.startedAt,
      policy: this.policy.policy,
      health_aliases: need,
      unavailable_required: down,
      agents: models,
      mailbox: this.mailbox.stats(),
      ipc: this.ipc.stats(),
    };
  }

  metrics() {
    return {
      policy: this.policy.policy,
      in_flight: this.policy.active,
      queued: this.policy.queue.length,
      sessions: this.sessions.entries.size,
      processes: [...this.processes.processes.values()].map((record) => ({
        alias: record.alias,
        pid: record.pid,
        state: record.state,
        profileId: record.profileId,
        resident: Boolean(record.resident),
      })),
      resources: this.hostAdapter?.sampleResources?.() ?? null,
    };
  }

  observeHop(kind, source, extra = {}) {
    const posted = this.ipc.observeHop(kind, source, extra);
    if (!posted || posted.ok !== true) return posted;
    this.mailbox.push({
      kind,
      source: source ?? '',
      ticket: extra.ticket ?? '',
      payload: extra.payload ?? {},
    });
    try {
      const emitted = this.logger.emit({
        kind: kind || 'hop',
        source: source ?? '',
        ticket: extra.ticket ?? '',
        payload: extra.payload ?? {},
      }, { callerRole: 'ipc' });
      if (emitted && typeof emitted.catch === 'function') emitted.catch(() => {});
    } catch {}
    return posted;
  }

  handleMonitorSnapshot(request, response, body, identity, session, cors) {
    const alias = MONITOR_ALIAS;
    const issuedSession = session?.id ?? this.sessions.create({
      identity,
      agentAlias: alias,
      modality: detectModalities(body),
    });
    if (session?.id) this.sessions.setAgentAlias(issuedSession, alias);
    this.observeHop('success', alias, { ticket: issuedSession, payload: { reason: 'mailbox', hops: [alias] } });
    const routed = { requestedAlias: body.model ?? alias, effectiveAlias: alias, reason: 'mailbox' };
    return jsonResponse(response, 200, {
      id: `grz-monitor-${issuedSession}`,
      object: 'chat.completion',
      model: alias,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ alias, runtime: 'logical', mailbox: this.mailbox.recent(), stats: this.mailbox.stats() }) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }, this.routeHeaders(issuedSession, routed, cors, { hops: alias }));
  }

  async completeOnResident(request, response, body, issuedSession, cors, hops, reason) {
    const startedAt = Date.now();
    const alias = NEXUS_ALIAS;
    const availability = this.registry.status(alias);
    if (!this.registry.agents.has(alias) || availability.state === 'unavailable') {
      this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'resident_unavailable' } });
      throw new UnavailableError(`${alias} is unavailable`, availability.missing);
    }
    const agent = this.registry.get(alias);
    hops.push(alias);
    const headers = this.routeHeaders(
      issuedSession,
      { requestedAlias: body.model ?? null, effectiveAlias: alias, reason },
      cors,
      { hops: hops.join(',') },
    );
    if (body?.stream === true) this.openClientStream(response, headers);
    await this.processes.ensure(agent, { signal: request.abortSignal });
    const unpin = this.processes.pin(alias);
    try {
      // Honor client stream preference. Forcing stream:false here collapsed
      // OpenAI-compatible SSE on windows-mvp resident_fallback (tool-router)
      // into a one-shot application/json chat.completion (parity battery case E).
      const payload = this.prepareTurn(body, agent, issuedSession);
      if (reason === 'resident_fallback') {
        const n = Number(payload.max_tokens);
        if (!Number.isFinite(n) || n > NEXUS_MAX_TOKENS) payload.max_tokens = NEXUS_MAX_TOKENS;
      }
      const path = '/v1/chat/completions';
      const target = `http://127.0.0.1:${agent.port}${path}`;
      this.sessions.setAgentAlias(issuedSession, alias);
      this.applyRouteHeaders(response, headers);
      const proxied = await proxyJson({
        request,
        response,
        body: payload,
        target,
        config: this.manifest.gateway,
        signal: request.abortSignal,
        fetchImpl: this.fetchImpl,
        beforeClientWrite: this.beforeClientWrite(startedAt),
      });
      const okHop = this.recordProxy(issuedSession, proxied);
      this.observeHop(okHop ? 'success' : 'agent_unavailable', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
    } catch (error) {
      this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'upstream_failed', hops: hops.slice() } });
      throw error;
    } finally {
      unpin();
    }
  }

  async completeNativeChat(request, response, body, issuedSession, cors, hops, alias, native, reason) {
    const startedAt = Date.now();
    const availability = this.registry.status(alias);
    if (!this.registry.agents.has(alias) || availability.state === 'unavailable') {
      throw new UnavailableError(`${alias} is unavailable`, availability.missing);
    }
    const agent = this.registry.get(alias);
    await this.processes.ensure(agent, { signal: request.abortSignal });
    const payload = nativePayload(native.kind, body, alias);
    const target = `http://127.0.0.1:${agent.port}${native.path}`;
    const upstreamTimeout = this.manifest.gateway.upstream_timeout_ms ?? UPSTREAM_TIMEOUT_MS;
    let upstream;
    try {
      const init = nativeRequestInit(native.kind, payload, deadlineSignal(request.abortSignal, upstreamTimeout));
      upstream = await this.fetchImpl(target, init);
    } catch (error) {
      if (error instanceof GreenRoomzError) throw error;
      if (isTimeoutAbort(error, request.abortSignal)) {
        throw new UpstreamTimeoutError(`${alias} timed out`, { timeout_ms: upstreamTimeout });
      }
      throw error;
    }
    let raw;
    try {
      raw = await readCappedText(upstream, this.manifest.gateway.upstream_max_buffer_bytes ?? UPSTREAM_MAX_BUFFER_BYTES);
    } catch (error) {
      if (error?.code === 'UPSTREAM_TOO_LARGE') throw new UpstreamProtocolError(`${alias} response exceeded buffer cap`);
      throw error;
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { parsed = { raw }; }
    this.observeHop('success', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
    this.sessions.setAgentAlias(issuedSession, alias);
    const wrapped = wrapNativeAsChat(alias, parsed, native.kind);
    await this.applyTimingHold(startedAt, true);
    return jsonResponse(
      response,
      upstream.status >= 400 ? upstream.status : 200,
      wrapped,
      this.routeHeaders(
        issuedSession,
        { requestedAlias: body.model ?? null, effectiveAlias: alias, reason: reason ?? `native_${native.kind}` },
        cors,
        { hops: hops.join(',') },
      ),
    );
  }

  async completeSpeech(request, response, body, issuedSession, cors, hops) {
    const alias = 'speech-synthesis-agent';
    const agent = this.registry.get(alias);
    const availability = this.registry.status(alias);
    if (!agent || (availability.state === 'unavailable' && !(availability.missing ?? []).every((m) => m.startsWith('runtime:')))) {
      throw new UnavailableError(`${alias} is unavailable`, availability.missing);
    }
    const runtime = this.manifest.runtimes[agent.runtime];
    const text = latestUserMessageText(stripSlashCommand(body)).trim();
    if (!text) throw new ValidationError('/tts needs text to speak');
    if (text.length > 4000) throw new ValidationError('/tts text is capped at 4000 characters');

    const execFile = this.execFileImpl ?? (await import('node:child_process')).execFile;
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'grz-tts-'));
    const out = path.join(dir, 'speech.wav');
    try {
      const timeout = this.manifest.gateway.agent_chat_timeout_ms ?? 600_000;
      await new Promise((resolve, reject) => {
        const child = execFile(runtime.command, ['--model', agent.model, '--output_file', out],
          { timeout, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
        child.stdin.end(text);
      });
      const wav = await readFile(out);
      this.observeHop('success', alias, { ticket: issuedSession, payload: { reason: 'tts', hops: hops.slice() } });
      this.sessions.setAgentAlias(issuedSession, alias);
      const dataUrl = `data:audio/wav;base64,${wav.toString('base64')}`;
      return jsonResponse(response, 200, {
        id: `grz-native-${alias}`,
        object: 'chat.completion',
        model: alias,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '', audio: { data: dataUrl, format: 'wav', transcript: text } },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }, this.routeHeaders(issuedSession, { requestedAlias: body.model ?? null, effectiveAlias: alias, reason: 'tts' }, cors, { hops: hops.join(',') }));
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Run the same turn through several model variants, judge the results, return
   * the consensus + which variant was the outlier, and append a scorecard row.
   */
  async handleCouncil(request, response, body, identity, session, cors, pathname, spec) {
    const startedAt = Date.now();
    const release = await this.policy.acquire(request.abortSignal);
    try {
    const issuedSession = session?.id ?? this.sessions.create({ identity, agentAlias: spec.aliases[0], modality: detectModalities(body) });
    const stripped = stripSlashCommand(body);
    const path = upstreamPathFor(pathname ?? new URL(request.url, 'http://127.0.0.1').pathname);

    const runOne = async (alias) => {
      const t0 = Date.now();
      try {
        const agent = this.registry.get(alias);
        if (!agent || this.registry.status(alias).state === 'unavailable') return { alias, ok: false, content: '', status: 503, ms: Date.now() - t0 };
        await this.processes.ensure(agent, { signal: request.abortSignal });
        const unpin = this.processes.pin(alias);
        try {
          const payload = { ...this.prepareTurn(stripped, agent, issuedSession), stream: false };
          const res = await this.fetchImpl(`http://127.0.0.1:${agent.port}${path}`, {
            method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
            body: JSON.stringify(payload), signal: deadlineSignal(request.abortSignal, this.manifest.gateway.upstream_timeout_ms ?? UPSTREAM_TIMEOUT_MS),
          });
          const raw = await readCappedText(res, this.manifest.gateway.upstream_max_buffer_bytes ?? UPSTREAM_MAX_BUFFER_BYTES);
          let content = '';
          try { content = JSON.parse(raw)?.choices?.[0]?.message?.content ?? ''; } catch { content = raw; }
          return { alias, ok: res.status < 400 && content.length > 0, content: String(content), status: res.status, ms: Date.now() - t0 };
        } finally {
          unpin();
        }
      } catch (error) {
        return { alias, ok: false, content: '', status: 0, error: String(error?.message ?? error), ms: Date.now() - t0 };
      }
    };

    // Parallel only if every variant can admit without eviction and the
    // specialist set fits under maxWarmSpecialists; else serial.
    const requestedParallel = spec.parallel === true;
    const canParallel = this.processes.canParallelCouncil(spec.aliases, requestedParallel);
    const candidates = canParallel
      ? await Promise.all(spec.aliases.map(runOne))
      : await spec.aliases.reduce(async (acc, a) => [...(await acc), await runOne(a)], Promise.resolve([]));

    const usable = candidates.filter((c) => c.ok);
    const verdict = await this.judgeCouncil(spec.judge, latestUserMessageText(stripped), usable, request);
    const winnerAlias = verdict.winner ?? usable[0]?.alias ?? candidates[0]?.alias;
    const winnerText = spec.judge === 'field-vote'
      ? JSON.stringify(verdict.consensus)
      : (usable.find((c) => c.alias === winnerAlias)?.content ?? '');

    this.recordCouncil({ task: detectModalities(body).image ? 'vision' : 'text', spec, candidates, verdict, userText: latestUserMessageText(stripped) });
    this.sessions.setAgentAlias(issuedSession, winnerAlias);
    this.sessions.patch(issuedSession, { lastSpecialist: winnerAlias });
    this.noteAssistant(issuedSession, winnerText);

    const headers = this.routeHeaders(issuedSession, { requestedAlias: body.model ?? null, effectiveAlias: winnerAlias, reason: `council_${spec.judge}` }, cors, { hops: spec.aliases.join(',') });
    headers['x-green-roomz-council'] = headerSafe(JSON.stringify({ judge: spec.judge, winner: winnerAlias, outlier: verdict.outlier, agreement: verdict.agreement }));
    await this.applyTimingHold(startedAt, true);
    return jsonResponse(response, usable.length ? 200 : 502, {
      id: `grz-council-${issuedSession}`,
      object: 'chat.completion',
      model: winnerAlias,
      choices: [{ index: 0, message: { role: 'assistant', content: winnerText }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      council: {
        judge: spec.judge,
        variants: candidates.map((c) => ({ alias: c.alias, ok: c.ok, ms: c.ms, status: c.status })),
        winner: winnerAlias,
        outlier: verdict.outlier,
        agreement: verdict.agreement,
        ...(spec.judge === 'field-vote' ? { votes: verdict.votes, abstained: verdict.abstained } : {}),
      },
    }, headers);
    } finally {
      release();
      await this.applyTimingHold(startedAt, false);
    }
  }

  /**
   * Per-alias tie-break weights from the council scorecard: 0.5 + agree_rate
   * (neutral 1.0 at agree_rate 0.5), only for aliases with >= 5 recorded runs.
   * {} when there is no scorecard yet.
   */
  councilWeights() {
    if (!this.councilDir) return {};
    try {
      const file = path.join(this.councilDir, 'scores.jsonl');
      const rows = readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const per = {};
      for (const r of rows) {
        for (const v of r.results ?? []) {
          const s = (per[v.alias] ??= { runs: 0, good: 0 });
          s.runs += 1;
          if (v.verdict === 'winner' || v.verdict === 'agreed') s.good += 1;
        }
      }
      const weights = {};
      for (const [alias, s] of Object.entries(per)) {
        if (s.runs >= 5) weights[alias] = 0.5 + s.good / s.runs;
      }
      return weights;
    } catch { return {}; }
  }

  async judgeCouncil(judge, userText, usable, request) {
    if (!usable.length) return { judge, winner: null, outlier: null, agreement: 0 };
    if (judge === 'field-vote') return fieldVote(usable, { weights: this.councilWeights() });
    if (judge === 'similarity') {
      const embedAgent = this.registry.get('semantic-embedding-agent');
      const vectors = [];
      if (embedAgent && this.registry.status('semantic-embedding-agent').state !== 'unavailable') {
        try {
          await this.processes.ensure(embedAgent, { signal: request.abortSignal });
          for (const c of usable) {
            const r = await this.fetchImpl(`http://127.0.0.1:${embedAgent.port}/v1/embeddings`, {
              method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: 'semantic-embedding-agent', input: c.content.slice(0, 4000) }),
              signal: deadlineSignal(request.abortSignal, this.manifest.gateway.handoff_peek_timeout_ms ?? HANDOFF_PEEK_TIMEOUT_MS),
            });
            const emb = JSON.parse(await readCappedText(r, 4 * 1024 * 1024))?.data?.[0]?.embedding;
            if (Array.isArray(emb)) vectors.push({ alias: c.alias, embedding: emb });
          }
        } catch { /* fall through */ }
      }
      return similarityVote(usable, vectors);
    }
    // judge-model: ask the nexus (or a configured judge alias) to pick
    const judgeAlias = this.manifest.gateway.council_judge_alias ?? NEXUS_ALIAS;
    const jAgent = this.registry.get(judgeAlias);
    try {
      await this.processes.ensure(jAgent, { signal: request.abortSignal });
      const res = await this.fetchImpl(`http://127.0.0.1:${jAgent.port}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: judgePrompt(userText, usable) }], max_tokens: 8, stream: false }),
        signal: deadlineSignal(request.abortSignal, this.manifest.gateway.nexus_consult_timeout_ms ?? NEXUS_CONSULT_TIMEOUT_MS),
      });
      const reply = JSON.parse(await readCappedText(res, 1024 * 1024))?.choices?.[0]?.message?.content ?? '';
      return resolveJudgeChoice(reply, usable);
    } catch {
      return { judge: 'judge-model', winner: usable[0].alias, outlier: null, agreement: null };
    }
  }

  recordCouncil({ task, spec, candidates, verdict, userText }) {
    if (!this.councilDir) return;
    try {
      mkdirSync(this.councilDir, { recursive: true });
      const row = {
        ts: Date.now(), task, judge: spec.judge, aliases: spec.aliases,
        winner: verdict.winner, outlier: verdict.outlier, agreement: verdict.agreement,
        results: candidates.map((c) => ({
          alias: c.alias, ok: c.ok, ms: c.ms,
          verdict: c.alias === verdict.winner ? 'winner' : c.alias === verdict.outlier ? 'outlier' : (c.ok ? 'agreed' : 'failed'),
        })),
      };
      appendFileSync(path.join(this.councilDir, 'scores.jsonl'), JSON.stringify(row) + '\n');

      // A split turn is a hard case — log it for a human review / fine-tune set.
      if (typeof verdict.agreement === 'number' && verdict.agreement < 0.6) {
        appendFileSync(path.join(this.councilDir, 'disagreements.jsonl'), JSON.stringify({
          ts: row.ts, task, agreement: verdict.agreement, outlier: verdict.outlier,
          prompt: String(userText ?? '').slice(0, 2000),
          answers: candidates.map((c) => ({ alias: c.alias, ok: c.ok, content: String(c.content ?? '').slice(0, 2000) })),
        }) + '\n');
      }
    } catch { /* best effort */ }
  }

  applyRouteHeaders(response, headers) {
    if (!headers || response.headersSent) return;
    for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
  }

  /** SSE headers before a cold start. Undici drops a stream that sends no headers for 300s. */
  openClientStream(response, headers) {
    if (response.headersSent) return;
    this.applyRouteHeaders(response, headers);
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    if (typeof response.write === 'function') response.write(': open\n\n');
  }

  routeHeaders(issuedSession, routed, cors, extra = {}) {
    return {
      'x-session-id': headerSafe(issuedSession),
      'x-green-roomz-requested-alias': headerSafe(String(routed.requestedAlias ?? '')),
      'x-green-roomz-effective-alias': headerSafe(routed.effectiveAlias ?? ''),
      'x-green-roomz-route-reason': headerSafe(routed.reason ?? ''),
      'x-green-roomz-hops': headerSafe(extra.hops ?? ''),
      'x-green-roomz-memory': headerSafe(formatMemoryHeader(this.sessions.workingSet(issuedSession))),
      'x-green-roomz-nexus': NEXUS_ALIAS,
      'x-green-roomz-agency': AGENCY_ROLE,
      ...cors,
    };
  }

  async handleInference(request, response, body, identity, cors, pathname) {
    const sessionId = request.headers['x-session-id'] || body.session_id;
    const session = this.sessions.get(sessionId, identity);
    pathname = pathname ?? new URL(request.url, 'http://127.0.0.1').pathname;
    const planOnly = wantsRoutePlan(body, pathname);
    if (planOnly) {
      return this.handleRoutePlan(request, response, body, identity, session, cors);
    }

    if (!isChatPath(pathname)) {
      return this.handleDirectAlias(request, response, body, identity, session, cors, pathname);
    }

    if (body.model === MONITOR_ALIAS) {
      return this.handleMonitorSnapshot(request, response, body, identity, session, cors);
    }

    if (isIntrospectionProbe(latestUserMessageText(body))) {
      return this.serveIntrospection(response, body, identity, session, cors);
    }

    let councilSpec = parseCouncilRequest(body, this.registry);
    if (!councilSpec && session?.councilDefault) {
      let slashToken = null;
      try { slashToken = parseSlashCommand(body)?.token; } catch { slashToken = null; }
      if (slashToken !== 'council') {
        councilSpec = parseCouncilRequest({ ...body, council: session.councilDefault }, this.registry);
      }
    }
    if (councilSpec) {
      return this.handleCouncil(request, response, body, identity, session, cors, pathname, councilSpec);
    }

    return this.handleChatTurn(request, response, body, identity, session, cors, pathname);
  }

  /**
   * Persist any /faith /fear /confidence /yolo /rebuke setting carried on this turn
   * to the session, then report the faith/fear levels the nexus consult should run at.
   * hardRuleRoute already parsed (and would have thrown on) a bad slash command.
   */
  applyTurnSettings(issuedSession, identity, body) {
    let slash = null;
    try { slash = parseSlashCommand(body); } catch { slash = null; }
    if (slash?.setting) {
      const patch = {};
      if (slash.setting === 'faith') patch.faith = slash.faith;
      else if (slash.setting === 'fear') patch.fear = slash.fear;
      else if (slash.setting === 'confidence') patch.confidenceMood = slash.confidenceMood;
      else if (slash.setting === YOLO_TOKEN) patch.yolo = slash.yolo;
      else if (slash.setting === 'council') patch.councilDefault = slash.councilDefault;
      if (Object.keys(patch).length) this.sessions.patch(issuedSession, patch);
    }
    if (slash?.op === REBUKE_OP) {
      this.sessions.patch(issuedSession, { op: REBUKE_OP, rebuke: slash.rest || null });
    }
    const entry = this.sessions.get(issuedSession, identity);
    return { faithLevel: entry?.faith ?? DEFAULT_FAITH, fearLevel: entry?.fear ?? DEFAULT_FEAR };
  }

  async handleRoutePlan(request, response, body, identity, session, cors) {
    const hard = hardRuleRoute(body, this.registry);
    if (hard.effectiveAlias) {
      const routed = {
        requestedAlias: body.model ?? null,
        effectiveAlias: hard.effectiveAlias,
        reason: hard.reason,
        modality: hard.modality,
      };
      const issuedSession = session?.id ?? this.sessions.create({
        identity,
        agentAlias: routed.effectiveAlias,
        modality: routed.modality,
      });
      return jsonResponse(response, 200, {
        id: `grz-route-${issuedSession}`,
        object: 'chat.completion',
        model: NEXUS_ALIAS,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ route: hard.effectiveAlias, reason_code: hard.reason }) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      }, this.routeHeaders(issuedSession, routed, cors, { hops: '' }));
    }
    const consultBody = stripSlashCommand(body);
    const settings = session?.id
      ? this.applyTurnSettings(session.id, identity, body)
      : { faithLevel: DEFAULT_FAITH, fearLevel: DEFAULT_FEAR };
    const nexusLive = this.registry.status(NEXUS_ALIAS).state !== 'unavailable';
    let plan = planRoute({ messages: [{ role: 'user', content: latestUserMessageText(consultBody) }] });
    if (nexusLive) {
      try {
        const picked = await consultNexus({
          processes: this.processes,
          registry: this.registry,
          fetchImpl: this.fetchImpl,
          body: consultBody,
          visited: new Set(),
          notes: [],
          signal: request.abortSignal,
          ...settings,
        });
        if (picked?.route) {
          plan = {
            route: picked.route,
            confidence: picked.confidence,
            reason_code: picked.reason,
            required_modalities: ['text'],
            allowed_tool_arguments: {},
          };
        }
      } catch {}
    }
    const alias = (isRoutableAlias(this.registry, plan.route) ? plan.route : null)
      ?? (isRoutableAlias(this.registry, FALLBACK_ALIAS) ? FALLBACK_ALIAS : NEXUS_ALIAS);
    plan = { ...plan, route: alias };
    const routed = {
      requestedAlias: body.model ?? null,
      effectiveAlias: alias,
      reason: plan.reason_code,
      modality: detectModalities(body),
    };
    const issuedSession = session?.id ?? this.sessions.create({
      identity,
      agentAlias: routed.effectiveAlias ?? NEXUS_ALIAS,
      modality: routed.modality,
    });
    return jsonResponse(response, 200, {
      id: `grz-route-${issuedSession}`,
      object: 'chat.completion',
      model: NEXUS_ALIAS,
      choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(plan) }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }, this.routeHeaders(issuedSession, routed, cors, { hops: '' }));
  }

  async handleDirectAlias(request, response, body, identity, session, cors, pathname) {
    const alias = body.model;
    if (typeof alias !== 'string' || !alias || !this.registry.agents.has(alias)) throw new ValidationError(`Unknown agent alias: ${headerSafe(alias)}`);
    const upstreamPath = upstreamPathFor(pathname);
    const availability = this.registry.status(alias);
    if (availability.state === 'unavailable') throw new UnavailableError(`${alias} is unavailable`, availability.missing);
    const agent = this.registry.get(alias);
    // BND-03: direct alias skips hardRuleRoute, so gate modality + endpoint here.
    assertModalityGate(agent, detectModalities(body), pathname);
    const issuedSession = session?.id ?? this.sessions.create({
      identity,
      agentAlias: alias,
      modality: detectModalities(body),
    });
    if (session?.id) this.sessions.setAgentAlias(issuedSession, alias);
    body = await this.attachCognitiveTurn(request, issuedSession, identity, body);
    const headers = this.routeHeaders(issuedSession, { requestedAlias: body.model, effectiveAlias: alias, reason: 'requested_alias' }, cors, { hops: alias });
    for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
    const startedAt = Date.now();
    const release = await this.policy.acquire(request.abortSignal);
    try {
      await this.processes.ensure(agent, { signal: request.abortSignal });
      const unpin = this.processes.pin(alias);
      try {
        const payload = this.prepareTurn(body, agent, issuedSession);
        const path = upstreamPath;
        const proxied = await proxyJson({
          request,
          response,
          body: payload,
          target: `http://127.0.0.1:${agent.port}${path}`,
          config: this.manifest.gateway,
          signal: request.abortSignal,
          fetchImpl: this.fetchImpl,
          beforeClientWrite: this.beforeClientWrite(startedAt),
        });
        const okHop = this.recordProxy(issuedSession, proxied);
        this.observeHop(okHop ? 'success' : 'agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'requested_alias', hops: [alias] } });
      } catch (error) {
        this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'upstream_failed', hops: [alias] } });
        throw error;
      } finally {
        unpin();
      }
    } finally {
      this.releaseCognitiveTurn(request);
      release();
      await this.applyTimingHold(startedAt, false);
    }
  }

  async handleChatTurn(request, response, body, identity, session, cors, pathname) {
    const visited = new Set();
    const hops = [];
    const notes = [];
    const preferResident = preferResidentChat(this.manifest?.gateway ?? this.processes?.manifest?.gateway);
    const hard = hardRuleRoute(body, this.registry);
    const upstreamPath = upstreamPathFor(pathname);
    // BND-03: a client-forced first hop (lock_alias pin / slash / modality override) must be feedable.
    if (hard.effectiveAlias && hard.effectiveAlias !== NEXUS_ALIAS && this.registry.agents.has(hard.effectiveAlias)) {
      assertModalityGate(this.registry.get(hard.effectiveAlias), hard.modality ?? detectModalities(body));
    }
    const issuedSession = session?.id ?? this.sessions.create({
      identity,
      agentAlias: hard.effectiveAlias ?? FALLBACK_ALIAS,
      modality: hard.modality,
    });
    body = await this.attachCognitiveTurn(request, issuedSession, identity, body);
    const turnSettings = this.applyTurnSettings(issuedSession, identity, body);

    const hopHeaders = (alias, reason) => this.routeHeaders(
      issuedSession,
      { requestedAlias: body.model ?? null, effectiveAlias: alias ?? '', reason: reason ?? 'nexus' },
      cors,
      { hops: hops.join(',') },
    );

    const startedAt = Date.now();
    const release = await this.policy.acquire(request.abortSignal);
    try {
      if (hard.effectiveAlias === NEXUS_ALIAS) {
        return await this.completeOnResident(request, response, body, issuedSession, cors, hops, hard.reason ?? 'lock_alias');
      }
      let peekedSpecialist = false;
      while (hops.length < MAX_SPECIALIST_HOPS) {
        let alias;
        let reason;
        if (hops.length === 0 && hard.effectiveAlias) {
          alias = hard.effectiveAlias;
          reason = hard.reason;
          if (alias === MONITOR_ALIAS) {
            return this.handleMonitorSnapshot(request, response, body, identity, session, cors);
          }
          if (!isRoutableAlias(this.registry, alias) || !aliasCanAdmit(this.registry, alias, this.processes)) {
            visited.add(alias);
            hops.push(alias);
            notes.push(stripControls(`${alias} unavailable (impractical or missing)`));
            this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: hard.reason } });
            // Slash/lock native (image/embed/rerank/whisper/tts) cannot fall through
            // to the resident 0.5B; /code impractical still continues to text fallback.
            if (NATIVE_CHAT[alias] || alias === 'speech-synthesis-agent') {
              const availability = this.registry.status(alias);
              const err = new UnavailableError(`${alias} is unavailable`, availability.missing);
              err.headers = hopHeaders(alias, hard.reason);
              throw err;
            }
            continue;
          }
        } else {
          const stripped = stripSlashCommand(body);
          const genericText = isGenericChatRequest(body)
            && planRoute(stripped)?.route === FALLBACK_ALIAS;
          const chatDefault = genericText
            && isRoutableAlias(this.registry, FALLBACK_ALIAS)
            && aliasCanAdmit(this.registry, FALLBACK_ALIAS, this.processes);
          if (genericText && preferResident) {
            // Slow hosts (Athlon) set GRZ_OFFLINE_NEXUS=1: stay on resident 0.5B even
            // when Instruct is already ready from a pre-warm (chat_default would 150s).
            alias = NEXUS_ALIAS;
            reason = 'chat_default_resident';
          } else if (chatDefault) {
            alias = FALLBACK_ALIAS;
            reason = 'chat_default';
          } else {
            const picked = await consultNexus({
              processes: this.processes,
              registry: this.registry,
              fetchImpl: this.fetchImpl,
              body: stripped,
              visited,
              notes,
              signal: request.abortSignal,
              ...turnSettings,
            });
            alias = picked.route;
            reason = picked.reason ?? 'nexus';
          }
        }

        const slashPinned = Boolean(hard.effectiveAlias && hard.effectiveAlias === alias);
        if (
          preferResident
          && isGenericChatRequest(body)
          && !slashPinned
          && (alias === FALLBACK_ALIAS || (alias === NEXUS_ALIAS && reason === 'chat_default_resident'))
        ) {
          return await this.completeOnResident(request, response, body, issuedSession, cors, hops, 'chat_default_resident');
        }
        if (alias === NEXUS_ALIAS && reason === 'chat_default_resident') {
          return await this.completeOnResident(request, response, body, issuedSession, cors, hops, reason);
        }
        if (!alias || visited.has(alias) || alias === NEXUS_ALIAS) break;
        if (alias === 'speech-synthesis-agent') {
          const slashOrLock = Boolean(hard.effectiveAlias === alias);
          if (!slashOrLock) {   // never auto-route into TTS; only /tts or lock_alias
            visited.add(alias); hops.push(alias);
            notes.push(stripControls('speech-synthesis-agent skipped (not slash-selected)'));
            continue;
          }
          hops.push(alias);
          return await this.completeSpeech(request, response, body, issuedSession, cors, hops);
        }
        const slashOrLock = Boolean(hard.effectiveAlias && hard.effectiveAlias === alias);
        const native = NATIVE_CHAT[alias];
        if (native) {
          if (!slashOrLock) {
            visited.add(alias);
            hops.push(alias);
            notes.push(stripControls(`${alias} skipped (not slash-selected)`));
            this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'native_not_selected', hops: hops.slice() } });
            continue;
          }
          hops.push(alias);
          return await this.completeNativeChat(request, response, body, issuedSession, cors, hops, alias, native, reason);
        }
        if (!isRoutableAlias(this.registry, alias) || !aliasCanAdmit(this.registry, alias, this.processes)) {
          visited.add(alias);
          hops.push(alias);
          notes.push(stripControls(`${alias} unavailable (impractical or missing)`));
          this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'unavailable', hops: hops.slice() } });
          continue;
        }

        // Cold-start policy for a nexus-picked specialist. An explicit slash/lock
        // may start anything. Auto-routing may start the general-text fallback
        // (so a plain question gets a real answer instead of the router's echo),
        // but still won't spontaneously mmap a 4B/7B code/vision model - those
        // stay opt-in via /code, /vision, etc. Idle eviction bounds the warm set.
        const alreadyReady = this.registry.status(alias).state === 'ready';
        const mayColdStart = slashOrLock || (alias === FALLBACK_ALIAS && !preferResident);
        if (!mayColdStart && !alreadyReady && alias !== NEXUS_ALIAS) {
          visited.add(alias);
          hops.push(alias);
          notes.push(stripControls(`${alias} cold; falling back`));
          this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'cold_skipped', hops: hops.slice() } });
          continue;
        }

        visited.add(alias);
        hops.push(alias);
        const agent = this.registry.get(alias);
        let record;
        if (body?.stream === true && slashOrLock) this.openClientStream(response, hopHeaders(alias, reason));
        try {
          record = await this.processes.ensure(agent, { signal: request.abortSignal });
        } catch (startError) {
          if (request.abortSignal?.aborted) throw startError;
          notes.push(stripControls(`${alias} failed to start: ${startError?.message ?? startError}`));
          this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'start_failed', hops: hops.slice() } });
          if (response.headersSent) {
            try {
              response.write(`data: ${JSON.stringify({ error: { message: `${alias} failed to start`, type: 'agent_unavailable' } })}\n\n`);
              response.write('data: [DONE]\n\n');
              response.end();
            } catch {}
            return;
          }
          continue;   // let the loop end -> media guard / text fallback below
        }
        if (record?.logical) {
          this.observeHop('success', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
          this.sessions.setAgentAlias(issuedSession, alias);
          return jsonResponse(response, 200, {
            id: `grz-monitor-${issuedSession}`,
            object: 'chat.completion',
            model: alias,
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify({ alias, runtime: 'logical', mailbox: this.mailbox.recent(), stats: this.mailbox.stats() }) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          }, hopHeaders(alias, reason));
        }

        const payload = this.prepareTurn(body, agent, issuedSession);
        const path = upstreamPathFor(pathname ?? new URL(request.url, 'http://127.0.0.1').pathname);
        const target = `http://127.0.0.1:${agent.port}${path}`;
        // A slash or lock_alias already chose the model. Peeking for HANDOFF
        // would throw that choice away and hold the policy until the peek ends.
        if (slashOrLock) {
          const unpinLocked = this.processes.pin(alias);
          try {
            this.sessions.setAgentAlias(issuedSession, alias);
            const headers = hopHeaders(alias, reason);
            this.applyRouteHeaders(response, headers);
            const proxied = await proxyJson({
              request,
              response,
              body: payload,
              target,
              config: this.manifest.gateway,
              signal: request.abortSignal,
              fetchImpl: this.fetchImpl,
              beforeClientWrite: this.beforeClientWrite(startedAt),
            });
            const okHop = this.recordProxy(issuedSession, proxied);
            this.observeHop(okHop ? 'success' : 'agent_unavailable', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
            return;
          } finally {
            unpinLocked();
          }
        }
        if (reason === 'chat_default') {
          if (preferResident) {
            return await this.completeOnResident(request, response, body, issuedSession, cors, hops, 'chat_default_resident');
          }
          const unpinChat = this.processes.pin(alias);
          try {
            this.sessions.setAgentAlias(issuedSession, alias);
            const headers = hopHeaders(alias, reason);
            this.applyRouteHeaders(response, headers);
            const proxied = await proxyJson({
              request,
              response,
              body: payload,
              target,
              config: this.manifest.gateway,
              signal: request.abortSignal,
              fetchImpl: this.fetchImpl,
              beforeClientWrite: this.beforeClientWrite(startedAt),
            });
            const okHop = this.recordProxy(issuedSession, proxied);
            this.observeHop(okHop ? 'success' : 'agent_unavailable', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
            return;
          } finally {
            unpinChat();
          }
        }
        peekedSpecialist = true;
        const unpin = this.processes.pin(alias);
        try {
          const peek = await peekSpecialist({
            fetchImpl: this.fetchImpl,
            request,
            target,
            body: payload,
            signal: request.abortSignal,
            peekChars: this.manifest.gateway.handoff_peek_chars ?? HANDOFF_PEEK_CHARS,
            peekTimeoutMs: this.manifest.gateway.handoff_peek_timeout_ms ?? HANDOFF_PEEK_TIMEOUT_MS,
          });

          if (peek.degraded === 'peek_timeout' && !peek.handoff) {
            if (alias === FALLBACK_ALIAS) {
              // Peek aborted the SSE. Finish on Instruct (capped) instead of
              // resident_fallback ramble on the router.
              this.sessions.setAgentAlias(issuedSession, alias);
              const headers = hopHeaders(alias, reason);
              this.applyRouteHeaders(response, headers);
              if (peek.content || peek.events?.length) {
                this.noteAssistant(issuedSession, peek.content);
                await deliverPeek({ peek, request, response, body: payload, headers, beforeClientWrite: this.beforeClientWrite(startedAt) });
                this.observeHop('success', alias, { ticket: issuedSession, payload: { reason: 'peek_timeout_keep', hops: hops.slice() } });
                return;
              }
              const retryPayload = { ...payload, stream: false };
              const n = Number(retryPayload.max_tokens);
              if (!Number.isFinite(n) || n > NEXUS_MAX_TOKENS) retryPayload.max_tokens = NEXUS_MAX_TOKENS;
              const proxied = await proxyJson({
                request,
                response,
                body: retryPayload,
                target,
                config: this.manifest.gateway,
                signal: request.abortSignal,
                fetchImpl: this.fetchImpl,
                beforeClientWrite: this.beforeClientWrite(startedAt),
              });
              const okHop = this.recordProxy(issuedSession, proxied);
              this.observeHop(okHop ? 'success' : 'agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'peek_timeout_retry', hops: hops.slice() } });
              return;
            }
            visited.add(alias);
            notes.push(stripControls(`${alias} did not emit within the peek window`));
            this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'peek_timeout' } });
            await this.processes.waitSlotIdle?.(agent.port);
            continue;
          }

          if (Number(peek.status) >= 400) {
            this.observeHop('agent_unavailable', alias, { ticket: issuedSession, payload: { reason: 'upstream_failed', hops: hops.slice() } });
            const errBody = peek.error && typeof peek.error === 'object' ? peek.error : { error: { message: 'upstream error', type: 'upstream_error' } };
            return jsonResponse(response, peek.status, errBody, hopHeaders(alias, reason));
          }

          if (peek.handoff) {
            const suggest = peek.handoff.suggest && peek.handoff.suggest !== 'null' ? peek.handoff.suggest : null;
            notes.push(stripControls(peek.handoff.reason ?? 'handoff'));
            if (suggest && suggest !== NEXUS_ALIAS && isRoutableAlias(this.registry, suggest)) notes.push(stripControls(`specialist suggested ${suggest}`));
            continue;
          }

          this.sessions.setAgentAlias(issuedSession, alias);
          this.noteAssistant(issuedSession, peek.content);
          const headers = hopHeaders(alias, reason);
          this.applyRouteHeaders(response, headers);
          await deliverPeek({ peek, request, response, body: payload, headers, beforeClientWrite: this.beforeClientWrite(startedAt) });
          this.observeHop('success', alias, { ticket: issuedSession, payload: { reason, hops: hops.slice() } });
          return;
        } finally {
          unpin();
        }
      }

      // A request carrying an image or audio part must NOT fall back to the
      // text model (it will 500 on the media). If its specialist could not be
      // reached, that is a clean 503.
      if (hard.modality?.image || hard.modality?.audio) {
        const want = hard.modality.image ? 'vision-layout-agent' : 'audio-transcription-agent';
        throw new UnavailableError(`${want} could not be started for this ${hard.modality.image ? 'image' : 'audio'} request`,
          (this.registry.status(want).missing ?? []).concat(notes));
      }

      // The loop ended without a real answer (nothing picked, everything cold,
      // a handoff with nowhere to go, a peek timeout, hop budget spent). The
      // general-text model is the safety net for ANY of those - a chat request
      // always gets a chat answer. This is unconditional: a prior peek/handoff
      // does not disqualify the fallback. Offline/Athlon hosts skip Instruct
      // even when it is already ready — mmap'd 4B sits silent past client timeouts.
      if (!preferResident && !visited.has(FALLBACK_ALIAS) && isRoutableAlias(this.registry, FALLBACK_ALIAS)) {
        try {
          hops.push(FALLBACK_ALIAS);
          const agent = this.registry.get(FALLBACK_ALIAS);
          await this.processes.ensure(agent, { signal: request.abortSignal });
          const unpin = this.processes.pin(FALLBACK_ALIAS);
          try {
            const payload = this.prepareTurn(body, agent, issuedSession);
            const path = upstreamPathFor(pathname ?? new URL(request.url, 'http://127.0.0.1').pathname);
            this.sessions.setAgentAlias(issuedSession, FALLBACK_ALIAS);
            const headers = hopHeaders(FALLBACK_ALIAS, 'text_fallback');
            this.applyRouteHeaders(response, headers);
            const proxied = await proxyJson({ request, response, body: payload, target: `http://127.0.0.1:${agent.port}${path}`, config: this.manifest.gateway, signal: request.abortSignal, fetchImpl: this.fetchImpl, beforeClientWrite: this.beforeClientWrite(startedAt) });
            const okHop = this.recordProxy(issuedSession, proxied);
            this.observeHop(okHop ? 'success' : 'agent_unavailable', FALLBACK_ALIAS, { ticket: issuedSession, payload: { reason: 'text_fallback', hops: hops.slice() } });
            return;
          } catch (error) {
            this.observeHop('agent_unavailable', FALLBACK_ALIAS, { ticket: issuedSession, payload: { reason: 'text_fallback_failed', hops: hops.slice() } });
            throw error;
          } finally {
            unpin();
          }
        } catch (error) {
          if (response.writableEnded || response.headersSent) throw error;
          notes.push(stripControls(`text fallback failed: ${error?.message ?? error}`));
        }
      }
      // General-text is genuinely gone (no model file). The resident 0.5B is a
      // router, not a chat model - only worth it if it is literally all we have.
      if (this.registry.agents.has(NEXUS_ALIAS) && this.registry.status(NEXUS_ALIAS).state !== 'unavailable') {
        return await this.completeOnResident(request, response, body, issuedSession, cors, hops, 'resident_fallback');
      }
      this.observeHop('route_exhausted', hops[hops.length - 1] ?? '', { ticket: issuedSession, payload: { hops: hops.slice(), visited: [...visited] } });
      await this.applyTimingHold(startedAt, true);
      return jsonResponse(response, 422, {
        error: {
          type: 'route_exhausted',
          message: 'No specialist accepted this turn',
          visited: [...visited],
        },
      }, hopHeaders(null, 'route_exhausted'));
    } finally {
      this.releaseCognitiveTurn(request);
      release();
      await this.applyTimingHold(startedAt, false);
    }
  }

  listen(host, port) {
    const address = this.bindAddress(host);
    const listenPort = Number(port ?? this.manifest.gateway.port ?? 8080);
    const server = createServer((req, res) => {
      // A dead client socket must not take the process down mid-write.
      req.on('error', () => {});
      res.on('error', () => {});
      req.socket?.on('error', () => {});
      Promise.resolve(this.handle(req, res)).catch((error) => {
        if (req.abortSignal?.aborted || res.destroyed || res.writableEnded) return;
        try {
          if (!res.headersSent) {
            jsonResponse(res, 500, { error: { message: redact(String(error?.message ?? error)), type: 'internal_error' } });
          } else if (!res.writableEnded) {
            res.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        } catch { /* socket already gone */ }
      });
    });
    // Malformed HTTP is a 400, never a crash. TLS ClientHello (Firefox https://
    // to this plaintext port) is HPE_INVALID_METHOD — do not reply with HTTP 400;
    // that is what NSS reports as SSL_ERROR_RX_RECORD_TOO_LONG and it blocks
    // HTTPS-First fallback to http://.
    server.on('clientError', (error, socket) => {
      const tlsOrBinary = error?.code === 'HPE_INVALID_METHOD' || error?.bytesParsed === 0;
      if (!socket.writable || tlsOrBinary) {
        socket.destroy();
        return;
      }
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
    server.headersTimeout = this.manifest.gateway.headers_timeout_ms ?? 30_000;
    server.requestTimeout = this.manifest.gateway.request_timeout_ms ?? 0;
    return new Promise((resolve, reject) => {
      const onListenError = (error) => reject(error);
      server.once('error', onListenError);
      server.listen(listenPort, address, () => {
        server.off('error', onListenError);
        server.on('error', (error) => {
          try { console.error(`gateway server error: ${error?.message ?? error}`); } catch {}
        });
        resolve(server);
      });
    });
  }
}
