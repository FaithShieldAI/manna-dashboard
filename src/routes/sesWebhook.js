'use strict';
/**
 * SES bounce/complaint webhook: POST /api/webhooks/ses-sns
 * (2026-12-15, migration 045; setup in docs/SES-WIRE-SETUP.md)
 *
 * SNS posts here (text/plain JSON). No session, no CSRF: the SNS
 * signature is the authentication, verified in src/lib/snsVerify.js
 * against an allowlisted sns.*.amazonaws.com certificate, and the
 * TopicArn must equal the pinned SES_SNS_TOPIC_ARN. Without the pin the
 * endpoint fails closed (503): a genuine signature from someone else's
 * topic must never dead-list our addresses.
 *
 * SubscriptionConfirmation is confirmed by GETting the SubscribeURL
 * (same SNS host allowlist) so topic setup needs no manual step.
 * Notifications go to sesWire.handleSesNotification: permanent bounces
 * and complaints dead-list forever; everything logs minimized.
 */

const { db } = require('../db');
const config = require('../config');
const sesWire = require('../lib/sesWire');
const { verifySnsMessage, isSnsUrl } = require('../lib/snsVerify');

async function sesSnsWebhook(req, res) {
  if (!config.sesSnsTopicArn) {
    return res.status(503).json({ ok: false, error: 'sns_not_configured' });
  }
  let msg = req.body;
  if (typeof msg === 'string') {
    try { msg = JSON.parse(msg); } catch (e) { msg = null; }
  }
  if (!msg || typeof msg !== 'object') {
    return res.status(400).json({ ok: false, error: 'malformed_json' });
  }

  const verdict = await verifySnsMessage(msg, { expectedTopicArn: config.sesSnsTopicArn });
  if (!verdict.ok) {
    // eslint-disable-next-line no-console
    console.error(`[ses-sns] refused unverified message: ${verdict.reason}`);
    return res.status(403).json({ ok: false, error: 'signature_verification_failed' });
  }

  try {
    if (msg.Type === 'SubscriptionConfirmation') {
      if (!isSnsUrl(msg.SubscribeURL)) {
        return res.status(400).json({ ok: false, error: 'subscribe_url_not_allowlisted' });
      }
      const confirm = await fetch(msg.SubscribeURL);
      if (!confirm.ok) {
        return res.status(502).json({ ok: false, error: 'subscription_confirm_failed' });
      }
      // eslint-disable-next-line no-console
      console.log('[ses-sns] subscription confirmed for pinned topic');
      return res.json({ ok: true, confirmed: true });
    }
    if (msg.Type === 'UnsubscribeConfirmation') {
      // eslint-disable-next-line no-console
      console.error('[ses-sns] WARNING: SNS subscription was unsubscribed; bounce/complaint intake is down');
      return res.json({ ok: true });
    }
    const result = sesWire.handleSesNotification(db, msg);
    if (!result.ok) {
      // Verified but unrecognized: 200 so SNS does not retry forever;
      // the reason is in the log line, minimized.
      // eslint-disable-next-line no-console
      console.error(`[ses-sns] verified notification not handled: ${result.reason}`);
      return res.json({ ok: true, handled: false });
    }
    // eslint-disable-next-line no-console
    console.log(`[ses-sns] ${result.type}: recipients=${result.recipients} dead_listed=${result.deadListed}`);
    return res.json({ ok: true, handled: true, type: result.type, dead_listed: result.deadListed });
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('[ses-sns] intake failed:', e && e.message ? e.message : e);
    return res.status(500).json({ ok: false, error: 'intake_failed' });
  }
}

module.exports = sesSnsWebhook;
