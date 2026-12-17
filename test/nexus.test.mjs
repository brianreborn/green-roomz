import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import { AgentRegistry } from '../src/registry.mjs';
import { ProcessManager } from '../src/process-manager.mjs';
import { PolicyGate } from '../src/scheduler.mjs';
import { SessionLedger } from '../src/sessions.mjs';
import { Gateway } from '../src/gateway.mjs';
import { isHandoffContent, parseHandoffContent } from '../src/handoff.mjs';
import { consultNexus, offlineNexusEnabled, offlinePlan, preferResidentChat } from '../src/nexus.mjs';
import { sampleManifest, tinyPng } from './helpers.mjs';

async function withServer(t, extras = {}) {
  const manifest = sampleManifest();
  const hostAdapter = extras.hostAdapter ?? { sampleResources() { return { freeMemoryBytes: 32 * 1024 * 1024 * 1024 }; } };
  const registry = await new AgentRegistry(manifest).inspect({ hostAdapter });
  for (const alias of extras.ready ?? []) registry.setStatus(alias, 'ready', { missing: [] });
  const processes = new ProcessManager({ manifest, registry, hostAdapter, spawnImpl() { throw new Error('should not spawn in this test'); } });
  processes.ensure = async (agent) => {
    if (extras.visitedBlock?.has(agent.alias)) throw new Error(`refused ensure of visited ${agent.alias}`);
    return { alias: agent.alias, state: 'ready', resident: agent.alias === 'tool-router-agent' };
  };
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
  t.after(() => server.close());
  return { server, gateway, registry, processes };
}

function request(server, { path, method = 'GET', headers = {}, body } = {}) {
  const { port } = server.address();
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers, family: 4, timeout: 5000 }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString() || 'null';
        let parsed;
        try { parsed = JSON.parse(raw); } catch { parsed = raw; }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('request timeout')); });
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

function sseFetch(content, status = 200) {
  const stream = [
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  return {
    status,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: Readable.toWeb(Readable.from([Buffer.from(stream)])),
  };
}

function nexusThenSpecialists(nexusReplies, specialistFn) {
  let nexusIndex = 0;
  return async (url, init) => {
    const href = String(url);
    const body = JSON.parse(Buffer.from(init.body).toString());
    if (href.includes(':18187')) {
      const reply = nexusReplies[Math.min(nexusIndex, nexusReplies.length - 1)];
      nexusIndex += 1;
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: JSON.stringify(reply) } }] });
    }
    return specialistFn(href, body, { nexusIndex });
  };
}

const imageAskAfterCpp = {
  model: 'code-generation-agent',
  messages: [
    { role: 'user', content: 'write a C++ program about a hero who saves a village' },
    { role: 'assistant', content: '#include <iostream>\nint main() { std::cout << "hero"; }\n' },
    { role: 'user', content: 'Can you show me an image of how that hero might look?' },
  ],
};

test('HANDOFF parser matches first-line HANDOFF and handoff:true JSON', () => {
  assert.equal(isHandoffContent('HANDOFF {"reason":"not code","suggest":"general-text-speculator"}'), true);
  assert.equal(parseHandoffContent('HANDOFF {"reason":"not code","suggest":null}').reason, 'not code');
  assert.equal(isHandoffContent('{"handoff":true,"reason":"wrong specialist"}'), true);
  assert.equal(isHandoffContent('#include <iostream>'), false);
});

test('image ask after a C++ story hits nexus, skips missing image-gen, does not start code', async (t) => {
  const ensured = [];
  const nexusReplies = [
    { route: 'image-generation-agent', confidence: 0.9, reason: 'image ask' },
    { route: 'general-text-speculator', confidence: 0.7, reason: 'image-gen unavailable' },
  ];
  const { server, processes } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: nexusThenSpecialists(nexusReplies, (href) => {
      assert.equal(href.includes(':18183'), false, 'must not start the code specialist');
      assert.match(href, /18184/);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'I cannot draw, but imagine a cloaked hero.' } }] });
    }),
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
    body: imageAskAfterCpp,
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.equal(result.headers['x-green-roomz-nexus'], 'tool-router-agent');
  assert.doesNotMatch(result.headers['x-green-roomz-hops'] ?? '', /code-generation-agent/);
  assert.match(result.body.choices[0].message.content, /hero|cannot draw/i);
  assert.equal(ensured.includes('code-generation-agent'), false);
  assert.equal(ensured.includes('image-generation-agent'), false);
});

