'use strict';
/**
 * School Athletics tab (2026-12-01, Michael's order): the Christian
 * schools list lives in MannaAi under a School Athletics tab, for the
 * house side only.
 *
 * Pins:
 *   1. The committed dataset (data/seed/schools-christian.json) carries
 *      the full collected list: 5,571 schools, 554 colleges and 5,017
 *      high schools, matching schools-christian-us.csv.
 *   2. The API serves summary + filtered, paged search (name/city,
 *      state, level) to the house tenant (tenant 1).
 *   3. Any other tenant gets 403 on every /api/schools route, and an
 *      unauthenticated caller gets 401.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { setupTestEnv, startServer, client } = require('./helpers');

setupTestEnv();

let server, base;
before(async () => { ({ server, base } = await startServer()); });
after(async () => { server.close(); });

const { unscoped } = require('../src/db');
const password = require('../src/lib/password');
const schools = require('../src/lib/schoolAthletics');

const PW = 'schools-secret-pw-12345';

async function loginAs(email) {
  const c = client(base);
  const r = await c.post('/api/auth/login', { email, password: PW });
  assert.equal(r.status, 200, 'login failed: ' + JSON.stringify(r.json));
  return c;
}

let house, foreign;
before(async () => {
  // The house tenant (id 1) is created by the app's own boot seeding in
  // a fresh database; add an owner user to it rather than minting a
  // tenant and hoping for id 1.
  const houseTenant = unscoped.getTenantById(schools.HOUSE_TENANT_ID);
  assert.ok(houseTenant, 'house tenant (id 1) exists after boot');
  unscoped.createUser(houseTenant.id, 'house@schools.test', await password.hash(PW), 'House User', 'owner');
  house = { tenant: houseTenant, client: await loginAs('house@schools.test') };

  const inserted = unscoped.createTenant('Other Tenant', 'other-tenant-test', 'pro');
  const otherTenant = unscoped.getTenantById(inserted.lastInsertRowid);
  assert.notEqual(otherTenant.id, schools.HOUSE_TENANT_ID);
  unscoped.createUser(otherTenant.id, 'other@schools.test', await password.hash(PW), 'Other User', 'owner');
  foreign = { tenant: otherTenant, client: await loginAs('other@schools.test') };
});

test('dataset carries the full collected list: 5,571 = 554 colleges + 5,017 high schools', () => {
  const s = schools.summary();
  assert.equal(s.total, 5571);
  assert.equal(s.colleges, 554);
  assert.equal(s.highSchools, 5017);
  assert.equal(s.total, s.colleges + s.highSchools);
  assert.ok(s.states.length >= 50, 'schools span the country, states: ' + s.states.length);
});

test('lib query filters by level, state and search text, and pages', () => {
  assert.equal(schools.query({ level: 'college' }).total, 554);
  assert.equal(schools.query({ level: 'high_school' }).total, 5017);
  const al = schools.query({ state: 'AL' });
  assert.ok(al.total > 0 && al.schools.every(r => r.state === 'AL'));
  const faulkner = schools.query({ q: 'Faulkner' });
  assert.ok(faulkner.schools.some(r => r.name === 'Faulkner University'));
  const page = schools.query({ limit: 10, offset: 0 });
  assert.equal(page.schools.length, 10);
  assert.equal(page.total, 5571);
});

test('house tenant reads summary and search over HTTP', async () => {
  const s = await house.client.get('/api/schools/summary');
  assert.equal(s.status, 200);
  assert.equal(s.json.ok, true);
  assert.equal(s.json.total, 5571);
  assert.equal(s.json.colleges, 554);
  assert.equal(s.json.highSchools, 5017);

  const q = await house.client.get('/api/schools?level=college&limit=5');
  assert.equal(q.status, 200);
  assert.equal(q.json.total, 554);
  assert.equal(q.json.schools.length, 5);
  assert.ok(q.json.schools.every(r => r.level === 'college'));

  const bad = await house.client.get('/api/schools?level=junior');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error, 'invalid_level');
});

test('other tenants are refused, and logged-out callers are refused', async () => {
  const s = await foreign.client.get('/api/schools/summary');
  assert.equal(s.status, 403);
  assert.equal(s.json.ok, false);
  const q = await foreign.client.get('/api/schools');
  assert.equal(q.status, 403);

  const anon = client(base);
  const a = await anon.get('/api/schools/summary');
  assert.equal(a.status, 401);
});
