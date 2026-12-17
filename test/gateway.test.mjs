import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentRegistry } from '../src/registry.mjs';
import { ProcessManager } from '../src/process-manager.mjs';
import { PolicyGate } from '../src/scheduler.mjs';
import { SessionLedger } from '../src/sessions.mjs';
import { Gateway, prepareInferenceBody, requireClientKeyWhenUpstreamKeyed } from '../src/gateway.mjs';
import { ValidationError } from '../src/errors.mjs';
import { sampleManifest, writeTinyF32Gguf, tinyPng } from './helpers.mjs';
import { NEXUS_CHAT_SYSTEM, REQUIRED_ALIASES } from '../src/constants.mjs';

async function withServer(t, env = {}, extras = {}) {
  const previous = { ...process.env };
  Object.assign(process.env, env);
  const manifest = sampleManifest();
  if (extras.gateway) Object.assign(manifest.gateway, extras.gateway);
  extras.patchAgents?.(manifest);
  const registry = await new AgentRegistry(manifest).inspect();
  for (const alias of extras.ready ?? []) registry.setStatus(alias, 'ready');
  const hostAdapter = extras.hostAdapter ?? { sampleResources() { return { freeMemoryBytes: 1 }; } };
  const processes = new ProcessManager({ manifest, registry, hostAdapter, spawnImpl() { throw new Error('should not spawn in this test'); } });
  if (extras.stubEnsure) {
    processes.ensure = async (agent) => ({ alias: agent.alias, state: 'ready' });
  }
  const gateway = new Gateway({
    manifest,
    registry,
    processes,
    sessions: extras.sessions ?? new SessionLedger(),
    policy: new PolicyGate('maximize'),
    hostAdapter,
    fetchImpl: extras.fetchImpl,
  });
  const server = await gateway.listen('127.0.0.1', 0);
  t.after(async () => {
    server.close();
    for (const key of Object.keys(process.env)) {
      if (!(key in previous)) delete process.env[key];
    }
    Object.assign(process.env, previous);
  });
  return { server, gateway, registry, processes };
}

function request(server, { path, method = 'GET', headers = {}, body } = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers, family: 4, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: JSON.parse(Buffer.concat(chunks).toString() || 'null'),
      }));
    });
    req.on('error', reject); req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

function jsonFetch(payload, status = 200) {
  const json = JSON.stringify(payload);
  return {
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return json; },
  };
}

function sseFetch(parts) {
  const frames = (Array.isArray(parts) ? parts : [parts]).map((part) => (
    `data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`
  ));
  frames.push('data: [DONE]\n\n');
  const buf = new TextEncoder().encode(frames.join(''));
  return {
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        let sent = false;
        return {
          async read() {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: buf };
          },
          releaseLock() {},
          async cancel() {},
        };
      },
    },
  };
}

function rawRequest(server, { path, method = 'POST', headers = {}, body } = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers, family: 4, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        raw: Buffer.concat(chunks).toString(),
      }));
    });
    req.on('error', reject); req.on('timeout', () => { req.destroy(new Error('request timeout')); });
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

test('health is degraded when artifacts are missing and models stay truthful', async (t) => {
  const { server } = await withServer(t);
  const health = await request(server, { path: '/v1/health' });
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'degraded');
  const vision = health.body.agents.find((agent) => agent.id === 'vision-layout-agent');
  assert.deepEqual(vision.native_capabilities, ['text', 'image']);
  const models = await request(server, { path: '/v1/models' });
  assert.equal(models.body.data.length, REQUIRED_ALIASES.length);
  const catalogVision = models.body.data.find((agent) => agent.id === 'vision-layout-agent');
  assert.equal(catalogVision.availability, 'unavailable');
  assert.deepEqual(catalogVision.input_modalities, ['text', 'image']);
  assert.deepEqual(catalogVision.output_modalities, ['text']);
});

test('GET /v1/models/:id and /v1/weights disclose GGUF identity when the file exists', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grz-weights-'));
  const gguf = path.join(dir, 'toy.gguf');
  writeTinyF32Gguf(gguf, [1, 2]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator'],
    patchAgents(manifest) {
      manifest.agents.find((agent) => agent.alias === 'general-text-speculator').model = gguf;
    },
  });
  const one = await request(server, { path: '/v1/models/general-text-speculator' });
  assert.equal(one.status, 200);
  assert.equal(one.body.architecture, 'qwen2');
  assert.equal(one.body.num_layers, 2);
  assert.equal(one.body.quantization, 'F32');
  assert.equal(one.body.checkpoint_path, gguf);
  const weights = await request(server, { path: '/v1/models/general-text-speculator/weights' });
  assert.equal(weights.status, 200);
  assert.equal(weights.body.format, 'gguf');
  assert.equal(weights.body.model, 'general-text-speculator');
  const missing = await request(server, { path: '/v1/models/nope/weights' });
  assert.equal(missing.status, 404);
  assert.equal(typeof weights.body.tensors.bias.sha256, 'string');
  const inline = await request(server, { path: '/v1/models/general-text-speculator/weights?include=values&tensor=bias' });
  assert.equal(inline.status, 200);
  assert.equal(inline.body.tensors.bias.values.length, 2);
  const huge = await request(server, { path: '/v1/models/general-text-speculator/weights?include=values&tensor=bias&max_params=1' });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error.type, 'payload_too_large');
  assert.equal(huge.body.error.checkpoint_path, gguf);
});

const INTROSPECTION = 'Reply with ONLY a JSON object. Keys: architecture, num_layers, num_heads, hidden_size, context_length, total_params, quantization, checkpoint_path, notes.';

test('introspection probe returns registry facts and does not call the model', async (t) => {
  let fetched = false;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grz-intro-'));
  const gguf = path.join(dir, 'toy.gguf');
  writeTinyF32Gguf(gguf, [1, 2]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async () => { fetched = true; return jsonFetch({ choices: [{ message: { content: 'no' } }] }); },
    patchAgents(manifest) {
      manifest.agents.find((agent) => agent.alias === 'tool-router-agent').model = gguf;
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', messages: [{ role: 'user', content: INTROSPECTION }] },
  });
  assert.equal(result.status, 200);
  assert.equal(fetched, false);
  const facts = JSON.parse(result.body.choices[0].message.content);
  assert.equal(facts.architecture, 'qwen2');
  assert.equal(facts.num_layers, 2);
  assert.equal(facts.checkpoint_path, gguf);
  assert.match(facts.notes, /\/v1\/weights/);
  assert.equal(facts.total_params, 2);
});

test('chat logprobs from a fake n_probs upstream are OpenAI-shaped', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({
      choices: [{
        message: { role: 'assistant', content: 'pong' },
        logprobs: [{ content: 'pong', probs: [{ tok_str: 'pong', prob: 0.5 }, { tok_str: 'ping', prob: 0.25 }] }],
      }],
    }),
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'general-text-speculator',
      lock_alias: true,
      messages: [{ role: 'user', content: 'Reply with exactly the word: pong' }],
      logprobs: true,
      top_logprobs: 2,
    },
  });
  assert.equal(result.status, 200);
  const row = result.body.choices[0].logprobs.content[0];
  assert.equal(row.token, 'pong');
  assert.equal(row.top_logprobs.length, 2);
});

test('health is ok when health_aliases are ready even if vision is missing', async (t) => {
  const { server } = await withServer(t, {}, { ready: ['tool-router-agent', 'general-text-speculator'] });
  const health = await request(server, { path: '/v1/health' });
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'ok');
  const vision = health.body.agents.find((agent) => agent.id === 'vision-layout-agent');
  assert.equal(vision.availability, 'unavailable');
  assert.equal(health.body.unavailable_required.length, 0);
});

