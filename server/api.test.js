import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
process.env.ADMIN_PASS = 'testpass';
const { app } = await import('./index.js');

let base, server;
test.before(async () => { server = app.listen(0); base = `http://localhost:${server.address().port}`; });
test.after(() => server.close());

const call = async (path, { method = 'GET', body, token } = {}) => {
  const res = await fetch(base + '/api' + path, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
};
const shopInfo = { business_name: 'Chai Point', contact_name: 'Ravi Patil', phone: '9876543210', email: 'ravi@example.com' };
const register = async (username, role) => (await call('/auth/register', { method: 'POST',
  body: { username, password: 'secret1', role, ...(role === 'advertiser' ? shopInfo : {}) } })).data.token;

test('shop pays, user earns, margin is kept', async () => {
  const admin = (await call('/auth/login', { method: 'POST', body: { username: 'admin', password: 'testpass' } })).data.token;
  const shop = await register('chai_shop', 'advertiser');
  const user = await register('harsh', 'user');

  // shop adds funds, admin confirms
  await call('/shop/topups', { method: 'POST', token: shop, body: { amount: 500, ref: 'UPI12345' } });
  let ov = (await call('/admin/overview', { token: admin })).data;
  await call(`/admin/topups/${ov.topups[0].id}/approve`, { method: 'POST', token: admin });
  assert.equal((await call('/me', { token: shop })).data.balance_paise, 50000);

  // shop creates a survey, hidden until admin approves
  const made = await call('/shop/campaigns', { method: 'POST', token: shop, body: {
    type: 'survey', title: 'Chai habits', questions: ['How many cups a day?'], budget: 20 + 80 } });
  assert.equal(made.status, 200);
  assert.equal((await call('/campaigns', { token: user })).data.length, 0);
  // the shop cannot set its own price
  assert.equal((await call(`/admin/campaigns/${made.data.id}/approve`, { method: 'POST', token: shop, body: { payout: 1, share_pct: 90 } })).status, 403);
  // admin must give a price; cannot approve what the shop has not funded
  assert.equal((await call(`/admin/campaigns/${made.data.id}/approve`, { method: 'POST', token: admin, body: {} })).status, 400);
  assert.equal((await call(`/admin/campaigns/${made.data.id}/approve`, { method: 'POST', token: admin,
    body: { payout: 10, share_pct: 60, max_completions: 1000, min_seconds: 5 } })).status, 400);
  // owner sets the price: shop pays 10 per completion, user gets 60%, 2 completions max
  assert.equal((await call(`/admin/campaigns/${made.data.id}/approve`, { method: 'POST', token: admin,
    body: { payout: 10, share_pct: 60, max_completions: 2, min_seconds: 5 } })).status, 200);
  const list = (await call('/campaigns', { token: user })).data;
  assert.equal(list.length, 1);
  assert.equal(list[0].reward_paise, 600);

  // cannot complete without starting, or too fast
  assert.equal((await call(`/campaigns/${made.data.id}/complete`, { method: 'POST', token: user, body: { answers: ['3'] } })).status, 400);
  await call(`/campaigns/${made.data.id}/start`, { method: 'POST', token: user });
  assert.equal((await call(`/campaigns/${made.data.id}/complete`, { method: 'POST', token: user, body: { answers: ['3'] } })).status, 400);

  await new Promise((r) => setTimeout(r, 5100));
  const done = await call(`/campaigns/${made.data.id}/complete`, { method: 'POST', token: user, body: { answers: ['3'] } });
  assert.equal(done.data.reward_paise, 600);
  // second attempt blocked
  assert.equal((await call(`/campaigns/${made.data.id}/complete`, { method: 'POST', token: user, body: { answers: ['3'] } })).status, 409);

  // the shop sees stats and anonymous survey answers, and only for its own campaign
  const mine = (await call('/shop/campaigns', { token: shop })).data.find((x) => x.id === made.data.id);
  assert.equal(mine.starts, 1);
  assert.equal(mine.completions, 1);
  const results = await call(`/shop/campaigns/${made.data.id}/results`, { token: shop });
  assert.equal(results.status, 200);
  assert.deepEqual(results.data.responses.map((x) => x.answers), [['3']]);
  assert.ok(!JSON.stringify(results.data).includes('harsh'));
  const other = await register('other_shop', 'advertiser');
  assert.equal((await call(`/shop/campaigns/${made.data.id}/results`, { token: other })).status, 404);
  assert.equal((await call(`/shop/campaigns/${made.data.id}/results`, { token: user })).status, 403);

  assert.equal((await call('/me', { token: user })).data.balance_paise, 600);
  assert.equal((await call('/me', { token: shop })).data.balance_paise, 49000);
  ov = (await call('/admin/overview', { token: admin })).data;
  assert.equal(ov.totals.margin_paise, 400);
});

test('roles are enforced', async () => {
  const user = await register('someuser', 'user');
  assert.equal((await call('/shop/campaigns', { method: 'POST', token: user, body: {} })).status, 403);
  assert.equal((await call('/admin/overview', { token: user })).status, 403);
  assert.equal((await call('/me')).status, 401);
});

test('shops must leave contact details', async () => {
  const bad = await call('/auth/register', { method: 'POST', body: { username: 'nocontact', password: 'secret1', role: 'advertiser' } });
  assert.equal(bad.status, 400);
  const badPhone = await call('/auth/register', { method: 'POST', body: { username: 'badphone', password: 'secret1', role: 'advertiser', ...shopInfo, phone: '123' } });
  assert.equal(badPhone.status, 400);
});
