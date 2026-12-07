'use strict';
/**
 * AI assistant API — the in-product marketing co-pilot.
 *
 *   GET  /api/assistant/status          -> { provider: 'Muse'|'insights', ... }
 *   POST /api/assistant/chat  { message, history? }
 *        -> { ok, reply, provider }
 *   POST /api/assistant/chat  { message, history?, stream: true }
 *        -> application/x-ndjson stream: {type:'delta',text} lines,
 *           then one {type:'done', ok, reply, provider, model} line
 *           (or {type:'error', error} if the stream itself fails).
 *           The dashboard chat renders deltas as they arrive instead
 *           of waiting for the whole answer (2026-12-06 speed fix).
 *
 * Tenant-scoped by construction: the assistant only receives the context
 * snapshot built from req.tdb. Rate-limited tightly (LLM calls cost money
 * when keyed; the insight engine is cheap but still bounded).
 */
const express = require('express');
const rateLimit = require('express-rate-limit');
const assistant = require('../lib/assistant');

const router = express.Router();

const chatLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,                  // 60 messages/hour per IP
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { ok: false, error: 'too_many_requests' },
});

router.get('/status', (req, res) => {
  res.json(assistant.status());
});

router.post('/chat', chatLimiter, async (req, res) => {
  const { message, history, stream } = req.body || {};
  if (typeof message !== 'string' || message.trim().length === 0) {
    return res.status(400).json({ ok: false, error: 'message_required' });
  }
  if (message.length > 2000) {
    return res.status(400).json({ ok: false, error: 'message_too_long', max: 2000 });
  }
  if (history !== undefined && !Array.isArray(history)) {
    return res.status(400).json({ ok: false, error: 'invalid_history' });
  }

  if (stream === true) {
    // NDJSON stream. Headers go out before the model is called so the
    // client can start rendering immediately; from here on, failures
    // ride the stream as an error event (the status is already 200).
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    let clientGone = false;
    req.on('close', () => { clientGone = true; });
    const emit = async (evt) => {
      if (clientGone || res.writableEnded) return;
      try {
        res.write(JSON.stringify(evt) + '\n');
        if (typeof res.flush === 'function') res.flush();
      } catch (e) { clientGone = true; }
    };
    try {
      await assistant.chatStream(message.trim(), req.tdb, history || [], undefined, emit);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error('[assistant/chat stream]', e);
      await emit({ type: 'error', error: 'server_error' });
    }
    if (!res.writableEnded) res.end();
    return;
  }

  try {
    const result = await assistant.chat(message.trim(), req.tdb, history || []);
    res.json({ ok: true, reply: result.reply, provider: result.provider, model: result.model || undefined });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[assistant/chat]', e);
    res.status(500).json({ ok: false, error: 'server_error' });
  }
});

module.exports = router;
