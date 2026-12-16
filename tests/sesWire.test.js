'use strict';
/**
 * SES wire tests (2026-12-15, migration 045).
 * No real sends: the sender path runs against test seams, and the
 * unconfigured path proves the wire fails closed with mailer stubbed.
 */
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

process.env.NODE_ENV = 'test';
delete process.env.AWS_ACCESS_KEY_ID;
delete process.env.AWS_SECRET_ACCESS_KEY;
delete process.env.SES_FROM_EMAIL;
delete process.env.SES_SENDER;

const sesWire = require('../src/lib/sesWire');
const snsVerify = require('../src/lib/snsVerify');
const { startSesSenderWorker, sesSenderEnabled } = require('../src/workers/sesSenderWorker');

function freshDb() {
  const db = new DatabaseSync(':memory:');
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'migrations', '045_ses_wire.sql'), 'utf8');
  db.exec(sql);
  return db;
}

function approved(overrides) {
  return {
    to: 'user@example.org',
    subject: 'Approved subject',
    text: 'Approved body',
    html: '<p><a href="https://example.org/x">x</a></p>',
    templateKey: 'welcome-service',
    campaign: 'followup-2026-12',
    consentBasis: 'service',
    verificationStatus: 'Good',
    approvalRef: 'michael-approval-2026-12-15-test',
    approvedBy: 'Michael Faber',
    ...(overrides || {}),
  };
}

test('migration 045: tables exist, consent/verification/status checks hold', () => {
  const db = freshDb();
  for (const t of ['ses_outbox', 'email_dead_list', 'ses_events']) {
    assert.ok(db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(t), t);
  }
  assert.throws(() => db.prepare(`
    INSERT INTO ses_outbox (dedupe_key,to_email,subject,template_key,consent_basis,
      verification_status,approval_ref,approved_by)
    VALUES ('k','a@example.org','s','t','marketing','Good','r','m')`).run(), /CHECK/);
  assert.throws(() => db.prepare(`
    INSERT INTO ses_outbox (dedupe_key,to_email,subject,template_key,consent_basis,
      verification_status,approval_ref,approved_by)
    VALUES ('k','a@example.org','s','t','service','Risky','r','m')`).run(), /CHECK/);
});

test('approval gate: missing approval/template/consent/verification refused, nothing queues', () => {
  const db = freshDb();
  const cases = [
    [{ approvalRef: '' }, 'missing_approval_ref'],
    [{ approvedBy: null }, 'missing_approved_by'],
    [{ templateKey: '' }, 'missing_template_key'],
    [{ consentBasis: 'marketing' }, 'missing_consent_basis'],
    [{ consentBasis: null }, 'missing_consent_basis'],
    [{ verificationStatus: 'Risky' }, 'verification_not_good'],
    [{ verificationStatus: undefined }, 'verification_not_good'],
    [{ to: 'not-an-email' }, 'invalid_email'],
    [{ subject: '' }, 'missing_subject'],
    [{ text: '', html: '' }, 'missing_body'],
  ];
  for (const [over, reason] of cases) {
    const r = sesWire.enqueueApproved(db, approved(over));
    assert.equal(r.ok, false, JSON.stringify(over));
    assert.equal(r.status, 'refused');
    assert.equal(r.reason, reason);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ses_outbox').get().n, 0);
  const refusals = db.prepare(
    "SELECT COUNT(*) AS n FROM ses_events WHERE event_type='enqueue_refused'").get().n;
  assert.equal(refusals, cases.length, 'every refusal logged');
  // Log carries no address, only the hash.
  const ev = db.prepare(
    "SELECT email_hash, detail_json FROM ses_events WHERE event_type='enqueue_refused' LIMIT 1").get();
  assert.match(ev.email_hash, /^[0-9a-f]{64}$/);
  assert.ok(!ev.detail_json.includes('@'));
});

test('enqueue happy path + dedupe: repeat of same approval refused', () => {
  const db = freshDb();
  const r1 = sesWire.enqueueApproved(db, approved());
  assert.equal(r1.ok, true);
  assert.equal(r1.status, 'queued');
  const r2 = sesWire.enqueueApproved(db, approved());
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'duplicate');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ses_outbox').get().n, 1);
  // A different approval for the same person/template is a different send.
  const r3 = sesWire.enqueueApproved(db, approved({ approvalRef: 'another-approval' }));
  assert.equal(r3.ok, true);
  // Explicit dedupe key also refuses repeats.
  assert.equal(sesWire.enqueueApproved(db, approved({ dedupeKey: 'fixed-key', to: 'b@example.org' })).ok, true);
  assert.equal(sesWire.enqueueApproved(db, approved({ dedupeKey: 'fixed-key', to: 'c@example.org' })).reason, 'duplicate');
});