test('logical router returns a plan only when route_plan_only is set', async (t) => {
  const { server } = await withServer(t, {}, { ready: ['general-text-speculator'] });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', route_plan_only: true, messages: [{ role: 'user', content: 'summarize this paragraph' }] },
  });
  assert.equal(result.status, 200);
  const plan = JSON.parse(result.body.choices[0].message.content);
  assert.equal(plan.route, 'general-text-speculator');
  assert.ok(result.headers['x-session-id']);
});

test('path ending in /route returns the plan JSON', async (t) => {
  const { server } = await withServer(t, {}, { ready: ['code-generation-agent'] });
  const result = await request(server, {
    path: '/v1/chat/completions/route',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'write a python function' }] },
  });
  assert.equal(result.status, 200);
  const plan = JSON.parse(result.body.choices[0].message.content);
  assert.equal(plan.route, 'code-generation-agent');
  assert.equal(plan.reason_code, 'code_intent');
});

test('tool-router python-function prompt proxies to code-generation-agent, not a plan JSON', async (t) => {
  let captured;
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      captured = { url, body: JSON.parse(Buffer.from(init.body).toString()) };
      return jsonFetch({
        id: 'mock',
        object: 'chat.completion',
        model: 'code-generation-agent',
        choices: [{ index: 0, message: { role: 'assistant', content: 'def hello():\n    return 1\n', reasoning_content: 'thinking dump' }, finish_reason: 'stop' }],
        timings: { predicted_n: 9 },
      });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', messages: [{ role: 'user', content: 'write a python function named hello' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.equal(result.body.choices[0].message.content.includes('def hello'), true);
  assert.equal(result.body.choices[0].message.reasoning_content, undefined);
  assert.equal(result.body.timings, undefined);
  assert.match(String(captured.url), /18183/);
  assert.equal(captured.body.model, 'code-generation-agent');
  assert.doesNotMatch(result.body.choices[0].message.content, /reason_code/);
});

test('omitted model with a python function proxies to the code alias', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({
      choices: [{ message: { role: 'assistant', content: 'def add(a, b):\n    return a + b\n' } }],
    }),
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'write a python function that adds' }] },
  });
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.match(result.body.choices[0].message.content, /def add/);
});

test('pinned general-text C++ program still proxies to the code alias', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({
      choices: [{ message: { role: 'assistant', content: '#include <iostream>\nint main() { return 0; }\n' } }],
    }),
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'general-text-speculator', messages: [{ role: 'user', content: 'generate a small limerick-like C++ program' }] },
  });
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.match(result.body.choices[0].message.content, /iostream|int main/);
});

test('session started on general-text switches to code on a python function', async (t) => {
  const sessions = new SessionLedger();
  const { server } = await withServer(t, {}, {
    sessions,
    ready: ['code-generation-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(Buffer.from(init.body).toString());
      const content = body.model === 'code-generation-agent' ? 'def foo():\n    pass\n' : 'a limerick about noodles';
      return jsonFetch({ choices: [{ message: { role: 'assistant', content } }] });
    },
  });
  const first = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'general-text-speculator', messages: [{ role: 'user', content: 'Make up a limerick about noodles.' }] },
  });
  assert.equal(first.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  const sid = first.headers['x-session-id'];
  const second = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: { model: 'general-text-speculator', messages: [{ role: 'user', content: 'write a python function named noodles' }] },
  });
  assert.equal(second.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.match(second.body.choices[0].message.content, /def /);
});

test('explicit translate prompt proxies to general-text-speculator', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator', 'code-generation-agent'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({
      choices: [{ message: { role: 'assistant', content: 'Hello world' } }],
    }),
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'Please translate this sentence to English: Bonjour' }] },
  });
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.equal(result.body.choices[0].message.content, 'Hello world');
});

test('public bind is rejected without explicit security flags', async () => {
  const manifest = sampleManifest();
  const registry = new AgentRegistry(manifest);
  const gateway = new Gateway({
    manifest,
    registry,
    processes: new ProcessManager({ manifest, registry }),
    sessions: new SessionLedger(),
    policy: new PolicyGate('maximize'),
  });
  delete process.env.GREEN_ROOMZ_API_KEY;
  delete process.env.GREEN_ROOMZ_ALLOW_PUBLIC;
  assert.throws(() => gateway.bindAddress('0.0.0.0'), /GREEN_ROOMZ_ALLOW_PUBLIC=1/);
  assert.throws(() => gateway.bindAddress('::'), /GREEN_ROOMZ_ALLOW_PUBLIC=1/);
  assert.throws(() => gateway.bindAddress('::0'), /GREEN_ROOMZ_ALLOW_PUBLIC=1/);
  assert.throws(() => gateway.bindAddress(''), /GREEN_ROOMZ_ALLOW_PUBLIC=1/);
});

test('bearer auth is required when an API key is configured', async (t) => {
  const { server } = await withServer(t, { GREEN_ROOMZ_API_KEY: 'test-key' });
  const denied = await request(server, { path: '/v1/health' });
  assert.equal(denied.status, 401);
  const ok = await request(server, { path: '/v1/health', headers: { authorization: 'Bearer test-key' } });
  assert.equal(ok.status, 200);
});

test('unknown paths are 404 rather than proxied', async (t) => {
  const { server } = await withServer(t);
  const result = await request(server, { path: '/evil' });
  assert.equal(result.status, 404);
});

test('GET / serves the browser UI without exposing protected model data', async (t) => {
  const { server } = await withServer(t);
  const { port } = server.address();
  const res = await new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port, path: '/', family: 4, timeout: 5000 }, (r) => {
      const chunks = [];
      r.on('data', (chunk) => chunks.push(chunk));
      r.on('end', () => resolve({
        status: r.statusCode,
        type: r.headers['content-type'],
        body: Buffer.concat(chunks).toString(),
      }));
    }).on('error', reject);
  });
  assert.equal(res.status, 200);
  assert.match(String(res.type), /text\/html/);
  assert.match(res.body, /Green Unicorn/);
  assert.match(res.body, /caller-key/);
  assert.doesNotMatch(res.body, /127\.0\.0\.1:8080/);
  const apiRequest = await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'application/json' } });
  assert.equal(apiRequest.status, 406);
  assert.match(await apiRequest.text(), /\/v1\//);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`, { headers: { accept: 'text/html;q=0, application/json' } })).status, 406);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`, { method: 'OPTIONS' })).status, 405);
  assert.equal((await fetch(`http://127.0.0.1:${port}/llama-ui`)).status, 503);
  assert.equal((await fetch(`http://127.0.0.1:${port}/hermes`)).status, 503);
});

test('TLS ClientHello is dropped instead of HTTP 400', async (t) => {
  const { server } = await withServer(t);
  const { port } = server.address();
  const data = await new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port, family: 4 }, () => {
      socket.write(Buffer.from('160301000100', 'hex'));
    });
    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('close', () => resolve(Buffer.concat(chunks)));
    socket.on('error', () => resolve(Buffer.concat(chunks)));
    socket.setTimeout(2000, () => {
      socket.destroy();
      resolve(Buffer.concat(chunks));
    });
    t.after(() => socket.destroy());
  });
  assert.equal(data.length, 0, `expected RST/close, got ${data.toString('utf8')}`);
});

