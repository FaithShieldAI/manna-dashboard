'use strict';
/**
 * Amazon SNS message signature verification for the SES bounce/complaint
 * webhook (2026-12-15). Real verification, no shared-secret shortcut:
 *
 *   - SigningCertURL must be https on an sns.<region>.amazonaws.com host
 *     (allowlist; anything else is refused before any fetch).
 *   - SignatureVersion 1 (RSA-SHA1) and 2 (RSA-SHA256) both supported.
 *   - The signed string is built exactly as AWS documents, per message
 *     type, then verified against the certificate's public key.
 *   - TopicArn must equal the pinned SES_SNS_TOPIC_ARN when one is
 *     configured (the route refuses to run at all without the pin: a
 *     valid signature from somebody else's topic must not dead-list
 *     our addresses).
 *
 * Certs are cached by URL. fetchImpl is a test seam; production uses the
 * global fetch. Replay note: bounce/complaint intake is idempotent
 * (dead-list insert-or-ignore), so a replayed genuine message changes
 * nothing.
 */

const crypto = require('crypto');

const SNS_HOST_RE = /^sns\.[a-z0-9-]+\.amazonaws\.com(\.cn)?$/;
const certCache = new Map(); // url -> { pem, at }
const CERT_TTL_MS = 24 * 60 * 60 * 1000;

function isSnsUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && SNS_HOST_RE.test(u.hostname);
  } catch (e) {
    return false;
  }
}

function isSigningCertUrl(raw) {
  if (!isSnsUrl(raw)) return false;
  try {
    return new URL(raw).pathname.endsWith('.pem');
  } catch (e) {
    return false;
  }
}

/** The exact string AWS signs, per message type. Null = unknown type. */
function stringToSign(msg) {
  const fields = {
    Notification: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
    UnsubscribeConfirmation: ['Message', 'MessageId', 'Subject', 'Timestamp', 'TopicArn', 'Type'],
    SubscriptionConfirmation: ['Message', 'MessageId', 'SubscribeURL', 'Timestamp', 'Token', 'TopicArn', 'Type'],
  }[msg.Type];
  if (!fields) return null;
  let out = '';
  for (const f of fields) {
    if (msg[f] == null) {
      if (f === 'Subject') continue; // Subject is optional on Notification
      return null;
    }
    out += `${f}\n${msg[f]}\n`;
  }
  return out;
}

async function fetchCert(url, fetchImpl) {
  const hit = certCache.get(url);
  if (hit && Date.now() - hit.at < CERT_TTL_MS) return hit.pem;
  const doFetch = fetchImpl || fetch;
  const res = await doFetch(url);
  if (!res || !res.ok) throw new Error(`signing cert fetch failed (${res ? res.status : 'no response'})`);
  const pem = await res.text();
  if (!pem.includes('BEGIN CERTIFICATE')) throw new Error('signing cert fetch did not return a certificate');
  certCache.set(url, { pem, at: Date.now() });
  return pem;
}

/**
 * Verify one SNS message object. opts: { expectedTopicArn, fetchImpl }.
 * Returns { ok:true } or { ok:false, reason }. Never throws on bad input.
 */
async function verifySnsMessage(msg, opts) {
  const o = opts || {};
  if (!msg || typeof msg !== 'object') return { ok: false, reason: 'not_an_object' };
  if (!['Notification', 'SubscriptionConfirmation', 'UnsubscribeConfirmation'].includes(msg.Type)) {
    return { ok: false, reason: 'unknown_type' };
  }
  if (o.expectedTopicArn && msg.TopicArn !== o.expectedTopicArn) {
    return { ok: false, reason: 'topic_mismatch' };
  }
  if (!isSigningCertUrl(msg.SigningCertURL)) {
    return { ok: false, reason: 'cert_url_not_allowlisted' };
  }
  const version = String(msg.SignatureVersion || '');
  if (version !== '1' && version !== '2') {
    return { ok: false, reason: 'unsupported_signature_version' };
  }
  if (!msg.Signature || typeof msg.Signature !== 'string') {
    return { ok: false, reason: 'missing_signature' };
  }
  const toSign = stringToSign(msg);
  if (!toSign) return { ok: false, reason: 'missing_signed_fields' };

  let pem;
  try {
    pem = await fetchCert(msg.SigningCertURL, o.fetchImpl);
  } catch (e) {
    return { ok: false, reason: 'cert_fetch_failed' };
  }
  try {
    const verifier = crypto.createVerify(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
    verifier.update(toSign, 'utf8');
    const valid = verifier.verify(pem, Buffer.from(msg.Signature, 'base64'));
    return valid ? { ok: true } : { ok: false, reason: 'signature_invalid' };
  } catch (e) {
    return { ok: false, reason: 'signature_invalid' };
  }
}

module.exports = { verifySnsMessage, isSnsUrl, isSigningCertUrl, stringToSign, _certCache: certCache };
