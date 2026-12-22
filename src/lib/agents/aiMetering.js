'use strict';
// Real AI cost metering for the social drafter (prep 2026-12-22).
// Tokens and model come from the provider response. Cost in cents
// is computed ONLY from prices Michael sets in config together with
// where those prices came from; there is no price table in this
// codebase and none is invented here. Without priced config the
// cost is UNKNOWN, stated as unknown, never $0, and the hard
// per-day call-count limit is the binding limit instead of the
// dollar cap. Counts only: no draft text, no addresses, ever.
// A price counts only when it is present and plainly a number
// above zero. Blank, whitespace-only, zero, negative, or junk
// values (a typo in config) mean NO price: cost unknown, never a
// half-priced undercount. Number('') is 0, so emptiness is
// checked before any numeric conversion.
function parsePrice(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || !/^[0-9]+(\.[0-9]+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function priceConfig(env = process.env) {
  const input = parsePrice(env.MANNA_AI_INPUT_CENTS_PER_1M_TOKENS);
  const output = parsePrice(env.MANNA_AI_OUTPUT_CENTS_PER_1M_TOKENS);
  const source = String(env.MANNA_AI_PRICE_SOURCE || '').trim().slice(0, 200);
  if (!source || input === null || output === null) return null;
  return { input_cents_per_1m: input, output_cents_per_1m: output, source };
}
function tokenCount(u, names) {
  for (const n of names) {
    if (u && Number.isFinite(Number(u[n])) && u[n] !== null && u[n] !== '') {
      return Math.max(0, Math.floor(Number(u[n])));
    }
  }
  return null;
}
// Normalize one model call's usage. Accepts the shapes already in
// this codebase (tokens_in/tokens_out, optional ai_cost_cents from
// a metered seam) and the provider shape (prompt_tokens /
// completion_tokens). metered = real token counts came back.
// cost_known = a trustworthy cent figure exists for this call.
function normalizeUsage(out, env = process.env) {
  const u = out && out.usage ? out.usage : null;
  const tokensIn = tokenCount(u, ['tokens_in', 'prompt_tokens', 'input_tokens']);
  const tokensOut = tokenCount(u, ['tokens_out', 'completion_tokens', 'output_tokens']);
  const model = (u && u.ai_model) || (out && out.ai_model) || null;
  const metered = tokensIn !== null && tokensOut !== null && (tokensIn + tokensOut) > 0;
  let cents = null; let costSource = null;
  if (u && u.metered && Number.isFinite(Number(u.ai_cost_cents)) &&
      u.ai_cost_cents !== null && Number(u.ai_cost_cents) >= 0) {
    cents = Math.round(Number(u.ai_cost_cents)); costSource = 'reported';
  } else if (metered) {
    const price = priceConfig(env);
    if (price) {
      const raw = (tokensIn * price.input_cents_per_1m +
        tokensOut * price.output_cents_per_1m) / 1000000;
      // Round UP so a priced call never records as $0 and the cap
      // errs on the safe side. The overstatement is under 1 cent.
      cents = Math.max(1, Math.ceil(raw)); costSource = price.source;
    }
  }
  return {
    tokens_in: metered ? tokensIn : 0,
    tokens_out: metered ? tokensOut : 0,
    ai_model: model ? String(model).slice(0, 80) : null,
    ai_cost_cents: cents,
    cost_known: cents !== null,
    cost_source: costSource,
    metered,
  };
}
function meteringLabel(today, env = process.env) {
  const price = priceConfig(env);
  if (!today || !today.calls) {
    return price
      ? 'AI cost metered from real token counts, priced from: ' + price.source + '.'
      : 'AI tokens are counted, but no token price is set, so dollar cost is unknown (not $0). The daily call limit is the binding limit.';
  }
  if (today.unmetered_runs) {
    return 'Some AI calls today returned no token counts: those are unmetered, cost unknown (not $0). The daily call limit is the binding limit.';
  }
  if (today.cost_unknown_runs) {
    return 'AI tokens counted today (' + (today.tokens_in + today.tokens_out) +
      '), dollar cost unknown (not $0): no token price is set. The daily call limit is the binding limit.';
  }
  return 'AI cost today metered from real token counts: ' +
    today.ai_cost_cents + ' cents.';
}
module.exports = { priceConfig, normalizeUsage, meteringLabel };