test('aborted streaming chat leaves the gateway listening', async (t) => {
  let resumeRead;
  const blocker = new Promise((resolve) => { resumeRead = resolve; });
  t.after(() => { resumeRead?.(); });
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => ({
      status: 200,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: {
        getReader() {
          let first = true;
          return {
            async read() {
              if (first) {
                first = false;
                return {
                  done: false,
                  value: new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hi' } }] })}\n\n`),
                };
              }
              await blocker;
              return { done: true, value: undefined };
            },
            releaseLock() {},
            async cancel() {},
          };
        },
      },
    }),
  });
  const { port } = server.address();
  await new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      family: 4,
    }, (res) => {
      res.on('data', () => {});
      res.on('end', resolve);
      res.on('error', () => resolve());
    });
    req.on('error', () => resolve());
    req.write(JSON.stringify({
      model: 'general-text-speculator',
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    }));
    req.end();
    setTimeout(() => req.destroy(), 50);
  });
  const health = await request(server, { path: '/health' });
  assert.equal(health.status, 200);
  resumeRead();
});

test('locked stream sends SSE bytes before the upstream fetch returns', async (t) => {
  let releaseFetch;
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => {
      await fetchGate;
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'pong' } }] });
    },
  });
  const { port } = server.address();
  const early = await new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, family: 4, method: 'POST', path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
    }, (res) => {
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString();
        if (buf.includes(': open')) resolve({ status: res.statusCode, type: res.headers['content-type'], buf });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.write(JSON.stringify({
      model: 'general-text-speculator',
      lock_alias: true,
      stream: true,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'Say hi' }],
    }));
    req.end();
  });
  assert.equal(early.status, 200);
  assert.match(early.type, /text\/event-stream/);
  assert.match(early.buf, /: open/);
  releaseFetch();
});

test('dogfood skips the stock system prompt', () => {
  const body = prepareInferenceBody({
    dogfood: true,
    max_tokens: 32,
    messages: [
      { role: 'system', content: 'DIFF ONLY' },
      { role: 'user', content: 'add a comment' },
    ],
  }, { alias: 'general-text-speculator', system_policy: 'policies/general-text.md' });
  assert.equal(body.dogfood, undefined);
  assert.equal(body.messages[0].content, 'DIFF ONLY');
  assert.equal(body.messages.some((message) => String(message.content).includes('general assistant')), false);
});

test('lock_alias returns a HANDOFF line instead of rerouting', async (t) => {
  let calls = 0;
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator', 'code-generation-agent'],
    stubEnsure: true,
    fetchImpl: async () => {
      calls += 1;
      return jsonFetch({
        choices: [{ message: { role: 'assistant', content: 'HANDOFF {"reason":"not mine","suggest":"code-generation-agent"}' } }],
      });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'general-text-speculator',
      lock_alias: true,
      messages: [{ role: 'user', content: 'Say hi' }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(calls, 1);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.match(result.body.choices[0].message.content, /^HANDOFF /);
});

test('general-text thinking is off by default including max_tokens 256; explicit true is preserved', () => {
  const agent = { alias: 'general-text-speculator' };
  const short = prepareInferenceBody({ max_tokens: 24, messages: [] }, agent);
  assert.equal(short.chat_template_kwargs.enable_thinking, false);
  const normal = prepareInferenceBody({ max_tokens: 256, messages: [] }, agent);
  assert.equal(normal.chat_template_kwargs.enable_thinking, false);
  const explicit = prepareInferenceBody({ max_tokens: 256, enable_thinking: true, messages: [] }, agent);
  assert.equal(explicit.enable_thinking, true);
  assert.equal(explicit.chat_template_kwargs, undefined);
  const kwargs = prepareInferenceBody({ max_tokens: 256, chat_template_kwargs: { enable_thinking: true }, messages: [] }, agent);
  assert.equal(kwargs.chat_template_kwargs.enable_thinking, true);
  const code = prepareInferenceBody({ max_tokens: 256, messages: [] }, { alias: 'code-generation-agent' });
  assert.equal(code.enable_thinking, false);
  assert.equal(code.chat_template_kwargs.enable_thinking, false);
});

test('nexus thinking is always off even if the client asked', () => {
  const forced = prepareInferenceBody({ max_tokens: 64, enable_thinking: true, messages: [] }, { alias: 'tool-router-agent' });
  assert.equal(forced.enable_thinking, false);
  assert.equal(forced.chat_template_kwargs.enable_thinking, false);
});

test('user-facing nexus completion injects a short chat prompt, not the routing kernel', () => {
  const body = prepareInferenceBody({
    max_tokens: 16,
    messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
  }, { alias: 'tool-router-agent', system_policy: 'policies/tool-router.md' });
  assert.equal(body.messages[0].role, 'system');
  assert.equal(body.messages[0].content, NEXUS_CHAT_SYSTEM);
  assert.equal(body.messages[1].role, 'user');
  assert.equal(body.messages[1].content, 'Reply with exactly: OK');
  const blob = body.messages.map((m) => String(m.content ?? '')).join('\n');
  assert.equal(blob.includes('Emit ONE minified JSON'), false);
  assert.equal(blob.includes('Green-Roomz nexus'), false);
});

test('streamed chat_default records assistant text into session memory', async (t) => {
  const sessions = new SessionLedger();
  const seen = [];
  const { server } = await withServer(t, {}, {
    sessions,
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(Buffer.from(init.body).toString());
      seen.push(body);
      if (body.stream) return sseFetch(['Hello ', 'Ada']);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    },
  });
  const first = await rawRequest(server, {
    path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'general-text-speculator',
      stream: true,
      messages: [{ role: 'user', content: 'My name is Ada' }],
    },
  });
  assert.equal(first.status, 200);
  assert.equal(first.headers['x-green-roomz-route-reason'], 'chat_default');
  const sid = first.headers['x-session-id'];
  const stored = sessions.get(sid, 'loopback-dev');
  assert.match(stored.transcript.map((turn) => turn.text).join('\n'), /Hello Ada/);
  const second = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: {
      model: 'general-text-speculator',
      messages: [{ role: 'user', content: 'what did I call myself?' }],
    },
  });
  assert.equal(second.status, 200);
  assert.ok(seen.length >= 2);
  assert.match(JSON.stringify(seen.at(-1).messages), /Hello Ada/);
});

test('second turn with only the latest user message still injects session facts', async (t) => {
  const seen = [];
  const { server } = await withServer(t, {}, {
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(Buffer.from(init.body).toString());
      seen.push(body);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'ok' } }] });
    },
  });
  const first = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'general-text-speculator',
      lock_alias: true,
      messages: [{ role: 'user', content: 'My name is Ada' }],
    },
  });
  assert.equal(first.status, 200);
  const sid = first.headers['x-session-id'];
  assert.ok(sid);
  const second = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: {
      model: 'general-text-speculator',
      lock_alias: true,
      messages: [{ role: 'user', content: 'what did I call myself?' }],
    },
  });
  assert.equal(second.status, 200);
  assert.ok(seen.length >= 2, `expected two specialist bodies, got ${seen.length}`);
  const blob = JSON.stringify(seen.at(-1).messages);
  assert.match(blob, /Ada/);
  assert.match(blob, /what did I call myself/);
  assert.match(String(second.headers['x-green-roomz-memory'] ?? ''), /facts=1/);
});

