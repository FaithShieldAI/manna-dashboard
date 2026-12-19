'use strict';
/**
 * Bare email address normalization + strict validation.
 * Shared by the dead list, SES wire, mailer, send-mail door and
 * drip paths so every door applies the identical rule.
 */

function normalizeEmail(email) {
  if (typeof email !== 'string') return '';
  let e = email.normalize('NFC').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at > 0) {
    let domain = e.slice(at + 1).replace(/\.+$/, '');
    try {
      const ascii = require('url').domainToASCII(domain);
      if (ascii) domain = ascii;
    } catch (err) { /* keep literal domain */ }
    e = `${e.slice(0, at)}@${domain}`;
  }
  return e;
}

/**
 * Strict bare-address validation (item 4, 2026-12-16).
 *
 * victim@example.org(x) used to pass every check: the dead list
 * compared the literal string (no match), while an RFC 5322 parser
 * downstream treats (x) as a comment and delivers to
 * victim@example.org. The same hole exists for victim(x)@example.org,
 * quoted local parts, angle brackets, display names, and multi-
 * recipient forms. So the ONLY accepted shape here is one bare
 * addr-spec: ASCII atext local part (no comments, quotes, brackets,
 * whitespace, or controls), exactly one @, and a domain of LDH
 * labels (IDNA domains are compared in their ASCII form) ending in
 * an alphabetic TLD of 2+ characters. Anything else is malformed
 * and must be rejected, never "helpfully" parsed.
 */
function isValidEmailAddress(email) {
  if (typeof email !== 'string') return false;
  const e = email.normalize('NFC');
  if (!e || e.length > 254 || e !== e.trim()) return false;
  // No whitespace, controls, format characters (zero-width, bidi),
  // comments, quotes, brackets, or separators anywhere.
  if (/[\s\u0000-\u001f\u007f-\u009f\p{Cf}()<>[\]:;@\\",]/u.test(
    e.replace('@', ''))) return false;
  const at = e.indexOf('@');
  if (at <= 0 || at !== e.lastIndexOf('@')) return false;
  const local = e.slice(0, at);
  const domainRaw = e.slice(at + 1);
  if (local.length > 64 || !domainRaw || domainRaw.length > 253) return false;
  if (!/^[A-Za-z0-9!#$%&'*+\-/=?^_`{|}~.]+$/.test(local)) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return false;
  }
  // One trailing root dot is the same domain (normalizeEmail strips
  // it); more than one, or a leading dot, is malformed.
  const domainTrimmed = domainRaw.endsWith('.')
    ? domainRaw.slice(0, -1) : domainRaw;
  if (!domainTrimmed || domainTrimmed.endsWith('.')
      || domainTrimmed.startsWith('.') || domainTrimmed.includes('..')) {
    return false;
  }
  let domain = domainTrimmed;
  try {
    const ascii = require('url').domainToASCII(domainTrimmed);
    if (!ascii) return false;
    domain = ascii;
  } catch (err) { return false; }
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!label || label.length > 63
        || !/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label)) {
      return false;
    }
  }
  const tld = labels[labels.length - 1];
  if (!/^[A-Za-z]{2,}$/.test(tld) && !/^xn--[A-Za-z0-9-]{2,}$/i.test(tld)) {
    return false;
  }
  return true;
}

function looksLikeEmail(e) {
  return isValidEmailAddress(e);
}

/**
 * Comment-stripped canonical form, for dead-list defense in depth
 * only: if a caller ever forgets validation, victim@example.org(x)
 * still compares equal to the listed victim@example.org and is
 * blocked. Never use this to SEND to the stripped address; sending
 * paths reject the parenthetical form outright.
 */
function commentStrippedEmail(email) {
  if (typeof email !== 'string') return '';
  let out = '';
  let depth = 0;
  for (let i = 0; i < email.length; i += 1) {
    const ch = email[i];
    if (depth > 0) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      continue;
    }
    if (ch === '(') { depth = 1; continue; }
    out += ch;
  }
  if (depth !== 0) return '';
  return normalizeEmail(out.replace(/\s+/g, ''));
}

module.exports = { normalizeEmail, isValidEmailAddress, looksLikeEmail, commentStrippedEmail };
