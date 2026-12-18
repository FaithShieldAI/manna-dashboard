'use strict';
/** Disable-only user flag (migration 051, 2026-12-18):
 * disabled login refused with correct password, live session refused,
 * forgot/reset refused, other users unaffected, undo restores login. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer, client } = require('./helpers');
setupTestEnv();
let server, base, db;
before(async () => { ({ server, base } = await startServer()); db = require('../src/db').db; });
after(async () => { server.close(); });

async function register(email) {
  const c = client(base);
  const r = await c.post('/api/auth/register', { companyName: 'Disable Co', email, password: 'original-password-1' });
  assert.equal(r.status, 201);
  return c;
}
function setDisabled(email, val) {
  db.prepare('UPDATE users SET disabled_at = ? WHERE email = ?').run(val, email);
}

test('disabled login refused with correct password, no session', async () => {
  await register('disabled-login@example.org');
  setDisabled('disabled-login@example.org', new Date().toISOString());
  const c = client(base);
  const r = await c.post('/api/auth/login', { email: 'disabled-login@example.org', password: 'original-password-1' });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'invalid_credentials');
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 401);
});

test('live session refused after disable', async () => {
  const c = await register('disabled-session@example.org');
  assert.equal((await c.get('/api/auth/me')).status, 200);
  setDisabled('disabled-session@example.org', new Date().toISOString());
  assert.equal((await c.get('/api/auth/me')).status, 401);
});

test('forgot and reset refused for disabled user', async () => {
  const c = await register('disabled-reset@example.org');
  const f1 = await c.post('/api/auth/forgot-password', { email: 'disabled-reset@example.org' });
  assert.ok(f1.json.devResetToken);
  setDisabled('disabled-reset@example.org', new Date().toISOString());
  const reset = await c.post('/api/auth/reset-password', { token: f1.json.devResetToken, password: 'brand-new-password-1' });
  assert.equal(reset.status, 400);
  assert.equal(reset.json.error, 'invalid_token');
  const f2 = await client(base).post('/api/auth/forgot-password', { email: 'disabled-reset@example.org' });
  assert.equal(f2.status, 200);
  assert.equal(f2.json.ok, true);
  assert.equal(f2.json.devResetToken, undefined);
});

test('other users unaffected and undo restores login', async () => {
  await register('still-enabled@example.org');
  const c = client(base);
  assert.equal((await c.post('/api/auth/login', { email: 'still-enabled@example.org', password: 'original-password-1' })).status, 200);
  setDisabled('disabled-login@example.org', null);
  const c2 = client(base);
  assert.equal((await c2.post('/api/auth/login', { email: 'disabled-login@example.org', password: 'original-password-1' })).status, 200);
});
