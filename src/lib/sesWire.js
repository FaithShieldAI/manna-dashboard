'use strict';
/**
 * SES sending wire (Michael's order, 2026-12-15; migration 045).
 *
 * The durable, gated path for follow-up mail through Amazon SES.
 * Transactional mail (verification, password reset) still goes straight
 * through mailer.js; anything that is a follow-up, a sequence step or a
 * campaign goes through here, so every send carries its approval with it.
 *
 * House rules enforced here, in code, not convention:
 *   - Nothing auto-sends. enqueueApproved() refuses without an approval
 *     reference, an approver, a template key and a consent basis
 *     ('service' | 'consented_marketing'). Michael approves the exact
 *     words and the exact list; approval_ref is the record of that.
 *   - Only addresses verification proves 'Good' enter the queue.
 *   - Dead-listed addresses (permanent bounce, complaint, unsubscribe,
 *     manual) are refused at enqueue AND again at send time, forever.
 *     There is no un-dead-list path in this module.
 *   - A repeat send is refused: dedupe_key is UNIQUE in the schema.
 *   - Tracked: campaign/templateKey ride through mailer.js (UTM tags on
 *     every href, SES message tags, configuration set for events).
 *   - Template logged: every enqueue/send/refusal/bounce/complaint is a
 *     ses_events row carrying template_key + campaign. Recipients are
 *     logged as a SHA-256 hash, never the address; no bodies in the log.
 *   - Fails closed: SES not configured -> processQueue() sends nothing,
 *     rows stay queued, plain status returned. A stubbed mailer result
 *     is NEVER recorded as sent.
 *   - Combined capacity: one pipe, one cap. processQueue() takes a
 *     per-cycle limit (default 25, hard max 200); the worker interval
 *     times the limit is the total output rate across all campaigns.
 *
 * No copy lives here. Callers supply subject/body that Michael approved;
 * this module only moves approved words to approved addresses.
 */

const crypto = require('crypto');
const config = require('../config');
const mailer = require('./mailer');

const CONSENT_BASES = ['service', 'consented_marketing'];
const DEAD_REASONS = ['bounce', 'complaint', 'unsubscribe', 'manual'];
const DEFAULT_BATCH = 25;
const MAX_BATCH = 200;
const DEFAULT_MAX_ATTEMPTS = 3;
const STALE_SENDING_MS = 15 * 60 * 1000;

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function normalizeEmail(email) {
  return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

function looksLikeEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254;
}

/** PII-minimized recipient reference for logs/events. */
function emailHash(email) {
  return crypto.createHash('sha256').update(normalizeEmail(email)).digest('hex');
}

function cleanKey(v, max) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s && s.length <= max ? s : null;
}