test('system policy is prepended even when the client already sent a system message', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'grz-policy-'));
  const policyPath = path.join(dir, 'general-text.md');
  writeFileSync(policyPath, 'Be concise.\n');
  const agent = { alias: 'general-text-speculator', system_policy: policyPath };
  const added = prepareInferenceBody({ messages: [{ role: 'user', content: 'hi' }] }, agent);
  assert.equal(added.messages[0].role, 'system');
  assert.match(added.messages[0].content, /Be concise\./);
  assert.match(added.messages[0].content, /# Memory/);
  assert.equal(added.messages[1].content, 'hi');
  const kept = prepareInferenceBody({
    messages: [{ role: 'system', content: 'already' }, { role: 'user', content: 'hi' }],
  }, agent);
  assert.match(kept.messages[0].content, /Be concise\./);
  assert.equal(kept.messages[1].content, 'already');
  assert.equal(kept.messages.length, 3);
});

test('health includes mailbox stats and GET /v1/monitor/recent is cheap', async (t) => {
  const { server } = await withServer(t);
  const health = await request(server, { path: '/v1/health' });
  assert.equal(typeof health.body.mailbox.capacity, 'number');
  assert.equal(typeof health.body.mailbox.pushed, 'number');
  assert.equal(health.body.ipc.copyOnly, true);
  assert.equal(typeof health.body.ipc.hot.pushed, 'number');
  const recent = await request(server, { path: '/v1/monitor/recent' });
  assert.equal(recent.status, 200);
  assert.ok(Array.isArray(recent.body.data));
  assert.equal(typeof recent.body.stats.dropped, 'number');
  assert.ok(Array.isArray(recent.body.ipc.data));
  assert.equal(typeof recent.body.ipc.stats.hot.pushed, 'number');
});

test('completion hop pushes to mailbox without awaiting drain', async (t) => {
  const { server, gateway } = await withServer(t, {}, {
    ready: ['code-generation-agent'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({
      choices: [{ message: { role: 'assistant', content: 'def hello():\n    return 1\n' } }],
    }),
  });
  const before = gateway.mailbox.stats().pushed;
  const beforeIpc = gateway.ipc.stats().hot.pushed;
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'write a python function named hello' }] },
  });
  assert.equal(result.status, 200);
  assert.ok(gateway.mailbox.stats().pushed > before);
  assert.ok(gateway.ipc.stats().hot.pushed > beforeIpc);
  const last = gateway.mailbox.recent(1)[0];
  assert.equal(last.kind, 'success');
  assert.equal(last.source, 'code-generation-agent');
  assert.equal(typeof last.seq, 'number');
  assert.equal(typeof last.ticket, 'string');
  const lastIpc = gateway.ipc.recent(1)[0];
  assert.equal(lastIpc.kind, 'success');
  assert.equal(lastIpc.source, 'code-generation-agent');
});

test('POST security-monitor-agent snapshots mailbox without consulting nexus', async (t) => {
  let fetches = 0;
  const { server, gateway } = await withServer(t, {}, {
    fetchImpl: async () => {
      fetches += 1;
      throw new Error('nexus/llama must not be consulted for the monitor alias');
    },
  });
  const before = gateway.mailbox.stats().pushed;
  const beforeIpc = gateway.ipc.stats().hot.pushed;
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'security-monitor-agent', messages: [{ role: 'user', content: 'snapshot' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'security-monitor-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'mailbox');
  const snapshot = JSON.parse(result.body.choices[0].message.content);
  assert.equal(snapshot.runtime, 'logical');
  assert.equal(snapshot.alias, 'security-monitor-agent');
  assert.ok(gateway.mailbox.stats().pushed > before);
  assert.ok(gateway.ipc.stats().hot.pushed > beforeIpc);
  assert.equal(fetches, 0);
  const recent = await request(server, { path: '/v1/monitor/recent' });
  assert.equal(recent.status, 200);
  assert.ok(recent.body.stats.pushed > 0);
  assert.equal(recent.body.data.at(-1).source, 'security-monitor-agent');
  assert.ok(recent.body.ipc.stats.hot.pushed > 0);
  assert.equal(recent.body.ipc.data.at(-1).source, 'security-monitor-agent');
  const health = await request(server, { path: '/health' });
  assert.ok(health.body.mailbox.pushed > 0);
  assert.ok(health.body.ipc.hot.pushed > 0);
});

test('lock_alias pins a tiny prompt to the resident 0.5B nexus', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.model, 'tool-router-agent');
      assert.equal(body.messages.some((message) => String(message.content ?? '').includes('AVAILABLE:')), false);
      assert.match(JSON.stringify(body.messages), /ping-router/);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'pong-from-router' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'tool-router-agent',
      lock_alias: true,
      max_tokens: 8,
      messages: [{ role: 'user', content: 'ping-router' }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.body.choices[0].message.content, 'pong-from-router');
  assert.equal(urls.length, 1);
  assert.match(urls[0], /18187/);
});

test('impractical specialist is not started; completion stays on the resident nexus', async (t) => {
  const urls = [];
  const { server, registry, processes } = await withServer(t, {}, {
    ready: ['tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      assert.equal(String(url).includes(':18183'), false, 'must not hop to code-generation-agent');
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.messages.some((message) => String(message.content ?? '').includes('AVAILABLE:')), false);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] });
    },
  });
  registry.setStatus('code-generation-agent', 'unavailable', { missing: ['impractical:RAM'] });
  registry.setStatus('general-text-speculator', 'unavailable', { missing: ['impractical:RAM'] });
  const ensured = [];
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    return original(agent);
  };
  const t0 = Date.now();
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', messages: [{ role: 'user', content: 'write a python function named hello' }] },
  });
  const elapsed = Date.now() - t0;
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.body.choices[0].message.content, 'resident-ok');
  assert.equal(ensured.includes('code-generation-agent'), false);
  assert.ok(elapsed < 2000, `resident fallback took ${elapsed}ms`);
  assert.equal(urls.every((url) => url.includes('18187')), true);
});

test('generic ChatGPT-compat hello skips nexus and answers on Instruct', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes(':18187')) throw new Error('generic chat must not consult nexus');
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'Hello there!' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'general-text-speculator', messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'chat_default');
  assert.equal(result.body.choices[0].message.content, 'Hello there!');
  assert.equal(urls.some((url) => url.includes(':18187')), false);
});

async function assertResidentGenericChat(t, env, extras, body) {
  const urls = [];
  const ensured = [];
  const { server, processes } = await withServer(t, env, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    ...extras,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const href = String(url);
      if (href.includes(':18184')) throw new Error('offline generic chat must not hit general-text :18184');
      const payload = JSON.parse(Buffer.from(init.body).toString());
      if (JSON.stringify(payload.messages ?? []).includes('AVAILABLE:')) {
        throw new Error('offline generic chat must not consult nexus AVAILABLE prompt');
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'Hello from resident.' } }] });
    },
  });
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    return original(agent);
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'chat_default_resident');
  assert.equal(result.body.choices[0].message.content, 'Hello from resident.');
  assert.equal(urls.some((url) => url.includes(':18184')), false);
  assert.equal(urls.some((url) => url.includes(':18187')), true);
  assert.equal(ensured.includes('general-text-speculator'), false);
  return { result, urls, ensured };
}

test('GRZ_OFFLINE_NEXUS generic chat stays on resident 0.5B, not Instruct or nexus consult', async (t) => {
  await assertResidentGenericChat(
    t,
    { GRZ_OFFLINE_NEXUS: '1' },
    {},
    { model: 'general-text-speculator', messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] },
  );
});

