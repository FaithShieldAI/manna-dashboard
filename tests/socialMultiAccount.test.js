'use strict';
/**
 * Multi-account social connections (migration 042, Michael's order
 * 2026-12-06): a tenant may connect several distinct accounts on the
 * SAME platform (two Facebooks, two Instagrams, ...).
 *
 *  - two same-platform accounts coexist; neither replaces the other
 *  - re-connecting the SAME (platform, handle) updates tokens in place
 *    (and handle matching is case-insensitive)
 *  - deleting one account leaves the platform's other accounts alone;
 *    an un-named delete is refused while several accounts exist
 *  - /api/social/accounts lists and disconnects per account
 *  - POST /api/social/track covers EVERY connected account
 *  - migration 042 preserves pre-existing connected_socials rows and
 *    swaps UNIQUE(tenant, platform) for UNIQUE(tenant, platform, handle)
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setupTestEnv, startServer, client } = require('./helpers');

setupTestEnv();

// Require AFTER setupTestEnv so modules pick up the test DATABASE_PATH.
const { db, forTenant } = require('../src/db');
const socialTokens = require('../src/lib/socialTokens');

let server, base;
before(async () => { ({ server, base } = await startServer()); });
after(async () => { server.close(); });

async function register(email) {
  const c = client(base);
  const r = await c.post('/api/auth/register', {
    companyName: 'Multi Co ' + email, email, password: 'multi-secret-1234',
  });
  assert.equal(r.status, 201);
  return { c, tenantId: r.json.tenant.id };
}

function rowsFor(tenantId, platform) {
  return db.prepare(
    'SELECT platform, handle, access_token_enc FROM connected_socials WHERE tenant_id = ? AND platform = ? ORDER BY handle'
  ).all(tenantId, platform);
}

test('two accounts on the same platform coexist (onboarding connect)', async () => {
  const { c, tenantId } = await register('coexist@example.org');

  const a = await c.post('/api/onboarding/socials', { platform: 'instagram', handle: '@alpha_ministry' });
  assert.equal(a.status, 201);
  assert.equal(a.json.social.handle, 'alpha_ministry');

  const b = await c.post('/api/onboarding/socials', { platform: 'instagram', handle: 'beta_personal' });
  assert.equal(b.status, 201);
  assert.equal(b.json.social.handle, 'beta_personal');

  // Both rows exist; the second connect did NOT replace the first.
  const rows = rowsFor(tenantId, 'instagram');
  assert.deepEqual(rows.map(r => r.handle), ['alpha_ministry', 'beta_personal']);

  const list = await c.get('/api/onboarding/socials');
  assert.equal(list.status, 200);
  const ig = list.json.socials.filter(s => s.platform === 'instagram');
  assert.deepEqual(ig.map(s => s.handle), ['alpha_ministry', 'beta_personal']);

  // The dashboard tracking table mirrors BOTH accounts.
  const tracked = db.prepare(
    'SELECT handle FROM social_accounts WHERE tenant_id = ? AND platform = ? ORDER BY handle'
  ).all(tenantId, 'instagram');
  assert.deepEqual(tracked.map(r => r.handle), ['alpha_ministry', 'beta_personal']);

  // db-level reads: all rows, one named row, earliest as the default.
  const tdb = forTenant(tenantId);
  assert.equal(tdb.getConnectedSocials('instagram').length, 2);
  assert.equal(tdb.getConnectedSocial('instagram', 'beta_personal').handle, 'beta_personal');
  assert.equal(tdb.getConnectedSocial('instagram').handle, 'alpha_ministry');
});

test('re-connecting the same account updates its token in place', async () => {
  const { c, tenantId } = await register('reconnect@example.org');

  await c.post('/api/onboarding/socials', {
    platform: 'facebook', handle: 'GraceChurch', access_token: 'token-one',
  });
  const again = await c.post('/api/onboarding/socials', {
    platform: 'facebook', handle: 'GraceChurch', access_token: 'token-two',
  });
  assert.equal(again.status, 201);

  let rows = rowsFor(tenantId, 'facebook');
  assert.equal(rows.length, 1); // no duplicate row
  assert.equal(socialTokens.decryptToken(rows[0].access_token_enc), 'token-two');

  // Case-variant of the same handle is the same account, not a second one.
  await c.post('/api/onboarding/socials', {
    platform: 'facebook', handle: 'gracechurch', access_token: 'token-three',
  });
  rows = rowsFor(tenantId, 'facebook');
  assert.equal(rows.length, 1);
  assert.equal(socialTokens.decryptToken(rows[0].access_token_enc), 'token-three');
});

test('deleting one account leaves the other; ambiguous delete is refused', async () => {
  const { c, tenantId } = await register('del-one@example.org');
  await c.post('/api/onboarding/socials', { platform: 'instagram', handle: 'first_ig' });
  await c.post('/api/onboarding/socials', { platform: 'instagram', handle: 'second_ig' });

  // No handle named and two accounts exist -> refused, nothing deleted.
  const ambiguous = await c.del('/api/onboarding/socials/instagram');
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.json.error, 'handle_required');
  assert.equal(rowsFor(tenantId, 'instagram').length, 2);

  // Named delete removes exactly that account.
  const del = await c.del('/api/onboarding/socials/instagram?handle=first_ig');
  assert.equal(del.status, 200);
  assert.deepEqual(rowsFor(tenantId, 'instagram').map(r => r.handle), ['second_ig']);

  // Unknown handle 404s.
  const ghost = await c.del('/api/onboarding/socials/instagram?handle=ghost');
  assert.equal(ghost.status, 404);

  // Back-compat: with one account left, the bare platform delete works.
  const last = await c.del('/api/onboarding/socials/instagram');
  assert.equal(last.status, 200);
  assert.equal(rowsFor(tenantId, 'instagram').length, 0);
});

test('/api/social/accounts lists and disconnects per account (rumble)', async () => {
  const { c, tenantId } = await register('rumble-multi@example.org');

  const r1 = await c.post('/api/social/accounts', { platform: 'rumble', handle: 'ChanOne' });
  assert.equal(r1.status, 200);
  const r2 = await c.post('/api/social/accounts', { platform: 'rumble', handle: 'ChanTwo' });
  assert.equal(r2.status, 200);
  assert.equal(rowsFor(tenantId, 'rumble').length, 2);

  const list = await c.get('/api/social/accounts');
  assert.equal(list.status, 200);
  const rumble = list.json.accounts.filter(a => a.platform === 'rumble');
  assert.deepEqual(rumble.map(a => a.handle), ['ChanOne', 'ChanTwo']);

  const ambiguous = await c.del('/api/social/accounts/rumble');
  assert.equal(ambiguous.status, 400);
  assert.equal(ambiguous.json.error, 'handle_required');
  assert.equal(rowsFor(tenantId, 'rumble').length, 2);

  const del = await c.del('/api/social/accounts/rumble?handle=ChanOne');
  assert.equal(del.status, 200);
  assert.deepEqual(rowsFor(tenantId, 'rumble').map(r => r.handle), ['ChanTwo']);
});

test('POST /api/social/track covers every connected account', async () => {
  const { c } = await register('track-all@example.org');
  // Handle-only YouTube connects: tracking answers no_token_stored per
  // account without any network, which proves each account was visited.
  await c.post('/api/onboarding/socials', { platform: 'youtube', handle: 'ChanAlpha' });
  await c.post('/api/onboarding/socials', { platform: 'youtube', handle: 'ChanBeta' });

  const one = await c.post('/api/social/track', { platform: 'youtube' });
  assert.equal(one.status, 200);
  assert.equal(one.json.results.length, 2);
  assert.deepEqual(one.json.results.map(r => r.handle).sort(), ['ChanAlpha', 'ChanBeta']);
  assert.ok(one.json.results.every(r => r.platform === 'youtube' && r.tracked === false && r.error === 'no_token_stored'));

  // A named handle narrows tracking to that one account.
  const named = await c.post('/api/social/track', { platform: 'youtube', handle: 'ChanBeta' });
  assert.equal(named.json.results.length, 1);
  assert.equal(named.json.results[0].handle, 'ChanBeta');

  // No platform named: still every connected account.
  const all = await c.post('/api/social/track', {});
  assert.equal(all.status, 200);
  assert.equal(all.json.results.length, 2);
  assert.deepEqual(all.json.results.map(r => r.handle).sort(), ['ChanAlpha', 'ChanBeta']);
});

test('migration 042 preserves existing rows and rekeys the unique constraint', () => {
  const { DatabaseSync } = require('node:sqlite');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'd2rm-mig042-'));
  const file = path.join(dir, 'old.db');
  const old = new DatabaseSync(file);
  try {
    old.exec('PRAGMA foreign_keys = ON;');
    old.exec('CREATE TABLE tenants (id INTEGER PRIMARY KEY);');
    old.exec("INSERT INTO tenants (id) VALUES (1);");
    // The table exactly as migration 020 left it.
    old.exec(`
      CREATE TABLE connected_socials (
        id               INTEGER PRIMARY KEY,
        tenant_id        INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
        platform         TEXT NOT NULL CHECK (platform IN
                           ('instagram','tiktok','youtube','x','facebook','truth','rumble')),
        handle           TEXT NOT NULL CHECK (length(handle) BETWEEN 1 AND 80),
        access_token_enc TEXT,
        refresh_token_enc TEXT,
        expires_at       TEXT,
        created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (tenant_id, platform)
      );
      CREATE INDEX idx_connected_socials_tenant ON connected_socials(tenant_id);
      INSERT INTO connected_socials (tenant_id, platform, handle, access_token_enc)
      VALUES (1, 'instagram', 'kept_handle', 'gcm:xyz'),
             (1, 'facebook', 'kept_page', NULL);
    `);

    const sql = fs.readFileSync(
      path.join(__dirname, '..', 'migrations', '042_connected_socials_multi_account.sql'), 'utf8');
    old.exec(sql);

    // Pre-existing rows survived intact. (node:sqlite rows carry a null
    // prototype — spread into plain objects before the strict compare.)
    const kept = old.prepare(
      'SELECT platform, handle, access_token_enc FROM connected_socials ORDER BY platform'
    ).all().map(r => ({ ...r }));
    assert.deepEqual(kept, [
      { platform: 'facebook', handle: 'kept_page', access_token_enc: null },
      { platform: 'instagram', handle: 'kept_handle', access_token_enc: 'gcm:xyz' },
    ]);

    // A second account on the same platform now fits...
    old.prepare(
      'INSERT INTO connected_socials (tenant_id, platform, handle) VALUES (1, ?, ?)'
    ).run('instagram', 'second_handle');
    // ...but the same (platform, handle) twice does not, in any casing.
    assert.throws(
      () => old.prepare(
        'INSERT INTO connected_socials (tenant_id, platform, handle) VALUES (1, ?, ?)'
      ).run('instagram', 'second_handle'),
      /UNIQUE/i
    );
    assert.throws(
      () => old.prepare(
        'INSERT INTO connected_socials (tenant_id, platform, handle) VALUES (1, ?, ?)'
      ).run('instagram', 'SECOND_HANDLE'),
      /UNIQUE/i
    );
  } finally {
    old.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
