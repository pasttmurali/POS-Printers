// The online POS: one server, many shops. Each shop has its own address (kadai1.example.com) and its own database
// file, so one shop can never see another's data. The seller manages the shops at admin.example.com.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomBytes, randomInt, createHash } from 'node:crypto';
import { mkdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { openDb, transaction, writeBackups } from './db.js';
import { mailerFromEnv } from './mailer.js';
import { createApp, hashPassword, checkPassword, weakPassword, TEMP_PASSWORD_MS } from './server.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SESSION_MS = 8 * 3600 * 1000;
const RESERVED = ['admin', 'www', 'api', 'mail', 'ftp'];
const pad = (n) => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// Easy to read out or type: no 0/O, 1/l/I.
const tempPassword = () => Array.from({ length: 10 }, () => 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789'[randomInt(54)]).join('');
const sha = (s) => createHash('sha256').update(s).digest('hex');

class Problem extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (message, status = 400) => { throw new Problem(status, message); };
function text(v, label, { required = true, max = 100 } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) fail(`${label} is required`);
  if (s.length > max) fail(`${label} is too long`);
  return s;
}
const emailOf = (v) => {
  const e = text(v, 'Email', { required: false, max: 150 });
  return !e || /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(e) ? e : fail('That email address does not look right');
};
const optionalDate = (v) => (!v ? '' : /^\d{4}-\d\d-\d\d$/.test(v) ? v : fail('Paid until is not a valid date'));

// mail: an object with send({to, subject, text}), or null when email is not set up.
export function createHost(dataDir, { domain = 'localhost', secure = false, masterPassword, clock = today, mail = null } = {}) {
  mkdirSync(join(dataDir, 'shops'), { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'master.db'));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS shops (slug TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '',
      paid_until TEXT NOT NULL DEFAULT '', suspended INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, last_used TEXT NOT NULL DEFAULT '')`);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  // codes_off: the seller paused email codes for this shop (an emergency way in when an owner lost their mailbox).
  if (!db.prepare('PRAGMA table_info(shops)').all().some((c) => c.name === 'codes_off')) db.exec('ALTER TABLE shops ADD COLUMN codes_off INTEGER NOT NULL DEFAULT 0');
  const setPassword = (p) => run("INSERT OR REPLACE INTO settings VALUES ('password', ?)", hashPassword(p));
  const passwordIs = (p) => checkPassword(p ?? '', get("SELECT value FROM settings WHERE key = 'password'").value);

  // The first seller password is never chosen on the web, or whoever found the address first could take it.
  let firstPassword = null;
  if (masterPassword) setPassword(masterPassword);
  else if (!get("SELECT 1 FROM settings WHERE key = 'password'")) {
    firstPassword = randomBytes(9).toString('base64url');
    setPassword(firstPassword);
  }

  const shopDir = (slug) => join(dataDir, 'shops', slug);
  const running = new Map();
  function shopApp(slug) {
    let app = running.get(slug);
    if (!app) {
      app = createApp(shopDir(slug), {
        clock, secure,
        hosted: {
          mail, slug, emailCodes: () => !get('SELECT codes_off FROM shops WHERE slug = ?', slug)?.codes_off,
          license: () => {
            const until = get('SELECT paid_until FROM shops WHERE slug = ?', slug).paid_until;
            if (!until) return { status: 'active', until: '-', daysLeft: 999 };
            const daysLeft = Math.round((Date.parse(until) - Date.parse(clock())) / 86400000);
            // Only a reminder. To stop a shop, the seller pauses it.
            return { status: daysLeft < 0 ? 'expired' : 'active', until, daysLeft };
          },
        },
      });
      running.set(slug, app);
    }
    return app;
  }

  // ---- the seller's pages ----
  const sessions = new Map();
  let wrong = { count: 0, until: 0 };
  const tokenOf = (req) => /(?:^|;\s*)master=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
  const loggedIn = (req) => (sessions.get(sha(tokenOf(req) || '')) || 0) > Date.now();
  const cookie = (res, value, age) => res.setHeader('Set-Cookie',
    `master=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${age}${secure ? '; Secure' : ''}`);
  const shopOf = (slug) => get('SELECT * FROM shops WHERE slug = ?', String(slug)) || fail('Shop not found', 404);
  function inShop(slug, fn) {
    const shop = openDb(shopDir(slug));
    try { return fn(shop); } finally { shop.close(); }
  }

  const routes = {
    'GET /shops': () => db.prepare('SELECT * FROM shops ORDER BY name COLLATE NOCASE').all().map((s) => ({
      ...s,
      // Who can log in, so a password can be reset. Sales and customers are the shop's own business and are not read.
      ...inShop(s.slug, (d) => ({
        admins: d.prepare("SELECT username FROM users WHERE role = 'admin' AND active = 1 ORDER BY id").all().map((u) => u.username),
        users: d.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').get().n,
        email: d.prepare("SELECT email FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get()?.email || '',
        // Admins who have not yet replaced their temporary password, so the seller can follow up.
        waiting: d.prepare("SELECT username, temp_until < ? AND temp_until > 0 AS expired FROM users WHERE role = 'admin' AND active = 1 AND must_change = 1").all(Date.now()),
      })),
    })),
    'POST /shops': (b) => {
      const slug = text(b.slug, 'Address', { max: 30 }).toLowerCase();
      if (!/^[a-z0-9][a-z0-9-]{1,29}$/.test(slug) || RESERVED.includes(slug)) fail('Address: use 2 to 30 small letters, numbers or -');
      if (get('SELECT 1 FROM shops WHERE slug = ?', slug) || existsSync(shopDir(slug))) fail('That address is already used');
      const name = text(b.name, 'Shop name');
      const owner = text(b.owner, 'Owner name');
      const username = text(b.username, 'Admin username', { max: 50 });
      const temp = text(b.password, 'Password', { required: false, max: 100 }) || tempPassword();
      const hash = hashPassword(temp);
      const phone = text(b.phone, 'Phone', { required: false, max: 30 });
      const until = optionalDate(b.paid_until);
      const email = emailOf(b.email);
      inShop(slug, (d) => transaction(d, () => {
        d.prepare("UPDATE settings SET value = ? WHERE key = 'shop_name'").run(name);
        d.prepare("INSERT INTO users (name, username, pass_hash, role, must_change, temp_until, email, email_login) VALUES (?,?,?,'admin',1,?,?,?)").run(owner, username, hash, Date.now() + TEMP_PASSWORD_MS, email, email ? 1 : 0);
      }));
      run('INSERT INTO shops (slug, name, phone, paid_until, created) VALUES (?,?,?,?,?)', slug, name, phone, until, clock());
      return { name, phone, login: `${username}@${slug}`, password: temp };
    },
    'POST /update': (b) => {
      shopOf(b.slug);
      const email = emailOf(b.email);
      run('UPDATE shops SET name = ?, phone = ?, paid_until = ?, suspended = ?, codes_off = ? WHERE slug = ?',
        text(b.name, 'Shop name'), text(b.phone, 'Phone', { required: false, max: 30 }), optionalDate(b.paid_until), b.suspended ? 1 : 0, b.codes_off ? 1 : 0, b.slug);
      // The owner's email belongs to the first admin. A new address means the trusted computers must be trusted again.
      inShop(b.slug, (d) => transaction(d, () => {
        const first = d.prepare("SELECT id, email FROM users WHERE role = 'admin' ORDER BY id LIMIT 1").get();
        if (!first || first.email === email) return;
        d.prepare('UPDATE users SET email = ?, email_login = ? WHERE id = ?').run(email, email ? 1 : 0, first.id);
        d.prepare('DELETE FROM trusted WHERE user_id = ?').run(first.id);
        d.prepare('DELETE FROM sessions WHERE user_id = ?').run(first.id);
      }));
      return { ok: true };
    },
    'POST /reset': (b) => {
      const shop = shopOf(b.slug);
      const temp = text(b.password, 'Password', { required: false, max: 100 }) || tempPassword();
      const hash = hashPassword(temp);
      const username = text(b.username, 'Username', { max: 50 });
      inShop(b.slug, (d) => transaction(d, () => {
        const u = d.prepare("SELECT id FROM users WHERE username = ? AND role = 'admin'").get(username) || fail('Admin not found');
        d.prepare('UPDATE users SET pass_hash = ?, active = 1, must_change = 1, temp_until = ? WHERE id = ?').run(hash, Date.now() + TEMP_PASSWORD_MS, u.id);
        d.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
        d.prepare('DELETE FROM trusted WHERE user_id = ?').run(u.id);
      }));
      return { name: shop.name, phone: shop.phone, login: `${username}@${shop.slug}`, password: temp };
    },
    'POST /password': (b) => {
      if (!passwordIs(b.current)) fail('The current password is wrong');
      const weak = weakPassword(b.password);
      if (weak) fail(weak);
      setPassword(b.password);
      sessions.clear();
      return { ok: true };
    },
  };

  const FILES = {
    '/': ['hosted/master.html', 'text/html'], '/master.js': ['hosted/master.js', 'text/javascript'], '/style.css': ['public/style.css', 'text/css'],
  };

  async function master(req, res, path) {
    if (Object.hasOwn(FILES, path)) {
      const [file, type] = FILES[path];
      const data = await readFile(join(ROOT, file));
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
      return res.end(data);
    }
    let b = {};
    if (req.method === 'POST') {
      // Another website cannot send JSON here without permission, which is never given.
      if (!/^application\/json/.test(req.headers['content-type'] || '')) fail('JSON expected', 415);
      const chunks = [];
      let size = 0;
      for await (const c of req) {
        size += c.length;
        if (size > 1e5) fail('Request is too large', 413);
        chunks.push(c);
      }
      try { b = JSON.parse(Buffer.concat(chunks).toString()) || {}; } catch { fail('Invalid JSON'); }
    }
    const key = `${req.method} ${path.replace(/^\/api/, '')}`;
    let result;
    if (key === 'POST /login') {
      if (wrong.count >= 5 && wrong.until > Date.now()) fail('Too many wrong passwords. Wait 1 minute.', 429);
      if (!passwordIs(b.password)) {
        wrong = { count: wrong.until > Date.now() ? wrong.count + 1 : 1, until: Date.now() + 60000 };
        fail('Wrong password', 401);
      }
      wrong = { count: 0, until: 0 };
      const token = randomBytes(32).toString('hex');
      sessions.set(sha(token), Date.now() + SESSION_MS);
      cookie(res, token, SESSION_MS / 1000);
      result = { ok: true };
    } else {
      if (!loggedIn(req)) fail('Please log in', 401);
      if (key === 'POST /logout') {
        sessions.delete(sha(tokenOf(req)));
        cookie(res, '', 0);
        result = { ok: true };
      } else result = (routes[key] || fail('Not found', 404))(b);
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ domain, mail: !!mail, data: result }));
  }

  // The pages every shop shares. On the single address they are served before anyone has logged in.
  const PAGES = {
    '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/pricing.js': ['pricing.js', 'text/javascript'],
    '/style.css': ['style.css', 'text/css'], '/zxing/reader.js': ['zxing/reader.js', 'text/javascript'], '/zxing/reader.wasm': ['zxing/reader.wasm', 'application/wasm'],
  };
  const cookieOf = (req, name) => new RegExp(`(?:^|;\\s*)${name}=([a-z0-9-]*)`).exec(req.headers.cookie || '')?.[1];
  const sendJson = (res, status, data) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const found = (code) => (/^[a-z0-9-]{2,30}$/.test(code || '') ? get('SELECT * FROM shops WHERE slug = ?', code) : undefined);

  function toShop(shop, req, res, remember) {
    if (shop.suspended) fail('This shop is paused. Please contact your POS seller.', 403);
    const day = clock();
    if (shop.last_used !== day) run('UPDATE shops SET last_used = ? WHERE slug = ?', day, shop.slug);
    if (remember) {
      // On the single address the shop is remembered in a cookie that the server sets next to its own login cookie.
      const set = res.setHeader.bind(res);
      const flags = `; HttpOnly; SameSite=Strict; Path=/${secure ? '; Secure' : ''}`;
      res.setHeader = (name, value) => {
        const list = [].concat(value);
        const mine = String(name).toLowerCase() === 'set-cookie' && String(list[0]).startsWith('pos=');
        if (!mine) return set(name, value);
        const ending = /Max-Age=0/.test(list[0]);
        return set(name, [...list, ending ? `shop=; Max-Age=0${flags}` : `shop=${shop.slug}; Max-Age=${SESSION_MS / 1000 | 0}${flags}`]);
      };
    }
    shopApp(shop.slug).server.emit('request', req, res);
  }

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
      const sub = host.endsWith(`.${domain}`) ? host.slice(0, -domain.length - 1) : '';
      const path = new URL(req.url, 'http://x').pathname;
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      if (sub === 'admin') return await master(req, res, path);
      // A shop's own address (kadai1.example.com). Only names found in the shops table ever become a folder name.
      if (sub) return toShop(found(sub) || fail('There is no shop at this address', 404), req, res, false);

      // The single address: the shop code is typed once at login, then remembered in a cookie.
      if (!path.startsWith('/api/')) {
        const page = Object.hasOwn(PAGES, path) ? PAGES[path] : fail('Not found', 404);
        const data = await readFile(join(ROOT, 'public', page[0]));
        res.writeHead(200, { 'Content-Type': page[1] + (page[1] === 'application/wasm' ? '' : '; charset=utf-8'), 'Cache-Control': 'no-cache' });
        return res.end(data);
      }
      // These requests carry the shop code in a header because no cookie exists yet.
      const login = req.method === 'POST' && /^\/api\/(login|login\/code|forgot|forgot\/verify)$/.test(path);
      const shop = found(login ? String(req.headers['x-shop'] || '').trim().toLowerCase() : cookieOf(req, 'shop'));
      if (shop && !(shop.suspended && req.method === 'GET' && path === '/api/state')) return toShop(shop, req, res, true);
      if (login) fail(shop ? 'This shop is paused. Please contact your POS seller.' : 'Wrong shop code, username or password', shop ? 403 : 401);
      if (req.method === 'GET' && path === '/api/state') {
        return sendJson(res, 200, { needsSetup: false, hosted: true, mail: !!mail, chooseShop: true, user: null, settings: { shop_name: 'Online POS', address: '', phone: '' },
          notice: shop ? 'This shop is paused. Please contact your POS seller.' : '' });
      }
      fail('Please log in', 401);
    } catch (e) {
      // server.js errors (a short password, say) carry a status and a message meant for the user.
      if (!e.status) console.error(e);
      if (res.headersSent) return res.end();
      const message = e.status ? e.message : 'Something went wrong on the server';
      const page = !req.url.startsWith('/api/');
      res.writeHead(e.status || 500, { 'Content-Type': `${page ? 'text/plain' : 'application/json'}; charset=utf-8`, 'Cache-Control': 'no-store' });
      res.end(page ? message : JSON.stringify({ error: message }));
    }
  });

  function backup() {
    for (const app of running.values()) app.backup();
    try { writeBackups(db, dataDir, [join(dataDir, 'backups')], clock()); } catch (e) { console.error('Backup failed:', e.message); }
  }
  function close() {
    server.closeAllConnections();
    server.close();
    for (const app of running.values()) app.db.close();
    db.close();
  }
  return { server, backup, close, firstPassword };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4100);
  const domain = process.env.DOMAIN || 'localhost';
  const reset = process.argv.includes('--new-password') ? randomBytes(9).toString('base64url') : null;
  const mail = mailerFromEnv(process.env);
  const { server, backup, firstPassword } = createHost(process.env.HOSTED_DATA || join(ROOT, 'hosted-data'), {
    domain, secure: process.env.SECURE === '1', masterPassword: reset || process.env.MASTER_PASSWORD, mail,
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. It may already be running.` : e);
    process.exit(1);
  });
  // Only this computer connects. On a real server an https proxy sits in front.
  server.listen(port, process.env.HOST || '127.0.0.1', () => {
    backup();
    setInterval(backup, 2 * 60 * 1000);
    console.log(`\n  Online POS is running.\n  Shops log in at: http://${domain}:${port}\n  Seller page:     http://admin.${domain}:${port}`);
    console.log(mail ? `  Email codes: ON (sent through ${mail.host})` : '  Email codes: OFF (set SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM to turn them on)');
    if (firstPassword || reset) console.log(`  Seller password: ${firstPassword || reset}   (write it down, then change it on that page)`);
  });
}
