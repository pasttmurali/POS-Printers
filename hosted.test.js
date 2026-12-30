import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createHost } from './hosted.js';

const dir = mkdtempSync(join(tmpdir(), 'pos-host-'));
const host = createHost(dir, { domain: 'pos.test', masterPassword: 'master-secret', clock: () => '2026-05-10' });
await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
after(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });

const cookies = {}; // who -> { cookie name: value }
// node:http rather than fetch, because each shop is chosen by the Host header.
function call(who, sub, method, path, body, extra) {
  return new Promise((resolve, reject) => {
    const jar = Object.entries(cookies[who] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = { Host: sub ? `${sub}.pos.test` : 'pos.test', ...(body && { 'Content-Type': 'application/json' }), ...(jar && { Cookie: jar }), ...extra };
    const req = request({ host: '127.0.0.1', port: host.server.address().port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        for (const c of res.headers['set-cookie'] || []) {
          const [name, value] = c.split(';')[0].split('=');
          cookies[who] = { ...cookies[who], [name]: value };
        }
        try { data = JSON.parse(data); } catch { /* a page, not JSON */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
const shop = (slug) => ({ slug, name: `Shop ${slug}`, owner: 'O', username: 'admin', password: `pass-${slug}` });

test('many shops: kept apart, managed only by the seller', async () => {
  assert.equal((await call('x', 'admin', 'GET', '/api/shops')).status, 401);
  assert.equal((await call('x', 'admin', 'POST', '/api/shops', shop('one'))).status, 401);
  assert.equal((await call('x', 'admin', 'POST', '/api/login', { password: 'wrong' })).status, 401);
  assert.equal((await call('me', 'admin', 'POST', '/api/login', { password: 'master-secret' })).status, 200);
  for (const bad of ['admin', '../x', 'A B', 'a']) assert.equal((await call('me', 'admin', 'POST', '/api/shops', shop(bad))).status, 400, bad);
  assert.equal((await call('me', 'admin', 'POST', '/api/shops', { ...shop('one'), password: '1' })).status, 400);
  assert.equal((await call('me', 'admin', 'POST', '/api/shops', shop('one'))).status, 200);
  assert.equal((await call('me', 'admin', 'POST', '/api/shops', shop('two'))).status, 200);
  assert.equal((await call('me', 'admin', 'POST', '/api/shops', shop('one'))).status, 400);
  assert.equal((await call('x', 'nobody', 'GET', '/api/state')).status, 404);

  const state = (await call('x', 'one', 'GET', '/api/state')).data;
  assert.deepEqual([state.needsSetup, state.hosted, state.settings.shop_name], [false, true, 'Shop one']);
  assert.equal((await call('x', 'one', 'POST', '/api/setup', { shop_name: 'h', name: 'h', username: 'h', password: 'hhhhhh' })).status, 403);
  assert.equal((await call('one', 'one', 'POST', '/api/login', { username: 'admin', password: 'pass-one' })).status, 200);
  assert.equal((await call('two', 'two', 'POST', '/api/login', { username: 'admin', password: 'pass-two' })).status, 200);
  assert.equal((await call('one', 'one', 'GET', '/api/state')).data.user.must_change, 1);
  assert.equal((await call('one', 'one', 'GET', '/api/products')).status, 403, 'a temporary password opens nothing');
  for (const [who, old] of [['one', 'pass-one'], ['two', 'pass-two']]) {
    assert.equal((await call(who, who, 'POST', '/api/password', { current: old, password: `newpass-${who}` })).status, 200);
  }
  assert.equal((await call('two', 'two', 'GET', '/api/products')).status, 200);
  assert.equal((await call('x', 'two', 'POST', '/api/login', { username: 'admin', password: 'newpass-one' })).status, 401);
  assert.equal((await call('one', 'two', 'GET', '/api/products')).status, 401, "one shop's login is nothing in another");
  assert.equal((await call('one', 'admin', 'GET', '/api/shops')).status, 401);
  assert.equal((await call('one', 'one', 'POST', '/api/backup-folder', { folder: dir })).status, 403);
  assert.equal((await call('one', 'one', 'POST', '/api/license', { key: 'x' })).status, 403);

  const bill = { kind: 'sale', items: [{ description: 'Only in one', qty: 1, unit_price: 100 }], payment: { amount: 100, method: 'cash' } };
  assert.equal((await call('one', 'one', 'POST', '/api/invoices', bill)).status, 200);
  assert.equal((await call('one', 'one', 'GET', '/api/invoices')).data.length, 1);
  assert.equal((await call('two', 'two', 'GET', '/api/invoices')).data.length, 0);

  const list = (await call('me', 'admin', 'GET', '/api/shops')).data.data;
  assert.deepEqual(list.map((s) => [s.slug, s.users, s.admins, s.last_used]), [['one', 1, ['admin'], '2026-05-10'], ['two', 1, ['admin'], '2026-05-10']]);

  const update = (extra) => call('me', 'admin', 'POST', '/api/update', { slug: 'one', name: 'Shop one', ...extra });
  await update({ paid_until: '2026-05-01' });
  assert.equal((await call('one', 'one', 'GET', '/api/state')).data.license.status, 'expired');
  await update({ suspended: true });
  assert.equal((await call('one', 'one', 'GET', '/api/products')).status, 403);
  assert.equal((await call('two', 'two', 'GET', '/api/products')).status, 200);
  await update({ suspended: false });
  assert.equal((await call('one', 'one', 'GET', '/api/invoices')).data.length, 1, 'data is kept while paused');

  assert.equal((await call('me', 'admin', 'POST', '/api/reset', { slug: 'one', username: 'admin', password: 'fresh-pass' })).status, 200);
  assert.equal((await call('one', 'one', 'GET', '/api/products')).status, 401, 'old logins end');
  assert.equal((await call('one', 'one', 'POST', '/api/login', { username: 'admin', password: 'fresh-pass' })).status, 200);
  assert.equal((await call('one', 'one', 'GET', '/api/products')).status, 403, 'a reset gives a temporary password again');
  assert.equal((await call('one', 'one', 'POST', '/api/password', { current: 'fresh-pass', password: 'fresh-pass-2' })).status, 200);
  assert.equal((await call('one', 'one', 'GET', '/api/products')).status, 200);

  // Without a typed password the seller gets a made-up one, shown once.
  const made = (await call('me', 'admin', 'POST', '/api/shops', { slug: 'three', name: 'Three', owner: 'O', username: 'boss', phone: '0771234567' })).data.data;
  assert.deepEqual([made.login, made.password.length, made.phone], ['boss@three', 10, '0771234567']);
  assert.equal((await call('t', 'three', 'POST', '/api/login', { username: 'boss', password: made.password })).status, 200);
  const again = (await call('me', 'admin', 'POST', '/api/reset', { slug: 'three', username: 'boss' })).data.data;
  assert.notEqual(again.password, made.password);
  assert.equal((await call('t', 'three', 'GET', '/api/state')).data.user, null, 'the old session ended');
  const waiting = (await call('me', 'admin', 'GET', '/api/shops')).data.data.find((s) => s.slug === 'three').waiting;
  assert.deepEqual(waiting.map((w) => [w.username, w.expired]), [['boss', 0]], 'the seller sees who has not set their own password');
  assert.equal((await call('me', 'admin', 'POST', '/api/password', { current: 'master-secret', password: 'password1' })).status, 400, 'the seller password cannot be easy either');
});

test('one address for every shop: the shop code is typed at login', async () => {
  const at = (who, method, path, body, shopCode) => call(who, '', method, path, body, shopCode && { 'X-Shop': shopCode });
  const state = (await at('u', 'GET', '/api/state')).data;
  assert.deepEqual([state.chooseShop, state.user, state.needsSetup], [true, null, false]);
  assert.equal((await at('u', 'GET', '/api/products')).status, 401);
  assert.equal((await at('u', 'GET', '/')).status, 200, 'the page itself is public');
  assert.equal((await at('u', 'GET', '/server.js')).status, 404);
  const login = (code, password) => at('u', 'POST', '/api/login', { username: 'admin', password }, code);
  assert.equal((await login(undefined, 'newpass-two')).status, 401, 'no code');
  assert.equal((await login('nothere', 'newpass-two')).status, 401);
  assert.equal((await login('../x', 'newpass-two')).status, 401);
  assert.equal((await login('one', 'newpass-two')).status, 401, "the other shop's password");
  assert.equal((await at('u', 'GET', '/api/products')).status, 401, 'a failed login remembers nothing');

  assert.equal((await login('two', 'newpass-two')).status, 200);
  const mine = (await at('u', 'GET', '/api/state')).data;
  assert.deepEqual([mine.user.username, mine.settings.shop_name, mine.chooseShop], ['admin', 'Shop two', undefined]);
  assert.equal((await at('u', 'GET', '/api/invoices')).data.length, 0, 'it is shop two, not shop one');
  // A code on any other request is ignored: only the login chooses a shop.
  assert.equal((await at('u', 'GET', '/api/state', undefined, 'one')).data.settings.shop_name, 'Shop two');

  assert.equal((await login('one', 'fresh-pass-2')).status, 200);
  assert.equal((await at('u', 'GET', '/api/invoices')).data.length, 1, 'now shop one');
  await at('u', 'POST', '/api/logout', {});
  assert.equal((await at('u', 'GET', '/api/state')).data.chooseShop, true);
  assert.equal((await at('u', 'GET', '/api/products')).status, 401);

  await call('me', 'admin', 'POST', '/api/update', { slug: 'one', name: 'Shop one', suspended: true });
  const paused = await login('one', 'fresh-pass-2');
  assert.deepEqual([paused.status, /paused/.test(paused.data.error)], [403, true]);
  await call('me', 'admin', 'POST', '/api/update', { slug: 'one', name: 'Shop one', suspended: false });
});