test('HANDOFF in first specialist tokens routes to a second specialist', async (t) => {
  let specialistCalls = 0;
  const { server } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: nexusThenSpecialists(
      [
        { route: 'code-generation-agent', confidence: 0.8, reason: 'looks like code' },
        { route: 'general-text-speculator', confidence: 0.8, reason: 'code handed off' },
      ],
      (href) => {
        specialistCalls += 1;
        if (href.includes(':18183')) {
          return sseFetch('HANDOFF {"reason":"this is a story request","suggest":"general-text-speculator"}');
        }
        return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'Once upon a time a hero walked into the village.' } }] });
      },
    ),
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'code-generation-agent', messages: [{ role: 'user', content: 'tell me a short hero story' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.match(result.headers['x-green-roomz-hops'], /code-generation-agent/);
  assert.match(result.headers['x-green-roomz-hops'], /general-text-speculator/);
  assert.match(result.body.choices[0].message.content, /Once upon a time/);
  assert.equal(specialistCalls, 2);
});

test('visited blocks looping the same specialist', async (t) => {
  const ensured = [];
  const { server, processes } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: nexusThenSpecialists(
      [{ route: 'code-generation-agent', confidence: 1, reason: 'always code' }],
      () => sseFetch('HANDOFF {"reason":"not my job","suggest":"code-generation-agent"}'),
    ),
  });
  const original = processes.ensure;
  processes.ensure = async (agent) => {
    ensured.push(agent.alias);
    if (ensured.filter((alias) => alias === agent.alias && alias !== 'tool-router-agent').length > 1) {
      throw new Error(`loop ensure ${agent.alias}`);
    }
    return original(agent);
  };
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', messages: [{ role: 'user', content: 'write a function' }] },
  });
  assert.equal(ensured.filter((alias) => alias === 'code-generation-agent').length, 1);
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-route-reason'], 'resident_fallback');
  assert.match(result.headers['x-green-roomz-hops'] ?? '', /code-generation-agent/);
});

test('actual image part still routes to vision without asking the nexus', async (t) => {
  let nexusHits = 0;
  const { server } = await withServer(t, {
    ready: ['vision-layout-agent', 'tool-router-agent', 'code-generation-agent'],
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes(':18187')) {
        nexusHits += 1;
        throw new Error('nexus should not be consulted for an image part');
      }
      assert.match(href, /18181/);
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: '| col |\n| --- |\n| val |' } }] });
    },
  });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      model: 'code-generation-agent',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,' + tinyPng().toString('base64') } }] }],
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'vision-layout-agent');
  assert.equal(result.headers['x-green-roomz-route-reason'], 'image_input');
  assert.equal(nexusHits, 0);
});

test('consultNexus omits impractical aliases from AVAILABLE the way unused vision/audio are omitted', async (t) => {
  const enums = [];
  const { server, registry } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: async (url, init) => {
      const href = String(url);
      const body = JSON.parse(Buffer.from(init.body).toString());
      if (href.includes(':18187')) {
        enums.push(body.json_schema?.properties?.route?.enum ?? []);
        assert.equal(enums.at(-1).includes('code-generation-agent'), false);
        assert.equal(enums.at(-1).includes('vision-layout-agent'), false);
        return jsonFetch({ choices: [{ message: { role: 'assistant', content: JSON.stringify({ route: 'general-text-speculator', confidence: 0.7, reason: 'text' }) } }] });
      }
      return jsonFetch({ choices: [{ message: { role: 'assistant', content: 'hello from text' } }] });
    },
  });
  registry.setStatus('code-generation-agent', 'unavailable', { missing: ['impractical:estimate 9800000000 + headroom 2147483648 > free 11000000000'] });
  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: { model: 'tool-router-agent', messages: [{ role: 'user', content: 'write a python function named hello' }] },
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.ok(enums.length >= 1);
});

test('route-plan endpoint skips Nexus for admissible high-confidence intents', async (t) => {
  const modelCalls = [];
  const { server } = await withServer(t, {
    ready: ['tool-router-agent', 'semantic-embedding-agent', 'retrieval-rerank-agent', 'general-text-speculator'],
  }, {
    fetchImpl: async (url) => {
      modelCalls.push(String(url));
      throw new Error('high-confidence embedding intent should not call Nexus');
    },
  });
  const cases = [
    ['generate embeddings for this sentence', 'semantic-embedding-agent', 'fast_plan_embedding_intent'],
    ['rerank these passages by relevance', 'retrieval-rerank-agent', 'fast_plan_rerank_intent'],
    ['translate this sentence into French', 'general-text-speculator', 'fast_plan_translation_request'],
  ];
  for (const [prompt, alias, reason] of cases) {
    const result = await request(server, {
      path: '/v1/chat/completions/route',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: { messages: [{ role: 'user', content: prompt }] },
    });
    assert.equal(result.status, 200, prompt);
    assert.equal(result.headers['x-green-roomz-effective-alias'], alias, prompt);
    assert.equal(result.headers['x-green-roomz-route-reason'], reason, prompt);
  }
  assert.deepEqual(modelCalls, []);
});

