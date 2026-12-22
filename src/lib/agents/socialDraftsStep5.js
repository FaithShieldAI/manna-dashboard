'use strict';
// Step 5: social draft maker, server-side inside Manna only.
// DRAFTS ONLY: nothing posts, nothing is sent, no platform is touched.
// Kill switches OFF by default: MANNA_AUTOMATION and MANNA_AUTO_SOCIAL
// must both equal '1'. Per-tier daily limits: Starter off, Heavy 10
// 3/day, Heavy 30 6/day. The house tenant (1) is exempt from tier
// lookup (its stored plan is the seed default, not a bought tier) and
// gets the Heavy 30 limit (Michael confirmed Dec 22, 2026). Every other unknown or
// unlisted plan is off. pro/influencer/agency: Heavy 10 limits
// (Michael ruled Dec 22, 2026).
// Wording rule: drafts may state ONLY the proven facts in PROGRAMS
// below. Manna prices are NOT stated (price_label null) until the
// pricing package lands: Michael decided customers start at regular
// price and which price is charged today is unconfirmed, so the sale
// labels in plans.js must not be quoted. FaithShield $8.99 is proven.
// A post-check rejects any draft carrying a banned claim word, a
// money amount that is not the program's proven price, any
// percentage claim, or any URL or bare domain, so an invented claim
// never reaches the approval pool. V3 (Claude red team 3 gaps): the
// check runs on normalized text (zero-width stripped, fullwidth and
// look-alike letters folded, spaced-out letters collapsed) so
// 'f r e e', 'get-rich', 'No. 1' and 'example.com' cannot slip past.
const A = require('./automationStepA');
const C = require('./collectorStep3');
const T = require('./tenantAgentsStep7');
const M = require('./aiMetering');
const HOUSE = 1;
// Michael Dec 22, 2026: pro/influencer/agency = Heavy 10 (3/day).
const TIER_LIMITS = { starter: 0, heavy10: 3, heavy30: 6, pro: 3, influencer: 3, agency: 3 };
const HOUSE_LIMIT = 6;
const PLATFORMS = ['youtube', 'instagram', 'tiktok', 'facebook', 'x',
  'linkedin', 'podcast', 'telegram', 'rumble', 'truthsocial'];
// Proven program facts, from live code only:
// - FaithShield AI $8.99/mo: src/lib/faithshieldSubs.js (live price).
// - Manna tiers: price_label null ON PURPOSE. plans.js labels are the
//   sale shelf; Michael decided regular monthly to start, sale only
//   for a year paid up front, and today's charged price is
//   unconfirmed. No Manna price in drafts until the pricing package.
// - Armor Bearer: name is all over live code; no price in code, so
//   price_label null = drafts must not state a price.
// Two Fishes / FlexCare 365 prices are NOT in this codebase, so they
// are not offered here until a proven source lands in code.
const PROGRAMS = {
  faithshield_ai: { key: 'faithshield_ai', name: 'FaithShield AI',
    price_label: '$8.99/mo', source: 'src/lib/faithshieldSubs.js' },
  manna_starter: { key: 'manna_starter', name: 'Manna Starter',
    price_label: null, source: 'name in live code; price withheld until pricing package' },
  manna_heavy10: { key: 'manna_heavy10', name: 'Manna Heavy 10',
    price_label: null, source: 'name in live code; price withheld until pricing package' },
  manna_heavy30: { key: 'manna_heavy30', name: 'Manna Heavy 30',
    price_label: null, source: 'name in live code; price withheld until pricing package' },
  armor_bearer: { key: 'armor_bearer', name: 'Armor Bearer',
    price_label: null, source: 'name in live code; price unknown' },
};

