import { createHash, timingSafeEqual } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import path from 'node:path';

export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
  }
  return value;
}

export function digestObject(value) {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex');
}

export async function fileExists(filePath) {
  if (!filePath) return false;
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function sha256File(filePath) {
  const data = await readFile(filePath);
  return createHash('sha256').update(data).digest('hex');
}

/** Strict ${VAR} allowlist for manifests (B14 / PF2). Percent-VAR is rejected (left literal). */
export const EXPAND_ENV_ALLOWLIST = Object.freeze(['GRZ_ROOT', 'GRZ_EXE', 'HOME', 'GRZ_LLAMA']);

export function expandEnvironment(value, env = process.env) {
  if (typeof value === 'string') {
    // Case-sensitive: ${grz_root} does not match. Unknown keys stay literal (no prototype bleed).
    return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (match, key) => {
      if (!EXPAND_ENV_ALLOWLIST.includes(key)) return match;
      if (!Object.hasOwn(env, key)) return '';
      const raw = env[key];
      return raw == null ? '' : String(raw);
    });
  }
  if (Array.isArray(value)) return value.map((item) => expandEnvironment(item, env));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expandEnvironment(item, env)]));
  }
  return value;
}

/** Darwin path compare / open: NFC-normalize. No-op elsewhere. */
export function nfcPath(value) {
  if (value == null) return value;
  const s = String(value);
  if (process.platform !== 'darwin') return s;
  return s.normalize('NFC');
}

export function resolveManifestPath(manifestPath, candidate) {
  if (!candidate) return candidate;
  if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate) || candidate.startsWith('\\\\')) return candidate;
  return path.resolve(path.dirname(manifestPath), '..', candidate);
}

export function secureEquals(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });
}

/**
 * Combine a caller abort signal with a hard timeout. Returns a single signal
 * that aborts when either fires. `deadlineMs` <= 0 disables the timeout.
 */
export function deadlineSignal(signal, deadlineMs) {
  if (!deadlineMs || deadlineMs <= 0) return signal ?? undefined;
  const timed = AbortSignal.timeout(deadlineMs);
  return signal ? AbortSignal.any([signal, timed]) : timed;
}

/** True when this rejection is a timeout we imposed, not a caller cancellation. */
export function isTimeoutAbort(error, callerSignal) {
  if (callerSignal?.aborted) return false;
  return error?.name === 'TimeoutError'
    || error?.cause?.name === 'TimeoutError'
    || (error?.name === 'AbortError' && !callerSignal);
}

export function isAbortError(error) {
  if (error == null) return false;
  if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return true;
  return /aborted|abort/i.test(String(error.message ?? error));
}

/** Socket/abort noise that must not take down `green-roomz serve`. */
export function isBenignSocketError(error) {
  const code = error?.code ?? error?.cause?.code;
  return code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED'
    || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_PREMATURE_CLOSE'
    || code === 'ERR_HTTP_HEADERS_SENT'
    || isAbortError(error);
}

/** Reject when `signal` aborts; do not cancel `promise` (cold start must keep running). */
export function awaitWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Read an upstream Response body as text with a hard byte cap, streaming when a
 * ReadableStream body is available so a giant/never-ending response can't be
 * buffered whole. Falls back to .text()/.json() for stub responses in tests.
 */
export async function readCappedText(upstream, maxBytes) {
  const body = upstream?.body;
  if (body && typeof body.getReader === 'function' && maxBytes > 0) {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          const err = new Error('upstream response exceeds buffer cap');
          err.code = 'UPSTREAM_TOO_LARGE';
          throw err;
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof upstream?.text === 'function') return upstream.text();
  return JSON.stringify(await upstream.json());
}

export function jitteredBackoff(attempt, initialMs, maximumMs, random = Math.random) {
  const ceiling = Math.min(maximumMs, initialMs * 2 ** attempt);
  return Math.max(1, Math.round(ceiling * (0.5 + random() * 0.5)));
}

export function redact(value) {
  const text = String(value ?? '');
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, 'Bearer [REDACTED]')
    .replace(/data:(image|audio)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, 'data:$1/[REDACTED]')
    .replace(/("?(?:api[_-]?key|authorization)"?\s*[:=]\s*)"?[^",\s]+"?/gi, '$1[REDACTED]');
}

const C0_C1 = /[\u0000-\u001F\u007F-\u009F]/g;
const CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const OSC = /\u001b\][\s\S]*?(?:\u0007|\u001b\\)/g;
const LS_PS = /[\u2028\u2029]/g;
// Format + bidi + BOM + ZW* + word joiner + TAG + variation selectors used as tags
const COVERT_FORMAT = /[\u00AD\u034F\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB]/g; // includes U+2028 LS, U+2029 PS
const TAG_CHARS = /\uDB40[\uDC00-\uDC7F]/g; // U+E0000–U+E007F as UTF-16
const VS_SUP = /\uDB40[\uDD00-\uDDEF]/g;         // U+E0100–U+E01EF

// Cf invisibles: ZW*/LRM/RLM, bidi embeds/overrides, word-joiner..nominal-digit block, BOM, tag chars.
const CF_INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

export function stripControls(value) {
  // LS/PS become spaces (existing header-safe behavior); remaining covert format/tags deleted.
  // Keep main's CF_INVISIBLE (unicode tag range) and add F4 COVERT_FORMAT / VS supplementary.
  return String(value ?? '')
    .replace(CF_INVISIBLE, '')
    .replace(C0_C1, ' ')
    .replace(LS_PS, ' ')
    .replace(COVERT_FORMAT, '')
    .replace(TAG_CHARS, '')
    .replace(VS_SUP, '')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** P0 SSE/ESC: defensive filter for model text bound for clients (keeps \t \n \r). */
export function stripInvisibleAndEsc(value) {
  return String(value ?? '')
    .replace(OSC, '')
    .replace(CSI, '')
    .replace(/\u001b[@-_]?/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(LS_PS, '')
    .replace(CF_INVISIBLE, '')
    .replace(COVERT_FORMAT, '')
    .replace(TAG_CHARS, '')
    .replace(VS_SUP, '');
}

export function stripEscapes(value) {
  // F4 trailing space/tab strip stays on stripEscapes only; stripInvisibleAndEsc keeps \t (SSE contract).
  return stripInvisibleAndEsc(value).replace(/[ \t]+$/gm, '');
}

export function headerSafe(value, maxBytes = 240) {
  // BND-02: Node setHeader throws on code points > 0xFF (-> 500); keep header values printable ASCII.
  const cleaned = stripControls(value).replace(/[^\x20-\x7E]/gu, '?');
  const buf = Buffer.from(cleaned, 'utf8');
  if (buf.length <= maxBytes) return cleaned;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD$/, '');
}

export function jsonResponse(response, status, body, headers = {}) {
  if (!response || response.writableEnded || response.destroyed) return;
  const data = Buffer.from(JSON.stringify(body));
  try {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': data.length,
      ...headers,
    });
    response.end(data);
  } catch {
    try { response.destroy(); } catch {}
  }
}