test('consultNexus retains model selection for low-confidence default intent', async (t) => {
  const modelCalls = [];
  const { registry, processes } = await withServer(t, {
    ready: ['tool-router-agent', 'general-text-speculator', 'semantic-embedding-agent'],
  });
  const result = await consultNexus({
    processes,
    registry,
    fetchImpl: async (url) => {
      modelCalls.push(String(url));
      return jsonFetch({ choices: [{ message: { content: JSON.stringify({
        route: 'semantic-embedding-agent', confidence: 0.9, reason: 'selected by decision model',
      }) } }] });
    },
    body: { messages: [{ role: 'user', content: 'Can you help me think through this?' }] },
  });
  assert.equal(result.route, 'semantic-embedding-agent');
  assert.equal(modelCalls.length, 1);
  assert.match(modelCalls[0], /:18187\//);
});

test('consultNexus does not fast-path an unavailable high-confidence route', async (t) => {
  const modelCalls = [];
  const { registry, processes } = await withServer(t, {
    ready: ['tool-router-agent', 'general-text-speculator', 'semantic-embedding-agent'],
  });
  registry.setStatus('semantic-embedding-agent', 'unavailable', { missing: ['artifact missing'] });
  const result = await consultNexus({
    processes,
    registry,
    fetchImpl: async (url, init) => {
      modelCalls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.json_schema.properties.route.enum.includes('semantic-embedding-agent'), false);
      return jsonFetch({ choices: [{ message: { content: JSON.stringify({
        route: 'general-text-speculator', confidence: 0.9, reason: 'available fallback',
      }) } }] });
    },
    body: { messages: [{ role: 'user', content: 'generate embeddings for this sentence' }] },
  });
  assert.equal(result.route, 'general-text-speculator');
  assert.equal(modelCalls.length, 1);
});

test('consultNexus keeps modality selection for multimodal high-confidence text intents', async (t) => {
  const modelCalls = [];
  const { registry, processes } = await withServer(t, {
    ready: ['tool-router-agent', 'general-text-speculator', 'vision-layout-agent'],
  });
  const result = await consultNexus({
    processes,
    registry,
    fetchImpl: async (url, init) => {
      modelCalls.push(String(url));
      const body = JSON.parse(Buffer.from(init.body).toString());
      assert.equal(body.json_schema.properties.route.enum.includes('vision-layout-agent'), true);
      return jsonFetch({ choices: [{ message: { content: JSON.stringify({
        route: 'vision-layout-agent', confidence: 0.9, reason: 'image content requires visual route',
      }) } }] });
    },
    body: { messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'translate this label into English' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      ],
    }] },
  });
  assert.equal(result.route, 'vision-layout-agent');
  assert.equal(modelCalls.length, 1);
});

test('wrong security dispatch (/sast on threat-model) hands off and reissues to general-text', async (t) => {
  let specialistCalls = 0;
  const { server } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: async (url, init) => {
      const href = String(url);
      specialistCalls += 1;
      // First hop: /sast routed to code specialist (port 18183)
      if (href.includes(':18183')) {
        return sseFetch('HANDOFF {"reason":"architectural threat model is not code SAST","suggest":"general-text-speculator"}');
      }
      // Reissued second hop: text specialist (port 18184) fulfills STRIDE
      if (href.includes(':18184')) {
        return jsonFetch({
          choices: [{
            message: {
              role: 'assistant',
              content: '### STRIDE Threat Model\n1. Spoofing: Validate API bearer tokens\n2. Tampering: Sign HMAC on payloads\n3. Information Disclosure: Enforce TLS',
            },
          }],
        });
      }
      throw new Error(`unexpected call to ${href}`);
    },
  });

  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      messages: [{ role: 'user', content: '/sast Perform STRIDE threat modeling on the API gateway' }],
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'general-text-speculator');
  assert.match(result.headers['x-green-roomz-hops'], /code-generation-agent/);
  assert.match(result.headers['x-green-roomz-hops'], /general-text-speculator/);
  assert.match(result.body.choices[0].message.content, /STRIDE Threat Model/);
  assert.equal(specialistCalls, 2, 'called wrong specialist first, then reissued to suggested specialist');
});