function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function settings(db, t) {
  A.settings(db, t); // ensures row
  return db.prepare('SELECT * FROM automation_settings WHERE tenant_id=?').get(t);
}
function preferences(db, t) {
  db.prepare('INSERT OR IGNORE INTO automation_preferences(tenant_id) VALUES(?)').run(t);
  return db.prepare('SELECT platforms,tone,frequency,time_of_day,program FROM automation_preferences WHERE tenant_id=?').get(t);
}
function saveProgram(db, t, program) {
  const key = String(program || '').trim().toLowerCase();
  if (key && !PROGRAMS[key]) throw Object.assign(new Error('program'), { code: 'bad_program' });
  preferences(db, t);
  db.prepare('UPDATE automation_preferences SET program=? WHERE tenant_id=?').run(key || null, t);
  audit(db, t, 'social_program_saved', key || 'cleared');
  return preferences(db, t);
}
function firstRunOk(db, t, by) {
  settings(db, t);
  db.prepare("UPDATE automation_settings SET social_first_run_ok_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),social_first_run_ok_by=? WHERE tenant_id=?")
    .run(String(by || 'michael').slice(0, 60), t);
  audit(db, t, 'social_first_run_ok', null);
  return settings(db, t);
}
// Plan from the tenants row; opts.plan is a test seam. Unknown plan
// (no row, no table, unlisted key) = off, fail closed. House exempt.
function planFor(db, t, opts = {}) {
  if (t === HOUSE) return 'house';
  if (opts.plan) return String(opts.plan).toLowerCase();
  try {
    const r = db.prepare('SELECT plan FROM tenants WHERE id=?').get(t);
    return r && r.plan ? String(r.plan).toLowerCase() : 'unknown';
  } catch (e) { return 'unknown'; }
}
function tierLimit(plan) {
  if (plan === 'house') return HOUSE_LIMIT;
  return Object.prototype.hasOwnProperty.call(TIER_LIMITS, plan) ? TIER_LIMITS[plan] : 0;
}
function parsePlatforms(raw) {
  const low = String(raw || '').toLowerCase();
  return PLATFORMS.filter(p => new RegExp('\\b' + p + '\\b').test(low));
}
// "3/day", "twice a day", "daily", "every other day", "weekly" ->
// drafts allowed today. Unparseable = no frequency cap beyond tier.
function frequencyPerDay(raw) {
  const s = String(raw || '').toLowerCase();
  const n = s.match(/(\d+)\s*(?:x|times?)?\s*(?:\/|per\s+|a\s+)day/);
  if (n) return Math.max(0, parseInt(n[1], 10));
  if (/twice/.test(s)) return 2;
  if (/every other day|alternate/.test(s)) return 1; // run-day check is the user's call; cap 1
  if (/weekly|once a week/.test(s)) return 1;
  if (/daily|every day|once a day/.test(s)) return 1;
  return null;
}
// "9am", "9:30 am", "14:00" -> Pacific minutes after midnight, or null.
function parseTimeOfDay(raw) {
  const s = String(raw || '').trim().toLowerCase();
  let m = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/);
  if (m) {
    let h = parseInt(m[1], 10) % 12;
    if (m[3] === 'pm') h += 12;
    return h * 60 + parseInt(m[2] || '0', 10);
  }
  m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m && +m[1] < 24 && +m[2] < 60) return (+m[1]) * 60 + (+m[2]);
  return null;
}
function pacificMinutes(now) {
  const parts = {};
  for (const x of new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles',
    hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(now)) {
    parts[x.type] = x.value;
  }
  return (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10);
}
// Gate check, in order. Pure/read-only apart from ensuring rows exist.
function gate(db, t, env = process.env, now = new Date(), opts = {}) {
  const sw = A.switches(env);
  if (!sw.master || !sw.social) return { ok: false, reason: 'kill_switch_off' };
  const tg = T.gateTenant(db, t, opts); // Step 7: plan + per-customer opt-in
  if (!tg.ok) return { ok: false, reason: tg.reason, plan: tg.plan };
  const plan = tg.plan;
  const limit = tg.limits.social_per_day;
  if (!limit) return { ok: false, reason: 'tier_off', plan };
  const s = settings(db, t);
  if (!A.spendCapAllowsRun(s)) return { ok: false, reason: 'spend_cap_not_set', plan };
  if (!s.social_first_run_ok_at) return { ok: false, reason: 'first_run_waiting_ok', plan };
  if (s.weekdays_only && C.pacificDay(now).weekend) return { ok: false, reason: 'weekend_weekdays_only', plan };
  const prefs = preferences(db, t);
  const program = prefs.program && PROGRAMS[prefs.program] ? PROGRAMS[prefs.program] : null;
  if (!program) return { ok: false, reason: 'program_not_chosen', plan };
  const platforms = parsePlatforms(prefs.platforms);
  if (!platforms.length) return { ok: false, reason: 'platforms_not_chosen', plan };
  const at = parseTimeOfDay(prefs.time_of_day);
  if (at !== null && pacificMinutes(now) < at) return { ok: false, reason: 'waiting_posting_time', plan };
  return { ok: true, plan, limit, settings: s, prefs, program, platforms };
}
// Metered AI spend today across every lane, for the one user cap.
function spentTodayCents(db, t, day) {
  let total = 0; let unmetered = 0;
  for (const table of ['automation_collect_runs', 'automation_enrich_runs', 'automation_social_runs']) {
    try {
      const r = db.prepare('SELECT COALESCE(SUM(ai_cost_cents),0) c, COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) u FROM ' + table + ' WHERE tenant_id=? AND run_day=?').get(t, day);
      total += r.c; unmetered += r.u;
    } catch (e) { /* lane table absent in some trees */ }
  }
  let costUnknown = 0;
  try {
    costUnknown = db.prepare('SELECT COALESCE(SUM(CASE WHEN cost_known=0 THEN 1 ELSE 0 END),0) u FROM automation_social_runs WHERE tenant_id=? AND run_day=?').get(t, day).u;
  } catch (e) { /* pre-061 tree */ }
  return { cents: total, unmetered_runs: unmetered, cost_unknown_runs: costUnknown };
}
// Text normalization for the post-check only (the pooled draft body
// is never rewritten). NFKC folds fullwidth letters/digits and
// ligatures; zero-width and soft-hyphen characters are stripped;
// unicode dashes become '-'; Cyrillic/Greek look-alike letters fold
// to the Latin letter they imitate; accents are stripped so an
// accented spelling of a banned word still matches.
const LOOKALIKES = {
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p',
  '\u0441': 'c', '\u0443': 'y', '\u0445': 'x', '\u0456': 'i',
  '\u0458': 'j', '\u0455': 's', '\u04BB': 'h', '\u043A': 'k',
  '\u043C': 'm', '\u043D': 'h', '\u0442': 't', '\u0432': 'b',
  '\u0501': 'd',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K',
  '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P',
  '\u0421': 'C', '\u0422': 'T', '\u0425': 'X', '\u0406': 'I',
  '\u0408': 'J', '\u0405': 'S', '\u04BA': 'H',
  '\u03B1': 'a', '\u03B5': 'e', '\u03B7': 'n', '\u03B9': 'i',
  '\u03BA': 'k', '\u03BC': 'u', '\u03BD': 'v', '\u03BF': 'o',
  '\u03C1': 'p', '\u03C4': 't', '\u03C5': 'u', '\u03C7': 'x',
  '\u03C9': 'w', '\u03F2': 'c',
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0397': 'H',
  '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N',
  '\u039F': 'O', '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y',
  '\u03A7': 'X', '\u03A9': 'W', '\u0396': 'Z',
  '\u0251': 'a', '\u0131': 'i', '\u2113': 'l', '\u017F': 's',
};
function normalizeForCheck(text) {
  let s = String(text || '').normalize('NFKC');
  s = s.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\u00AD]/g, '');
  s = s.replace(/[\u2010-\u2015\u2212]/g, '-');
  s = s.replace(/_/g, ' ');
  s = s.replace(/[^\x00-\x7F]/g, ch => LOOKALIKES[ch] || ch);
  s = s.normalize('NFD').replace(/[\u0300-\u036F]/g, '');
  return s;
}
// Collapse runs of 3+ single letters split by spaces, dots or
// hyphens ('f r e e' -> 'free', 'g e t  r i c h' -> 'getrich').
// Ordinary prose ('I am a pastor', 'e.g. this') has no such run.
function collapseSpacedLetters(s) {
  return s.replace(/(?:\b[A-Za-z](?:[ ]+|[.\-])){2,}[A-Za-z]\b/g,
    m => m.replace(/[^A-Za-z]/g, ''));
}
function checkForms(text) {
  const norm = normalizeForCheck(text);
  return [norm, collapseSpacedLetters(norm)];
}
// Banned-claims post-check (Claude red team, Step 5 v2; v3 adds
// get-rich / No. 1 / number one and normalized forms). Whole-word /
// whole-phrase, case-insensitive; common inflections included so
// 'guaranteed'/'earnings'/'doubled' cannot slip past. 'freedom' and
// 'bestow' are not the banned words and pass. Multi-word phrases
// allow a hyphen, a space, or nothing between the words, so the
// collapsed spaced-letter form ('getrich') still matches.
const BANNED_CLAIMS = [
  /\bfree\b/i, /\bguarantee[ds]?\b/i, /\bguaranteed\b/i,
  /\bunlimited\b/i, /\bbest\b/i, /#\s*1\b/,
  /\bno\.?\s*1\b/i, /\bn\s+o\.?\s*1\b/i,
  /\bnumber[-\s]*one\b/i, /\bnumber\s*1\b/i,
  /\bproven[-\s]*results\b/i, /\brisk[-\s]*free\b/i,
  /\bcure[sd]?\b/i, /\bcured\b/i,
  /\bearn(?:s|ed|ing|ings)?\b/i, /\bincome\b/i, /\bpassive\b/i,
  /\bget[-\s]*rich\b/i, /\blimited[-\s]*time\b/i, /\bdoubled\b/i,
];
function bannedClaim(text) {
  return checkForms(text).some(form =>
    BANNED_CLAIMS.some(re => re.test(form)));
}
// No-links check (v3): a bare domain gates as invented_link, same as
// a full URL. The last label must be a known ending (com, tech,
// church, ai, ...), so decimals ('8.99'), versions ('v1.2'),
// abbreviations ('e.g.') and file names ('plans.js') pass. Spaced
// forms ('example . com', 'example. com', 'example dot com') gate
// too; the spaced lists use unambiguous endings only, so an
// ordinary sentence ('Share the word. Life changes.') passes.
const DOMAIN_ENDINGS = 'com|net|org|edu|gov|mil|int|io|co|ai|app|' +
  'dev|tech|church|faith|ministry|bible|online|site|website|xyz|' +
  'info|biz|me|tv|cc|pro|name|mobi|asia|travel|jobs|tel|post|' +
  'love|life|live|world|today|news|media|digital|agency|' +
  'solutions|services|company|network|systems|technology|zone|' +
  'club|top|vip|fun|store|shop|blog|page|link|click|email|' +
  'group|team|work|works|social|marketing|museum|school|' +
  'education|academy|institute|foundation|charity|ngo|fyi|kids|' +
  'family|community|global|international|center|centre|support|' +
  'help|care|health|fitness|guru|expert|ninja|rocks|ly|to|is|' +
  'am|fm|im|gg|sh|us|uk|ca|au|nz|de|' +
  'fr|es|pt|it|nl|be|ch|at|se|no|dk|fi|ie|pl|ru|ua|jp|kr|cn|' +
  'in|br|mx|ar|cl|pe|za|ng|ke|eg|il|ae|sa|tr|id|my|sg|ph|vn|' +
  'th|hk|tw|eu';
