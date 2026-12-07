'use strict';
/**
 * Scribe chat speed fixes (2026-12-06, from the scribe-speed diagnosis):
 *   - chatStream() delivers the Spark reply chunk by chunk (delta
 *     events) instead of one whole answer after the full generation.
 *   - Chat runs on its own model + ~25s leash: the Spark call carries
 *     model = assistant.chatModel() and timeoutMs =
 *     config.sparkChatTimeoutMs, so a stalled reasoning call fails
 *     over to Claude/insights instead of riding the shared 150s cap.
 *   - Guide answers stay local and instant: a single delta, no model.
 *   - POST /api/assistant/chat with { stream: true } answers NDJSON
 *     (and is never gzip-buffered); large pages ARE gzipped.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { setupTestEnv, startServer } = require('./helpers');

setupTestEnv();

const assistant = require('../src/lib/assistant');
const config = require('../src/config');

function fakeTdb() {
  return {
    emailSnapshots: () => [{ window_key: 'all', sent: 10, opens: 2, clicks: 1 }],
    goals: () => [],
    funnels: () => [],
    socialAccounts: () => [],
    listSites: () => [],
    listScribeDrafts: () => [
      { title: 'Film Manna Promo Video', draft_type: 'video_brief', created_at: '2026-11-20T21:42:36.006Z' },
    ],
  };
}

function collector() {
  const events = [];
  return { events, emit: async (evt) => { events.push(evt); } };
}
const deltas = (events) => events.filter(e => e.type === 'delta').map(e => e.text);
const done = (events) => events.find(e => e.type === 'done');

test('chatStream streams Spark chunks in order and reports provider/model on done', async () => {
  let captured = null;
  const client = {
    isConfigured: () => true,
    chatCompletionStream: async (args) => {
      captured = args;
      await args.onDelta('Your ');
      await args.onDelta('drafts ');
      await args.onDelta('wait.');
      return 'Your drafts wait.';
    },
  };
  const { events, emit } = collector();
  const r = await assistant.chatStream('where are my scribe drafts', fakeTdb(), [], client, emit);
  assert.equal(r.provider, 'spark');
  assert.equal(r.reply, 'Your drafts wait.');
  assert.deepEqual(deltas(events), ['Your ', 'drafts ', 'wait.']);
  const d = done(events);
  assert.ok(d, 'a done event closes the stream');
  assert.equal(d.ok, true);
  assert.equal(d.provider, 'spark');
  assert.equal(d.model, assistant.chatModel());
  assert.equal(d.reply, 'Your drafts wait.');
  // The fast split: chat asks for its own model on its own leash.
  assert.equal(captured.model, assistant.chatModel(), 'chat model passed per request');
  assert.equal(captured.timeoutMs, config.sparkChatTimeoutMs, 'chat timeout passed per request');
  assert.equal(config.sparkChatTimeoutMs, 25000, 'the chat leash defaults to ~25s');
});

test('chatStream fails over to the insight engine when the Spark stream dies before any text', async () => {
  const client = {
    isConfigured: () => true,
    chatCompletionStream: async () => {
      const e = new Error('timed out'); e.code = 'spark_timeout'; throw e;
    },
  };
  const { events, emit } = collector();
  const r = await assistant.chatStream('where are my scribe drafts', fakeTdb(), [], client, emit);
  assert.equal(r.provider, 'insights', 'no ANTHROPIC key in test env -> insight engine');
  assert.ok(r.reply.includes('Film Manna Promo Video'), 'fallback answers from the same data');
  assert.deepEqual(deltas(events), [r.reply], 'fallback arrives as a single chunk');
  assert.equal(done(events).provider, 'insights');
});

test('chatStream keeps a partial Spark answer instead of swapping voices mid-reply', async () => {
  const client = {
    isConfigured: () => true,
    chatCompletionStream: async (args) => {
      await args.onDelta('Half an answer');
      throw new Error('stream cut');
    },
  };
  const { events, emit } = collector();
  const r = await assistant.chatStream('where are my scribe drafts', fakeTdb(), [], client, emit);
  assert.equal(r.provider, 'spark');
  assert.equal(r.reply, 'Half an answer');
  assert.deepEqual(deltas(events), ['Half an answer']);
  assert.equal(done(events).reply, 'Half an answer');
});

test('chatStream supports clients without a streaming call (whole answer, one chunk, same model+leash)', async () => {
  let captured = null;
  const client = {
    isConfigured: () => true,
    chatCompletion: async (args) => { captured = args; return 'Whole answer.'; },
  };
  const { events, emit } = collector();
  const r = await assistant.chatStream('where are my scribe drafts', fakeTdb(), [], client, emit);
  assert.equal(r.provider, 'spark');
  assert.deepEqual(deltas(events), ['Whole answer.']);
  assert.equal(captured.model, assistant.chatModel());
  assert.equal(captured.timeoutMs, config.sparkChatTimeoutMs);
});

test('chat (non-streaming) also carries the chat model and leash to the Spark slot', async () => {
  let captured = null;
  const client = {
    isConfigured: () => true,
    chatCompletion: async (args) => { captured = args; return 'Plain answer.'; },
  };
  const r = await assistant.chat('where are my scribe drafts', fakeTdb(), [], client);
  assert.equal(r.provider, 'spark');
  assert.equal(r.model, assistant.chatModel());
  assert.equal(captured.model, assistant.chatModel());
  assert.equal(captured.timeoutMs, config.sparkChatTimeoutMs);
});

test('chatStream answers guide questions locally: one instant chunk, model never called', async () => {
  let called = false;
  const client = {
    isConfigured: () => true,
    chatCompletionStream: async () => { called = true; throw new Error('must not be called'); },
    chatCompletion: async () => { called = true; throw new Error('must not be called'); },
  };
  const { events, emit } = collector();
  const r = await assistant.chatStream('show me around', fakeTdb(), [], client, emit);
  assert.equal(r.provider, 'guide');
  assert.equal(called, false, 'guide path never touches the model');
  assert.equal(deltas(events).length, 1, 'guide answer is a single instant chunk');
  assert.equal(deltas(events)[0], r.reply);
  assert.equal(done(events).provider, 'guide');
});

// --- HTTP: the streaming route + compression -------------------------------

let server, base;
before(async () => { ({ server, base } = await startServer()); });
after(async () => { server.close(); });

function rawRequest(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(base + p);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function registerRaw(email) {
  const r = await rawRequest('POST', '/api/auth/register', {
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
    body: JSON.stringify({ companyName: 'Stream Co ' + email, email, password: 'stream-secret-pw-1' }),
  });
  assert.equal(r.status, 201);
  const setCookie = r.headers['set-cookie'] || [];
  const session = setCookie.map(s => s.match(/d2rm_session=[^;]*/)).find(Boolean);
  assert.ok(session, 'session cookie issued');
  return session[0];
}

