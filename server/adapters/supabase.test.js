import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewerMiddleware } from './supabase.js';

function context({ token = 'valid-token', user = { id: 'reviewer-1', email: 'reviewer@example.test' }, membership = { user_id: 'reviewer-1', role: 'reviewer', active: true }, authError = null, membershipError = null } = {}) {
  const client = {
    auth: { async getUser(provided) { assert.equal(provided, token); return { data: { user }, error: authError }; } },
    from(table) {
      assert.equal(table, 'reviewer_memberships');
      const query = { select() { return this; }, eq() { return this; }, async maybeSingle() { return { data: membership, error: membershipError }; } };
      return query;
    }
  };
  const req = { get: name => name === 'authorization' && token ? `Bearer ${token}` : '' };
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  return { middleware: createReviewerMiddleware(client), req, res };
}

test('rejects missing reviewer access tokens', async () => {
  const c = context({ token: '' });
  let advanced = false;
  await c.middleware(c.req, c.res, () => { advanced = true; });
  assert.equal(c.res.statusCode, 401);
  assert.equal(advanced, false);
});

test('rejects expired or invalid access tokens', async () => {
  const c = context({ authError: new Error('expired') });
  await c.middleware(c.req, c.res, () => assert.fail('Invalid token must not pass.'));
  assert.equal(c.res.statusCode, 401);
});

test('denies authenticated accounts without active reviewer membership', async () => {
  const c = context({ membership: { user_id: 'reviewer-1', role: 'reviewer', active: false } });
  await c.middleware(c.req, c.res, () => assert.fail('Inactive membership must not pass.'));
  assert.equal(c.res.statusCode, 403);
});

test('attaches verified reviewer identity for active reviewer membership', async () => {
  const c = context();
  let advanced = false;
  await c.middleware(c.req, c.res, () => { advanced = true; });
  assert.equal(advanced, true);
  assert.deepEqual(c.req.reviewer, { id: 'reviewer-1', email: 'reviewer@example.test', role: 'reviewer' });
});