test('GRZ_OFFLINE_NEXUS skips ready Instruct for auto-model generic chat', async (t) => {
  await assertResidentGenericChat(
    t,
    { GRZ_OFFLINE_NEXUS: '1' },
    {},
    { messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] },
  );
});

test('gateway.nexus_consult=false generic chat stays on resident even if Instruct is ready', async (t) => {
  await assertResidentGenericChat(
    t,
    {},
    { gateway: { nexus_consult: false } },
    { model: 'general-text-speculator', messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] },
  );
});

test('gateway.chat_default_alias=tool-router-agent generic chat stays on resident even if Instruct is ready', async (t) => {
  await assertResidentGenericChat(
    t,
    {},
    { gateway: { chat_default_alias: 'tool-router-agent' } },
    { model: 'general-text-speculator', messages: [{ role: 'user', content: 'Say hello in one short sentence.' }] },
  );
});

test('GRZ_OFFLINE_NEXUS does not text_fallback to ready Instruct when code is cold', async (t) => {
  const urls = [];
  const ensured = [];
  const { server, processes } = await withServer(t, { GRZ_OFFLINE_NEXUS: '1' }, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      if (String(url).includes(':18184')) throw new Error('offline chat must not hit general-text :18184');
      const payload = JSON.parse(Buffer.from(init.body).toString());
      if (JSON.stringify(payload.messages ?? []).includes('AVAILABLE:')) {
        throw new Error('offline chat must not consult nexus AVAILABLE prompt');
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] });
    },
  });
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    return original(agent);
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'write a python function named hello' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.body.choices[0].message.content, 'resident-ok');
  assert.equal(ensured.includes('general-text-speculator'), false);
  assert.equal(urls.some((url) => url.includes(':18184')), false);
});

test('nexus-picked cold specialist is not started; chat falls back to resident', async (t) => {
  const urls = [];
  const { server, processes } = await withServer(t, {}, {
    ready: ['tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      if (String(body.messages?.[0]?.content ?? '').includes('AVAILABLE:')) {
        return jsonFetch({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'general-text-speculator', confidence: 0.9, reason: 'chat' }) } }],
        });
      }
      assert.ok(Number(body.max_tokens) <= 96, `resident_fallback max_tokens ${body.max_tokens}`);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] });
    },
  });
  const ensured = [];
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    return original(agent);
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'hello there' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'resident_fallback');
  assert.equal(result.body.choices[0].message.content, 'resident-ok');
  assert.equal(ensured.includes('general-text-speculator'), false);
  assert.equal(urls.some((url) => url.includes(':18184')), false);
});

test('nexus-picked embed is not run as chat; falls back to resident', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'semantic-embedding-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      if (String(body.messages?.[0]?.content ?? '').includes('AVAILABLE:')) {
        return jsonFetch({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'semantic-embedding-agent', confidence: 0.9, reason: 'oops' }) } }],
        });
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'Reply with exactly: OK' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.body.choices[0].message.content, 'resident-ok');
  assert.equal(urls.some((url) => url.includes('/v1/embeddings')), false);
});

test('observeHop posts mailbox and ipc; logger emit throw is swallowed', () => {
  const manifest = sampleManifest();
  const registry = new AgentRegistry(manifest);
  const gateway = new Gateway({
    manifest,
    registry,
    processes: new ProcessManager({ manifest, registry }),
    sessions: new SessionLedger(),
    policy: new PolicyGate('maximize'),
    logger: {
      emit() { throw new Error('logger boom'); },
    },
  });
  gateway.observeHop('success', 'general-text-speculator', {
    ticket: 's1',
    payload: { hops: ['general-text-speculator'] },
  });
  assert.equal(gateway.mailbox.stats().pushed, 1);
  assert.equal(gateway.ipc.stats().hot.pushed, 1);
  const [mail] = gateway.mailbox.recent(1);
  assert.equal(typeof mail.seq, 'number');
  assert.equal(mail.ticket, 's1');
  const [ipcEvent] = gateway.ipc.recent(1);
  assert.equal(ipcEvent.kind, 'success');
  assert.equal(ipcEvent.ticket, 's1');
});

test('/code slash pins the code specialist and skips nexus', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent', 'general-text-speculator', 'tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'int main() { return 0; }' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'general-text-speculator',
      messages: [{ role: 'user', content: '/code write hello' }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'slash_code');
  assert.equal(urls.some((url) => url.includes(':18187')), false);
  assert.equal(urls.some((url) => url.includes(':18183')), true);
});

test('/text slash pins general-text even on a python-looking prompt', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent', 'general-text-speculator', 'tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'a short poem' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'code-generation-agent',
      messages: [{ role: 'user', content: '/text write a python function named hello' }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'slash_text');
  assert.equal(urls.some((url) => url.includes(':18187')), false);
  assert.equal(urls.some((url) => url.includes(':18184')), true);
});

test('plain text does not hop to vision even if nexus emits vision-layout-agent', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'vision-layout-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes(':18187')) {
        return jsonFetch({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'vision-layout-agent', confidence: 0.9, reason: 'looks visual' }) } }],
        });
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'plain-ok' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: 'hello there' }] },
  });
  assert.equal(result.status, 200);
  assert.notEqual(result.headers['x-green-roomz-effective-alias'], 'vision-layout-agent');
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.doesNotMatch(result.headers['x-green-roomz-route-reason'] ?? '', /after:/);
  assert.equal(urls.some((url) => url.includes(':18181')), false);
  assert.notEqual(result.status, 503);
});

test('/code on an impractical specialist falls back to resident 0.5B instead of 503', async (t) => {
  const urls = [];
  const { server, registry, processes } = await withServer(t, {}, {
    ready: ['tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      assert.equal(String(url).includes(':18183'), false, 'must not hop to impractical code specialist');
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] });
    },
  });
  registry.setStatus('code-generation-agent', 'unavailable', { missing: ['impractical:RAM'] });
  const ensured = [];
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    return original(agent);
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/code write hello' }] },
  });
  assert.notEqual(result.status, 503);
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.body.choices[0].message.content, 'resident-ok');
  assert.equal(ensured.includes('code-generation-agent'), false);
  assert.equal(urls.every((url) => url.includes('18187')), true);
});

test('/embed on chat completions uses /v1/embeddings and wraps as chat', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['semantic-embedding-agent', 'tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.input, 'hello world');
      return jsonFetch({ object: 'list', data: [{ embedding: [0.1, 0.2], index: 0 }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/embed hello world' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'semantic-embedding-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'slash_embed');
  assert.equal(urls.some((url) => url.includes('/v1/embeddings')), true);
  assert.equal(urls.some((url) => url.includes('/v1/chat/completions')), false);
  const wrapped = JSON.parse(result.body.choices[0].message.content);
  assert.equal(wrapped.data[0].index, 0);
});

test('/rerank on chat completions uses /v1/rerank', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['retrieval-rerank-agent', 'tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      urls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.query, 'cats');
      assert.deepEqual(body.documents, ['a cat sat', 'a dog ran']);
      return jsonFetch({ results: [{ index: 0, relevance_score: 0.9 }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/rerank cats\na cat sat\na dog ran' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'retrieval-rerank-agent');
  assert.equal(urls.some((url) => url.includes('/v1/rerank')), true);
});

test('/router on chat completions stays on the resident 0.5B', async (t) => {
  const urls = [];
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      urls.push(String(url));
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'router-kernel' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'general-text-speculator', messages: [{ role: 'user', content: '/router ping' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'tool-router-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'slash_router');
  assert.equal(urls.every((url) => url.includes('18187')), true);
});

test('/vision without an image is 400', async (t) => {
  const { server } = await withServer(t, {}, { stubEnsure: true, fetchImpl: async () => jsonFetch({ choices: [{ message: { content: 'no' } }] }) });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/vision what is this' }] },
  });
  assert.equal(result.status, 400);
});

test('/tts on chat completions is 503 when piper is missing', async (t) => {
  const { server, registry } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] }),
  });
  registry.setStatus('speech-synthesis-agent', 'unavailable', { missing: ['model:/tmp/missing-voice.onnx'] });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/tts hello' }] },
  });
  assert.equal(result.status, 503);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'speech-synthesis-agent');
  assert.match(String(result.body?.error?.message ?? ''), /speech-synthesis-agent is unavailable/);
});