test('dead-list: refused at enqueue, forever, any reason', () => {
  const db = freshDb();
  sesWire.addDeadList(db, 'Gone@Example.org', 'unsubscribe', 'test');
  const r = sesWire.enqueueApproved(db, approved({ to: 'gone@example.org' }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'dead_listed');
  assert.equal(sesWire.isDeadListed(db, 'GONE@example.org'), true);
  // First reason stands.
  const again = sesWire.addDeadList(db, 'gone@example.org', 'complaint', 'test');
  assert.equal(again.added, false);
  assert.equal(db.prepare('SELECT reason FROM email_dead_list').get().reason, 'unsubscribe');
});

test('fails closed unconfigured: stays queued, attempts untouched, no stub-as-sent', async () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  // Default seams: mailer is stubbed in this env (no SES trio).
  const r = await sesWire.processQueue(db, {});
  assert.equal(r.ok, false);
  assert.equal(r.status, 'ses_not_configured');
  assert.equal(r.sent, 0);
  assert.equal(r.queued, 1);
  const row = db.prepare('SELECT status, attempts, ses_message_id FROM ses_outbox').get();
  assert.equal(row.status, 'queued');
  assert.equal(row.attempts, 0);
  assert.equal(row.ses_message_id, null);
});

test('send path: sent with message id, campaign/template passed, template logged', async () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  const seen = [];
  const r = await sesWire.processQueue(db, {
    isSesConfigured: () => true,
    sendMail: async (msg) => { seen.push(msg); return { ok: true, stubbed: false, id: 'ses-msg-123' }; },
  });
  assert.equal(r.ok, true);
  assert.equal(r.sent, 1);
  assert.equal(seen[0].campaign, 'followup-2026-12');
  assert.equal(seen[0].templateKey, 'welcome-service');
  const row = db.prepare('SELECT status, ses_message_id, sent_at, attempts FROM ses_outbox').get();
  assert.equal(row.status, 'sent');
  assert.equal(row.ses_message_id, 'ses-msg-123');
  assert.ok(row.sent_at);
  assert.equal(row.attempts, 1);
  const ev = db.prepare(
    "SELECT template_key, campaign, ses_message_id, email_hash FROM ses_events WHERE event_type='sent'").get();
  assert.equal(ev.template_key, 'welcome-service', 'template logged');
  assert.equal(ev.campaign, 'followup-2026-12');
  assert.equal(ev.ses_message_id, 'ses-msg-123');
  assert.equal(ev.email_hash, sesWire.emailHash('user@example.org'));
});

test('stubbed send result is never recorded as sent; bounded retry then failed', async () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  const stub = async () => ({ ok: true, stubbed: true, id: 'stub-1' });
  let r = await sesWire.processQueue(db, { isSesConfigured: () => true, sendMail: stub });
  assert.equal(r.sent, 0);
  assert.equal(r.requeued, 1);
  let row = db.prepare('SELECT status, attempts, error, ses_message_id FROM ses_outbox').get();
  assert.equal(row.status, 'queued');
  assert.equal(row.attempts, 1);
  assert.equal(row.error, 'ses_send_failed_stubbed');
  assert.equal(row.ses_message_id, null);
  r = await sesWire.processQueue(db, { isSesConfigured: () => true, sendMail: stub, maxAttempts: 2 });
  assert.equal(r.failed, 1);
  row = db.prepare('SELECT status, attempts FROM ses_outbox').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.attempts, 2);
});

