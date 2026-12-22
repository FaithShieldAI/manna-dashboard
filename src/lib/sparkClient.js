'use strict';
/**
 * Meta Model API client for Muse Spark (OpenAI-compatible chat completions).
 *
 * This is the single plug-in point for Scribe's live intelligence:
 *   1. Set SPARK_API_KEY (Render env) — optionally SPARK_BASE_URL /
 *      SPARK_MODEL if Meta's production values differ from the defaults
 *      in src/config.js.
 *   2. Restart. Nothing else changes: with a key, Scribe calls Spark;
 *      without one, Scribe runs in stub mode (see src/lib/scribe.js).
 *
 * Fail-closed by design: every failure throws a SparkError with a stable
 * `code`; callers must treat a throw as "no advice", never invent output.
 * The API key is NEVER logged, returned, or included in error messages.
 *
 * Two call shapes share this client:
 *   - chatCompletion: one full response (the analysis path; long
 *     structured calls that legitimately need the 150s default cap).
 *   - chatCompletionStream: tokens delivered to a callback as they are
 *     generated (the chat path; see src/lib/assistant.js). Same error
 *     contract. Callers pass a per-call model and timeoutMs so chat can
 *     run a fast model on a short leash without touching analyze.
 */

const config = require('../config');

/**
 * Transport declaration: this client IS the live Meta Model API path.
 * Scribe stamps draft provenance from the producing client's declared
 * transport (see src/lib/scribe.js); this declaration is what earns this
 * client's output the 'scribe' (genuine live) stamp. An injected client
 * that declares nothing is treated as 'substituted' — never as live.
 */
const TRANSPORT = 'spark-api';

class SparkError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SparkError';
    this.code = code;
  }
}

function isConfigured() {
  return Boolean(config.sparkApiKey);
}

/**
 * Timeout resolution. A per-call timeoutMs wins (chat passes its own
 * ~25s leash); otherwise SPARK_TIMEOUT_MS; otherwise the 150s default.
 * Reasoning models (e.g. Grok 4.7) routinely need well over 30s on a
 * full Scribe analysis prompt; the old fixed 30s cap aborted every live
 * call (spark_timeout, 2026-10-29). Default 150s, overridable via
 * SPARK_TIMEOUT_MS (minimum 5000). A per-call value is accepted down to
 * 10ms so callers (and tests) can set a genuinely short leash.
 */
function resolveTimeoutMs(explicitMs) {
  if (Number.isFinite(explicitMs) && explicitMs >= 10) return Math.floor(explicitMs);
  const n = parseInt(process.env.SPARK_TIMEOUT_MS || '', 10);
  return Number.isFinite(n) && n >= 5000 ? n : 150000;
}

function completionUrl() {
  return `${String(config.sparkBaseUrl).replace(/\/+$/, '')}/chat/completions`;
}

function requestBody({ system, user, maxTokens, temperature, model, stream }) {
  return JSON.stringify({
    model: model || config.sparkModel,
    max_tokens: maxTokens,
    temperature,
    ...(stream ? { stream: true } : {}),
    messages: [
      ...(system ? [{ role: 'system', content: system }] : []),
      { role: 'user', content: user },
    ],
  });
}

function assertUsable({ user }) {
  if (!isConfigured()) {
    throw new SparkError('spark_not_configured', 'SPARK_API_KEY is not set; Scribe is in stub mode.');
  }
  if (typeof user !== 'string' || !user.trim()) {
    throw new SparkError('spark_bad_request', 'chatCompletion requires a non-empty user prompt.');
  }
}

/**
 * One chat completion. Returns the assistant message content (string).
 * Throws SparkError on: not configured, timeout, network failure,
 * non-2xx response, or a response with no usable content.
 * `model` and `timeoutMs` are per-call overrides; defaults preserve the
 * original behavior exactly (config.sparkModel, 150s cap chain).
 */