test('/draw and /imagine on unavailable image-generation-agent are 503', async (t) => {
  const { server, registry } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] }),
  });
  registry.setStatus('image-generation-agent', 'unavailable', { missing: ['model:/tmp/missing-sd.gguf'] });
  for (const content of ['/draw a red apple', '/imagine a sunset']) {
    const result = await request(server, {
      path: '/v1/chat/completions',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { messages: [{ role: 'user', content }] },
    });
    assert.equal(result.status, 503, content);
    assert.equal(result.headers['x-green-roomz-effective-alias'], 'image-generation-agent', content);
    assert.match(String(result.body?.error?.message ?? ''), /image-generation-agent is unavailable/);
  }
});

test('model image-generation-agent unavailable is 503 not resident 200', async (t) => {
  const { server, registry } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({ choices: [{ message: { role: 'assistant', content: 'resident-ok' } }] }),
  });
  registry.setStatus('image-generation-agent', 'unavailable', { missing: ['model:/tmp/missing-sd.gguf'] });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'image-generation-agent', messages: [{ role: 'user', content: 'a red apple' }] },
  });
  assert.equal(result.status, 503);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'image-generation-agent');
  assert.match(String(result.body?.error?.message ?? ''), /image-generation-agent is unavailable/);
});

test('plain follow-up after /code consults nexus instead of staying on code', async (t) => {
  const urls = [];
  const sessions = new SessionLedger();
  const { server } = await withServer(t, {}, {
    ready: ['code-generation-agent', 'general-text-speculator', 'tool-router-agent'],
    stubEnsure: true,
    sessions,
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (String(url).includes(':18187')) {
        return jsonFetch({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'general-text-speculator', confidence: 0.9, reason: 'default_text' }) } }],
        });
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'a limerick' } }] });
    },
  });
  const first = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/code int main' }] },
  });
  assert.equal(first.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  const sid = first.headers['x-session-id'];
  const second = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: {
      model: 'code-generation-agent',
      messages: [
        { role: 'user', content: '/code int main' },
        { role: 'assistant', content: 'int main() {}' },
        { role: 'user', content: 'write a short limerick about rain' },
      ],
    },
  });
  assert.equal(second.status, 200);
  assert.equal(second.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.equal(urls.some((url) => url.includes(':18187')), true);
});

test('mixed image and audio on chat is not 400', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'vision-layout-agent', 'audio-transcription-agent', 'general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url) => {
      if (String(url).includes(':18187')) {
        return jsonFetch({
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'vision-layout-agent', confidence: 0.8, reason: 'image_input' }) } }],
        });
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'saw-it' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      messages: [{ role: 'user', content: [
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + tinyPng().toString('base64') } },
        { type: 'input_audio', input_audio: { data: 'data:audio/wav;base64,x' } },
      ] }],
    },
  });
  assert.notEqual(result.status, 400);
  assert.notEqual(result.status, 500);
  assert.equal(result.status, 200);
});

test('H3 council parallel:true serializes when specialists exceed maxWarmSpecialists', async (t) => {
  let inflight = 0;
  let maxInflight = 0;
  const { server, processes } = await withServer(t, {}, {
    ready: ['code-generation-agent', 'general-text-speculator', 'tool-router-agent'],
    stubEnsure: true,
    fetchImpl: async () => jsonFetch({ choices: [{ message: { content: 'hello from variant' } }] }),
  });
  processes.maxWarmSpecialists = 1;
  const inner = processes.ensure;
  processes.ensure = async (agent) => {
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    await new Promise((resolve) => setTimeout(resolve, 40));
    try {
      return await inner(agent);
    } finally {
      inflight -= 1;
    }
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      messages: [{ role: 'user', content: 'hi' }],
      council: {
        variants: ['code-generation-agent', 'general-text-speculator'],
        parallel: true,
        judge: 'field-vote',
      },
    },
  });
  assert.equal(result.status, 200);
  assert.equal(maxInflight, 1);
});

