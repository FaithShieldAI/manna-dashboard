'use strict';
/**
 * CSV contact import tests (Lane A, 2026-12-16). Made-up data only.
 * Covers: RFC 4180 parsing (BOM, comma/semicolon/tab, quotes), Setmore
 * headers, explicit mapping override + validation, preview writes
 * nothing, permission attestation required, duplicate/dead-list/
 * unsubscribed/existing/invalid skips, tenant isolation (body tenant
 * ignored), viewer forbidden, formula-injection sanitizing, size/row/
 * column limits, new-account cumulative cap, and zero drip/outbox
 * writes on commit.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer, client } = require('./helpers');

setupTestEnv();

const lib = require('../src/lib/contactImport');

let server, base, db;
before(async () => {
  ({ server, base } = await startServer());
  ({ db } = require('../src/db'));
});
after(async () => { server.close(); });

let seq = 0;
async function register() {
  seq += 1;
  const email = `ci-owner-${seq}@example.org`;
  const c = client(base);
  const r = await c.post('/api/auth/register', {
    companyName: 'Import Co ' + seq, email, password: 'import-secret-pw-12',
  });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const user = db.prepare('SELECT id, tenant_id FROM users WHERE email = ?').get(email);
  return { c, email, userId: user.id, tenantId: user.tenant_id };
}

function commitBody(csv, extra = {}) {
  return {
    csv,
    permission_attested: true,
    attestation_version: lib.ATTESTATION_VERSION,
    ...extra,
  };
}
function count(sql, ...args) {
  return db.prepare(sql).get(...args).n;
}
function tenantContacts(tenantId) {
  return db.prepare(
    'SELECT * FROM influencers WHERE tenant_id = ? ORDER BY id').all(tenantId);
}

// --- parser unit tests -------------------------------------------------------

test('parser: BOM, quoted commas/newlines/escaped quotes, CRLF', () => {
  const csv = '\uFEFFName,Email,Notes\r\n'
    + '"Doe, Jane",jane@example.org,"line one\nline ""two"""\r\n'
    + 'Bob,bob@example.org,plain\r\n';
  const parsed = lib.parseCsv(csv);
  assert.equal(parsed.delimiter, ',');
  assert.deepEqual(parsed.headers, ['Name', 'Email', 'Notes']);
  assert.equal(parsed.rows.length, 2);
  assert.equal(parsed.rows[0][0], 'Doe, Jane');
  assert.equal(parsed.rows[0][2], 'line one\nline "two"');
});

test('parser: semicolon and tab delimiters detected', () => {
  const semi = lib.parseCsv('Email;First Name\na@example.org;Ann\n');
  assert.equal(semi.delimiter, ';');
  assert.deepEqual(semi.rows[0], ['a@example.org', 'Ann']);
  const tab = lib.parseCsv('Email\tFirst Name\na@example.org\tAnn\n');
  assert.equal(tab.delimiter, '\t');
  assert.deepEqual(tab.rows[0], ['a@example.org', 'Ann']);
});

test('parser: unterminated quote and empty input refused', () => {
  assert.throws(() => lib.parseCsv('Email\n"a@example.org\n'),
    e => e.code === 'csv_parse_error');
  assert.throws(() => lib.parseCsv('   '), e => e.code === 'csv_required');
  assert.throws(() => lib.parseCsv(null), e => e.code === 'csv_required');
});

test('limits unit: tenant age bands', () => {
  const now = Date.parse('2026-12-16T00:00:00Z');
  const young = lib.importLimits('2026-12-15T00:00:00Z', 120, now);
  assert.equal(young.cumulative_cap, 500);
  assert.equal(young.remaining, 380);
  const mid = lib.importLimits('2026-11-20T00:00:00Z', 2000, now);
  assert.equal(mid.cumulative_cap, 2000);
  assert.equal(mid.remaining, 0);
  const old = lib.importLimits('2026-01-01T00:00:00Z', 9999, now);
  assert.equal(old.cumulative_cap, null);
  assert.equal(old.remaining, lib.MAX_ROWS);
  const garbage = lib.importLimits('not-a-date', 0, now);
  assert.equal(garbage.cumulative_cap, 500);
});

// --- Setmore end to end ------------------------------------------------------

test('Setmore headers: preview maps + writes nothing, commit imports', async () => {
  const { c, tenantId } = await register();
  const csv = [
    'Customer Name,Customer Email,Customer Phone,Company,Notes,Tags',
    'Jane Doe,jane.doe@example.org,+1 555 0100,Doe Studio,Regular,vip;weekly',
    'Bob Roe,bob.roe@example.org,555 0101,,First visit,',
  ].join('\n');

  const before = tenantContacts(tenantId).length;
  const auditsBefore = count(
    'SELECT COUNT(*) AS n FROM contact_imports WHERE tenant_id = ?', tenantId);
  const prev = await c.post('/api/contact-import/preview', { csv });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.equal(prev.json.source_kind, 'setmore');
  assert.equal(prev.json.mapping.email, 'Customer Email');
  assert.equal(prev.json.mapping.full_name, 'Customer Name');
  assert.equal(prev.json.mapping.phone, 'Customer Phone');
  assert.equal(prev.json.counts.total_rows, 2);
  assert.equal(prev.json.counts.would_import, 2);
  assert.equal(prev.json.sample.length, 2);
  assert.equal(prev.json.sample[0].email, 'jane.doe@example.org');
  assert.equal(prev.json.limits.remaining, 500); // brand-new tenant
  assert.equal(prev.json.attestation_version, lib.ATTESTATION_VERSION);
  // Preview is a pure read.
  assert.equal(tenantContacts(tenantId).length, before);
  assert.equal(count(
    'SELECT COUNT(*) AS n FROM contact_imports WHERE tenant_id = ?', tenantId),
    auditsBefore);

  const dripBefore = count('SELECT COUNT(*) AS n FROM drip_enrollments');
  const outboxBefore = count('SELECT COUNT(*) AS n FROM ses_outbox');
  const sendLogBefore = count('SELECT COUNT(*) AS n FROM drip_send_log');
  const deadBefore = count('SELECT COUNT(*) AS n FROM email_dead_list');

  const r = await c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.counts.imported, 2);
  assert.equal(r.json.limits.remaining, 498);

  const rows = tenantContacts(tenantId)
    .filter(x => x.platform === 'csv-import');
  assert.equal(rows.length, 2);
  const jane = rows.find(x => x.email === 'jane.doe@example.org');
  assert.equal(jane.handle, 'Jane Doe');
  assert.equal(jane.category, 'individual');
  assert.equal(jane.status, 'unvetted');
  assert.equal(jane.source, 'csv-import:setmore');
  assert.match(jane.notes, /Company: Doe Studio/);
  assert.match(jane.notes, /Phone: '\+1 555 0100/); // formula-sanitized
  assert.match(jane.notes, /Tags: vip;weekly/);
  assert.match(jane.notes, /Regular/);

  // Import sends nothing and enrolls nobody.
  assert.equal(count('SELECT COUNT(*) AS n FROM drip_enrollments'), dripBefore);
  assert.equal(count('SELECT COUNT(*) AS n FROM ses_outbox'), outboxBefore);
  assert.equal(count('SELECT COUNT(*) AS n FROM drip_send_log'), sendLogBefore);
  assert.equal(count('SELECT COUNT(*) AS n FROM email_dead_list'), deadBefore);

  // Audit row: counts only, no addresses anywhere in it.
  const audit = db.prepare(
    'SELECT * FROM contact_imports WHERE tenant_id = ?').get(tenantId);
  assert.equal(audit.imported_count, 2);
  assert.equal(audit.source_kind, 'setmore');
  assert.equal(audit.attestation_version, lib.ATTESTATION_VERSION);
  assert.ok(!JSON.stringify(audit).includes('@example.org'));
});

test('generic first/last name headers, source generic', async () => {
  const { c, tenantId } = await register();
  const csv = 'First Name,Last Name,Email Address,Mobile\n'
    + 'Ann,Lee,ann.lee@example.org,555 0199\n';
  const r = await c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.source_kind, 'generic');
  const row = tenantContacts(tenantId)
    .find(x => x.email === 'ann.lee@example.org');
  assert.equal(row.handle, 'Ann Lee');
  assert.equal(row.source, 'csv-import:generic');
});

// --- mapping override --------------------------------------------------------

test('explicit mapping override, and invalid mappings refused', async () => {
  const { c, tenantId } = await register();
  const csv = 'Who,Reach Me At,Remarks\n'
    + 'Kim Park,kim.park@example.org,hello\n';
  const noMap = await c.post('/api/contact-import/preview', { csv });
  assert.equal(noMap.status, 400);
  assert.equal(noMap.json.error, 'email_column_required');

  const prev = await c.post('/api/contact-import/preview', {
    csv, mapping: { email: 'Reach Me At', full_name: 0, notes: 'Remarks' },
  });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.equal(prev.json.mapping.email, 'Reach Me At');
  assert.equal(prev.json.counts.would_import, 1);

  const r = await c.post('/api/contact-import/commit', commitBody(csv, {
    mapping: { email: 'Reach Me At', full_name: 'Who', notes: 'Remarks' },
  }));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const row = tenantContacts(tenantId)
    .find(x => x.email === 'kim.park@example.org');
  assert.equal(row.handle, 'Kim Park');
  assert.equal(row.notes, 'hello');

  for (const mapping of [
    { email: 'Nope' },                 // unknown header
    { email: 99 },                     // index out of range
    { bogus_field: 'Who' },            // unknown field
    { email: 'Reach Me At', phone: 'Reach Me At' }, // column claimed twice
    { email: null },                   // email unmapped
    'not-an-object',
  ]) {
    const bad = await c.post('/api/contact-import/preview', { csv, mapping });
    assert.equal(bad.status, 400, JSON.stringify(mapping));
    assert.ok(['invalid_mapping', 'email_column_required']
      .includes(bad.json.error), bad.json.error);
  }
});

// --- attestation -------------------------------------------------------------

test('commit requires permission_attested === true + current version', async () => {
  const { c, tenantId } = await register();
  const csv = 'Email\nattest@example.org\n';
  for (const body of [
    { csv },
    { csv, permission_attested: false, attestation_version: lib.ATTESTATION_VERSION },
    { csv, permission_attested: 'true', attestation_version: lib.ATTESTATION_VERSION },
    { csv, permission_attested: 1, attestation_version: lib.ATTESTATION_VERSION },
    { csv, permission_attested: true },
    { csv, permission_attested: true, attestation_version: 'old-version' },
  ]) {
    const r = await c.post('/api/contact-import/commit', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(['permission_attestation_required',
      'attestation_version_mismatch'].includes(r.json.error), r.json.error);
  }
  assert.equal(tenantContacts(tenantId)
    .filter(x => x.email === 'attest@example.org').length, 0);
  assert.equal(count(
    'SELECT COUNT(*) AS n FROM contact_imports WHERE tenant_id = ?', tenantId), 0);
});

// --- skip classification -----------------------------------------------------

test('dup in file, existing, unsubscribed, invalid skip; dead imports, blocked at send', async () => {
  const { c, tenantId } = await register();
  db.prepare(`INSERT INTO influencers
    (tenant_id, handle, platform, email, category, status, source)
    VALUES (?, 'Already Here', 'manual', 'existing@example.org',
            'individual', 'vetted', 'manual')`).run(tenantId);
  db.prepare(`INSERT OR IGNORE INTO email_dead_list (email, reason, source)
    VALUES ('dead@example.org', 'unsubscribe', 'test')`).run();
  const drip = db.prepare(
    "INSERT INTO drip_campaigns (tenant_id, name, status) VALUES (?, 't', 'active')"
  ).run(tenantId);
  db.prepare(`INSERT INTO drip_enrollments
    (tenant_id, drip_id, contact_email, next_send_at, status)
    VALUES (?, ?, 'unsub@example.org', '2026-12-16T00:00:00Z', 'unsubscribed')`)
    .run(tenantId, Number(drip.lastInsertRowid));

  const csv = [
    'Name,Email',
    'New One,new.one@example.org',
    'New One Again,NEW.ONE@example.org',   // duplicate in file (case)
    'Existing,Existing@Example.org',        // already in tenant
    'Dead,dead@example.org',               // global dead list
    'Unsub,unsub@example.org',             // tenant unsubscribed
    'Broken,not-an-email',                 // invalid
    'Empty,',                              // invalid
    'Formula,=cmd@example.org',            // invalid (formula-leading)
  ].join('\n');
  const prev = await c.post('/api/contact-import/preview', { csv });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.deepEqual(prev.json.counts, {
    total_rows: 8,
    would_import: 2,
    skipped_invalid: 3,
    skipped_duplicate_in_file: 1,
    skipped_existing: 1,
    skipped_unsubscribed: 1,
    skipped_over_limit: 0,
  });

  const r = await c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.counts.imported, 2);
  const emails = tenantContacts(tenantId).map(x => x.email);
  assert.ok(emails.includes('new.one@example.org'));
  assert.ok(emails.includes('dead@example.org')); // stored own row, never mailed (dripWorker dead gate)
  assert.ok(!emails.includes('unsub@example.org'));
  assert.equal(emails.filter(e => e === 'existing@example.org').length, 1);
});

// --- tenant isolation + roles ------------------------------------------------

test('tenant isolation: body tenant ignored, same email ok elsewhere', async () => {
  const a = await register();
  const b = await register();
  const csv = 'Email\nshared@example.org\n';
  const ra = await a.c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(ra.json.counts.imported, 1);
  // B names A's tenant in the body; it must be ignored entirely.
  const rb = await b.c.post('/api/contact-import/commit',
    commitBody(csv, { tenant_id: a.tenantId, tenantId: a.tenantId }));
  assert.equal(rb.status, 200, JSON.stringify(rb.json));
  assert.equal(rb.json.counts.imported, 1);
  assert.equal(tenantContacts(a.tenantId)
    .filter(x => x.email === 'shared@example.org').length, 1);
  assert.equal(tenantContacts(b.tenantId)
    .filter(x => x.email === 'shared@example.org').length, 1);
  assert.equal(count(
    'SELECT COUNT(*) AS n FROM contact_imports WHERE tenant_id = ?',
    a.tenantId), 1);
});

test('viewer forbidden on preview and commit; admin allowed; anon 401', async () => {
  const { c, email } = await register();
  const csv = 'Email\nrole@example.org\n';
  db.prepare("UPDATE users SET role = 'viewer' WHERE email = ?").run(email);
  const pv = await c.post('/api/contact-import/preview', { csv });
  assert.equal(pv.status, 403);
  const cm = await c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(cm.status, 403);

  db.prepare("UPDATE users SET role = 'admin' WHERE email = ?").run(email);
  const pa = await c.post('/api/contact-import/preview', { csv });
  assert.equal(pa.status, 200, JSON.stringify(pa.json));

  const anon = client(base);
  const an = await anon.post('/api/contact-import/preview', { csv });
  assert.equal(an.status, 401);
});

// --- formula injection -------------------------------------------------------

test('formula-leading text is quote-prefixed in storage', async () => {
  const { c, tenantId } = await register();
  const csv = [
    'Name,Email,Company,Notes',
    '"=2+5+cmd|calc",f1@example.org,"+SUM(A1:A9)","@evil"',
    '"-2+3",f2@example.org,,"|pipe"',
    '"%percent",f3@example.org,,"\t=tabbed"',
  ].join('\n');
  const r = await c.post('/api/contact-import/commit', commitBody(csv));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.counts.imported, 3);
  const rows = tenantContacts(tenantId);
  const by = e => rows.find(x => x.email === e);
  assert.equal(by('f1@example.org').handle, "'=2+5+cmd|calc");
  assert.match(by('f1@example.org').notes, /Company: '\+SUM\(A1:A9\)/);
  assert.match(by('f1@example.org').notes, /'@evil/);
  assert.equal(by('f2@example.org').handle, "'-2+3");
  assert.equal(by('f2@example.org').notes, "'|pipe");
  assert.equal(by('f3@example.org').handle, "'%percent");
  assert.equal(by('f3@example.org').notes, "'=tabbed");
});

// --- limits ------------------------------------------------------------------

test('size, row and column limits refused', async () => {
  const { c } = await register();
  const big = 'Email,Notes\n' + 'big@example.org,' + 'x'.repeat(2 * 1024 * 1024) + '\n';
  const rBig = await c.post('/api/contact-import/preview', { csv: big });
  assert.equal(rBig.status, 413, JSON.stringify(rBig.json));
  assert.equal(rBig.json.error, 'csv_too_large');

  const manyRows = 'Email\n' + Array.from(
    { length: lib.MAX_ROWS + 1 }, (_, i) => `row${i}@example.org`).join('\n');
  const rRows = await c.post('/api/contact-import/preview', { csv: manyRows });
  assert.equal(rRows.status, 413, JSON.stringify(rRows.json));
  assert.equal(rRows.json.error, 'too_many_rows');

  const manyCols = Array.from(
    { length: lib.MAX_COLS + 1 }, (_, i) => 'Col' + i).join(',')
    + '\n' + Array.from({ length: lib.MAX_COLS + 1 }, () => 'x').join(',');
  const rCols = await c.post('/api/contact-import/preview', { csv: manyCols });
  assert.equal(rCols.status, 413, JSON.stringify(rCols.json));
  assert.equal(rCols.json.error, 'too_many_columns');

  // Oversized single cell: that row is invalid, the rest still import.
  const cellCsv = 'Email,Notes\n'
    + 'ok@example.org,fine\n'
    + 'huge@example.org,' + 'y'.repeat(lib.MAX_CELL_CHARS + 1) + '\n';
  const rCell = await c.post('/api/contact-import/preview', { csv: cellCsv });
  assert.equal(rCell.status, 200, JSON.stringify(rCell.json));
  assert.equal(rCell.json.counts.would_import, 1);
  assert.equal(rCell.json.counts.skipped_invalid, 1);
});

test('new-account cumulative cap: 500 in first 7 days, enforced', async () => {
  const { c, tenantId } = await register();
  const mk = (start, n) => 'Email\n' + Array.from(
    { length: n }, (_, i) => `cap${start + i}@example.org`).join('\n');

  const prev = await c.post('/api/contact-import/preview', { csv: mk(0, 505) });
  assert.equal(prev.json.limits.cumulative_cap, 500);
  assert.equal(prev.json.limits.remaining, 500);
  assert.equal(prev.json.counts.would_import, 500);
  assert.equal(prev.json.counts.skipped_over_limit, 5);

  const r = await c.post('/api/contact-import/commit', commitBody(mk(0, 505)));
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.counts.imported, 500);
  assert.equal(r.json.counts.skipped_over_limit, 5);
  assert.equal(r.json.limits.remaining, 0);
  assert.equal(tenantContacts(tenantId)
    .filter(x => x.platform === 'csv-import').length, 500);

  // Cap is cumulative: a second file imports nothing more.
  const r2 = await c.post('/api/contact-import/commit',
    commitBody(mk(1000, 10)));
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  assert.equal(r2.json.counts.imported, 0);
  assert.equal(r2.json.counts.skipped_over_limit, 10);
  const prev2 = await c.post('/api/contact-import/preview', { csv: mk(2000, 3) });
  assert.equal(prev2.json.limits.already_imported, 500);
  assert.equal(prev2.json.limits.remaining, 0);
});

test('older tenant: no cumulative cap, per-file cap only', async () => {
  const { c, tenantId } = await register();
  db.prepare("UPDATE tenants SET created_at = '2026-01-01T00:00:00.000Z' WHERE id = ?")
    .run(tenantId);
  const prev = await c.post('/api/contact-import/preview',
    { csv: 'Email\nold@example.org\n' });
  assert.equal(prev.status, 200, JSON.stringify(prev.json));
  assert.equal(prev.json.limits.cumulative_cap, null);
  assert.equal(prev.json.limits.remaining, lib.MAX_ROWS);
});
