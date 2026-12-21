'use strict';
// Step 2: Scribe front door. User describes the contact type in plain
// words; Scribe turns it into a clear collector job and repeats it back.
// NOTHING starts until the user says yes: a proposed job is stored
// paused with confirmed_at NULL, and canRun() is false until confirmed
// AND the kill switches are on (they stay OFF; collector is step 3).
const A = require('./automationStepA');
const PLATFORMS = ['youtube', 'instagram', 'tiktok', 'facebook', 'x', 'linkedin', 'podcast'];
const LANGS = { english: 'en', spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', tagalog: 'tl', romanian: 'ro', indonesian: 'id' };

function parseJob(words) {
  const w = String(words || '').trim();
  if (!w || w.length > 500) throw Object.assign(new Error('words required'), { code: 'bad_words' });
  const low = w.toLowerCase();
  const niche = /faith|christian|pastor|church|ministry|bible/.test(low) ? 'faith-based' : 'as described';
  const platforms = PLATFORMS.filter(p => low.includes(p));
  const languages = Object.keys(LANGS).filter(k => low.includes(k)).map(k => LANGS[k]);
  const size = /nano|micro|small/.test(low) ? 'small (nano/micro)'
    : /macro|large|big/.test(low) ? 'large (macro)' : 'all follower sizes';
  // Contact type stays Michael's open question: default none contacted.
  // Only an explicit ask in the user's own words changes it.
  const contact_type = /public email/.test(low) ? 'public_email'
    : /business email/.test(low) ? 'business_email'
    : /contact form/.test(low) ? 'contact_form'
    : /handle only|handles only/.test(low) ? 'handle_only' : 'none';
  return {
    words: w, niche, size,
    platforms: platforms.length ? platforms : 'all platforms',
    languages: languages.length ? languages : 'supported languages',
    contact_type,
  };
}
function repeatBack(job) {
  const plat = Array.isArray(job.platforms) ? job.platforms.join(', ') : job.platforms;
  const lang = Array.isArray(job.languages) ? job.languages.join(', ') : job.languages;
  const contact = job.contact_type === 'none'
    ? 'Contact type: not chosen yet, so nobody is contacted.'
    : 'Contact type: ' + job.contact_type.replace('_', ' ') + '.';
  return 'Here is the job I heard: collect ' + job.niche + ' contacts, ' + job.size +
    ', on ' + plat + ', in ' + lang + '. ' + contact +
    ' Nothing starts until you say yes.';
}
function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function propose(db, t, words) {
  const job = parseJob(words);
  const r = db.prepare("INSERT INTO automation_instructions(tenant_id,words,status,job_json) VALUES(?,?,'paused',?)")
    .run(t, job.words, JSON.stringify(job));
  audit(db, t, 'scribe_job_proposed', job.words);
  const row = db.prepare('SELECT * FROM automation_instructions WHERE id=?').get(r.lastInsertRowid);
  return { instruction: row, job, repeat: repeatBack(job), started: false };
}
function confirm(db, t, id, yes) {
  const cur = db.prepare('SELECT * FROM automation_instructions WHERE id=? AND tenant_id=?').get(id, t);
  if (!cur) return null;
  if (yes !== true) { audit(db, t, 'scribe_job_not_confirmed', String(id)); return { instruction: cur, started: false }; }
  if (!cur.job_json) { audit(db, t, 'scribe_job_confirm_refused_no_job', String(id)); return { instruction: cur, started: false, error: 'no_job' }; }
  db.prepare("UPDATE automation_instructions SET status='active',confirmed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=?").run(id);
  audit(db, t, 'scribe_job_confirmed', String(id));
  return { instruction: db.prepare('SELECT * FROM automation_instructions WHERE id=?').get(id), started: false,
    note: 'Job approved. Collector is not built yet and kill switches are OFF, so nothing runs yet.' };
}
// A collector job may run only when confirmed AND switches allow AND
// spend cap is set (null = do not run, never unlimited).
function canRun(db, t, row, env = process.env) {
  if (!row || !row.confirmed_at || row.status !== 'active') return false;
  const sw = A.switches(env);
  if (!sw.master || !sw.collect) return false;
  return A.spendCapAllowsRun(A.settings(db, t));
}
function getPreferences(db, t) {
  db.prepare('INSERT OR IGNORE INTO automation_preferences(tenant_id) VALUES(?)').run(t);
  const r = db.prepare('SELECT platforms,tone,frequency,time_of_day FROM automation_preferences WHERE tenant_id=?').get(t);
  const missing = ['platforms', 'tone', 'frequency', 'time_of_day'].filter(k => !r[k]);
  return { ...r, missing,
    ask: missing.length ? 'Scribe asks: ' + missing.map(k => k.replace('_', ' ')).join(', ') + '?' : null };
}
function savePreferences(db, t, p) {
  const clean = {};
  for (const k of ['platforms', 'tone', 'frequency', 'time_of_day']) {
    if (p && p[k] !== undefined) clean[k] = String(p[k]).trim().slice(0, 200) || null;
  }
  db.prepare('INSERT OR IGNORE INTO automation_preferences(tenant_id) VALUES(?)').run(t);
  for (const [k, v] of Object.entries(clean)) {
    db.prepare('UPDATE automation_preferences SET ' + k + '=? WHERE tenant_id=?').run(v, t);
  }
  audit(db, t, 'scribe_preferences_saved', Object.keys(clean).join(','));
  return getPreferences(db, t);
}
module.exports = { parseJob, repeatBack, propose, confirm, canRun, getPreferences, savePreferences };