const SPACED_ENDINGS = 'com|net|org|edu|gov|mil|int|app|dev|tech|' +
  'church|faith|ministry|bible|online|site|website|xyz|info|biz|' +
  'pro|name|mobi|asia|travel|jobs|tel|post|digital|agency|' +
  'solutions|services|company|network|systems|technology|zone|' +
  'club|top|vip|fun|store|shop|blog|page|link|email|group|team|' +
  'works|social|marketing|media';
const BARE_DOMAIN = new RegExp('\\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?' +
  '(?:\\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\\.(?:' +
  DOMAIN_ENDINGS + ')\\b', 'i');
const SPACED_DOMAIN = new RegExp('\\b[a-z][a-z0-9-]*\\s+\\.\\s*(?:' +
  SPACED_ENDINGS + ')\\b', 'i');
// 'example. com': lowercase ending after the dot, which an ordinary
// next sentence does not have ('word. Life' passes).
const DOT_SPACE_DOMAIN = new RegExp('\\b[a-z][a-z0-9-]*\\.\\s+(?:' +
  SPACED_ENDINGS + '|io|co|ai|me|tv|cc|us|uk|eu)\\b');
const DOT_WORD_DOMAIN = new RegExp('\\b(?!(?:the|a|an|this|that)\\s+' +
  'dot\\b)[a-z][a-z0-9-]*\\s+dot\\s+(?:' + SPACED_ENDINGS +
  '|io|co|ai|me|tv|us|uk|eu)\\b', 'i');