test('dead-list re-checked at send time', async () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  // Insert directly, bypassing addDeadList's queued-refusal, to prove the
  // send-time check itself holds.
  db.prepare("INSERT INTO email_dead_list (email, reason, source) VALUES ('user@example.org','manual','test')").run();
  let called = 0;
  const r = await sesWire.processQueue(db, {
    isSesConfigured: () => true,
    sendMail: async () => { called += 1; return { ok: true, stubbed: false, id: 'x' }; },
  });
  assert.equal(called, 0, 'sendMail never called for dead-listed');
  assert.equal(r.refused, 1);
  assert.equal(db.prepare('SELECT status FROM ses_outbox').get().status, 'refused');
});

test('stale sending row fails closed, never auto-resent', async () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  db.prepare(`UPDATE ses_outbox SET status='sending', attempts=1,
    claimed_at='2026-12-15T00:00:00.000Z'`).run();
  let called = 0;
  const r = await sesWire.processQueue(db, {
    now: new Date('2026-12-15T01:00:00.000Z'),
    isSesConfigured: () => true,
    sendMail: async () => { called += 1; return { ok: true, stubbed: false, id: 'x' }; },
  });
  assert.equal(called, 0);
  assert.equal(r.sent, 0);
  const row = db.prepare('SELECT status, error FROM ses_outbox').get();
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'send_outcome_unknown');
});

test('bounce intake: permanent dead-lists + refuses queued; transient only logs', () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved({ to: 'bounce@example.org' }));
  const permanent = {
    notificationType: 'Bounce',
    bounce: {
      bounceType: 'Permanent', bounceSubType: 'General',
      bouncedRecipients: [{ emailAddress: 'bounce@example.org' }],
    },
    mail: { messageId: 'ses-1', destination: ['bounce@example.org'] },
  };
  // SNS envelope form (Message is a string) is accepted too.
  let r = sesWire.handleSesNotification(db, { Type: 'Notification', Message: JSON.stringify(permanent) });
  assert.equal(r.ok, true);
  assert.equal(r.deadListed, 1);
  assert.equal(sesWire.isDeadListed(db, 'bounce@example.org'), true);
  assert.equal(db.prepare('SELECT status FROM ses_outbox').get().status, 'refused',
    'queued mail to a permanent bounce is refused');
  assert.equal(
    sesWire.enqueueApproved(db, approved({ to: 'bounce@example.org', approvalRef: 'new' })).reason,
    'dead_listed');

  const transient = {
    notificationType: 'Bounce',
    bounce: { bounceType: 'Transient', bouncedRecipients: [{ emailAddress: 'soft@example.org' }] },
    mail: { messageId: 'ses-2' },
  };
  r = sesWire.handleSesNotification(db, transient);
  assert.equal(r.deadListed, 0);
  assert.equal(sesWire.isDeadListed(db, 'soft@example.org'), false);
  assert.equal(db.prepare(
    "SELECT COUNT(*) AS n FROM ses_events WHERE event_type='bounce'").get().n, 2);
});