async function chatCompletionWithUsage({ system, user, maxTokens = 1500, temperature = 0.3, model, timeoutMs } = {}) {
  assertUsable({ user });

  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), resolveTimeoutMs(timeoutMs));
  let res;
  try {
    res = await fetch(completionUrl(), {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.sparkApiKey}`,
      },
      body: requestBody({ system, user, maxTokens, temperature, model, stream: false }),
    });
  } catch (e) {
    const code = e && e.name === 'AbortError' ? 'spark_timeout' : 'spark_network_error';
    throw new SparkError(code, `Spark request failed before a response was received (${code}).`);
  } finally {
    clearTimeout(to);
  }

  if (!res.ok) {
    // Deliberately do not read/echo the body: it may contain request detail
    // we don't want in logs. Status code is enough for diagnosis.
    throw new SparkError(`spark_http_${res.status}`, `Spark API returned HTTP ${res.status}.`);
  }

  let j;
  try {
    j = await res.json();
  } catch (e) {
    throw new SparkError('spark_bad_response', 'Spark API returned a non-JSON response.');
  }
  const content = j && j.choices && j.choices[0] && j.choices[0].message
    ? j.choices[0].message.content
    : null;
  if (typeof content !== 'string' || !content.trim()) {
    throw new SparkError('spark_bad_response', 'Spark API returned no message content.');
  }
  // Real provider usage for metering (2026-12-22). Absent or
  // malformed usage stays null: unmetered, never dressed as zero.
  const u = j && j.usage ? j.usage : null;
  const usage = u && Number.isFinite(Number(u.prompt_tokens)) &&
    Number.isFinite(Number(u.completion_tokens))
    ? { tokens_in: Math.max(0, Math.floor(Number(u.prompt_tokens))),
        tokens_out: Math.max(0, Math.floor(Number(u.completion_tokens))) }
    : null;
  return { text: content, usage,
    ai_model: (j && typeof j.model === 'string' && j.model) || model || config.sparkModel };
}

/** Original contract, unchanged: content string only. */
async function chatCompletion(args = {}) {
  const r = await chatCompletionWithUsage(args);
  return r.text;
}

/**
 * Streaming chat completion. Same contract as chatCompletion, except
 * each content chunk is handed to onDelta(chunk) as it arrives and the
 * resolved value is the full concatenated content.
 *
 * The timeout is an overall deadline for the whole generation: a model
 * that produces nothing (the reasoning-stall case) is aborted at the
 * deadline with NO chunks delivered, so the caller can fail over
 * cleanly; a stream cut mid-answer throws after some chunks were
 * already delivered, and the caller decides what the partial is worth.
 *
 * Throws the same SparkError codes as chatCompletion.
 */
async function chatCompletionStream({ system, user, maxTokens = 1500, temperature = 0.3, model, timeoutMs, onDelta } = {}) {
  assertUsable({ user });
  if (typeof onDelta !== 'function') {
    throw new SparkError('spark_bad_request', 'chatCompletionStream requires an onDelta callback.');
  }

  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), resolveTimeoutMs(timeoutMs));
  let res;
  try {
    res = await fetch(completionUrl(), {
      method: 'POST',
      signal: ctl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.sparkApiKey}`,
      },
      body: requestBody({ system, user, maxTokens, temperature, model, stream: true }),
    });
  } catch (e) {
    const code = e && e.name === 'AbortError' ? 'spark_timeout' : 'spark_network_error';
    throw new SparkError(code, `Spark request failed before a response was received (${code}).`);
  }

  if (!res.ok) {
    clearTimeout(to);
    // Same no-echo rule as chatCompletion.
    throw new SparkError(`spark_http_${res.status}`, `Spark API returned HTTP ${res.status}.`);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    clearTimeout(to);
    throw new SparkError('spark_bad_response', 'Spark API returned no streamable body.');
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let full = '';
  let sawDone = false;

  // Consume one SSE block (the text between blank lines). Returns the
  // content chunk it carried, or null for keep-alives / role-only deltas
  // / the terminal [DONE] marker.
  function chunkFromBlock(block) {
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!data) return null;
    if (data === '[DONE]') { sawDone = true; return null; }
    let j;
    try { j = JSON.parse(data); } catch (e) { return null; }
    const delta = j && j.choices && j.choices[0] && j.choices[0].delta;
    const content = delta ? delta.content : null;
    return typeof content === 'string' && content ? content : null;
  }

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buffer)) !== null) {
        const block = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        const chunk = chunkFromBlock(block);
        if (chunk) { full += chunk; await onDelta(chunk); }
        if (sawDone) break;
      }
      if (sawDone) break;
    }
    if (!sawDone && buffer.trim()) {
      const chunk = chunkFromBlock(buffer);
      if (chunk) { full += chunk; await onDelta(chunk); }
    }
  } catch (e) {
    if (e instanceof SparkError) throw e;
    const code = e && e.name === 'AbortError' ? 'spark_timeout' : 'spark_network_error';
    throw new SparkError(code, `Spark stream failed mid-response (${code}).`);
  } finally {
    clearTimeout(to);
    try { reader.releaseLock(); } catch (e) { /* already released */ }
  }

  if (!full.trim()) {
    throw new SparkError('spark_bad_response', 'Spark API stream returned no message content.');
  }
  return full;
}

// The declaration rides on the functions themselves so the injected-client seam
// in scribe.analyze() reads it the same way it reads any client's.
chatCompletion.transport = TRANSPORT;
chatCompletionWithUsage.transport = TRANSPORT;
chatCompletionStream.transport = TRANSPORT;

module.exports = { chatCompletion, chatCompletionWithUsage, chatCompletionStream, isConfigured, SparkError, TRANSPORT };