function hasLink(text) {
  return checkForms(text).some(form =>
    /https?:\/\/|\bwww[.\s]/i.test(form) || BARE_DOMAIN.test(form) ||
    SPACED_DOMAIN.test(form) || DOT_SPACE_DOMAIN.test(form) ||
    DOT_WORD_DOMAIN.test(form));
}
function buildPrompt(program, platform, prefs) {
  const facts = ['Program name: ' + program.name + '.'];
  facts.push(program.price_label
    ? 'Proven price, the only price you may state: ' + program.price_label + '.'
    : 'Do not state any price.');
  const system = 'You write ONE short social post draft. Hard rules: state only ' +
    'the proven facts given; invent no features, claims, results, testimonials, ' +
    'statistics, percentages, discounts, or links; never use the words free, ' +
    'guarantee, unlimited, best, #1, proven results, risk-free, cure, earn, ' +
    'income, passive, get rich, get-rich, No. 1, number one, limited time, or doubled; ' +
    'if a fact is not given, leave ' +
    'it out. Plain words. No hashtags unless the tone asks for them.';
  const user = facts.join(' ') + ' Platform: ' + platform + '.' +
    (prefs.tone ? ' Tone the user asked for: ' + String(prefs.tone).slice(0, 200) + '.' : '') +
    ' Write the draft only, nothing else.';
  return { system, user };
}
// Post-check: banned claim / invented money/percent/link never
// reaches the pool. Banned claims gate as 'invented_claim', links
// and bare domains as 'invented_link'. Every check runs on the
// normalized forms, so spacing, zero-width characters, fullwidth
// or look-alike letters cannot evade it. The body returned (and
// pooled) is the original text, unchanged.
function validateDraft(body, program) {
  const text = String(body || '').trim();
  if (!text || text.length > 2000) return { ok: false, reason: 'bad_length' };
  if (bannedClaim(text)) return { ok: false, reason: 'invented_claim' };
  if (hasLink(text)) return { ok: false, reason: 'invented_link' };
  const norm = normalizeForCheck(text);
  if (/\d+(?:\s*\.\s*\d+)?\s*%/.test(norm)) return { ok: false, reason: 'invented_percent' };
  const squeezed = norm.replace(/(\d)\s*\.\s*(\d)/g, '$1.$2');
  const money = squeezed.match(/\$\s?\d+(?:\.\d{2})?/g) || [];
  for (const m of money) {
    const amount = '$' + m.replace(/[$\s]/g, '');
    const allowed = program.price_label ? program.price_label.replace(/\/mo$/, '') : null;
    if (!allowed || amount !== allowed) return { ok: false, reason: 'invented_price' };
  }
  return { ok: true, text };
}
// Default drafter: Scribe's model path (sparkClient), metered
// since the 2026-12-22 metering prep: chatCompletionWithUsage
// returns the provider's real token counts and model name, which
// aiMetering records per tenant. Dollar cost is computed only
// from priced config with a stated source; without it cost is
// unknown, never $0, and the call-count limit binds. If an older
// client without the usage call is ever wired in, the run is
// honestly unmetered. Same prompt, model, temperature as before.
async function defaultDraft(program, platform, prefs) {
  const spark = require('../sparkClient');
  const config = require('../config');
  const p = buildPrompt(program, platform, prefs);
  const args = { system: p.system, user: p.user,
    maxTokens: 400, temperature: 0.5, model: config.sparkChatModel || undefined };
  if (typeof spark.chatCompletionWithUsage === 'function') {
    const r = await spark.chatCompletionWithUsage(args);
    return { text: r.text,
      usage: r.usage ? { tokens_in: r.usage.tokens_in,
        tokens_out: r.usage.tokens_out, ai_model: r.ai_model } : null,
      ai_model: r.ai_model };
  }
  const text = await spark.chatCompletion(args);
  return { text, usage: null, ai_model: config.sparkChatModel || config.sparkModel };
}
const inFlight = new Set();
async function runSocial(db, t, opts = {}) {
  if (inFlight.has(t)) return { ran: false, reason: 'already_running', drafted: 0 };
  inFlight.add(t);
  try { return await runSocialInner(db, t, opts); }
  finally { inFlight.delete(t); }
}
async function runSocialInner(db, t, opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || new Date();
  const day = C.pacificDay(now).day;
  const g = gate(db, t, env, now, opts);
  if (!g.ok) { audit(db, t, 'social_skipped', g.reason); return { ran: false, reason: g.reason, drafted: 0 }; }
  const spent = spentTodayCents(db, t, day);
  if (spent.cents >= g.settings.ai_spend_cap_cents) {
    audit(db, t, 'social_skipped', 'spend_cap_reached');
    return { ran: false, reason: 'spend_cap_reached', drafted: 0,
      metered_cost_cents_today: spent.cents, unmetered_runs_today: spent.unmetered_runs };
  }
  const already = db.prepare('SELECT 1 FROM automation_social_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  if (already) { audit(db, t, 'social_skipped', 'already_ran_today'); return { ran: false, reason: 'already_ran_today', drafted: 0 }; }
  const freq = frequencyPerDay(g.prefs.frequency);
  const count = Math.max(0, Math.min(g.limit, freq === null ? g.limit : freq));
  if (!count) { audit(db, t, 'social_skipped', 'frequency_zero'); return { ran: false, reason: 'frequency_zero', drafted: 0 }; }
  const draftFn = opts.draftFn || defaultDraft;
  const gated = {}; const rows = [];
  let tokensIn = 0; let tokensOut = 0; let cost = 0; let metered = true;
  let costKnown = true; let calls = 0; let model = null;
  const bump = k => { gated[k] = (gated[k] || 0) + 1; };
  for (let i = 0; i < count; i++) {
    // Cap with real numbers: once known spend today (every lane,
    // this tenant only) plus this run reaches the tenant's dollar
    // cap, no further model call is made. When cost is unknown
    // this cannot bind, and the tier call-count limit (count,
    // capped at Heavy10 3 / Heavy30 and house 6) is the limit.
    if (costKnown && spent.cents + cost >= g.settings.ai_spend_cap_cents) {
      bump('spend_cap_reached'); break;
    }
    const platform = g.platforms[i % g.platforms.length];
    let out;
    calls++;
    try { out = await draftFn(g.program, platform, g.prefs); }
    catch (e) { bump('draft_failed'); metered = false; costKnown = false; continue; }
    const u = M.normalizeUsage(out, env);
    tokensIn += u.tokens_in; tokensOut += u.tokens_out;
    if (!u.metered) metered = false; // any unmetered call taints the run
    if (u.cost_known) cost += u.ai_cost_cents; else costKnown = false;
    model = model || u.ai_model || null;
    const v = validateDraft(out && out.text, g.program);
    if (!v.ok) { bump(v.reason); continue; }
    rows.push({ platform, body: v.text });
  }
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const r of rows) {
      db.prepare('INSERT INTO automation_social_drafts(tenant_id,program,platform,body,run_day) VALUES(?,?,?,?,?)')
        .run(t, g.program.key, r.platform, r.body, day);
    }
    db.prepare('INSERT INTO automation_social_runs(tenant_id,run_day,drafted,gated_json,tokens_in,tokens_out,ai_model,ai_cost_cents,metered,calls,cost_known) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(t, day, rows.length, JSON.stringify(gated), tokensIn, tokensOut,
        model ? String(model).slice(0, 80) : null, costKnown ? cost : 0,
        metered ? 1 : 0, calls, costKnown ? 1 : 0);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) {}
    audit(db, t, 'social_write_failed', 'drafted=0');
    return { ran: false, reason: 'write_failed', drafted: 0 };
  }
  audit(db, t, 'social_daily', 'drafted=' + rows.length +
    ' gated=' + Object.values(gated).reduce((a, b) => a + b, 0) +
    ' calls=' + calls + ' tokens=' + (tokensIn + tokensOut) +
    ' ai_cents=' + (costKnown ? cost : 'unknown') +
    ' metered=' + (metered ? 1 : 0) + ' cost_known=' + (costKnown ? 1 : 0));
  return { ran: true, day, drafted: rows.length, gated, calls,
    tokens_in: tokensIn, tokens_out: tokensOut, ai_model: model,
    ai_cost_cents: costKnown ? cost : null, cost_known: costKnown,
    metered, posted: 0 };
}
function todayMetering(db, t, day) {
  try {
    return db.prepare('SELECT COALESCE(SUM(tokens_in),0) tokens_in,COALESCE(SUM(tokens_out),0) tokens_out,COALESCE(SUM(ai_cost_cents),0) ai_cost_cents,COALESCE(SUM(calls),0) calls,COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) unmetered_runs,COALESCE(SUM(CASE WHEN cost_known=0 THEN 1 ELSE 0 END),0) cost_unknown_runs FROM automation_social_runs WHERE tenant_id=? AND run_day=?').get(t, day);
  } catch (e) { // pre-061 tree: calls/cost_known not there yet
    const r = db.prepare('SELECT COALESCE(SUM(tokens_in),0) tokens_in,COALESCE(SUM(tokens_out),0) tokens_out,COALESCE(SUM(ai_cost_cents),0) ai_cost_cents,COALESCE(SUM(CASE WHEN metered=0 THEN 1 ELSE 0 END),0) unmetered_runs FROM automation_social_runs WHERE tenant_id=? AND run_day=?').get(t, day);
    return { ...r, calls: 0, cost_unknown_runs: r.unmetered_runs };
  }
}
function listDrafts(db, t, status) {
  const st = ['pooled', 'approved_queued', 'discarded'].includes(status) ? status : 'pooled';
  return db.prepare('SELECT id,program,platform,body,status,edited,run_day,created_at FROM automation_social_drafts WHERE tenant_id=? AND status=? ORDER BY id').all(t, st);
}
let timer = null;
function startSocialTimer(db, t, opts = {}) {
  if (timer) return timer;
  const tick = () => { runSocial(db, t, opts).catch(() => {}); };
  timer = setInterval(tick, opts.intervalMs || 60 * 60 * 1000);
  if (timer.unref) timer.unref();
  return timer;
}
function status(db, t, env = process.env, now = new Date(), opts = {}) {
  const s = settings(db, t);
  const prefs = preferences(db, t);
  const plan = planFor(db, t, opts);
  const day = C.pacificDay(now).day;
  return {
    switches: A.switches(env), gate: gate(db, t, env, now, opts),
    plan, tier_limit_per_day: tierLimit(plan),
    programs: Object.values(PROGRAMS).map(p => ({ key: p.key, name: p.name, price_label: p.price_label })),
    preferences: prefs,
    settings: { ai_spend_cap_cents: s.ai_spend_cap_cents,
      weekdays_only: !!s.weekdays_only, social_first_run_ok: !!s.social_first_run_ok_at },
    drafted_today: db.prepare('SELECT COALESCE(SUM(drafted),0) n FROM automation_social_runs WHERE tenant_id=? AND run_day=?').get(t, day).n,
    waiting: db.prepare("SELECT COUNT(*) n FROM automation_social_drafts WHERE tenant_id=? AND status='pooled'").get(t).n,
    today_metering: todayMetering(db, t, day),
    metering_label: M.meteringLabel(todayMetering(db, t, day), env),
    price_configured: !!M.priceConfig(env),
    note: 'Drafts only. Nothing posts.',
  };
}
module.exports = { gate, runSocial, firstRunOk, saveProgram, preferences,
  listDrafts, status, startSocialTimer, validateDraft, buildPrompt,
  parsePlatforms, frequencyPerDay, parseTimeOfDay, planFor, tierLimit,
  PROGRAMS, TIER_LIMITS, BANNED_CLAIMS, bannedClaim,
  normalizeForCheck, collapseSpacedLetters, hasLink };