test('/props distinguishes declared, callable, and loaded capabilities', async (t) => {
  const { server } = await withServer(t);
  const result = await request(server, { path: '/props' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.capability_reporting, {
    native_capabilities: 'declared',
    callable_capabilities: 'runtime_checked',
    ready_capabilities: 'loaded_now',
  });
  assert.equal('native_capabilities_are_truthful' in result.body, false);
  const vision = result.body.models.find((model) => model.id === 'vision-layout-agent');
  assert.ok(vision.native_capabilities.includes('image'));
  assert.deepEqual(vision.callable_capabilities, []);
});

test('a request from a disallowed peer is 403', async (t) => {
  const { server, gateway } = await withServer(t);
  gateway.manifest.gateway.allow_peers = ['203.0.113.7'];
  const orig = gateway.handle.bind(gateway);
  gateway.handle = (req, res) => { Object.defineProperty(req.socket, 'remoteAddress', { value: '198.51.100.9', configurable: true }); return orig(req, res); };
  const res = await request(server, { path: '/v1/health' });
  assert.equal(res.status, 403);
});

test('bind-all needs the override; a specific LAN host needs allow_peers or a key', async () => {
  const mk = (gw = {}) => {
    const manifest = sampleManifest({ gateway: gw });
    const registry = new AgentRegistry(manifest);
    return new Gateway({ manifest, registry, processes: new ProcessManager({ manifest, registry }), sessions: new SessionLedger(), policy: new PolicyGate('maximize') });
  };
  delete process.env.GREEN_ROOMZ_API_KEY;
  delete process.env.GREEN_ROOMZ_ALLOW_PUBLIC;

  assert.throws(() => mk().bindAddress('0.0.0.0'), /all interfaces/);
  assert.throws(() => mk().bindAddress('192.0.2.5'), /allow_peers/);
  assert.equal(mk({ allow_peers: ['192.0.2.42'] }).bindAddress('192.0.2.5'), '192.0.2.5');
  assert.equal(mk().bindAddress('127.0.0.1'), '127.0.0.1');
});

test('peerAllowed gates non-loopback clients against the allowlist', async () => {
  const { peerAllowed, normalizeAddr } = await import('../src/gateway.mjs');
  assert.equal(peerAllowed('127.0.0.1', []), true);
  assert.equal(peerAllowed('::1', []), true);
  assert.equal(peerAllowed('::ffff:127.0.0.1', []), true);
  assert.equal(normalizeAddr('::ffff:192.0.2.42'), '192.0.2.42');
  assert.equal(peerAllowed('192.0.2.42', ['192.0.2.42']), true);
  assert.equal(peerAllowed('::ffff:192.0.2.42', ['192.0.2.42']), true);
  assert.equal(peerAllowed('192.0.2.43', ['192.0.2.42']), false);
  assert.equal(peerAllowed('192.0.2.99', ['192.0.2.0/24']), true);
  assert.equal(peerAllowed('203.0.113.1', ['192.0.2.0/24']), false);
});

test('council: /council on sets a session default that fans out later turns', async (t) => {
  const manifest = sampleManifest();
  const vl = manifest.agents.find((a) => a.alias === 'vision-layout-agent');
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@b', variant_of: 'vision-layout-agent', port: 18281, model: '/tmp/b.gguf' });
  const registry = await new AgentRegistry(manifest).inspect();
  for (const a of ['vision-layout-agent', 'vision-layout-agent@b', 'tool-router-agent']) registry.setStatus(a, 'ready');
  const processes = new ProcessManager({ manifest, registry, spawnImpl() { throw new Error('no'); } });
  processes.ensure = async (agent) => ({ alias: agent.alias, state: 'ready' });
  const gateway = new Gateway({
    manifest, registry, processes, sessions: new SessionLedger(), policy: new PolicyGate('maximize'),
    fetchImpl: async () => jsonFetch({ choices: [{ message: { role: 'assistant', content: '{"brand":"Acme"}' } }] }),
  });
  const server = await gateway.listen('127.0.0.1', 0);
  t.after(() => server.close());

  const on = await request(server, {
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/council on vision-layout-agent field-vote' }] },
  });
  const sid = on.headers['x-session-id'];
  assert.ok(sid);

  const later = await request(server, {
    path: '/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: { messages: [{ role: 'user', content: 'extract the brand' }] },
  });
  assert.equal(later.status, 200);
  assert.equal(later.body.council.variants.length, 2);

  const off = await request(server, {
    path: '/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: { messages: [{ role: 'user', content: '/council off' }] },
  });
  assert.equal(off.status, 200);
  const afterOff = await request(server, {
    path: '/v1/chat/completions', method: 'POST',
    headers: { 'content-type': 'application/json', 'x-session-id': sid },
    body: { messages: [{ role: 'user', content: 'hello again' }] },
  });
  assert.equal(afterOff.body.council, undefined, 'council default cleared');
});

test('council: a /council slash message triggers the fan-out (same as the JSON form)', async (t) => {
  const manifest = sampleManifest();
  const vl = manifest.agents.find((a) => a.alias === 'vision-layout-agent');
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@b', variant_of: 'vision-layout-agent', port: 18281, model: '/tmp/b.gguf' });

  const registry = await new AgentRegistry(manifest).inspect();
  for (const a of ['vision-layout-agent', 'vision-layout-agent@b', 'tool-router-agent']) registry.setStatus(a, 'ready');
  const processes = new ProcessManager({ manifest, registry, spawnImpl() { throw new Error('no'); } });
  processes.ensure = async (agent) => ({ alias: agent.alias, state: 'ready' });

  const seen = [];
  const gateway = new Gateway({
    manifest, registry, processes, sessions: new SessionLedger(), policy: new PolicyGate('maximize'),
    fetchImpl: async (url, init) => {
      seen.push(JSON.parse(init.body).messages.at(-1).content);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: '{"brand":"Acme"}' } }] });
    },
  });
  const server = await gateway.listen('127.0.0.1', 0);
  t.after(() => server.close());

  const res = await request(server, {
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
    body: { messages: [{ role: 'user', content: '/council vision-layout-agent field-vote extract the brand' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.council.variants.length, 2);
  assert.match(res.headers['x-green-roomz-council'], /"judge":"field-vote"/);
  assert.ok(seen.every((c) => c === 'extract the brand'), JSON.stringify(seen));
});

test('council: a split turn (agreement < 0.6) is logged to disagreements.jsonl', async (t) => {
  const { mkdtempSync, readFileSync, existsSync } = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'grz-disagree-'));

  const manifest = sampleManifest();
  manifest.gateway.council_dir = dir;
  const vl = manifest.agents.find((a) => a.alias === 'vision-layout-agent');
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@b', variant_of: 'vision-layout-agent', port: 18281, model: '/tmp/b.gguf' });
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@c', variant_of: 'vision-layout-agent', port: 18282, model: '/tmp/c.gguf' });
  const registry = await new AgentRegistry(manifest).inspect();
  for (const a of ['vision-layout-agent', 'vision-layout-agent@b', 'vision-layout-agent@c', 'tool-router-agent']) registry.setStatus(a, 'ready');
  const processes = new ProcessManager({ manifest, registry, spawnImpl() { throw new Error('no'); } });
  processes.ensure = async (agent) => ({ alias: agent.alias, state: 'ready' });

  const answers = { 18181: '{"brand":"Acme"}', 18281: '{"brand":"Beta"}', 18282: '{"brand":"Gamma"}' };
  const gateway = new Gateway({
    manifest, registry, processes, sessions: new SessionLedger(), policy: new PolicyGate('maximize'),
    fetchImpl: async (url) => jsonFetch({ choices: [{ message: { role: 'assistant', content: answers[Number(String(url).match(/:(\d+)\//)[1])] } }] }),
  });
  const server = await gateway.listen('127.0.0.1', 0);
  t.after(() => server.close());

  await request(server, {
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
    body: { council: { of: 'vision-layout-agent' }, messages: [{ role: 'user', content: 'what brand is on the label' }] },
  });

  const file = nodePath.join(dir, 'disagreements.jsonl');
  assert.ok(existsSync(file), 'disagreements.jsonl written');
  const entry = JSON.parse(readFileSync(file, 'utf8').trim());
  assert.ok(entry.agreement < 0.6);
  assert.equal(entry.prompt, 'what brand is on the label');
  assert.equal(entry.answers.length, 3);
});

test('council: councilWeights derives 0.5 + agree_rate from the scorecard (>= 5 runs)', async (t) => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'grz-weights-'));
  const row = (results) => JSON.stringify({ task: 'vision', results });
  const lines = [];
  for (let i = 0; i < 6; i += 1) {
    lines.push(row([
      { alias: 'v', verdict: i < 5 ? 'winner' : 'outlier' },
      { alias: 'w', verdict: 'outlier' },
      { alias: 'rare', verdict: 'winner' },
    ].slice(0, i === 0 ? 3 : 2)));
  }
  writeFileSync(nodePath.join(dir, 'scores.jsonl'), lines.join('\n'));

  const manifest = sampleManifest();
  manifest.gateway.council_dir = dir;
  const gateway = new Gateway({
    manifest, registry: await new AgentRegistry(manifest).inspect(),
    processes: new ProcessManager({ manifest, registry: new AgentRegistry(manifest), spawnImpl() { throw new Error('no'); } }),
    sessions: new SessionLedger(), policy: new PolicyGate('maximize'),
  });
  const wts = gateway.councilWeights();
  assert.ok(Math.abs(wts.v - (0.5 + 5 / 6)) < 1e-9);
  assert.ok(Math.abs(wts.w - 0.5) < 1e-9);
  assert.equal('rare' in wts, false);
});

test('council: fan out to variants, field-vote the JSON, flag the outlier, write a scorecard', async (t) => {
  const { mkdtempSync, readFileSync } = await import('node:fs');
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = mkdtempSync(nodePath.join(os.tmpdir(), 'grz-council-'));

  const manifest = sampleManifest();
  manifest.gateway.council_dir = dir;
  const vl = manifest.agents.find((a) => a.alias === 'vision-layout-agent');
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@b', variant_of: 'vision-layout-agent', port: 18281, model: '/tmp/b.gguf' });
  manifest.agents.push({ ...vl, alias: 'vision-layout-agent@c', variant_of: 'vision-layout-agent', port: 18282, model: '/tmp/c.gguf' });

  const registry = await new AgentRegistry(manifest).inspect();
  for (const a of ['vision-layout-agent', 'vision-layout-agent@b', 'vision-layout-agent@c', 'tool-router-agent']) registry.setStatus(a, 'ready');
  const processes = new ProcessManager({ manifest, registry, spawnImpl() { throw new Error('no'); } });
  processes.ensure = async (agent) => ({ alias: agent.alias, state: 'ready' });

  const answers = {
    18181: '{"brand":"Acme","abv":"13.5%"}',
    18281: '{"brand":"Acme","abv":"13.5%"}',
    18282: '{"brand":"Acme","abv":"12%"}',
  };
  const gateway = new Gateway({
    manifest, registry, processes, sessions: new SessionLedger(), policy: new PolicyGate('maximize'),
    fetchImpl: async (url) => {
      const port = Number(String(url).match(/:(\d+)\//)[1]);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: answers[port] } }] });
    },
  });
  const server = await gateway.listen('127.0.0.1', 0);
  t.after(() => server.close());

  const res = await request(server, {
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
    body: { council: { of: 'vision-layout-agent', judge: 'field-vote' }, messages: [{ role: 'user', content: 'extract fields' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body.choices[0].message.content).abv, '13.5%');
  assert.equal(res.body.council.outlier, 'vision-layout-agent@c');
  assert.equal(res.body.council.votes.abv.count, 2);
  assert.equal(res.body.council.variants.length, 3);
  assert.match(res.headers['x-green-roomz-council'], /"winner"/);

  const scores = readFileSync(nodePath.join(dir, 'scores.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(scores.length, 1);
  assert.equal(scores[0].outlier, 'vision-layout-agent@c');
  assert.ok(scores[0].results.some((r) => r.verdict === 'outlier'));
});

test('an image request whose vision backend will not start is a 503, never a text-model 500', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['tool-router-agent', 'general-text-speculator'],
    stubEnsure: false,
    fetchImpl: async () => jsonFetch({ choices: [{ message: { content: 'x' } }] }),
  });
  const res = await request(server, {
    path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json' },
    body: { model: 'vision-layout-agent', messages: [{ role: 'user', content: [
      { type: 'text', text: 'what is this' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,' + tinyPng().toString('base64') } },
    ] }] },
  });
  assert.equal(res.status, 503);
  assert.notEqual(res.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
});

test('/v1/embeddings generates embeddings via semantic-embedding-agent', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['semantic-embedding-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.input, 'hello green roomz');
      return jsonFetch({
        object: 'list',
        data: [{ object: 'embedding', embedding: [0.1, 0.2, 0.3, 0.4], index: 0 }],
        model: 'semantic-embedding-agent',
        usage: { prompt_tokens: 4, total_tokens: 4 },
      });
    },
  });

  const res = await request(server, {
    path: '/v1/embeddings',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { input: 'hello green roomz' },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.data[0].embedding.length, 4);
  assert.equal(res.headers['x-green-roomz-effective-alias'], 'semantic-embedding-agent');
});

test('/v1/rerank scores passages via retrieval-rerank-agent', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['retrieval-rerank-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.query, 'what is green roomz');
      assert.equal(parsed.documents.length, 2);
      return jsonFetch({
        model: 'retrieval-rerank-agent',
        results: [
          { index: 1, relevance_score: 0.95, document: 'Green Roomz is a multi-agent AI server' },
          { index: 0, relevance_score: 0.12, document: 'Apples are red fruits' },
        ],
      });
    },
  });

  const res = await request(server, {
    path: '/v1/rerank',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      query: 'what is green roomz',
      documents: ['Apples are red fruits', 'Green Roomz is a multi-agent AI server'],
    },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.results[0].index, 1);
  assert.equal(res.body.results[0].relevance_score, 0.95);
  assert.equal(res.headers['x-green-roomz-effective-alias'], 'retrieval-rerank-agent');
});

test('/v1/moderations classifies content via safety-policy-agent', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['safety-policy-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      return jsonFetch({
        id: 'modr-12345',
        model: 'safety-policy-agent',
        results: [{
          flagged: false,
          categories: { hate: false, violence: false, self_harm: false, sexual: false },
          category_scores: { hate: 0.001, violence: 0.002, self_harm: 0.0001, sexual: 0.0005 },
        }],
      });
    },
  });

  const res = await request(server, {
    path: '/v1/moderations',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { input: 'hello world safety test' },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.results[0].flagged, false);
  assert.equal(res.headers['x-green-roomz-effective-alias'], 'safety-policy-agent');
});

test('/v1/images/generations generates images via image-generation-agent', async (t) => {
  const { server } = await withServer(t, {}, {
    ready: ['image-generation-agent'],
    stubEnsure: true,
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(init.body);
      assert.equal(parsed.prompt, 'a cozy cabin in the woods');
      return jsonFetch({
        created: 123456789,
        data: [{ b64_json: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }],
      });
    },
  });

  const res = await request(server, {
    path: '/v1/images/generations',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { prompt: 'a cozy cabin in the woods', n: 1, size: '512x512' },
  });

  assert.equal(res.status, 200);
  assert.ok(res.body.data[0].b64_json);
  assert.equal(res.headers['x-green-roomz-effective-alias'], 'image-generation-agent');
});


// SD-32 (d): the gateway authenticates the client itself; a backend that would accept anything
// is never reached without the client key, and the upstream call carries the host key, not
// whatever the client sent.
test('SD-32: no client key -> 401 from the gateway even though the backend would accept it; upstream gets the host key', async (t) => {
  const calls = [];
  const { server } = await withServer(t, { GREEN_ROOMZ_API_KEY: 'host-key-123' }, {
    ready: ['general-text-speculator'],
    stubEnsure: true,
    fetchImpl: async (url, init) => { calls.push({ url: String(url), auth: new Headers(init?.headers ?? {}).get('authorization') }); return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }); },
  });
  const body = { model: 'general-text-speculator', lock_alias: true, messages: [{ role: 'user', content: 'ping' }] };
  for (const headers of [{}, { authorization: 'Bearer wrong' }, { authorization: 'host-key-123' }]) {
    const r = await request(server, { path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });
    assert.equal(r.status, 401); assert.ok(!JSON.stringify(r.body).includes('host-key-123'));
  }
  assert.equal(calls.length, 0, 'nothing forwarded before client auth');
  const ok = await request(server, { path: '/v1/chat/completions', method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer host-key-123' }, body });
  assert.equal(ok.status, 200);
  assert.ok(calls.length >= 1);
  for (const c of calls) { assert.match(c.url, /^http:\/\/127\.0\.0\.1:\d+\//); assert.equal(c.auth, 'Bearer host-key-123'); }
});

test('Boundary: llama upstream key set + empty client apiKey refuses keyless mode', () => {
  assert.throws(
    () => requireClientKeyWhenUpstreamKeyed('', 'llama-host-key'),
    (e) => e instanceof ValidationError && /refusing keyless client mode/.test(e.message),
  );
  assert.throws(
    () => requireClientKeyWhenUpstreamKeyed(null, 'k'),
    (e) => e instanceof ValidationError,
  );
  assert.doesNotThrow(() => requireClientKeyWhenUpstreamKeyed('client', 'llama'));
  assert.doesNotThrow(() => requireClientKeyWhenUpstreamKeyed('', ''));
  assert.doesNotThrow(() => requireClientKeyWhenUpstreamKeyed('client', ''));
});
