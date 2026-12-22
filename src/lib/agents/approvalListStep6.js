'use strict';
// Step 6: one daily approval list, server-side inside Manna only.
// The list gathers, tenant-scoped and shown FULL:
//   social_draft - Step 5 drafts (automation_social_drafts, pooled)
//   social_post  - Scribe social post drafts (scribe_drafts,
//                  draft_type='social_post', status='draft')
//   email        - Scribe email campaign drafts (scribe_drafts,
//                  draft_type='email_campaign', status='draft') plus
//                  automation_email_drafts (pooled), the holding
//                  table a future email maker must write to so every
//                  email to be sent passes this list first.
// Approve / edit / reject per item. Approve marks approved/queued
// ONLY: there is deliberately no send or post execution in this
// module (no mailer, no platform call, no fetch), so nothing leaves
// Manna from an approval. Wiring an executor to approved_queued is a
// later, separately approved step. Mutations require the master kill
// switch MANNA_AUTOMATION='1', same rule as the pool decisions; the
// list itself is readable while OFF so Michael can review first.
// Counts only in audit: bodies/subjects live in their tables and on
// the owner's own screen, never in audit detail. Email items carry a
// recipient COUNT plus, for the tenant owner/admin only, a masked
// sample of at most 3 (j***@example.com). Full addresses are never
// stored in automation_email_drafts, never returned, never logged.
// Queued only (Michael, Dec 22): approving a Scribe email draft here
// marks it approved/queued ONLY. It does not call scribeCarry, does
// not create an Email-tab campaign record, and sends nothing. The
// Scribe screen's own approve door is the one that carries to the
// Email tab; this list deliberately does not.
const A = require('./automationStepA');
const C = require('./collectorStep3');
const D = require('./socialDraftsStep5');
const QUEUED_ONLY_NOTE = 'Approving here queues it only. It does not send the email, and it does not put it in the Email tab.';
const LANES_NOTE = 'This list gates the automation lanes only. Older email and posting routes are not gated by this list yet.';
const SAMPLE_CAP = 3;
// j***@example.com: first letter + domain, enough to sanity-check
// who it goes to, never the full address. Bad input masks to null.
function maskAddress(a) {
  const s = String(a || '').trim().toLowerCase();
  const m = s.match(/^([a-z0-9])[^@\s]*@([a-z0-9.-]+\.[a-z]{2,})$/);
  return m ? m[1] + '***@' + m[2] : null;
}
function maskSample(addrs) {
  if (!Array.isArray(addrs)) return [];
  const out = [];
  for (const a of addrs) {
    const m = maskAddress(a);
    if (m && !out.includes(m)) out.push(m);
    if (out.length >= SAMPLE_CAP) break;
  }
  return out;
}
// Sample is owner/admin of THIS tenant only. No viewer, a viewer
// role, or another tenant's viewer gets no sample (fail closed).
function canSeeSample(t, viewer) {
  return !!viewer && Number(viewer.tenant_id) === Number(t)
    && (viewer.role === 'owner' || viewer.role === 'admin');
}
// Recipients a Scribe draft may carry in its payload, if any. Read
// defensively; only the masked sample ever leaves this module.
function scribeRecipients(payloadJson) {
  let p; try { p = JSON.parse(payloadJson || '{}'); } catch (e) { return { count: null, sample: [] }; }
  const d = (p && p.recommendation && p.recommendation.draft) || {};
  const arr = Array.isArray(p.recipients) ? p.recipients
    : Array.isArray(d.recipients) ? d.recipients : null;
  const n = Number.isInteger(p.recipient_count) ? p.recipient_count
    : Number.isInteger(d.recipient_count) ? d.recipient_count
    : arr ? arr.length : null;
  return { count: n, sample: arr ? maskSample(arr) : [] };
}

