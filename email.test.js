import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from 'node:http';
import { createHost } from './hosted.js';
import { createMailer, mailerFromEnv } from './mailer.js';

// ---- the SMTP client talks to a small pretend mail server ----
test('mailer: sends one message through an SMTP server with a login', async () => {
  const got = { lines: [], data: '' };
  const smtp = net.createServer((socket) => {
    let mode = 'cmd';
    let buf = '';
    socket.on('error', () => {});
    socket.write('220 fake ready\r\n');
    socket.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (mode === 'data') {
          if (line === '.') { mode = 'cmd'; socket.write('250 queued\r\n'); } else got.data += `${line}\n`;
          continue;
        }
        got.lines.push(line);
        if (line.startsWith('EHLO')) socket.write('250-fake\r\n250 AUTH LOGIN PLAIN\r\n');
        else if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n');
        else if (got.lines.at(-2) === 'AUTH LOGIN') socket.write('334 UGFzc3dvcmQ6\r\n');
        else if (got.lines.at(-3) === 'AUTH LOGIN') socket.write('235 ok\r\n');
        else if (line === 'DATA') { mode = 'data'; socket.write('354 go\r\n'); } else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise((r) => smtp.listen(0, '127.0.0.1', r));
  try {
    const mailer = createMailer({ host: '127.0.0.1', port: smtp.address().port, secure: 'none', user: 'me@x.lk', pass: 'pw', from: 'POS <me@x.lk>' });
    await mailer.send({ to: 'owner@shop.lk', subject: 'Code 123456\r\nBcc: evil@x.lk', text: 'Your code is 123456' });
    assert.ok(got.lines.includes(Buffer.from('me@x.lk').toString('base64')) && got.lines.includes(Buffer.from('pw').toString('base64')));
    assert.ok(got.lines.includes('RCPT TO:<owner@shop.lk>'));
    const body = Buffer.from(got.data.split('\n\n')[1].replace(/\n/g, ''), 'base64').toString();
    assert.equal(body, 'Your code is 123456');
    assert.doesNotMatch(got.data, /^Bcc:/m, 'a line break in the subject cannot add a header');
    await assert.rejects(mailer.send({ to: 'not an address', subject: 's', text: 't' }));
  } finally { smtp.close(); }
  assert.equal(mailerFromEnv({}), null);
});

// ---- the shop side, with a pretend mailer that keeps what it was asked to send ----
const dir = mkdtempSync(join(tmpdir(), 'pos-mail-'));
const sent = [];
let failSending = false;
const mail = { host: 'fake', async send(m) { if (failSending) throw new Error('down'); sent.push(m); } };
const host = createHost(dir, { domain: 'pos.test', masterPassword: 'master-secret', clock: () => '2026-05-10', mail });
await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
after(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });

const jars = {};
function call(who, sub, method, path, body, extra) {
  return new Promise((resolve, reject) => {
    const jar = Object.entries(jars[who] || {}).map(([k, v]) => `${k}=${v}`).join('; ');
    const headers = { Host: sub ? `${sub}.pos.test` : 'pos.test', ...(body && { 'Content-Type': 'application/json' }), ...(jar && { Cookie: jar }), ...extra };
    const req = request({ host: '127.0.0.1', port: host.server.address().port, method, path, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        for (const c of res.headers['set-cookie'] || []) {
          const [name, value] = c.split(';')[0].split('=');
          if (/Max-Age=0/.test(c)) delete jars[who]?.[name]; else jars[who] = { ...jars[who], [name]: value };
        }
        try { data = JSON.parse(data); } catch { /* a page */ }
        resolve({ status: res.statusCode, data });
      });
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
}
const codeIn = (m) => /is (\d{6})/.exec(m.subject)[1];
const lastCode = () => codeIn(sent.at(-1));

test('email codes: login, wrong tries, trusted computer, cashier, forgot password, pause', async () => {
  await call('seller', 'admin', 'POST', '/api/login', { password: 'master-secret' });
  assert.equal((await call('seller', 'admin', 'POST', '/api/shops', { slug: 'mail1', name: 'Mail One', owner: 'Owner', username: 'admin', password: 'Temp-pass-1', email: 'bad' })).status, 400);
  assert.equal((await call('seller', 'admin', 'POST', '/api/shops', { slug: 'mail1', name: 'Mail One', owner: 'Owner', username: 'admin', password: 'Temp-pass-1', email: 'owner@gmail.com' })).status, 200);
  assert.equal((await call('seller', 'admin', 'GET', '/api/shops')).data.data[0].email, 'owner@gmail.com');
  assert.equal((await call('o', 'mail1', 'GET', '/api/state')).data.mail, true);

  // The right password alone opens nothing: a code goes to the owner's email.
  let r = await call('o', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Temp-pass-1' });
  assert.equal(r.status, 200);
  assert.equal(r.data.needCode, true);
  assert.equal(r.data.hint, 'o***@gmail.com');
  assert.equal(sent.at(-1).to, 'owner@gmail.com');
  assert.equal((await call('o', 'mail1', 'GET', '/api/state')).data.user, null, 'still not logged in');
  const first = r.data.challenge;
  assert.equal((await call('o', 'mail1', 'POST', '/api/login/code', { challenge: first, code: '000000' })).status, 401);
  assert.equal((await call('o', 'mail1', 'POST', '/api/login/code', { challenge: 'f'.repeat(48), code: lastCode() })).status, 401, 'a made-up challenge');
  // The right code from another challenge does not work either.
  const second = (await call('o', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Temp-pass-1' })).data;
  const right = lastCode();
  assert.equal((await call('o', 'mail1', 'POST', '/api/login/code', { challenge: first, code: right })).status, 401);
  r = await call('o', 'mail1', 'POST', '/api/login/code', { challenge: second.challenge, code: right, trust: true });
  assert.equal(r.status, 200);
  assert.equal((await call('o', 'mail1', 'GET', '/api/state')).data.user.username, 'admin');
  assert.equal((await call('o', 'mail1', 'POST', '/api/login/code', { challenge: second.challenge, code: right })).status, 401, 'a code works once');
  assert.equal((await call('o', 'mail1', 'POST', '/api/password', { current: 'Temp-pass-1', password: 'Owner-own-77' })).status, 200);

  // This computer was trusted: no code the next time.
  await call('o', 'mail1', 'POST', '/api/logout', {});
  const before = sent.length;
  assert.equal((await call('o', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Owner-own-77' })).data.ok, true);
  assert.equal(sent.length, before);
  // Another computer is asked.
  assert.equal((await call('other', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Owner-own-77' })).data.needCode, true);

  // Five wrong tries kill the code, even when the sixth is right.
  const c = (await call('other', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Owner-own-77' })).data;
  const good = lastCode();
  for (let i = 0; i < 5; i++) assert.equal((await call('other', 'mail1', 'POST', '/api/login/code', { challenge: c.challenge, code: '999999' })).status, 401);
  assert.equal((await call('other', 'mail1', 'POST', '/api/login/code', { challenge: c.challenge, code: good })).status, 401);

  // A mail that cannot be sent is an error, and no login happens.
  failSending = true;
  assert.equal((await call('other', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Owner-own-77' })).status, 503);
  failSending = false;

  // The owner gives a cashier an email: the code goes to the cashier.
  const add = await call('o', 'mail1', 'POST', '/api/users', { name: 'Kamal', username: 'kamal', password: 'Kamal-temp-9', role: 'cashier', email: 'kamal@gmail.com', email_login: true });
  assert.equal(add.status, 200);
  assert.equal((await call('o', 'mail1', 'POST', '/api/users', { name: 'X', username: 'xx', password: 'xxxxxx', role: 'cashier', email: 'nope' })).status, 400);
  const users = (await call('o', 'mail1', 'GET', '/api/users')).data;
  assert.equal(users.find((u) => u.username === 'kamal').email_login, 1);
  const k = await call('till', 'mail1', 'POST', '/api/login', { username: 'kamal', password: 'Kamal-temp-9' });
  assert.equal(k.data.needCode, true);
  assert.equal(sent.at(-1).to, 'kamal@gmail.com');
  assert.equal((await call('till', 'mail1', 'POST', '/api/login/code', { challenge: k.data.challenge, code: lastCode() })).status, 200);
  // A cashier with no email, or without the tick, logs in with the password only.
  await call('o', 'mail1', 'POST', '/api/users', { name: 'Nimal', username: 'nimal', password: 'Nimal-temp-9', role: 'cashier' });
  assert.equal((await call('t2', 'mail1', 'POST', '/api/login', { username: 'nimal', password: 'Nimal-temp-9' })).data.ok, true);
  // The admin cannot change their own email by the users screen.
  const me = users.find((u) => u.username === 'admin');
  await call('o', 'mail1', 'POST', '/api/users', { id: me.id, name: me.name, username: 'admin', role: 'admin', email: 'thief@x.com', email_login: false });
  assert.equal((await call('o', 'mail1', 'GET', '/api/users')).data.find((u) => u.username === 'admin').email, 'owner@gmail.com');

  // Forgot password. The answer is the same for a user that does not exist, and no mail is sent.
  const mails = sent.length;
  const ghost = await call('f', 'mail1', 'POST', '/api/forgot', { username: 'nobody' });
  assert.deepEqual([ghost.status, ghost.data.needCode, sent.length], [200, true, mails]);
  assert.equal((await call('f', 'mail1', 'POST', '/api/forgot', { username: 'nimal' })).data.needCode, true, 'no email saved: same answer');
  assert.equal(sent.length, mails);
  const fg = (await call('f', 'mail1', 'POST', '/api/forgot', { username: 'admin' })).data;
  const resetCode = lastCode();
  assert.equal((await call('f', 'mail1', 'POST', '/api/forgot/verify', { challenge: fg.challenge, code: resetCode, password: 'password123' })).status, 400, 'easy password');
  assert.equal((await call('f', 'mail1', 'POST', '/api/forgot/verify', { challenge: fg.challenge, code: '111111', password: 'Brand-new-55' })).status, 401);
  assert.equal((await call('f', 'mail1', 'POST', '/api/forgot/verify', { challenge: fg.challenge, code: resetCode, password: 'Brand-new-55' })).status, 200, 'the easy password did not use up the code');
  assert.equal((await call('o', 'mail1', 'GET', '/api/state')).data.user, null, 'old sessions are logged out');
  // New password, and the trusted computer was forgotten, so a code is asked again.
  assert.equal((await call('o', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Owner-own-77' })).status, 401);
  assert.equal((await call('o', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Brand-new-55' })).data.needCode, true);

  // The seller pauses email codes for this shop (emergency), then turns them on again.
  assert.equal((await call('seller', 'admin', 'POST', '/api/update', { slug: 'mail1', name: 'Mail One', phone: '', paid_until: '', email: 'owner@gmail.com', codes_off: true })).status, 200);
  assert.equal((await call('x', 'mail1', 'GET', '/api/state')).data.mail, false);
  assert.equal((await call('x', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Brand-new-55' })).data.ok, true);
  assert.equal((await call('x', 'mail1', 'POST', '/api/forgot', { username: 'admin' })).status, 400);
  await call('seller', 'admin', 'POST', '/api/update', { slug: 'mail1', name: 'Mail One', phone: '', paid_until: '', email: 'new@gmail.com', codes_off: false });
  const again = await call('y', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Brand-new-55' });
  assert.equal(again.data.needCode, true);
  assert.equal(sent.at(-1).to, 'new@gmail.com');

  // Too many codes in a short time.
  let last;
  for (let i = 0; i < 6; i++) last = await call('spam', 'mail1', 'POST', '/api/login', { username: 'admin', password: 'Brand-new-55' });
  assert.equal(last.status, 429);
});

test('email codes on the one address: the shop code travels in a header', async () => {
  await call('seller', 'admin', 'POST', '/api/shops', { slug: 'mail2', name: 'Mail Two', owner: 'O', username: 'admin', password: 'Temp-pass-2', email: 'two@gmail.com' });
  const shopHeader = { 'X-Shop': 'mail2' };
  const state = (await call('b', '', 'GET', '/api/state')).data;
  assert.deepEqual([state.chooseShop, state.mail], [true, true]);
  const r = await call('b', '', 'POST', '/api/login', { username: 'admin', password: 'Temp-pass-2' }, shopHeader);
  assert.equal(r.data.needCode, true);
  assert.equal(jars.b?.shop, undefined, 'no shop cookie before the code');
  const done = await call('b', '', 'POST', '/api/login/code', { challenge: r.data.challenge, code: lastCode(), trust: true }, shopHeader);
  assert.equal(done.status, 200);
  assert.ok(jars.b.pos && jars.b.shop === 'mail2' && jars.b['trust-mail2'], 'login, shop and trust cookies are all set');
  assert.equal((await call('b', '', 'GET', '/api/state')).data.user.username, 'admin');
  // The same flow for forgot password.
  const fg = await call('c', '', 'POST', '/api/forgot', { username: 'admin' }, shopHeader);
  assert.equal(fg.data.needCode, true);
  assert.equal((await call('c', '', 'POST', '/api/forgot/verify', { challenge: fg.data.challenge, code: lastCode(), password: 'Another-Good-88' }, shopHeader)).status, 200);
});