test('wrong security dispatch (/threatmodel on C buffer overflow) hands off to code specialist', async (t) => {
  let specialistCalls = 0;
  const { server } = await withServer(t, {
    ready: ['tool-router-agent', 'code-generation-agent', 'general-text-speculator'],
    fetchImpl: nexusThenSpecialists(
      [{ route: 'code-generation-agent', confidence: 0.9, reason: 'code SAST fix' }],
      (href) => {
        specialistCalls += 1;
        // First hop: /threatmodel routed to text specialist (port 18184)
        if (href.includes(':18184')) {
          return sseFetch('HANDOFF {"reason":"raw C buffer overflow patch is code SAST","suggest":"code-generation-agent"}');
        }
        // Reissued second hop: code specialist (port 18183) provides the secure fix
        if (href.includes(':18183')) {
          return jsonFetch({
            choices: [{
              message: {
                role: 'assistant',
                content: 'void secure_copy(const char* src, char* dst, size_t dst_sz) { strncpy(dst, src, dst_sz - 1); dst[dst_sz - 1] = \'\\0\'; }',
              },
            }],
          });
        }
        throw new Error(`unexpected call to ${href}`);
      },
    ),
  });

  const result = await request(server, {
    path: '/v1/chat/completions',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: {
      messages: [{ role: 'user', content: '/threatmodel fix this C code strcpy buffer overflow void foo(char* src) { char b[8]; strcpy(b, src); }' }],
    },
  });

  assert.equal(result.status, 200);
  assert.equal(result.headers['x-green-roomz-effective-alias'], 'code-generation-agent');
  assert.match(result.headers['x-green-roomz-hops'], /general-text-speculator/);
  assert.match(result.headers['x-green-roomz-hops'], /code-generation-agent/);
  assert.match(result.body.choices[0].message.content, /secure_copy/);
  assert.equal(specialistCalls, 2);
});

test('preferResidentChat honors GRZ_OFFLINE_NEXUS, nexus_consult, and chat_default_alias', () => {
  assert.equal(preferResidentChat({}, {}), false);
  assert.equal(offlineNexusEnabled({}, {}), false);
  assert.equal(preferResidentChat({}, { GRZ_OFFLINE_NEXUS: '1' }), true);
  assert.equal(preferResidentChat({}, { GRZ_OFFLINE_NEXUS: 'true' }), true);
  assert.equal(preferResidentChat({ nexus_consult: false }, {}), true);
  assert.equal(offlineNexusEnabled({ nexus_consult: false }, {}), true);
  assert.equal(preferResidentChat({ chat_default_alias: 'tool-router-agent' }, {}), true);
  assert.equal(offlineNexusEnabled({ chat_default_alias: 'tool-router-agent' }, {}), false);
  assert.equal(preferResidentChat({ chat_default_alias: 'general-text-speculator' }, {}), false);
});

test('GRZ_OFFLINE_NEXUS consultNexus returns offlinePlan without calling fetchImpl', async (t) => {
  const previous = process.env.GRZ_OFFLINE_NEXUS;
  const restore = () => {
    if (previous === undefined) delete process.env.GRZ_OFFLINE_NEXUS;
    else process.env.GRZ_OFFLINE_NEXUS = previous;
  };
  t.after(restore);
  process.env.GRZ_OFFLINE_NEXUS = '1';
  try {
    const manifest = sampleManifest();
    const hostAdapter = { sampleResources() { return { freeMemoryBytes: 32 * 1024 * 1024 * 1024 }; } };
    const registry = await new AgentRegistry(manifest).inspect({ hostAdapter });
    for (const alias of ['tool-router-agent', 'code-generation-agent', 'general-text-speculator']) {
      registry.setStatus(alias, 'ready', { missing: [] });
    }
    const processes = new ProcessManager({
      manifest,
      registry,
      hostAdapter,
      spawnImpl() { throw new Error('should not spawn in this test'); },
    });
    processes.ensure = async (agent) => {
      throw new Error(`ensure must not run for ${agent.alias} when GRZ_OFFLINE_NEXUS=1`);
    };
    const body = { messages: [{ role: 'user', content: 'write a python function named hello' }] };
    let fetches = 0;
    const result = await consultNexus({
      processes,
      registry,
      fetchImpl: async () => {
        fetches += 1;
        throw new Error('fetchImpl must not be called when GRZ_OFFLINE_NEXUS=1');
      },
      body,
    });
    const expected = offlinePlan(body, registry, new Set());
    assert.equal(fetches, 0);
    assert.deepEqual(result, {
      route: expected.route,
      confidence: expected.confidence ?? 0.5,
      reason: expected.reason ?? 'nexus',
    });
  } finally {
    restore();
  }
});