test('POST /api/assistant/chat with stream:true answers NDJSON deltas then done, uncompressed', async () => {
  const cookie = await registerRaw('stream@example.org');
  const r = await rawRequest('POST', '/api/assistant/chat', {
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'Accept-Encoding': 'gzip',
      Cookie: cookie,
    },
    body: JSON.stringify({ message: 'how are my goals doing?', stream: true }),
  });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /application\/x-ndjson/);
  assert.notEqual(r.headers['content-encoding'], 'gzip', 'the chat stream is never gzip-buffered');
  const lines = r.body.toString('utf8').trim().split('\n').map(l => JSON.parse(l));
  const d = lines.find(l => l.type === 'done');
  assert.ok(d, 'stream ends with a done event');
  assert.equal(d.ok, true);
  assert.equal(typeof d.reply, 'string');
  assert.ok(d.reply.length > 0);
  assert.ok('provider' in d && 'model' in d, 'done carries provider/model reporting');
  const streamed = lines.filter(l => l.type === 'delta').map(l => l.text).join('');
  assert.equal(streamed, d.reply, 'deltas concatenate to the final reply');
});

test('large pages are gzipped; tiny responses are not', async () => {
  const page = await rawRequest('GET', '/', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-encoding'], 'gzip');
  assert.equal(page.body[0], 0x1f);
  assert.equal(page.body[1], 0x8b);
  const html = zlib.gunzipSync(page.body).toString('utf8');
  assert.match(html, /<title>Manna/);

  const health = await rawRequest('GET', '/health', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(health.status, 200);
  assert.notEqual(health.headers['content-encoding'], 'gzip', 'below the compression threshold');
});