test('complaint intake dead-lists forever; delivery logs minimized', () => {
  const db = freshDb();
  const complaint = {
    eventType: 'Complaint',
    complaint: { complainedRecipients: [{ emailAddress: 'angry@example.org' }], complaintFeedbackType: 'abuse' },
    mail: { messageId: 'ses-3', tags: { template: ['welcome-service'], campaign: ['followup-2026-12'] } },
  };
  const r = sesWire.handleSesNotification(db, complaint);
  assert.equal(r.deadListed, 1);
  assert.equal(db.prepare('SELECT reason, source FROM email_dead_list').get().reason, 'complaint');
  const ev = db.prepare(
    "SELECT template_key, email_hash FROM ses_events WHERE event_type='complaint'").get();
  assert.equal(ev.template_key, 'welcome-service');
  assert.equal(ev.email_hash, sesWire.emailHash('angry@example.org'));

  const delivery = {
    eventType: 'Delivery', delivery: {},
    mail: { messageId: 'ses-4', destination: ['fine@example.org'] },
  };
  assert.equal(sesWire.handleSesNotification(db, delivery).ok, true);
  assert.equal(sesWire.isDeadListed(db, 'fine@example.org'), false);
  assert.equal(sesWire.handleSesNotification(db, { nope: true }).ok, false);
  assert.equal(sesWire.handleSesNotification(db, { Message: 'not json' }).ok, false);
});

test('counts carry no addresses or bodies', () => {
  const db = freshDb();
  sesWire.enqueueApproved(db, approved());
  sesWire.addDeadList(db, 'gone@example.org', 'bounce', 'ses_bounce');
  const q = sesWire.queueCounts(db);
  assert.equal(q.by_status.queued, 1);
  assert.equal(q.ses_configured, false);
  assert.equal(q.sender_enabled, false);
  const d = sesWire.deadListCounts(db);
  assert.equal(d.total, 1);
  assert.equal(d.by_reason.bounce, 1);
  const blob = JSON.stringify({ q, d });
  assert.ok(!blob.includes('example.org'), 'no addresses in counts');
  assert.ok(!blob.includes('Approved body'), 'no bodies in counts');
});

test('worker gate: off by default, on only with SES_SENDER=1', async () => {
  assert.equal(sesSenderEnabled({}), false);
  assert.equal(sesSenderEnabled({ SES_SENDER: '1' }), true);
  assert.equal(startSesSenderWorker({ env: {} }), null);
  let cycles = 0;
  const w = startSesSenderWorker({
    force: true, firstDelayMs: 60 * 1000, intervalMs: 60 * 1000,
    log: { log() {}, error() {} },
    processFn: async () => { cycles += 1; return { status: 'processed', sent: 0, queued: 0 }; },
  });
  const r = await w.cycle();
  assert.equal(r.ok, true);
  assert.equal(cycles, 1);
  w.stop();
});

// --- SNS signature verification -------------------------------------------
let certPem; let keyPem;
before(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ses-sns-test-'));
  process.on('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* best effort */ } });
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem'),
    '-days', '1', '-nodes', '-subj', '/CN=sns.test'], { stdio: 'pipe' });
  certPem = fs.readFileSync(path.join(dir, 'cert.pem'), 'utf8');
  keyPem = fs.readFileSync(path.join(dir, 'key.pem'), 'utf8');
});

function signedMessage(version, overrides) {
  const msg = {
    Type: 'Notification',
    MessageId: 'msg-1',
    TopicArn: 'arn:aws:sns:us-east-1:123456789012:manna-ses-events',
    Message: '{"notificationType":"Bounce"}',
    Timestamp: '2026-12-15T18:00:00.000Z',
    SignatureVersion: version,
    SigningCertURL: 'https://sns.us-east-1.amazonaws.com/SimpleNotificationService-test.pem',
    ...(overrides || {}),
  };
  const signer = crypto.createSign(version === '2' ? 'RSA-SHA256' : 'RSA-SHA1');
  signer.update(snsVerify.stringToSign(msg), 'utf8');
  msg.Signature = signer.sign(keyPem, 'base64');
  return msg;
}

const fetchCert = async () => ({ ok: true, text: async () => certPem });