function logEvent(db, { eventType, sesMessageId, email, templateKey, campaign, detail, now }) {
  db.prepare(`
    INSERT INTO ses_events (event_type, ses_message_id, email_hash, template_key, campaign, detail_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventType,
    sesMessageId || null,
    email ? emailHash(email) : null,
    templateKey || null,
    campaign || null,
    JSON.stringify(detail || {}).slice(0, 2000),
    nowIso(now)
  );
}

function isDeadListed(db, email) {
  const e = normalizeEmail(email);
  if (!e) return false;
  return Boolean(db.prepare('SELECT 1 FROM email_dead_list WHERE email = ?').get(e));
}

/**
 * Add an address to the dead list, forever. First reason stands (an
 * address dead-listed for a bounce keeps that reason if a complaint
 * arrives later). Any still-queued mail to it is refused on the spot.
 * Returns { added, refusedQueued }.
 */
function addDeadList(db, email, reason, source, now) {
  const e = normalizeEmail(email);
  if (!looksLikeEmail(e)) throw new Error('addDeadList: invalid email');
  if (!DEAD_REASONS.includes(reason)) throw new Error(`addDeadList: bad reason ${reason}`);
  const r = db.prepare(`
    INSERT OR IGNORE INTO email_dead_list (email, reason, source, created_at)
    VALUES (?, ?, ?, ?)
  `).run(e, reason, cleanKey(source, 100) || 'ses', nowIso(now));
  const refused = db.prepare(`
    UPDATE ses_outbox SET status = 'refused', error = 'dead_listed'
    WHERE to_email = ? AND status = 'queued'
  `).run(e);
  logEvent(db, {
    eventType: 'dead_listed', email: e, now,
    detail: { reason, source: cleanKey(source, 100) || 'ses', added: r.changes > 0, refused_queued: Number(refused.changes) },
  });
  return { added: r.changes > 0, refusedQueued: Number(refused.changes) };
}

function refusal(db, reason, ctx) {
  const c = ctx || {};
  logEvent(db, {
    eventType: 'enqueue_refused',
    email: c.toEmail || null,
    templateKey: c.templateKey || null,
    campaign: c.campaign || null,
    detail: { reason },
    now: c.now,
  });
  return { ok: false, status: 'refused', reason };
}

/**
 * Queue one approved email. Refusals return { ok:false, status:'refused',
 * reason } and are logged; they never throw and never queue.
 *
 * Required: to, subject, templateKey, consentBasis, approvalRef,
 * approvedBy, verificationStatus === 'Good'. text/html: at least one.
 * dedupeKey optional: derived from approval+recipient+template+campaign,
 * so re-running an approved batch refuses every repeat.
 */
function enqueueApproved(db, opts) {
  const o = opts || {};
  const toEmail = normalizeEmail(o.to);
  const templateKey = cleanKey(o.templateKey, 100);
  const campaign = cleanKey(o.campaign, 100);
  const ctx = { toEmail, templateKey, campaign, now: o.now };

  if (!looksLikeEmail(toEmail)) return refusal(db, 'invalid_email', ctx);
  if (!cleanKey(o.subject, 500)) return refusal(db, 'missing_subject', ctx);
  if (!o.text && !o.html) return refusal(db, 'missing_body', ctx);
  if (!templateKey) return refusal(db, 'missing_template_key', ctx);
  if (!CONSENT_BASES.includes(o.consentBasis)) return refusal(db, 'missing_consent_basis', ctx);
  if (!cleanKey(o.approvalRef, 200)) return refusal(db, 'missing_approval_ref', ctx);
  if (!cleanKey(o.approvedBy, 100)) return refusal(db, 'missing_approved_by', ctx);
  // Only addresses verification proves Good are sendable. Risky, Bad,
  // unknown, unrecorded: all refused, no exceptions in code.
  if (o.verificationStatus !== 'Good') return refusal(db, 'verification_not_good', ctx);
  if (isDeadListed(db, toEmail)) return refusal(db, 'dead_listed', ctx);

  const dedupeKey = cleanKey(o.dedupeKey, 200) || crypto.createHash('sha256')
    .update([o.approvalRef.trim(), toEmail, templateKey, campaign || ''].join('|'))
    .digest('hex');

  let info;
  try {
    info = db.prepare(`
      INSERT INTO ses_outbox
        (dedupe_key, to_email, subject, text_body, html_body, template_key,
         campaign, consent_basis, verification_status, approval_ref,
         approved_by, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'Good', ?, ?, 'queued', ?)
    `).run(
      dedupeKey, toEmail, o.subject.trim(), o.text || '', o.html || '',
      templateKey, campaign, o.consentBasis,
      o.approvalRef.trim(), o.approvedBy.trim(), nowIso(o.now)
    );
  } catch (e) {
    if (/UNIQUE constraint failed: ses_outbox\.dedupe_key/.test(String(e.message))) {
      return refusal(db, 'duplicate', ctx);
    }
    throw e;
  }
  const id = Number(info.lastInsertRowid);
  logEvent(db, {
    eventType: 'enqueued', email: toEmail, templateKey, campaign, now: o.now,
    detail: { outbox_id: id, consent_basis: o.consentBasis, approval_ref: o.approvalRef.trim() },
  });
  return { ok: true, status: 'queued', id, dedupeKey };
}

/**
 * Drain the queue once. opts: { limit, maxAttempts, now, sendMail,
 * isSesConfigured } — the last two are test seams; production uses
 * mailer.js. Returns a plain status object; never throws for a single
 * row's failure.
 *
 * Fails closed: SES unconfigured -> nothing claimed, nothing sent, rows
 * stay queued, { ok:false, status:'ses_not_configured', queued }.
 */
async function processQueue(db, opts) {
  const o = opts || {};
  const now = o.now instanceof Date ? o.now : new Date();
  const limit = Math.min(Math.max(parseInt(o.limit, 10) || DEFAULT_BATCH, 1), MAX_BATCH);
  const maxAttempts = Math.max(parseInt(o.maxAttempts, 10) || DEFAULT_MAX_ATTEMPTS, 1);
  const sendMail = o.sendMail || mailer.sendMail;
  const sesReady = o.isSesConfigured ? o.isSesConfigured() : mailer.isSesConfigured();

  const queuedCount = () => db.prepare(
    "SELECT COUNT(*) AS n FROM ses_outbox WHERE status = 'queued'").get().n;

  if (!sesReady) {
    return {
      ok: false, status: 'ses_not_configured', sent: 0, failed: 0,
      refused: 0, queued: queuedCount(),
      detail: 'SES is not configured (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, '
        + 'SES_FROM_EMAIL). Nothing sent; approved mail stays queued.',
    };
  }

  // Crash recovery, fail-closed: a row stuck in 'sending' may or may not
  // have reached SES. Never auto-resend it (repeat sends are refused by
  // rule); mark it failed for a human to look at.
  const staleBefore = new Date(now.getTime() - STALE_SENDING_MS).toISOString();
  const stale = db.prepare(`
    UPDATE ses_outbox SET status = 'failed', error = 'send_outcome_unknown'
    WHERE status = 'sending' AND claimed_at IS NOT NULL AND claimed_at < ?
  `).run(staleBefore);
  if (stale.changes > 0) {
    logEvent(db, { eventType: 'stale_sending_failed', now, detail: { count: Number(stale.changes) } });
  }

  const ids = db.prepare(`
    SELECT id FROM ses_outbox WHERE status = 'queued'
    ORDER BY created_at ASC, id ASC LIMIT ?
  `).all(limit).map(r => r.id);

  let sent = 0; let failed = 0; let refused = 0; let requeued = 0;
  for (const id of ids) {
    const row = db.prepare('SELECT * FROM ses_outbox WHERE id = ?').get(id);
    if (!row || row.status !== 'queued') continue;

    // Dead-list re-check at send time: a bounce/complaint that landed
    // after enqueue still stops the send.
    if (isDeadListed(db, row.to_email)) {
      db.prepare("UPDATE ses_outbox SET status = 'refused', error = 'dead_listed' WHERE id = ? AND status = 'queued'")
        .run(id);
      logEvent(db, {
        eventType: 'send_refused', email: row.to_email,
        templateKey: row.template_key, campaign: row.campaign, now,
        detail: { outbox_id: id, reason: 'dead_listed' },
      });
      refused += 1;
      continue;
    }

    // Atomic claim: only the worker that flips queued -> sending sends.
    const claim = db.prepare(`
      UPDATE ses_outbox SET status = 'sending', attempts = attempts + 1, claimed_at = ?
      WHERE id = ? AND status = 'queued'
    `).run(nowIso(now), id);
    if (claim.changes !== 1) continue;
    const attempts = row.attempts + 1;

    let result = null; let sendError = null;
    try {
      result = await sendMail({
        to: row.to_email,
        subject: row.subject,
        text: row.text_body,
        html: row.html_body,
        campaign: row.campaign || undefined,
        templateKey: row.template_key,
        configurationSet: config.sesConfigurationSet || undefined,
      });
    } catch (e) {
      sendError = e;
    }

    if (result && result.ok && !result.stubbed && result.id) {
      db.prepare(`
        UPDATE ses_outbox SET status = 'sent', ses_message_id = ?, sent_at = ?, error = NULL
        WHERE id = ? AND status = 'sending'
      `).run(result.id, nowIso(now), id);
      logEvent(db, {
        eventType: 'sent', sesMessageId: result.id, email: row.to_email,
        templateKey: row.template_key, campaign: row.campaign, now,
        detail: { outbox_id: id, attempts, consent_basis: row.consent_basis, approval_ref: row.approval_ref },
      });
      sent += 1;
      continue;
    }

    // Stubbed or failed: NEVER recorded as sent. Retry a bounded number
    // of times, then failed with the reason on the row.
    const reason = sendError
      ? `send_error: ${String(sendError.message || sendError).slice(0, 300)}`
      : 'ses_send_failed_stubbed';
    if (attempts >= maxAttempts) {
      db.prepare("UPDATE ses_outbox SET status = 'failed', error = ? WHERE id = ? AND status = 'sending'")
        .run(reason, id);
      failed += 1;
    } else {
      db.prepare("UPDATE ses_outbox SET status = 'queued', error = ?, claimed_at = NULL WHERE id = ? AND status = 'sending'")
        .run(reason, id);
      requeued += 1;
    }
    logEvent(db, {
      eventType: 'send_failed', email: row.to_email,
      templateKey: row.template_key, campaign: row.campaign, now,
      detail: { outbox_id: id, attempts, reason },
    });
  }

  return {
    ok: true, status: 'processed', sent, failed, refused, requeued,
    queued: queuedCount(),
  };
}

/**
 * Intake one SES event (bounce / complaint / delivery / ...). Accepts the
 * SES event object directly or an SNS envelope whose Message is the
 * stringified SES event. Permanent bounces and complaints dead-list the
 * recipient forever; transient bounces only log. Returns counts, never
 * addresses.
 */
function handleSesNotification(db, payload, now) {
  let event = payload;
  if (payload && typeof payload.Message === 'string') {
    try { event = JSON.parse(payload.Message); } catch (e) { event = null; }
  }
  if (!event || typeof event !== 'object') {
    return { ok: false, reason: 'unparseable_notification' };
  }
  const type = String(event.notificationType || event.eventType || '').toLowerCase();
  const mail = event.mail || {};
  const messageId = mail.messageId || null;
  // Tags come back on configuration-set events; keep template attribution.
  const tags = mail.tags || {};
  const templateKey = Array.isArray(tags.template) ? tags.template[0] : (tags.template || null);
  const campaign = Array.isArray(tags.campaign) ? tags.campaign[0] : (tags.campaign || null);

  let deadListed = 0;
  let recipients = 0;

  if (type === 'bounce' && event.bounce) {
    const bounceType = String(event.bounce.bounceType || '');
    const list = Array.isArray(event.bounce.bouncedRecipients) ? event.bounce.bouncedRecipients : [];
    for (const r of list) {
      const email = normalizeEmail(r && r.emailAddress);
      if (!looksLikeEmail(email)) continue;
      recipients += 1;
      logEvent(db, {
        eventType: 'bounce', sesMessageId: messageId, email, templateKey, campaign, now,
        detail: { bounce_type: bounceType, bounce_sub_type: event.bounce.bounceSubType || null },
      });
      if (bounceType === 'Permanent') {
        if (addDeadList(db, email, 'bounce', 'ses_bounce', now).added) deadListed += 1;
      }
    }
  } else if (type === 'complaint' && event.complaint) {
    const list = Array.isArray(event.complaint.complainedRecipients) ? event.complaint.complainedRecipients : [];
    for (const r of list) {
      const email = normalizeEmail(r && r.emailAddress);
      if (!looksLikeEmail(email)) continue;
      recipients += 1;
      logEvent(db, {
        eventType: 'complaint', sesMessageId: messageId, email, templateKey, campaign, now,
        detail: { complaint_feedback_type: event.complaint.complaintFeedbackType || null },
      });
      if (addDeadList(db, email, 'complaint', 'ses_complaint', now).added) deadListed += 1;
    }
  } else if (type) {
    // delivery / send / reject / open / click / rendering failure: log
    // the fact, minimized. Destination addresses are hashed, not stored.
    const dest = Array.isArray(mail.destination) ? mail.destination : [];
    for (const d of dest) {
      const email = normalizeEmail(d);
      if (!looksLikeEmail(email)) continue;
      recipients += 1;
      logEvent(db, { eventType: type.slice(0, 60), sesMessageId: messageId, email, templateKey, campaign, now, detail: {} });
    }
    if (!dest.length) {
      logEvent(db, { eventType: type.slice(0, 60), sesMessageId: messageId, templateKey, campaign, now, detail: {} });
    }
  } else {
    return { ok: false, reason: 'unknown_notification_type' };
  }

  return { ok: true, type, recipients, deadListed };
}

/** Counts only. No addresses, no bodies: safe for the house admin route. */
function queueCounts(db) {
  const byStatus = {};
  for (const r of db.prepare('SELECT status, COUNT(*) AS n FROM ses_outbox GROUP BY status').all()) {
    byStatus[r.status] = r.n;
  }
  for (const s of ['queued', 'sending', 'sent', 'failed', 'refused']) {
    if (byStatus[s] == null) byStatus[s] = 0;
  }
  const byTemplate = db.prepare(`
    SELECT template_key, status, COUNT(*) AS n FROM ses_outbox
    GROUP BY template_key, status ORDER BY template_key, status
  `).all();
  const lastSent = db.prepare('SELECT MAX(sent_at) AS t FROM ses_outbox').get().t;
  return {
    ses_configured: mailer.isSesConfigured(),
    sender_enabled: config.sesSenderEnabled === true,
    configuration_set_set: Boolean(config.sesConfigurationSet),
    sns_topic_pinned: Boolean(config.sesSnsTopicArn),
    by_status: byStatus,
    by_template: byTemplate,
    last_sent_at: lastSent || null,
  };
}

function deadListCounts(db) {
  const byReason = {};
  for (const r of db.prepare('SELECT reason, COUNT(*) AS n FROM email_dead_list GROUP BY reason').all()) {
    byReason[r.reason] = r.n;
  }
  for (const r of DEAD_REASONS) if (byReason[r] == null) byReason[r] = 0;
  const total = db.prepare('SELECT COUNT(*) AS n FROM email_dead_list').get().n;
  const last = db.prepare('SELECT MAX(created_at) AS t FROM email_dead_list').get().t;
  return { total, by_reason: byReason, last_added_at: last || null };
}

module.exports = {
  enqueueApproved,
  processQueue,
  handleSesNotification,
  addDeadList,
  isDeadListed,
  queueCounts,
  deadListCounts,
  emailHash,
  normalizeEmail,
  CONSENT_BASES,
  DEAD_REASONS,
};
