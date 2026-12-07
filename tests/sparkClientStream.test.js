'use strict';
/**
 * sparkClient streaming + per-call leash (2026-12-06, scribe-speed fix):
 *   - chatCompletionStream parses OpenAI-style SSE, delivering each
 *     content chunk to onDelta as it arrives and resolving the full
 *     text; the request carries stream:true and the per-call model.
 *   - A per-call timeoutMs overrides the shared 150s default, for both
 *     the streaming and whole-answer calls — this is the chat path's
 *     short leash, and it must fire in milliseconds when set small.
 *   - Defaults are untouched: no per-call values -> SPARK_MODEL and
 *     the 150s cap chain (the analyze path depends on both).
 * fetch is stubbed throughout; no network is touched.
 */
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv } = require('./helpers');

setupTestEnv();

// Env must be set before config/sparkClient are required.
delete process.env.SPARK_CHAT_MODEL;
delete process.env.SPARK_CHAT_TIMEOUT_MS;
process.env.SPARK_API_KEY = 'test-key-not-real';
process.env.SPARK_BASE_URL = 'https://spark.example.test/v1';

const config = require('../src/config');
const sparkClient = require('../src/lib/sparkClient');

const realFetch = global.fetch;
afterEach(() => { global.fetch = realFetch; });

function sseResponse(byteChunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const c of byteChunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

test('config: chat model split defaults to unset (falls back to SPARK_MODEL), leash defaults to 25s', () => {
  assert.equal(config.sparkChatModel, null);
  assert.equal(config.sparkChatTimeoutMs, 25000);
  assert.equal(sparkClient.isConfigured(), true);
});

test('chatCompletionStream delivers SSE chunks as they arrive and resolves the full text', async () => {
  let seenUrl = null;
  let seenBody = null;
  let seenAuth = null;
  global.fetch = async (url, opts) => {
    seenUrl = url;
    seenAuth = opts.headers.Authorization;
    seenBody = JSON.parse(opts.body);
    return sseResponse([
      'data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Hel',
      'lo"}}]}\n\ndata: {"choices":[{"delta":{"content":" world"}}]}\n\n',
      'data: [DONE]\n\n',
    ]);
  };
  const got = [];
  const full = await sparkClient.chatCompletionStream({
    system: 'sys', user: 'hi', maxTokens: 700, model: 'fast-model-x',
    onDelta: async (c) => { got.push(c); },
  });
  assert.equal(full, 'Hello world');
  assert.deepEqual(got, ['Hello', ' world'], 'one delta per content event, byte-split events reassembled');
  assert.equal(seenUrl, 'https://spark.example.test/v1/chat/completions');
  assert.equal(seenAuth, 'Bearer test-key-not-real');
  assert.equal(seenBody.stream, true);
  assert.equal(seenBody.model, 'fast-model-x', 'per-call model reaches the request');
});

test('chatCompletionStream aborts a silent stream at the per-call timeout (spark_timeout, nothing delivered)', async () => {
  global.fetch = async (url, opts) => new Response(new ReadableStream({
    start(controller) {
      // Emulates the transport: aborting the request signal errors the body.
      opts.signal.addEventListener('abort', () => {
        const e = new Error('The operation was aborted');
        e.name = 'AbortError';
        controller.error(e);
      });
    },
  }), { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  let delivered = 0;
  await assert.rejects(
    sparkClient.chatCompletionStream({
      user: 'hi', timeoutMs: 60, onDelta: async () => { delivered += 1; },
    }),
    (e) => {
      assert.ok(e instanceof sparkClient.SparkError);
      assert.equal(e.code, 'spark_timeout');
      return true;
    },
  );
  assert.equal(delivered, 0, 'a stalled stream delivers nothing, so the caller can fail over cleanly');
});

test('chatCompletion honors a per-call timeout instead of the 150s default', async () => {
  global.fetch = (url, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      reject(e);
    });
  });
  const watchdog = new Promise((resolve, reject) => {
    setTimeout(() => reject(new Error('watchdog: per-call timeout did not fire within 4s')), 4000);
  });
  await assert.rejects(
    Promise.race([
      sparkClient.chatCompletion({ user: 'hi', timeoutMs: 60 }),
      watchdog,
    ]),
    (e) => e.code === 'spark_timeout',
  );
});

test('chatCompletion defaults are unchanged: SPARK_MODEL, no stream flag, full JSON answer', async () => {
  let seenBody = null;
  global.fetch = async (url, opts) => {
    seenBody = JSON.parse(opts.body);
    return new Response(JSON.stringify({
      choices: [{ message: { content: 'Full answer' } }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const out = await sparkClient.chatCompletion({ system: 'sys', user: 'hi', maxTokens: 1800 });
  assert.equal(out, 'Full answer');
  assert.equal(seenBody.model, config.sparkModel, 'analyze still gets the reasoning model by default');
  assert.equal(seenBody.stream, undefined);
});

test('chatCompletionStream maps an HTTP error to its stable code', async () => {
  global.fetch = async () => new Response('nope', { status: 500 });
  await assert.rejects(
    sparkClient.chatCompletionStream({ user: 'hi', onDelta: async () => {} }),
    (e) => e.code === 'spark_http_500',
  );
});

test('chatCompletionStream refuses an empty stream (spark_bad_response)', async () => {
  global.fetch = async () => sseResponse(['data: [DONE]\n\n']);
  await assert.rejects(
    sparkClient.chatCompletionStream({ user: 'hi', onDelta: async () => {} }),
    (e) => e.code === 'spark_bad_response',
  );
});