test('SNS verify: SignatureVersion 1 and 2 pass; tamper/topic/cert-host refused', async () => {
  snsVerify._certCache.clear();
  const topic = 'arn:aws:sns:us-east-1:123456789012:manna-ses-events';
  for (const v of ['1', '2']) {
    const msg = signedMessage(v);
    assert.deepEqual(
      await snsVerify.verifySnsMessage(msg, { expectedTopicArn: topic, fetchImpl: fetchCert }),
      { ok: true }, `version ${v}`);
  }
  const tampered = signedMessage('2');
  tampered.Message = '{"notificationType":"Complaint"}';
  assert.equal((await snsVerify.verifySnsMessage(tampered, { fetchImpl: fetchCert })).reason,
    'signature_invalid');
  const wrongTopic = signedMessage('2');
  assert.equal((await snsVerify.verifySnsMessage(wrongTopic, {
    expectedTopicArn: 'arn:aws:sns:us-east-1:999999999999:other', fetchImpl: fetchCert,
  })).reason, 'topic_mismatch');
  const evilCert = signedMessage('2', { SigningCertURL: 'https://sns.us-east-1.amazonaws.com.evil.example/cert.pem' });
  assert.equal((await snsVerify.verifySnsMessage(evilCert, { fetchImpl: fetchCert })).reason,
    'cert_url_not_allowlisted');
  const httpCert = signedMessage('2', { SigningCertURL: 'http://sns.us-east-1.amazonaws.com/cert.pem' });
  assert.equal((await snsVerify.verifySnsMessage(httpCert, { fetchImpl: fetchCert })).reason,
    'cert_url_not_allowlisted');
  assert.equal(snsVerify.isSnsUrl('https://sns.eu-west-1.amazonaws.com/?Action=ConfirmSubscription'), true);
  assert.equal(snsVerify.isSnsUrl('https://amazonaws.com.evil.example/'), false);
});

// --- mailer SES shape: configuration set + tags + UTM ----------------------
test('mailer SES send carries configuration set, message tags, UTM', () => {
  const mailerPath = require.resolve('../src/lib/mailer');
  const script = `
    process.env.NODE_ENV='test';
    process.env.AWS_ACCESS_KEY_ID='AKID';
    process.env.AWS_SECRET_ACCESS_KEY='SECRET';
    process.env.SES_FROM_EMAIL='noreply@example.com';
    process.env.SES_CONFIGURATION_SET='manna-wire';
    const sesPath = require.resolve('@aws-sdk/client-ses', { paths: [${JSON.stringify(path.dirname(mailerPath))}] });
    let captured = null;
    require.cache[sesPath] = { id: sesPath, filename: sesPath, loaded: true, exports: {
      SESClient: class { async send(cmd) { captured = cmd.input; return { MessageId: 'ses-xyz' }; } },
      SendEmailCommand: class { constructor(input) { this.input = input; } },
    }};
    (async () => {
      const mailer = require(${JSON.stringify(mailerPath)});
      const r = await mailer.sendMail({ to: 'a@example.org', subject: 'S', text: 't',
        html: '<a href="https://example.org/go">go</a>',
        campaign: 'followup-2026-12', templateKey: 'welcome-service' });
      console.log(JSON.stringify({ r, captured }));
    })().catch(e => { console.error(e); process.exit(1); });
  `;
  const out = execFileSync(process.execPath, ['-e', script], { encoding: 'utf8' });
  const { r, captured } = JSON.parse(out.trim().split('\n').pop());
  assert.equal(r.stubbed, false);
  assert.equal(r.id, 'ses-xyz');
  assert.equal(captured.ConfigurationSetName, 'manna-wire');
  assert.deepEqual(captured.Tags, [
    { Name: 'campaign', Value: 'followup-2026-12' },
    { Name: 'template', Value: 'welcome-service' },
  ]);
  assert.ok(captured.Message.Body.Html.Data.includes('utm_campaign=followup-2026-12'));
  assert.ok(captured.Message.Body.Html.Data.includes('utm_content=welcome-service'));
});
