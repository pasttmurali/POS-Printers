import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createApp } from './server.js';
import { tierPrice, lineAmount, code128 } from './public/pricing.js';

const dir = mkdtempSync(join(tmpdir(), 'pos-test-'));
const seller = generateKeyPairSync('ed25519');
let day = '2026-01-01';
const app = createApp(dir, { computerId: 'AAAA-BBBB-CCCC', publicKey: seller.publicKey, clock: () => day });
let base;
let products;
const cookies = {};
async function call(who, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body && { 'Content-Type': 'application/json' }), ...(cookies[who] && { Cookie: cookies[who] }) },
    body: body && JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookies[who] = set.split(';')[0];
  return { status: res.status, data: await res.json() };
}
const product = (name) => products.find((p) => p.name === name);
const stock = async (id) => (await call('boss', 'GET', '/materials')).data.find((m) => m.id === id).qty;
const line = (p, qty, extra) => ({ product_id: p.id, description: p.name, qty, unit_price: p.price, ...extra });

before(async () => {
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}/api`;
  const setup = { shop_name: 'T', name: 'Boss', username: 'boss', password: 'secret1' };
  assert.equal((await call('boss', 'POST', '/setup', setup)).status, 200);
  await call('boss', 'POST', '/users', { name: 'Cash', username: 'cash', password: 'secret2', role: 'cashier' });
  assert.equal((await call('cash', 'POST', '/login', { username: 'cash', password: 'secret2' })).status, 200);
  products = (await call('boss', 'GET', '/products')).data;
});
after(() => {
  app.server.closeAllConnections();
  app.server.close();
  app.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('pricing: bulk tiers, square feet, inches and minimum charge', () => {
  const p = { price: 1000, tiers: [{ min_qty: 100, price: 800 }, { min_qty: 500, price: 600 }] };
  assert.deepEqual([99, 100, 500].map((q) => tierPrice(p, q)), [1000, 800, 600]);
  const b = { pricing: 'sqft', qty: 2, unit_price: 12000, min_charge: 50000 };
  assert.equal(lineAmount({ ...b, width: 6, height: 3, size_unit: 'ft' }), 432000);
  assert.equal(lineAmount({ ...b, width: 72, height: 36, size_unit: 'in' }), 432000);
  assert.equal(lineAmount({ ...b, width: 1, height: 1, size_unit: 'ft' }), 50000);
});

test('access control', async () => {
  assert.equal((await call('nobody', 'GET', '/products')).status, 401);
  const setup = { shop_name: 'x', name: 'x', username: 'x', password: 'xxxxxx' };
  assert.equal((await call('nobody', 'POST', '/setup', setup)).status, 403);
  for (const [m, p, b] of [['GET', '/reports'], ['GET', '/users'], ['GET', '/backup'],
    ['POST', '/products', {}], ['POST', '/invoices/1/void', {}]]) {
    assert.equal((await call('cash', m, p, b)).status, 403, p);
  }
});

test('job with advance, balance payment, then cancel restores stock and money', async () => {
  const flex = product('Flex banner');
  const start = await stock(flex.material_id);
  const bill = {
    kind: 'sale', job: true, due_date: '2030-01-01', discount: 2000,
    items: [line(flex, 2, { width: 6, height: 3, size_unit: 'ft' })],
    payment: { amount: 100000, method: 'cash' },
  };
  assert.equal((await call('cash', 'POST', '/invoices', bill)).status, 400, 'customer required');
  assert.equal(await stock(flex.material_id), start, 'failed bill leaves stock alone');
  const customer = { name: 'Kumar', phone: '0771234567' };
  const { data: i } = await call('cash', 'POST', '/invoices', { ...bill, customer });
  assert.deepEqual([i.number, i.total, i.balance, i.status], ['INV-00001', 430000, 330000, 'pending']);
  assert.equal(await stock(flex.material_id), start - 36);
  assert.equal((await call('cash', 'GET', '/customers')).data[0].balance, 330000);
  assert.equal((await call('cash', 'POST', `/invoices/${i.id}/payments`, { amount: 330001, method: 'card' })).status, 400);
  assert.equal((await call('cash', 'POST', `/invoices/${i.id}/payments`, { amount: 330000, method: 'card' })).data.balance, 0);
  assert.equal((await call('cash', 'POST', `/invoices/${i.id}/status`, { status: 'ready' })).data.status, 'ready');
  let r = (await call('boss', 'GET', '/reports')).data;
  assert.deepEqual([r.sales.total, r.received.cash, r.received.card], [430000, 100000, 330000]);
  assert.equal((await call('boss', 'POST', `/invoices/${i.id}/void`, { reason: 'test' })).data.voided, 1);
  assert.equal((await call('boss', 'POST', `/invoices/${i.id}/void`, { reason: 'test' })).status, 400);
  assert.equal(await stock(flex.material_id), start);
  r = (await call('boss', 'GET', '/reports')).data;
  assert.deepEqual([r.sales.total, r.received.cash, r.received.card, r.outstanding], [0, 0, 0, 0]);
});

test('quotation does not touch stock and can be billed once', async () => {
  const copy = product('Photocopy A4 B/W');
  const start = await stock(copy.material_id);
  const { data: quote } = await call('cash', 'POST', '/invoices', { kind: 'quote', items: [line(copy, 10)] });
  assert.equal(quote.number, 'QUO-00001');
  assert.equal(await stock(copy.material_id), start);
  const sale = { kind: 'sale', from_quote: quote.id, items: [line(copy, 10)], payment: { amount: 10000, method: 'cash' } };
  assert.equal((await call('cash', 'POST', '/invoices', sale)).data.status, 'delivered');
  assert.equal((await call('cash', 'POST', '/invoices', sale)).status, 400);
  assert.equal(await stock(copy.material_id), start - 10);
});

test('bad input is rejected', async () => {
  const p = products[0];
  for (const item of [line(p, 0), line(p, -1), line(p, 1, { unit_price: 1.5 }), line(p, '5'),
    { description: '', qty: 1, unit_price: 1 }]) {
    const bill = { kind: 'sale', items: [item], customer: { name: 'A' } };
    assert.equal((await call('cash', 'POST', '/invoices', bill)).status, 400);
  }
});

test('order with advance is finished by deliver', async () => {
  const items = [{ description: 'Banner', qty: 1, unit_price: 500000 }];
  const order = async () => (await call('cash', 'POST', '/invoices', {
    kind: 'sale', job: true, items, customer: { name: 'Nila' }, payment: { amount: 200000, method: 'cash' } })).data;
  const a = await order();
  const deliver = (id, amount) => call('cash', 'POST', `/invoices/${id}/deliver`, { amount, method: 'cash' });
  assert.equal((await deliver(a.id, 300001)).status, 400);
  assert.equal((await call('cash', 'GET', `/invoices/${a.id}`)).data.status, 'pending');
  const done = (await deliver(a.id, 300000)).data;
  assert.deepEqual([done.status, done.balance, done.payments.length], ['delivered', 0, 2]);
  assert.equal((await deliver(a.id, 0)).status, 400);
  const credit = (await deliver((await order()).id, 100000)).data;
  assert.deepEqual([credit.status, credit.balance], ['delivered', 200000]);
});

test('extra charge raises total and balance until delivery', async () => {
  const { data: i } = await call('cash', 'POST', '/invoices', {
    kind: 'sale', job: true, discount: 1000, items: [{ description: 'Banner', qty: 1, unit_price: 50000 }],
    customer: { name: 'Nila' }, payment: { amount: 20000, method: 'cash' } });
  const charge = (amount) => call('cash', 'POST', `/invoices/${i.id}/charge`, { description: 'Design', amount });
  assert.equal((await charge(0)).status, 400);
  const { data: c } = await charge(15000);
  assert.deepEqual([c.subtotal, c.total, c.balance, c.items.length], [65000, 64000, 44000, 2]);
  await call('cash', 'POST', `/invoices/${i.id}/deliver`, { amount: 44000, method: 'cash' });
  assert.equal((await charge(15000)).status, 400);
});

test('all bills of a customer are found by phone in any format', async () => {
  for (const phone of ['076 555 1234', '0765551234', '+94765551234']) {
    await call('cash', 'POST', '/invoices', {
      kind: 'sale', items: [{ description: 'Copy', qty: 1, unit_price: 1000 }], customer: { name: 'Ravi', phone } });
  }
  for (const q of ['0765551234', '076-555-1234', '+94 76 555 1234']) {
    assert.equal((await call('cash', 'GET', `/invoices?${new URLSearchParams({ q })}`)).data.length, 3, q);
  }
  const ravi = (await call('cash', 'GET', '/customers')).data.filter((c) => c.name === 'Ravi');
  assert.deepEqual(ravi.map((c) => [c.bills, c.balance]), [[3, 3000]]);
});

test('admin password can be reset once with the recovery code only', async () => {
  const recover = (body) => call('nobody', 'POST', '/recover', { username: 'boss', password: 'newpass1', ...body });
  assert.equal((await call('cash', 'POST', '/recovery', {})).status, 403);
  assert.equal((await call('nobody', 'GET', '/state')).data.settings.recovery_hash, undefined);
  const { recoveryCode: code } = (await call('boss', 'POST', '/recovery', {})).data;
  assert.equal((await recover({ code: 'AAAA-AAAA-AAAA-AAAA' })).status, 401);
  assert.equal((await recover({ code: '' })).status, 401);
  assert.equal((await recover({ code, username: 'cash' })).status, 401, 'cashier is not an admin');
  assert.equal((await recover({ code, password: '123' })).status, 400);
  const done = await recover({ code: code.toLowerCase().replaceAll('-', ' ') });
  assert.equal(done.status, 200);
  assert.notEqual(done.data.recoveryCode, code);
  assert.equal((await recover({ code })).status, 401, 'a code works once');
  assert.equal((await call('boss', 'GET', '/users')).status, 401, 'old sessions end');
  assert.equal((await call('boss', 'POST', '/login', { username: 'boss', password: 'secret1' })).status, 401);
  assert.equal((await call('boss', 'POST', '/login', { username: 'boss', password: 'newpass1' })).status, 200);
});

test('license: trial, wrong keys, active, expired', async () => {
  const makeKey = (computer, until, key = seller.privateKey) => {
    const data = Buffer.from(JSON.stringify({ shop: 'T', computer, until })).toString('base64url');
    return `${data}.${sign(null, Buffer.from(data), key).toString('base64url')}`;
  };
  const status = async () => (await call('cash', 'GET', '/state')).data.license.status;
  const bill = async () => (await call('cash', 'POST', '/invoices', { kind: 'quote', items: [line(products[0], 1)] })).status;
  const activate = (key, who = 'boss') => call(who, 'POST', '/license', { key });
  assert.equal((await call('nobody', 'GET', '/state')).data.license, null);
  day = '2026-01-14';
  assert.deepEqual([await status(), await bill()], ['trial', 200]);
  day = '2026-01-15';
  assert.deepEqual([await status(), await bill()], ['ended', 402]);
  assert.equal((await call('cash', 'GET', '/invoices')).status, 200, 'old bills still open');
  const good = makeKey('AAAA-BBBB-CCCC', '2026-12-31');
  assert.equal((await activate(good, 'cash')).status, 403);
  assert.equal((await activate(makeKey('AAAA-BBBB-CCCC', '2026-12-31', generateKeyPairSync('ed25519').privateKey))).status, 400);
  assert.equal((await activate(makeKey('AAAA-BBBB-DDDD', '2026-12-31'))).status, 400);
  assert.equal((await activate('nonsense')).status, 400);
  assert.deepEqual([await status(), await bill()], ['ended', 402]);
  assert.equal((await activate(`${good.slice(0, 40)}\n ${good.slice(40)}`)).status, 200, 'line breaks from WhatsApp are fine');
  assert.deepEqual([await status(), await bill()], ['active', 200]);
  day = '2027-01-01';
  assert.deepEqual([await status(), await bill()], ['expired', 200]);
  const help = (await call('cash', 'GET', '/help')).data;
  assert.equal(help.computerId, 'AAAA-BBBB-CCCC');
  assert.doesNotMatch(JSON.stringify(help), /Kumar|Ravi|0771234567/);
  assert.equal((await call('nobody', 'GET', '/state')).data.settings.license_key, undefined);
});

test('goods: barcode, own stock, receiving, profit, removal', async () => {
  const book = { name: 'CR book 80', category: 'Books & Copies', pricing: 'unit', price: 15000, cost: 11000, own_stock: true,
    stock: 10, low_level: 3, barcodes: ['4791234567890', '4791234567891'] };
  assert.equal((await call('cash', 'POST', '/products', book)).status, 403);
  const { id } = (await call('boss', 'POST', '/products', book)).data;
  const find = async (who = 'boss') => (await call(who, 'GET', '/products')).data.find((p) => p.id === id);
  let p = await find();
  assert.deepEqual([p.own_stock, p.stock, p.barcodes], [1, 10, book.barcodes]);
  assert.equal((await find('cash')).cost, undefined, 'cashiers do not see cost');
  const clash = await call('boss', 'POST', '/products', { ...book, name: 'Other', barcodes: ['4791234567891'] });
  assert.equal(clash.status, 400);
  assert.match(clash.data.error, /CR book 80/);
  assert.equal((await call('boss', 'GET', '/products')).data.filter((x) => x.name === 'Other').length, 0);

  const before = (await call('boss', 'GET', '/reports')).data.goods;
  const bill = (await call('cash', 'POST', '/invoices', { kind: 'sale', items: [line(p, 4)], payment: { amount: 60000, method: 'cash' } })).data;
  assert.equal(bill.items[0].cost_total, undefined);
  assert.equal((await find()).stock, 6);
  const after = (await call('boss', 'GET', '/reports')).data.goods;
  assert.deepEqual([after.sales - before.sales, after.cost - before.cost], [60000, 44000]);

  const spent = (await call('boss', 'GET', '/reports')).data.expenses.bank;
  const r = await call('boss', 'POST', '/receive', { supplier: 'Atlas', method: 'bank', items: [{ product_id: id, qty: 20, cost: 12000, price: 16000 }] });
  assert.equal(r.data.total, 240000);
  p = await find();
  assert.deepEqual([p.stock, p.cost, p.price], [26, 12000, 16000]);
  assert.equal((await call('boss', 'GET', '/reports')).data.expenses.bank - spent, 240000);
  const service = product('Scanning (page)');
  assert.equal((await call('boss', 'POST', '/receive', { items: [{ product_id: service.id, qty: 1, cost: 1, price: 1 }] })).status, 400);

  await call('boss', 'POST', '/products', { ...p, own_stock: true, name: 'CR book 80 pages', stock: 99 });
  assert.deepEqual([(await find()).stock, (await find()).name], [26, 'CR book 80 pages'], 'editing never resets stock');
  assert.equal((await call('boss', 'DELETE', `/products/${id}`)).status, 200);
  assert.equal((await call('boss', 'POST', '/products', { ...book, name: 'New book' })).status, 200, 'a removed item frees its barcode');
});

test('item discount: percent, amount, limits, report', async () => {
  const p = products[0]; // 10.00 each
  const bill = (extra, discount = 0) => call('cash', 'POST', '/invoices', { kind: 'sale', customer: { name: 'D' }, discount, items: [line(p, 10, extra)] });
  const before = (await call('boss', 'GET', '/reports')).data;
  const a = (await bill({ discount_pct: 10 }, 500)).data;
  assert.deepEqual([a.items[0].amount, a.items[0].discount, a.items[0].discount_pct, a.subtotal, a.total], [9000, 1000, 10, 9000, 8500]);
  const b = (await bill({ discount: 2500 })).data;
  assert.deepEqual([b.items[0].amount, b.items[0].discount, b.total], [7500, 2500, 7500]);
  assert.equal((await bill({ discount_pct: 100 })).data.total, 0);
  for (const bad of [{ discount: 10001 }, { discount: -1 }, { discount_pct: 101 }, { discount_pct: -5 }, { discount_pct: '10' }]) {
    assert.equal((await bill(bad)).status, 400, JSON.stringify(bad));
  }
  const after = (await call('boss', 'GET', '/reports')).data;
  assert.equal(after.itemDiscount - before.itemDiscount, 1000 + 2500 + 10000);
  assert.equal(after.sales.total - before.sales.total, 16000);
  const { id } = (await call('boss', 'POST', '/products', { name: 'Sale pen', category: 'Pens & Stationery', pricing: 'unit', price: 5000, own_stock: true, discount_pct: 15 })).data;
  assert.equal((await call('cash', 'GET', '/products')).data.find((x) => x.id === id).discount_pct, 15);
});

test('goods: import list', async () => {
  const rows = [
    { barcode: '8901234500001', name: 'Blue pen', category: 'Pens & Stationery', price: 3000, cost: 2000, stock: 50 },
    { barcode: '', name: 'Eraser', category: 'School items', price: 2000, cost: 0, stock: 0 },
  ];
  assert.deepEqual((await call('boss', 'POST', '/products/import', { rows })).data, { added: 2, skipped: 0 });
  assert.deepEqual((await call('boss', 'POST', '/products/import', { rows })).data, { added: 0, skipped: 2 });
  const bad = await call('boss', 'POST', '/products/import', { rows: [{ ...rows[0], barcode: '777', name: 'Good' }, { ...rows[0], barcode: '888', name: '' }] });
  assert.match(bad.data.error, /^Row 2/);
  const all = (await call('boss', 'GET', '/products')).data;
  assert.equal(all.some((p) => p.name === 'Good'), false, 'a bad row imports nothing');
  assert.equal(all.find((p) => p.name === 'Blue pen').stock, 50);
});

test('return one item: refund, stock, discounts, damage, cancel', async () => {
  const add = async (name, price, cost) => (await call('boss', 'POST', '/products', { name, category: 'Pens & Stationery', pricing: 'unit', price, cost, own_stock: true, stock: 10 })).data.id;
  const ids = [await add('Return pen', 3333, 2000), await add('Return book', 10000, 7000)];
  const now = async () => {
    const all = (await call('boss', 'GET', '/products')).data;
    const r = (await call('boss', 'GET', '/reports')).data;
    return { stock: ids.map((id) => all.find((p) => p.id === id).stock), sales: r.sales.total, cash: r.received.cash, profit: r.goods.sales - r.goods.cost };
  };
  const start = await now();
  const [pen, book] = ids.map((id, n) => ({ id, name: ['Return pen', 'Return book'][n], price: [3333, 10000][n] }));
  // 3 pens at 10% off = 8999, 2 books = 20000, bill discount 10.00
  const bill = (await call('cash', 'POST', '/invoices', { kind: 'sale', discount: 1000, items: [line(pen, 3, { discount_pct: 10 }), line(book, 2)], payment: { amount: 27999, method: 'cash' } })).data;
  const send = (who, body) => call(who, 'POST', `/invoices/${bill.id}/return`, body);
  const [a, b] = bill.items;
  assert.equal((await send('cash', { items: [{ id: a.id, qty: 1 }], method: 'cash', restock: true })).status, 403);
  for (const items of [[], [{ id: a.id, qty: 4 }], [{ id: a.id, qty: 0 }], [{ id: 1, qty: 1 }], [{ id: a.id, qty: 1 }, { id: a.id, qty: 1 }]]) {
    assert.equal((await send('boss', { items, method: 'cash', restock: true })).status, 400, JSON.stringify(items));
  }
  assert.equal((await send('boss', { items: [{ id: a.id, qty: 1 }], restock: true })).status, 400, 'a refund needs a method');
  let r = (await send('boss', { items: [{ id: a.id, qty: 1 }], method: 'cash', restock: true })).data;
  assert.deepEqual([r.subtotal, r.discount, r.total, r.refund, r.paid, r.balance], [25999, 897, 25102, 2897, 25102, 0]);
  assert.deepEqual((await now()).stock, [8, 8]);
  assert.equal((await send('boss', { items: [{ id: a.id, qty: 3 }], method: 'cash' })).status, 400, 'not more than is left');
  r = (await send('boss', { items: [{ id: b.id, qty: 1 }], method: 'cash', restock: false })).data;
  assert.deepEqual((await now()).stock, [8, 8], 'damaged goods do not go back');
  const mid = await now();
  assert.equal(mid.sales - start.sales, r.total);
  assert.equal(mid.cash - start.cash, r.total);
  assert.equal(mid.profit - start.profit, (8999 - 3000 - 4000) + (10000 - 7000));
  r = (await send('boss', { items: [{ id: a.id, qty: 2 }, { id: b.id, qty: 1 }], method: 'cash', restock: true })).data;
  assert.deepEqual([r.subtotal, r.discount, r.total, r.paid], [0, 0, 0, 0]);
  assert.deepEqual(await now(), { ...start, stock: [10, 9] });
  assert.equal((await call('boss', 'POST', `/invoices/${bill.id}/void`, { reason: 'x' })).status, 200);
  assert.deepEqual((await now()).stock, [10, 9], 'cancelling afterwards does not add stock twice');

  // Money still owed goes down first.
  const owed = (await call('cash', 'POST', '/invoices', { kind: 'sale', customer: { name: 'Owes' }, items: [line(book, 3)], payment: { amount: 15000, method: 'cash' } })).data;
  const back = (qty) => call('boss', 'POST', `/invoices/${owed.id}/return`, { items: [{ id: owed.items[0].id, qty }], method: 'cash', restock: true });
  r = (await back(1)).data;
  assert.deepEqual([r.total, r.balance, r.refund], [20000, 5000, 0]);
  r = (await back(1)).data;
  assert.deepEqual([r.total, r.balance, r.refund], [10000, 0, 5000]);
});

test('barcodes for items without one', async () => {
  const p = product('Spiral binding');
  assert.equal((await call('cash', 'POST', `/products/${p.id}/barcode`, {})).status, 403);
  const { code } = (await call('boss', 'POST', `/products/${p.id}/barcode`, {})).data;
  assert.match(code, /^2\d{7}$/);
  assert.equal((await call('boss', 'POST', `/products/${p.id}/barcode`, {})).data.code, code, 'asking again keeps it');
  // "Wikipedia" is the published Code 128B example: checksum 88.
  assert.equal(code128('Wikipedia').join('').slice(-13), '4212112331112');
  for (const c of ['20000001', '4791234567890', 'AB-12']) assert.equal(code128(c).reduce((a, b) => a + b, 0) % 11, 2);
});

test('printing and goods sections, combos, grouped bill lines', async () => {
  const cats = (await call('cash', 'GET', '/categories')).data;
  const sec = (n) => cats.find((c) => c.name === n).section;
  assert.deepEqual([sec('Copy & Print'), sec('Large Format'), sec('Books & Copies'), sec('Pens & Stationery')], ['print', 'print', 'goods', 'goods']);
  assert.equal((await call('boss', 'POST', '/categories', { name: 'Bags', section: 'goods' })).status, 200);
  const bags = (await call('cash', 'GET', '/categories')).data.find((c) => c.name === 'Bags');
  assert.equal(bags.section, 'goods');
  assert.equal((await call('boss', 'POST', '/categories', { id: bags.id, name: 'Bags', section: 'print' })).status, 200);
  assert.equal((await call('boss', 'POST', '/categories', { id: bags.id, name: 'Bags', section: 'other' })).status, 400);
  assert.equal((await call('cash', 'GET', '/categories')).data.find((c) => c.name === 'Bags').section, 'print');
  await call('boss', 'POST', '/categories', { id: bags.id, name: 'Bags' });
  assert.equal((await call('cash', 'GET', '/categories')).data.find((c) => c.name === 'Bags').section, 'print', 'renaming keeps the section');

  const cut = (await call('boss', 'POST', '/products', { name: 'Cutting', category: 'Finishing', pricing: 'unit', price: 2000 })).data.id;
  const page = product('Printout A4 B/W');
  const combo = { name: 'Bookmark', items: [{ product_id: page.id, qty: 100 }, { product_id: cut, qty: 1 }] };
  assert.equal((await call('cash', 'POST', '/combos', combo)).status, 403);
  assert.equal((await call('boss', 'POST', '/combos', { ...combo, items: [] })).status, 400);
  assert.equal((await call('boss', 'POST', '/combos', { ...combo, items: [{ product_id: 99999, qty: 1 }] })).status, 400);
  const { id } = (await call('boss', 'POST', '/combos', combo)).data;
  assert.equal((await call('boss', 'POST', '/combos', combo)).status, 400, 'names are unique');
  assert.deepEqual((await call('cash', 'GET', '/combos')).data, [{ id, name: 'Bookmark', items: combo.items }]);
  await call('boss', 'POST', '/combos', { id, name: 'Bookmark', items: [combo.items[0]] });
  assert.equal((await call('cash', 'GET', '/combos')).data[0].items.length, 1);

  const bill = (await call('cash', 'POST', '/invoices', { kind: 'sale', items: [
    { ...line(page, 100), group_name: 'Bookmark' }, { ...line({ id: cut, name: 'Cutting', price: 2000 }, 1), group_name: 'Bookmark' }, line(product('Scanning (page)'), 2),
  ], payment: { amount: 40000, method: 'cash' }, customer: { name: 'G' } })).data;
  assert.deepEqual(bill.items.map((i) => i.group_name), ['Bookmark', 'Bookmark', '']);
  assert.equal((await call('boss', 'DELETE', `/combos/${id}`)).status, 200);
  assert.equal((await call('cash', 'GET', '/combos')).data.length, 0);
  assert.equal((await call('cash', 'GET', `/invoices/${bill.id}`)).data.items[0].group_name, 'Bookmark', 'old bills keep their group');
});

test('temporary passwords must be changed before anything else works', async () => {
  const made = (await call('boss', 'POST', '/users', { name: 'New', username: 'newbie', password: 'temp123', role: 'cashier', must_change: true })).status;
  assert.equal(made, 200);
  assert.equal((await call('nb', 'POST', '/login', { username: 'newbie', password: 'temp123' })).status, 200);
  assert.equal((await call('nb', 'GET', '/state')).data.user.must_change, 1);
  assert.equal((await call('nb', 'GET', '/products')).status, 403);
  assert.equal((await call('nb', 'POST', '/invoices', { kind: 'quote', items: [] })).status, 403);
  const change = (current, password) => call('nb', 'POST', '/password', { current, password });
  assert.equal((await change('wrong', 'longenough1')).status, 400, 'old password must be right');
  assert.equal((await change('temp123', 'short')).status, 400, 'too short');
  assert.equal((await change('temp123', 'temp123')).status, 400, 'must be new');
  for (const weak of ['password1', 'Password1', '12345678', '1234567890', '98765432', '0000000000', 'aaaaaaaa']) {
    const r = await change('temp123', weak);
    assert.equal(r.status, 400, weak);
    assert.match(r.data.error, /easy to guess|same as the username/);
  }
  assert.equal((await change('temp123', 'my-own-pass')).status, 200);
  assert.equal((await call('nb', 'GET', '/products')).status, 200);
  assert.equal((await call('nb2', 'POST', '/login', { username: 'newbie', password: 'temp123' })).status, 401);
  assert.equal((await call('nb2', 'POST', '/login', { username: 'newbie', password: 'my-own-pass' })).status, 200);
  // Without the flag the user can work at once, and the admin can ask for a change again later.
  await call('boss', 'POST', '/users', { name: 'Plain', username: 'plain', password: 'plain123', role: 'cashier' });
  await call('pl', 'POST', '/login', { username: 'plain', password: 'plain123' });
  assert.equal((await call('pl', 'GET', '/products')).status, 200);
  const id = (await call('boss', 'GET', '/users')).data.find((u) => u.username === 'plain').id;
  await call('boss', 'POST', '/users', { id, name: 'Plain', username: 'plain', role: 'cashier', password: 'again123', must_change: true });
  assert.equal((await call('pl2', 'POST', '/login', { username: 'plain', password: 'again123' })).status, 200);
  assert.equal((await call('pl2', 'GET', '/products')).status, 403);

  // A temporary password stops working after 3 days; a new one from the admin works again.
  await call('boss', 'POST', '/users', { name: 'Late', username: 'late', password: 'late1234', role: 'cashier', must_change: true });
  app.db.prepare("UPDATE users SET temp_until = ? WHERE username = 'late'").run(Date.now() - 1000);
  const late = await call('lt', 'POST', '/login', { username: 'late', password: 'late1234' });
  assert.deepEqual([late.status, /expired/.test(late.data.error)], [401, true]);
  assert.equal((await call('lt', 'POST', '/login', { username: 'late', password: 'wrong' })).data.error, 'Wrong username or password', 'only the right password learns it expired');
  const lateId = (await call('boss', 'GET', '/users')).data.find((u) => u.username === 'late').id;
  await call('boss', 'POST', '/users', { id: lateId, name: 'Late', username: 'late', role: 'cashier', password: 'later1234', must_change: true });
  assert.equal((await call('lt', 'POST', '/login', { username: 'late', password: 'later1234' })).status, 200);
  assert.equal((await call('lt', 'POST', '/password', { current: 'later1234', password: 'Fine-and-long-1' })).status, 200);
  assert.equal(app.db.prepare("SELECT temp_until FROM users WHERE username = 'late'").get().temp_until, 0);
});

test('categories: add, rename, order, delete', async () => {
  const list = async () => (await call('cash', 'GET', '/categories')).data;
  const first = (await list())[0];
  assert.equal(first.name, 'Copy & Print');
  assert.equal((await call('cash', 'POST', '/categories', { name: 'X' })).status, 403);
  assert.equal((await call('boss', 'POST', '/categories', { name: 'copy & print' })).status, 400);
  assert.equal((await call('boss', 'POST', '/categories', { name: 'T-Shirts' })).status, 200);
  const added = (await list()).find((c) => c.name === 'T-Shirts');
  assert.equal(added.name, 'T-Shirts');
  await call('boss', 'POST', '/categories', { id: first.id, name: 'Copies' });
  assert.equal((await call('cash', 'GET', '/products')).data[0].category, 'Copies');
  assert.equal((await call('boss', 'DELETE', `/categories/${first.id}`)).status, 400);
  await call('boss', 'POST', '/categories/order', { ids: [added.id, ...(await list()).map((c) => c.id).filter((i) => i !== added.id)] });
  assert.equal((await list())[0].name, 'T-Shirts');
  assert.equal((await call('boss', 'DELETE', `/categories/${added.id}`)).status, 200);
  assert.equal((await list())[0].name, 'Copies');
});

test('search, expenses and backup', async () => {
  assert.equal((await call('cash', 'GET', '/invoices?q=INV-00002')).data.length, 1);
  assert.equal((await call('cash', 'GET', '/invoices?q=kumar')).data.length, 1);
  await call('cash', 'POST', '/expenses', { description: 'Ink', amount: 5000, method: 'cash' });
  assert.equal((await call('boss', 'GET', '/reports')).data.expenses.cash, 5000);
  app.backup();
  assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  const cloud = join(dir, 'My Drive', 'POS Backup');
  assert.equal((await call('cash', 'POST', '/backup-folder', { folder: cloud })).status, 403);
  assert.equal((await call('boss', 'POST', '/backup-folder', { folder: 'abc' })).status, 400);
  const status = (await call('boss', 'POST', '/backup-folder', { folder: cloud })).data;
  assert.deepEqual([status.folder, status.error, !!status.time], [cloud, null, true]);
  const bills = () => {
    const copy = new DatabaseSync(join(cloud, readdirSync(cloud)[0]), { readOnly: true });
    try { return copy.prepare('SELECT COUNT(*) AS n FROM invoices').get().n; } finally { copy.close(); }
  };
  const before = bills();
  await call('cash', 'POST', '/invoices', { kind: 'quote', items: [line(products[0], 1)] });
  app.backup();
  assert.equal(bills(), before + 1, 'same-day backup is refreshed');
  assert.equal(readdirSync(cloud).length, 1);
  assert.equal((await call('nobody', 'GET', '/state')).data.settings.backup_folder, undefined);
  // A path that cannot be created is reported, and the local backup still works.
  const bad = (await call('boss', 'POST', '/backup-folder', { folder: join(dir, 'pos.db', 'x') })).data;
  assert.ok(bad.error);
  assert.equal(readdirSync(join(dir, 'backups')).length, 1);
  const res = await fetch(`${base}/backup`, { headers: { Cookie: cookies.boss } });
  assert.match(Buffer.from(await res.arrayBuffer()).subarray(0, 15).toString(), /^SQLite format 3/);
});

test('the shop can add its own sections', async () => {
  assert.equal((await call('cash', 'POST', '/sections', { name: 'Photo studio' })).status, 403, 'only the admin');
  assert.equal((await call('boss', 'POST', '/sections', { name: 'Photo studio' })).status, 200);
  assert.equal((await call('boss', 'POST', '/sections', { name: 'photo STUDIO' })).status, 400, 'same name twice');
  const list = (await call('cash', 'GET', '/state')).data.sectionList;
  assert.deepEqual(list.map((s) => s.name), ['Printing', 'Shop items', 'Photo studio']);
  const key = list[2].key;
  assert.equal((await call('boss', 'POST', '/categories', { name: 'Frames', section: key })).status, 200);
  assert.equal((await call('boss', 'POST', '/sections/remove', { key })).status, 400, 'it has a category');
  assert.equal((await call('boss', 'POST', '/sections/remove', { key: 'print' })).status, 400, 'built-in');
  const frames = (await call('cash', 'GET', '/categories')).data.find((c) => c.name === 'Frames');
  assert.equal(frames.section, key);
  await call('boss', 'DELETE', `/categories/${frames.id}`);
  assert.equal((await call('boss', 'POST', '/sections', { key, name: 'Photos' })).status, 200);
  assert.equal((await call('boss', 'POST', '/sections/remove', { key })).status, 200);
});