function audit(db, t, a, d) { db.prepare('INSERT INTO automation_audit(tenant_id,action,detail) VALUES(?,?,?)').run(t, a, d || null); }
function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
// Pacific day of an ISO timestamp, for the daily grouping.
function pacificDayOf(iso) {
  const d = new Date(iso);
  if (isNaN(d)) return null;
  return C.pacificDay(d).day;
}
function list(db, t, now = new Date(), opts = {}) {
  const seeSample = canSeeSample(t, opts.viewer);
  const today = C.pacificDay(now).day;
  const items = [];
  for (const r of db.prepare(
    "SELECT id,program,platform,body,edited,run_day,created_at FROM automation_social_drafts WHERE tenant_id=? AND status='pooled' ORDER BY id").all(t)) {
    items.push({ kind: 'social_draft', id: r.id, title: r.platform + ' · ' + r.program,
      body: r.body, edited: !!r.edited, day: r.run_day, created_at: r.created_at });
  }
  if (tableExists(db, 'scribe_drafts')) {
    for (const r of db.prepare(
      "SELECT id,draft_type,title,body,payload_json,created_at FROM scribe_drafts WHERE tenant_id=? AND status='draft' AND draft_type IN ('social_post','email_campaign') ORDER BY id").all(t)) {
      const isEmail = r.draft_type === 'email_campaign';
      const rec = isEmail ? scribeRecipients(r.payload_json) : { count: null, sample: [] };
      items.push({ kind: isEmail ? 'email' : 'social_post',
        id: r.id, source: 'scribe', title: r.title, body: r.body || '',
        ...(isEmail ? { recipient_count: rec.count,
          recipient_sample_masked: seeSample ? rec.sample : [],
          queued_only_note: QUEUED_ONLY_NOTE } : {}),
        edited: false, day: pacificDayOf(r.created_at), created_at: r.created_at });
    }
  }
  const emailCols = db.prepare('PRAGMA table_info(automation_email_drafts)').all().map(c => c.name);
  const sampleCol = emailCols.includes('recipient_sample_masked')
    ? 'recipient_sample_masked' : "'[]' AS recipient_sample_masked";
  for (const r of db.prepare(
    `SELECT id,subject,body,recipient_count,${sampleCol},edited,run_day,created_at FROM automation_email_drafts WHERE tenant_id=? AND status='pooled' ORDER BY id`).all(t)) {
    let sample = [];
    try { sample = JSON.parse(r.recipient_sample_masked || '[]'); } catch (e) { sample = []; }
    // Re-mask on the way out: even a tampered stored value can never
    // render a full address.
    sample = maskSample(Array.isArray(sample) ? sample : []);
    items.push({ kind: 'email', id: r.id, source: 'automation', title: r.subject,
      body: r.body, recipient_count: r.recipient_count,
      recipient_sample_masked: seeSample ? sample : [],
      queued_only_note: QUEUED_ONLY_NOTE, edited: !!r.edited,
      day: r.run_day || pacificDayOf(r.created_at), created_at: r.created_at });
  }
  for (const it of items) it.carryover = it.day !== today;
  const counts = { social_draft: 0, social_post: 0, email: 0, total: items.length,
    today: items.filter(i => !i.carryover).length,
    carryover: items.filter(i => i.carryover).length };
  for (const it of items) counts[it.kind]++;
  return { day: today, counts, items,
    note: QUEUED_ONLY_NOTE + ' Nothing sends or posts from this list. ' + LANES_NOTE };
}
// Where each kind lives. Email has two homes; the source field the
// list handed out says which. Default email source is automation.
function locate(db, t, kind, id, source) {
  if (kind === 'social_draft') {
    const r = db.prepare('SELECT * FROM automation_social_drafts WHERE id=? AND tenant_id=?').get(id, t);
    return r ? { row: r, pending: r.status === 'pooled' } : null;
  }
  if (kind === 'social_post' || (kind === 'email' && source === 'scribe')) {
    if (!tableExists(db, 'scribe_drafts')) return null;
    const want = kind === 'social_post' ? 'social_post' : 'email_campaign';
    const r = db.prepare('SELECT * FROM scribe_drafts WHERE id=? AND tenant_id=? AND draft_type=?').get(id, t, want);
    return r ? { row: r, pending: r.status === 'draft' } : null;
  }
  if (kind === 'email') {
    const r = db.prepare('SELECT * FROM automation_email_drafts WHERE id=? AND tenant_id=?').get(id, t);
    return r ? { row: r, pending: r.status === 'pooled' } : null;
  }
  return null;
}
function decide(db, t, kind, id, action, opts = {}) {
  const env = opts.env || process.env;
  if (!A.switches(env).master) return { ok: false, error: 'automation_off', detail: 'Master switch off: nothing executes.' };
  if (!['approve', 'reject'].includes(action)) return { ok: false, error: 'bad_action' };
  const found = locate(db, t, kind, id, opts.source);
  if (!found) return { ok: false, error: 'not_found' };
  if (!found.pending) return { ok: false, error: 'already_decided' };
  const by = String(opts.by || 'michael').slice(0, 60);
  let changes = 0;
  if (kind === 'social_draft') {
    changes = db.prepare("UPDATE automation_social_drafts SET status=?,decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),decided_by=? WHERE id=? AND tenant_id=? AND status='pooled'")
      .run(action === 'approve' ? 'approved_queued' : 'discarded', by, id, t).changes;
  } else if (kind === 'email' && opts.source !== 'scribe') {
    changes = db.prepare("UPDATE automation_email_drafts SET status=?,decided_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),decided_by=? WHERE id=? AND tenant_id=? AND status='pooled'")
      .run(action === 'approve' ? 'approved_queued' : 'discarded', by, id, t).changes;
  } else {
    changes = db.prepare("UPDATE scribe_drafts SET status=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND tenant_id=? AND status='draft'")
      .run(action === 'approve' ? 'approved' : 'dismissed', id, t).changes;
  }
  if (!changes) return { ok: false, error: 'already_decided' };
  audit(db, t, 'approval_' + action, kind + ':' + id); // counts/ids only, no body
  return { ok: true, kind, id, status: action === 'approve' ? 'approved_queued' : 'discarded',
    executed: false, campaign_created: false,
    note: kind === 'email' && action === 'approve'
      ? QUEUED_ONLY_NOTE : 'Marked only. Nothing sent or posted.' };
}
// Edit while pending. Social drafts re-run the Step 5 claim check, so
// an edit cannot smuggle an invented price/percent/link into the pool.
function edit(db, t, kind, id, fields, opts = {}) {
  const env = opts.env || process.env;
  if (!A.switches(env).master) return { ok: false, error: 'automation_off' };
  const found = locate(db, t, kind, id, opts.source);
  if (!found) return { ok: false, error: 'not_found' };
  if (!found.pending) return { ok: false, error: 'already_decided' };
  const body = fields && fields.body !== undefined ? String(fields.body).trim() : null;
  const title = fields && fields.title !== undefined ? String(fields.title).trim().slice(0, 300) : null;
  if (body !== null && (!body || body.length > 20000)) return { ok: false, error: 'bad_body' };
  if (kind === 'social_draft') {
    if (body === null) return { ok: false, error: 'bad_body' };
    const program = D.PROGRAMS[found.row.program];
    const v = program ? D.validateDraft(body, program) : { ok: false };
    if (!v.ok) return { ok: false, error: 'claim_check_failed', reason: v.reason || 'unknown_program' };
    db.prepare('UPDATE automation_social_drafts SET body=?,edited=1 WHERE id=? AND tenant_id=? AND status=\'pooled\'')
      .run(v.text, id, t);
  } else if (kind === 'email' && opts.source !== 'scribe') {
    if (body !== null) db.prepare('UPDATE automation_email_drafts SET body=?,edited=1 WHERE id=? AND tenant_id=? AND status=\'pooled\'').run(body, id, t);
    if (title) db.prepare('UPDATE automation_email_drafts SET subject=?,edited=1 WHERE id=? AND tenant_id=? AND status=\'pooled\'').run(title, id, t);
  } else {
    if (body !== null) db.prepare("UPDATE scribe_drafts SET body=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND tenant_id=? AND status='draft'").run(body, id, t);
    if (title) db.prepare("UPDATE scribe_drafts SET title=?,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND tenant_id=? AND status='draft'").run(title, id, t);
  }
  audit(db, t, 'approval_edit', kind + ':' + id);
  return { ok: true, kind, id, edited: true };
}
// Holding door for a future email maker: full subject/body + recipient
// count + masked sample (cap 3). Full addresses passed in are masked
// immediately and never stored. Writing here sends nothing.
function queueEmail(db, t, { subject, body, recipient_count, recipients, run_day } = {}) {
  const s = String(subject || '').trim().slice(0, 300);
  const b = String(body || '').trim();
  if (!s || !b || b.length > 20000) throw Object.assign(new Error('email'), { code: 'bad_email_draft' });
  const sample = maskSample(recipients);
  const n = Array.isArray(recipients) ? recipients.length
    : Number.isInteger(recipient_count) && recipient_count >= 0 ? recipient_count : 0;
  const cols = db.prepare('PRAGMA table_info(automation_email_drafts)').all().map(c => c.name);
  const r = cols.includes('recipient_sample_masked')
    ? db.prepare('INSERT INTO automation_email_drafts(tenant_id,subject,body,recipient_count,recipient_sample_masked,run_day) VALUES(?,?,?,?,?,?)')
        .run(t, s, b, n, JSON.stringify(sample), run_day || null)
    : db.prepare('INSERT INTO automation_email_drafts(tenant_id,subject,body,recipient_count,run_day) VALUES(?,?,?,?,?)')
        .run(t, s, b, n, run_day || null);
  audit(db, t, 'approval_email_queued', 'recipients=' + n);
  return { id: r.lastInsertRowid, status: 'pooled' };
}
module.exports = { list, decide, edit, queueEmail, maskAddress, maskSample, SAMPLE_CAP, QUEUED_ONLY_NOTE, LANES_NOTE };
