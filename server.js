import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash } from 'node:crypto';
import { join, dirname, extname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, release } from 'node:os';
import { openDb, transaction, writeBackups, findGoogleDrive } from './db.js';
import { readComputerId, readPublicKey, readLicense, licenseStatus } from './license.js';
import { billableQty, lineAmount, lineDiscount, lineGross, phoneKey, returnEffect } from './public/pricing.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const SELLER = JSON.parse(readFileSync(join(ROOT, 'seller.json'), 'utf8'));
const STATUSES = ['pending', 'designing', 'printing', 'ready', 'delivered'];
const METHODS = ['cash', 'card', 'bank'];
const SESSION_MS = 14 * 3600 * 1000;
const CODE_MS = 10 * 60 * 1000;
const TRUST_DAYS = 30;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (message, status = 400) => { throw new HttpError(status, message); };

const pad = (n) => String(n).padStart(2, '0');
const today = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const now = (d = new Date()) => `${today(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const sha = (s) => createHash('sha256').update(s).digest('hex');

// ---- input checks ----
function text(v, label, { required = false, max = 500 } = {}) {
  const s = v == null ? '' : String(v).trim();
  if (required && !s) fail(`${label} is required`);
  if (s.length > max) fail(`${label} is too long`);
  return s;
}
function cents(v, label, min = 0) {
  if (!Number.isSafeInteger(v) || v < min || v > 1e12) fail(`${label} is not a valid amount`);
  return v;
}
function number(v, label, { positive = false, negative = false } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e9) fail(`${label} is not a valid number`);
  if (positive && v <= 0) fail(`${label} must be more than 0`);
  if (!negative && v < 0) fail(`${label} cannot be negative`);
  return v;
}
function percent(v) {
  const n = number(v ?? 0, 'Discount %');
  return n <= 100 ? n : fail('Discount cannot be more than 100%');
}
function rowId(v) {
  if (v == null) return null;
  if (!Number.isSafeInteger(v) || v < 1) fail('Invalid id');
  return v;
}
function oneOf(v, list, label) {
  if (!list.includes(v)) fail(`${label} is not valid`);
  return v;
}
function date(v, label) {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(v)) fail(`${label} is not a valid date`);
  return v;
}

// A temporary password is valid for 3 days.
export const TEMP_PASSWORD_MS = 3 * 24 * 3600 * 1000;
const COMMON = new Set(['password', 'password1', 'password123', 'passw0rd', 'qwerty123', 'qwertyuiop', 'abc12345', 'abcd1234', 'admin123',
  'admin1234', 'welcome1', 'welcome123', 'letmein1', 'iloveyou', 'changeme', 'changeme1', 'test1234', 'user1234', 'pos12345', 'shop1234', 'kadai123']);
// Returns why a new password is too easy to guess, or '' when it is fine.
export function weakPassword(password, username = '') {
  const p = String(password);
  const easy = 'That password is too easy to guess. Use a mix of letters and numbers that is hard to guess.';
  const digits = '01234567890123456789';
  if (p.length < 8) return 'The new password needs at least 8 characters';
  if (COMMON.has(p.toLowerCase()) || /^(.)\1+$/.test(p)) return easy;
  if (/^\d+$/.test(p) && (p.length < 10 || digits.includes(p) || [...digits].reverse().join('').includes(p))) return easy;
  if (username && p.toLowerCase() === String(username).toLowerCase()) return 'The password cannot be the same as the username';
  return '';
}
export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 6) fail('Password must have at least 6 characters');
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
}
export function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return timingSafeEqual(scryptSync(String(password), salt, 32), hash);
}

// findCloud is only passed when the real POS runs, so tests never write to someone's Google Drive.
export function createApp(dataDir, {
  findCloud = () => null, computerId, publicKey = readPublicKey(), clock = today,
  // Set by hosted.js when one server runs many shops: { license: () => status }. secure: the site is served over https.
  hosted = null, secure = false,
} = {}) {
  computerId ??= hosted ? '-' : readComputerId();
  const db = openDb(dataDir);
  const get = (sql, ...a) => db.prepare(sql).get(...a);
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const tx = (fn) => transaction(db, fn);
  const failedLogins = new Map();

  function saveProduct(b, user) {
    const category = get('SELECT name FROM categories WHERE name = ?', text(b.category, 'Category', { required: true, max: 60 }))
      || fail('Category not found');
    const name = text(b.name, 'Name', { required: true, max: 200 });
    const own = !!b.own_stock;
    const shared = !own && b.material_id
      ? get('SELECT id FROM materials WHERE id = ? AND product_id IS NULL', rowId(b.material_id)) || fail('Material not found') : null;
    const v = [name, category.name, oneOf(b.pricing, ['unit', 'sqft'], 'Pricing'), cents(b.price, 'Price'),
      cents(b.min_charge ?? 0, 'Minimum charge'), cents(b.cost ?? 0, 'Cost price'), shared?.id ?? null,
      own ? 1 : number(b.material_per_unit ?? 0, 'Material used'), percent(b.discount_pct)];
    let id = rowId(b.id);
    if (id) {
      const r = run(`UPDATE products SET name=?, category=?, pricing=?, price=?, min_charge=?, cost=?, material_id=?,
        material_per_unit=?, discount_pct=? WHERE id = ? AND active = 1`, ...v, id);
      if (!r.changes) fail('Product not found', 404);
    } else {
      id = run(`INSERT INTO products (name, category, pricing, price, min_charge, cost, material_id, material_per_unit,
        discount_pct) VALUES (?,?,?,?,?,?,?,?,?)`, ...v).lastInsertRowid;
    }

    const stock = get('SELECT id FROM materials WHERE product_id = ?', id);
    if (own) {
      const low = number(b.low_level ?? 0, 'Low stock level');
      const unit = v[2] === 'sqft' ? 'sq.ft' : 'pcs';
      const materialId = stock?.id
        ?? run('INSERT INTO materials (name, unit, product_id) VALUES (?,?,?)', name, unit, id).lastInsertRowid;
      run('UPDATE materials SET name = ?, unit = ?, low_level = ?, active = 1 WHERE id = ?', name, unit, low, materialId);
      run('UPDATE products SET material_id = ? WHERE id = ?', materialId, id);
      const opening = number(b.stock ?? 0, 'Stock');
      if (!stock && opening) moveStock(materialId, opening, 'Opening stock', null, user.id);
    } else if (stock) {
      run('UPDATE materials SET active = 0 WHERE id = ?', stock.id);
    }

    run('DELETE FROM barcodes WHERE product_id = ?', id);
    for (const code of new Set(b.barcodes || [])) {
      if (typeof code !== 'string' || !/^[\x21-\x7e]{3,48}$/.test(code)) fail(`Barcode "${String(code).slice(0, 50)}" is not valid`);
      const other = get('SELECT p.name FROM barcodes c JOIN products p ON p.id = c.product_id WHERE c.code = ?', code);
      if (other) fail(`Barcode ${code} already belongs to "${other.name}"`);
      run('INSERT INTO barcodes VALUES (?,?)', code, id);
    }

    run('DELETE FROM price_tiers WHERE product_id = ?', id);
    for (const t of b.tiers || []) {
      run('INSERT OR REPLACE INTO price_tiers VALUES (?,?,?)', id,
        number(t.min_qty, 'Bulk quantity', { positive: true }), cents(t.price, 'Bulk price'));
    }
    return id;
  }

  // ---- automatic backup ----
  const lastBackup = { changes: -1, cloudFolder: null, cloudTime: null, error: null };
  const savedFolder = () => get("SELECT value FROM settings WHERE key = 'backup_folder'")?.value || '';
  const cloudFolder = () => savedFolder() || findCloud();
  const backupStatus = () => ({
    folder: cloudFolder(), custom: savedFolder(), time: lastBackup.cloudTime, error: lastBackup.error,
  });
  // Does nothing when no data changed since the last good backup, unless forced.
  function backup(force = false) {
    try {
      const cloud = cloudFolder();
      const { n: changes } = get('SELECT total_changes() AS n');
      if (!force && !lastBackup.error && changes === lastBackup.changes && cloud === lastBackup.cloudFolder) return;
      const results = writeBackups(db, dataDir, [join(dataDir, 'backups'), cloud].filter(Boolean), today());
      lastBackup.changes = changes;
      lastBackup.cloudFolder = cloud;
      lastBackup.error = results.map((r) => r.error && `${r.folder}: ${r.error}`).filter(Boolean).join('; ') || null;
      if (cloud && !results[1].error) lastBackup.cloudTime = now();
    } catch (e) {
      lastBackup.error = e.message;
    }
    if (lastBackup.error) console.error('Backup failed:', lastBackup.error);
  }

  const settings = () => Object.fromEntries(all("SELECT * FROM settings WHERE key NOT IN ('backup_folder', 'recovery_hash', 'license_key', 'trial_start')").map((r) => [r.key, r.value]));
  const PAID = '(SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.invoice_id = i.id)';
  const INVOICE = `SELECT i.*, c.name AS customer_name, c.phone AS customer_phone, u.name AS user_name, ${PAID} AS paid,
    EXISTS (SELECT 1 FROM invoice_items r WHERE r.invoice_id = i.id AND r.return_of IS NOT NULL) AS has_returns
    FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id JOIN users u ON u.id = i.user_id`;
  const shape = (i) => ({
    ...i,
    number: (i.kind === 'sale' ? 'INV-' : 'QUO-') + String(i.seq).padStart(5, '0'),
    balance: i.kind === 'sale' && !i.voided ? i.total - i.paid : 0,
  });

  function invoice(id) {
    const row = get(`${INVOICE} WHERE i.id = ?`, id) || fail('Bill not found', 404);
    return {
      ...shape(row),
      // No cost_total: cashiers see bills, but not what the goods cost.
      items: all(`SELECT id, product_id, description, pricing, width, height, size_unit, qty, unit_price, min_charge, amount,
        discount, discount_pct, return_of, returned_at, group_name FROM invoice_items WHERE invoice_id = ? ORDER BY id`, id),
      payments: all(`SELECT p.*, u.name AS user_name FROM payments p JOIN users u ON u.id = p.user_id
        WHERE invoice_id = ? ORDER BY p.id`, id),
    };
  }
  function moveStock(materialId, qty, reason, invoiceId, userId) {
    run('UPDATE materials SET qty = ROUND(qty + ?, 4) WHERE id = ?', qty, materialId);
    run('INSERT INTO stock_moves (material_id, qty, reason, invoice_id, user_id, created_at) VALUES (?,?,?,?,?,?)',
      materialId, qty, reason, invoiceId, userId, now());
  }
  function addPayment(invoiceId, amount, method, userId) {
    run('INSERT INTO payments (invoice_id, amount, method, user_id, created_at) VALUES (?,?,?,?,?)',
      invoiceId, amount, method, userId, now());
  }
  function findOrCreateCustomer(c) {
    if (!c) return null;
    const name = text(c.name, 'Customer name', { required: true, max: 100 });
    const phone = text(c.phone, 'Phone', { max: 30 });
    // Two people can share a name, so an existing customer is matched on name and phone together.
    const existing = all('SELECT id, phone FROM customers WHERE name = ? COLLATE NOCASE ORDER BY id', name)
      .find((x) => phoneKey(x.phone) === phoneKey(phone));
    return existing ? existing.id
      : run('INSERT INTO customers (name, phone) VALUES (?,?)', name, phone).lastInsertRowid;
  }

  function createInvoice(b, user) {
    const kind = oneOf(b.kind, ['sale', 'quote'], 'Bill type');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 200) fail('Add at least one item');
    const items = b.items.map((raw) => {
      if (!raw || typeof raw !== 'object') fail('Item is not valid');
      const p = raw.product_id
        ? get('SELECT * FROM products WHERE id = ?', rowId(raw.product_id)) || fail('Product not found') : null;
      const item = {
        product: p,
        description: text(raw.description, 'Item name', { required: true, max: 300 }),
        pricing: p ? p.pricing : 'unit',
        qty: number(raw.qty, 'Quantity', { positive: true }),
        unit_price: cents(raw.unit_price, 'Price'),
        min_charge: p ? p.min_charge : 0,
        width: null, height: null, size_unit: null,
        discount_pct: percent(raw.discount_pct), discount: cents(raw.discount ?? 0, 'Item discount'),
        group_name: text(raw.group_name, 'Group', { max: 100 }),
      };
      if (item.pricing === 'sqft') {
        item.width = number(raw.width, 'Width', { positive: true });
        item.height = number(raw.height, 'Height', { positive: true });
        item.size_unit = oneOf(raw.size_unit, ['ft', 'in'], 'Size unit');
      }
      item.discount = lineDiscount(item);
      if (item.discount > lineGross(item)) fail(`The discount on ${item.description} is more than its price`);
      item.amount = cents(lineAmount(item), 'Item total');
      return item;
    });
    const subtotal = items.reduce((s, i) => s + i.amount, 0);
    const discount = cents(b.discount ?? 0, 'Discount');
    if (discount > subtotal) fail('Discount is more than the bill total');
    const total = subtotal - discount;
    const paid = kind === 'sale' ? cents(b.payment?.amount ?? 0, 'Payment') : 0;
    if (paid > total) fail('Payment is more than the bill total');
    if (paid) oneOf(b.payment.method, METHODS, 'Payment method');
    const isJob = kind === 'sale' && !!b.job;
    const due = isJob && b.due_date ? date(b.due_date, 'Due date') : null;
    const notes = text(b.notes, 'Notes', { max: 1000 });

    return tx(() => {
      const customerId = findOrCreateCustomer(b.customer);
      if (kind === 'sale' && paid < total && !customerId) fail('Customer name is needed when there is a balance to pay');
      if (isJob && !customerId) fail('Customer name is needed for a job order');
      const { n: seq } = get('SELECT COALESCE(MAX(seq),0) + 1 AS n FROM invoices WHERE kind = ?', kind);
      const status = kind === 'quote' ? 'quote' : isJob ? 'pending' : 'delivered';
      const id = run(`INSERT INTO invoices
        (kind, seq, customer_id, subtotal, discount, total, status, due_date, notes, user_id, created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      kind, seq, customerId, subtotal, discount, total, status, due, notes, user.id, now()).lastInsertRowid;
      for (const i of items) {
        run(`INSERT INTO invoice_items
          (invoice_id, product_id, description, pricing, width, height, size_unit, qty, unit_price, min_charge, amount, cost_total, discount, discount_pct, group_name)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, i.product?.id ?? null, i.description, i.pricing, i.width, i.height, i.size_unit,
        i.qty, i.unit_price, i.min_charge, i.amount, Math.round((i.product?.cost || 0) * billableQty(i)),
        i.discount, i.discount_pct, i.group_name);
        if (kind === 'sale' && i.product?.material_id && i.product.material_per_unit) {
          moveStock(i.product.material_id, -billableQty(i) * i.product.material_per_unit, 'Sale', id, user.id);
        }
      }
      if (paid) addPayment(id, paid, b.payment.method, user.id);
      if (kind === 'sale' && b.from_quote) {
        const r = run("UPDATE invoices SET converted_to = ? WHERE id = ? AND kind = 'quote' AND converted_to IS NULL",
          id, rowId(b.from_quote));
        if (!r.changes) fail('This quotation was already billed');
      }
      return invoice(id);
    });
  }

  // ---- license and help ----
  run("INSERT OR IGNORE INTO settings VALUES ('trial_start', ?)", clock());
  const setting = (key) => get('SELECT value FROM settings WHERE key = ?', key)?.value;
  const license = () => hosted ? hosted.license() : licenseStatus({
    license: readLicense(setting('license_key'), publicKey), computerId, trialStart: setting('trial_start'), today: clock(),
  });
  // Kept for the Help screen. Route names and messages only: no request data, so no customer details.
  const recentErrors = [];
  function rememberError(where, e) {
    recentErrors.push(`${now()} ${where}: ${String(e.message).replaceAll(homedir(), '~').slice(0, 200)}`);
    if (recentErrors.length > 5) recentErrors.shift();
  }

  // The recovery code lets the owner set a new admin password. Only its hash is stored.
  const codeHash = (code) => sha(String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
  function newRecoveryCode() {
    const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    const code = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => letters[randomInt(letters.length)]).join('')).join('-');
    run("INSERT OR REPLACE INTO settings VALUES ('recovery_hash', ?)", codeHash(code));
    return code;
  }

  function startSession(res, userId, extraCookies = []) {
    const token = randomBytes(32).toString('hex');
    run('DELETE FROM sessions WHERE expires < ?', Date.now());
    run('INSERT INTO sessions VALUES (?,?,?)', sha(token), userId, Date.now() + SESSION_MS);
    res.setHeader('Set-Cookie', [`pos=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure ? '; Secure' : ''}`, ...extraCookies]);
  }

  // ---- login codes sent by email (online system only) ----
  const mailOn = () => !!hosted?.mail && (hosted.emailCodes ? hosted.emailCodes() : true);
  const trustName = `trust-${hosted?.slug || 'shop'}`;
  const trustCookie = (token, seconds) => `${trustName}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${seconds}${secure ? '; Secure' : ''}`;
  const trustedBy = (req, userId) => {
    const token = new RegExp(`(?:^|;\\s*)${trustName}=([0-9a-f]{64})`).exec(req.headers.cookie || '')?.[1];
    return !!token && !!get('SELECT 1 FROM trusted WHERE token_hash = ? AND user_id = ? AND expires > ?', sha(token), userId, Date.now());
  };
  const hideEmail = (e) => e.replace(/^(.)[^@]*(@.*)$/, '$1***$2');
  const sentCodes = new Map();
  const codeSecret = (token, code) => sha(`${token}:${code}`);
  const LABELS = { login: 'Your login code', reset: 'Your password reset code' };

  // Sends a 6-digit code to the user's own email. Returns what the browser needs to ask for it.
  async function startChallenge(u, purpose) {
    const recent = (sentCodes.get(u.id) || []).filter((t) => t > Date.now() - CODE_MS);
    if (recent.length >= 8) fail('Too many codes were sent. Please wait a few minutes.', 429);
    const token = randomBytes(24).toString('hex');
    const code = String(randomInt(1000000)).padStart(6, '0');
    run('DELETE FROM challenges WHERE expires < ?', Date.now());
    run('INSERT INTO challenges (id, user_id, code_hash, expires, purpose) VALUES (?,?,?,?,?)', sha(token), u.id, codeSecret(token, code), Date.now() + CODE_MS, purpose);
    const shop = settings().shop_name;
    try {
      await hosted.mail.send({
        to: u.email, subject: `${shop}: ${LABELS[purpose].toLowerCase()} is ${code}`,
        text: `${LABELS[purpose]} for ${shop} is ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email and do not tell the code to anyone.`,
      });
    } catch (e) {
      run('DELETE FROM challenges WHERE id = ?', sha(token));
      rememberError('send code', e);
      fail('The code could not be sent. Please try again, or ask your seller.', 503);
    }
    recent.push(Date.now());
    sentCodes.set(u.id, recent);
    return { needCode: true, challenge: token, hint: hideEmail(u.email) };
  }
  // Checks the code. A wrong code counts as a try; after 5 tries the code is dead.
  function checkChallenge(token, code, purpose, keep = false) {
    const row = typeof token === 'string' ? get('SELECT * FROM challenges WHERE id = ? AND purpose = ?', sha(token), purpose) : null;
    if (!row || row.expires < Date.now()) fail('This code has expired. Please start again.', 401);
    const given = codeSecret(token, String(code ?? '').replace(/\s/g, ''));
    const same = given.length === row.code_hash.length && timingSafeEqual(Buffer.from(given), Buffer.from(row.code_hash));
    if (!same) {
      if (row.tries + 1 >= 5) { run('DELETE FROM challenges WHERE id = ?', row.id); fail('Too many wrong codes. Please start again.', 401); }
      run('UPDATE challenges SET tries = tries + 1 WHERE id = ?', row.id);
      fail('That code is not right', 401);
    }
    if (!keep) run('DELETE FROM challenges WHERE id = ?', row.id);
    return row;
  }
  const emailOf = (v) => {
    const e = text(v, 'Email', { max: 150 });
    if (e && !/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(e)) fail('That email address does not look right');
    return e;
  };
  const tokenOf = (req) => /(?:^|;\s*)pos=([0-9a-f]{64})/.exec(req.headers.cookie || '')?.[1];
  function currentUser(req) {
    const token = tokenOf(req);
    return token && get(`SELECT u.id, u.name, u.username, u.role, u.must_change FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires > ? AND u.active = 1`, sha(token), Date.now());
  }

  function range(q) {
    const from = date(q.get('from') || today(), 'From date');
    const to = date(q.get('to') || today(), 'To date');
    return [`${from} 00:00:00`, `${to} 23:59:59`];
  }

  // Route key: "METHOD /path". Handlers return the JSON to send.
  const open = {
    'GET /state': ({ req }) => ({
      needsSetup: !hosted && !get('SELECT 1 FROM users LIMIT 1'), hosted: !!hosted, mail: mailOn(), user: currentUser(req) || null, settings: settings(), version: VERSION, itemDiscount: true, returns: true, camera: true, sections: true, sectionList: currentUser(req) ? all('SELECT key, name FROM sections ORDER BY sort, rowid') : [],
      license: currentUser(req) ? license() : null, support: SELLER.whatsapp,
    }),
    'POST /setup': ({ b, res }) => {
      const id = tx(() => {
        if (get('SELECT 1 FROM users LIMIT 1')) fail('Setup is already done', 403);
        run("UPDATE settings SET value = ? WHERE key = 'shop_name'",
          text(b.shop_name, 'Shop name', { required: true, max: 100 }));
        return run("INSERT INTO users (name, username, pass_hash, role) VALUES (?,?,?,'admin')",
          text(b.name, 'Your name', { required: true, max: 100 }),
          text(b.username, 'Username', { required: true, max: 50 }), hashPassword(b.password)).lastInsertRowid;
      });
      startSession(res, id);
      return { recoveryCode: newRecoveryCode() };
    },
    'POST /recover': ({ b }) => {
      const key = '/recover';
      const f = failedLogins.get(key);
      if (f && f.count >= 5 && f.until > Date.now()) fail('Too many wrong codes. Wait 1 minute.', 429);
      const saved = get("SELECT value FROM settings WHERE key = 'recovery_hash'")?.value;
      const u = get("SELECT id FROM users WHERE username = ? AND role = 'admin' AND active = 1",
        text(b.username, 'Username', { required: true, max: 50 }));
      if (!saved || !u || saved !== codeHash(b.code)) {
        failedLogins.set(key, { count: f && f.until > Date.now() ? f.count + 1 : 1, until: Date.now() + 60000 });
        fail('Wrong admin username or recovery code', 401);
      }
      const hash = hashPassword(b.password);
      failedLogins.clear();
      return tx(() => {
        run('UPDATE users SET pass_hash = ? WHERE id = ?', hash, u.id);
        run('DELETE FROM sessions WHERE user_id = ?', u.id);
        // Each code works once.
        return { recoveryCode: newRecoveryCode() };
      });
    },
    'POST /login': async ({ b, req, res }) => {
      const username = text(b.username, 'Username', { required: true, max: 50 });
      const key = username.toLowerCase();
      const f = failedLogins.get(key);
      if (f && f.count >= 5 && f.until > Date.now()) fail('Too many wrong passwords. Wait 1 minute.', 429);
      const u = get('SELECT * FROM users WHERE username = ? AND active = 1', username);
      if (!u || !checkPassword(b.password ?? '', u.pass_hash)) {
        const count = f && f.until > Date.now() ? f.count + 1 : 1;
        if (failedLogins.size > 1000) failedLogins.clear();
        failedLogins.set(key, { count, until: Date.now() + 60000 });
        fail('Wrong username or password', 401);
      }
      failedLogins.delete(key);
      if (u.must_change && u.temp_until && u.temp_until < Date.now()) fail('This temporary password has expired. Please ask for a new one.', 401);
      // Online: a user with an email address needs the code sent there, unless this computer was trusted.
      if (mailOn() && u.email && u.email_login && !trustedBy(req, u.id)) return await startChallenge(u, 'login');
      startSession(res, u.id);
      return { ok: true };
    },
    'POST /login/code': ({ b, req, res }) => {
      if (!mailOn()) fail('Email codes are not in use', 400);
      const row = checkChallenge(b.challenge, b.code, 'login');
      const extra = [];
      if (b.trust) {
        const token = randomBytes(32).toString('hex');
        run('DELETE FROM trusted WHERE expires < ?', Date.now());
        run('INSERT INTO trusted VALUES (?,?,?)', sha(token), row.user_id, Date.now() + TRUST_DAYS * 86400000);
        extra.push(trustCookie(token, TRUST_DAYS * 86400));
      }
      startSession(res, row.user_id, extra);
      return { ok: true };
    },
    // Forgot password: the code goes to the email saved for that user. The answer looks the same whether or not the user exists.
    'POST /forgot': async ({ b }) => {
      if (!mailOn()) fail('This is not available. Please ask your seller for a new password.', 400);
      const username = text(b.username, 'Username', { required: true, max: 50 });
      const u = get("SELECT * FROM users WHERE username = ? AND active = 1 AND email != ''", username);
      if (!u) return { needCode: true, challenge: randomBytes(24).toString('hex'), hint: '' };
      return await startChallenge(u, 'reset');
    },
    'POST /forgot/verify': ({ b }) => {
      if (!mailOn()) fail('This is not available', 400);
      const row = typeof b.challenge === 'string' ? get("SELECT user_id FROM challenges WHERE id = ? AND purpose = 'reset'", sha(b.challenge)) : null;
      const who = row && get('SELECT username FROM users WHERE id = ?', row.user_id);
      // A password that is too easy is refused before the code is used up.
      if (who) { const weak = weakPassword(b.password ?? '', who.username); if (weak) fail(weak); }
      const done = checkChallenge(b.challenge, b.code, 'reset');
      return tx(() => {
        run('UPDATE users SET pass_hash = ?, must_change = 0, temp_until = 0 WHERE id = ?', hashPassword(b.password), done.user_id);
        run('DELETE FROM sessions WHERE user_id = ?', done.user_id);
        run('DELETE FROM trusted WHERE user_id = ?', done.user_id);
        failedLogins.clear();
        return { ok: true };
      });
    },
  };

  const staff = {
    'POST /logout': ({ req, res }) => {
      run('DELETE FROM sessions WHERE token_hash = ?', sha(tokenOf(req)));
      res.setHeader('Set-Cookie', 'pos=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
      return { ok: true };
    },
    'POST /password': ({ b, req, user }) => tx(() => {
      const row = get('SELECT pass_hash FROM users WHERE id = ?', user.id);
      if (!checkPassword(b.current ?? '', row.pass_hash)) fail('The current password is wrong');
      if (typeof b.password !== 'string') fail('The new password needs at least 8 characters');
      if (b.password === b.current) fail('Choose a password that is different from the old one');
      const weak = weakPassword(b.password, user.username);
      if (weak) fail(weak);
      run('UPDATE users SET pass_hash = ?, must_change = 0, temp_until = 0 WHERE id = ?', hashPassword(b.password), user.id);
      // Any other place this user was logged in with the old password is logged out.
      run('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', user.id, sha(tokenOf(req)));
      return { ok: true };
    }),
    'GET /products': ({ user }) => {
      const group = (rows) => Map.groupBy(rows, (r) => r.product_id);
      const tiers = group(all('SELECT * FROM price_tiers ORDER BY min_qty'));
      const codes = group(all('SELECT * FROM barcodes ORDER BY rowid'));
      // own_stock: the item is counted itself, so the bill screen can warn when it runs out.
      return all(`SELECT p.*, m.product_id IS NOT NULL AS own_stock, m.qty AS stock, m.low_level FROM products p
        LEFT JOIN materials m ON m.id = p.material_id AND m.product_id = p.id WHERE p.active = 1 ORDER BY p.id`)
        .map((p) => ({
          ...p, cost: user.role === 'admin' ? p.cost : undefined,
          tiers: tiers.get(p.id) || [], barcodes: (codes.get(p.id) || []).map((c) => c.code),
        }));
    },
    // A combo is the parts of one kind of job, added to the bill together: the printing and the cutting.
    'GET /combos': () => {
      const parts = Map.groupBy(all(`SELECT c.combo_id, c.product_id, c.qty FROM combo_items c
        JOIN products p ON p.id = c.product_id AND p.active = 1 ORDER BY c.rowid`), (r) => r.combo_id);
      return all('SELECT * FROM combos ORDER BY id').map((c) => ({
        ...c, items: (parts.get(c.id) || []).map(({ product_id, qty }) => ({ product_id, qty })),
      }));
    },
    'GET /categories': () => all(`SELECT c.*, COUNT(p.id) AS products FROM categories c
      LEFT JOIN products p ON p.category = c.name AND p.active = 1 GROUP BY c.id ORDER BY c.sort, c.id`),
    'GET /materials': () => all('SELECT * FROM materials WHERE active = 1 ORDER BY name'),
    'GET /customers': () => all(`SELECT c.*, COALESCE(SUM(i.total - ${PAID}),0) AS balance, COUNT(i.id) AS bills
      FROM customers c LEFT JOIN invoices i ON i.customer_id = c.id AND i.kind = 'sale' AND i.voided = 0
      GROUP BY c.id ORDER BY c.name COLLATE NOCASE`),
    'POST /customers': ({ b }) => {
      const v = [text(b.name, 'Name', { required: true, max: 100 }), text(b.phone, 'Phone', { max: 30 }),
        text(b.address, 'Address', { max: 300 })];
      if (b.id) run('UPDATE customers SET name = ?, phone = ?, address = ? WHERE id = ?', ...v, rowId(b.id));
      else run('INSERT INTO customers (name, phone, address) VALUES (?,?,?)', ...v);
      return { ok: true };
    },
    'GET /invoices': ({ q }) => {
      const where = ['i.kind = ?'];
      const args = [q.get('kind') === 'quote' ? 'quote' : 'sale'];
      if (q.get('jobs')) where.push("i.status != 'delivered' AND i.voided = 0");
      if (q.get('unpaid')) where.push(`i.voided = 0 AND i.total > ${PAID}`);
      if (q.get('customer')) { where.push('i.customer_id = ?'); args.push(rowId(Number(q.get('customer')))); }
      const search = (q.get('q') || '').trim();
      if (search) {
        const seq = /^(?:(?:inv|quo)-?)?0*(\d{1,9})$/i.exec(search);
        const like = `%${search.replace(/[\\%_]/g, '\\$&')}%`;
        // A search made only of phone characters also matches numbers saved with spaces, dashes or +94.
        const digits = /^[\d\s+()-]+$/.test(search) ? phoneKey(search) : '';
        where.push(`(c.name LIKE ? ESCAPE '\\' OR c.phone LIKE ? ESCAPE '\\' OR i.seq = ?
          OR (? != '' AND replace(replace(replace(replace(c.phone,' ',''),'-',''),'(',''),')','') LIKE ?))`);
        args.push(like, like, seq ? Number(seq[1]) : -1, digits.length >= 4 ? digits : '', `%${digits}%`);
      }
      return all(`${INVOICE} WHERE ${where.join(' AND ')}
        ORDER BY ${q.get('jobs') ? 'i.due_date IS NULL, i.due_date, i.id' : 'i.id DESC'} LIMIT 300`, ...args)
        .map((i) => ({
          ...shape(i),
          summary: all('SELECT description, qty, width, height, size_unit FROM invoice_items WHERE invoice_id = ? AND return_of IS NULL ORDER BY id', i.id)
            .map((x) => `${x.description}${x.size_unit ? ` ${x.width}×${x.height} ${x.size_unit}` : ''} × ${x.qty}`).join(', '),
        }));
    },
    'GET /help': () => ({
      version: VERSION, computerId, license: license(), windows: hosted ? '-' : release(), errors: recentErrors,
      backup: lastBackup.error ? 'problem' : cloudFolder() ? 'Google Drive folder' : 'this computer only',
    }),
    'GET /invoices/:id': ({ id }) => invoice(id),
    'POST /invoices': ({ b, user }) => {
      if (license().status === 'ended') {
        fail('The trial has ended. Enter a license key in Settings to make new bills. Old bills, payments and backups still work.', 402);
      }
      return createInvoice(b, user);
    },
    'POST /invoices/:id/payments': ({ b, id, user }) => tx(() => {
      const amount = cents(b.amount, 'Payment', 1);
      if (amount > invoice(id).balance) fail('Payment is more than the balance');
      addPayment(id, amount, oneOf(b.method, METHODS, 'Payment method'), user.id);
      return invoice(id);
    }),
    'POST /invoices/:id/charge': ({ b, id }) => tx(() => {
      const i = invoice(id);
      if (i.kind !== 'sale' || i.voided || i.status === 'delivered') fail('Extra charges can only be added before delivery');
      const description = text(b.description, 'Description', { required: true, max: 300 });
      const amount = cents(b.amount, 'Amount', 1);
      run(`INSERT INTO invoice_items (invoice_id, description, pricing, qty, unit_price, min_charge, amount)
        VALUES (?,?,'unit',1,?,0,?)`, id, description, amount, amount);
      run('UPDATE invoices SET subtotal = subtotal + ?, total = total + ? WHERE id = ?', amount, amount, id);
      return invoice(id);
    }),
    // Takes the final payment and hands the order over in one step, so neither can happen without the other.
    'POST /invoices/:id/deliver': ({ b, id, user }) => tx(() => {
      const i = invoice(id);
      if (i.kind !== 'sale' || i.voided || i.status === 'delivered') fail('This order is already delivered or cancelled');
      const amount = cents(b.amount ?? 0, 'Payment');
      if (amount > i.balance) fail('Payment is more than the balance');
      if (amount) addPayment(id, amount, oneOf(b.method, METHODS, 'Payment method'), user.id);
      run("UPDATE invoices SET status = 'delivered' WHERE id = ?", id);
      return invoice(id);
    }),
    'POST /invoices/:id/status': ({ b, id }) => {
      const i = invoice(id);
      if (i.kind !== 'sale' || i.voided) fail('This bill has no job status');
      run('UPDATE invoices SET status = ? WHERE id = ?', oneOf(b.status, STATUSES, 'Status'), id);
      return invoice(id);
    },
    'GET /expenses': ({ q }) => all(`SELECT e.*, u.name AS user_name FROM expenses e JOIN users u ON u.id = e.user_id
      WHERE e.created_at BETWEEN ? AND ? ORDER BY e.id DESC`, ...range(q)),
    'POST /expenses': ({ b, user }) => {
      run('INSERT INTO expenses (description, amount, method, user_id, created_at) VALUES (?,?,?,?,?)',
        text(b.description, 'Description', { required: true }), cents(b.amount, 'Amount', 1),
        oneOf(b.method, METHODS, 'Payment method'), user.id, now());
      return { ok: true };
    },
  };

  const admin = {
    'POST /invoices/:id/void': ({ b, id, user }) => tx(() => {
      const i = invoice(id);
      if (i.kind !== 'sale' || i.voided) fail('This bill cannot be cancelled');
      run('UPDATE invoices SET voided = 1, void_reason = ? WHERE id = ?', text(b.reason, 'Reason', { required: true }), id);
      // Money already taken goes back the way it came, so the cash drawer still matches.
      for (const p of all('SELECT method, SUM(amount) AS amount FROM payments WHERE invoice_id = ? GROUP BY method', id)) {
        addPayment(id, -p.amount, p.method, user.id);
      }
      for (const m of all('SELECT material_id, SUM(qty) AS qty FROM stock_moves WHERE invoice_id = ? GROUP BY material_id', id)) {
        moveStock(m.material_id, -m.qty, 'Bill cancelled', id, user.id);
      }
      return invoice(id);
    }),
    // Takes some items back. Money still owed on the bill is reduced first; only the rest is paid back.
    'POST /invoices/:id/return': ({ b, id, user }) => tx(() => {
      const i = invoice(id);
      if (i.kind !== 'sale' || i.voided) fail('Items on this bill cannot be returned');
      if (!Array.isArray(b.items) || !b.items.length) fail('Enter how many are returned');
      const picks = b.items.map((x) => ({ id: rowId(x?.id), qty: number(x?.qty, 'Quantity', { positive: true }) }));
      if (new Set(picks.map((x) => x.id)).size !== picks.length) fail('An item is listed twice');
      let r;
      try { r = returnEffect(i, picks); } catch (e) { fail(e.message); }
      if (r.refund) oneOf(b.method, METHODS, 'Payment method');
      for (const { item, qty, all, amount, discount } of r.lines) {
        const cost = get(`SELECT (SELECT cost_total FROM invoice_items WHERE id = ?1) AS whole,
          (SELECT SUM(cost_total) FROM invoice_items WHERE id = ?1 OR return_of = ?1) AS left`, item.id);
        run(`INSERT INTO invoice_items (invoice_id, product_id, description, pricing, width, height, size_unit, qty, unit_price,
          min_charge, amount, cost_total, discount, return_of, returned_at, group_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        id, item.product_id, item.description, item.pricing, item.width, item.height, item.size_unit, -qty, item.unit_price,
        item.min_charge, -amount, -(all ? cost.left : Math.round((cost.whole * qty) / item.qty)), -discount, item.id, now(), item.group_name);
        // Only goods that are counted themselves go back. Paper used for a printout does not.
        const goods = item.product_id && get('SELECT id FROM materials WHERE product_id = ?', item.product_id);
        if (goods) {
          const pieces = billableQty({ ...item, qty });
          moveStock(goods.id, pieces, 'Returned', id, user.id);
          // Two moves, so cancelling the bill later does not count the damaged goods again.
          if (!b.restock) moveStock(goods.id, -pieces, `Returned damaged: ${i.number}`, null, user.id);
        }
      }
      run('UPDATE invoices SET subtotal = ?, discount = ?, total = ? WHERE id = ?', r.subtotal, r.discount, r.total, id);
      if (r.refund) addPayment(id, -r.refund, b.method, user.id);
      return { ...invoice(id), refund: r.refund };
    }),
    // Gives an item without a barcode one of the shop's own. Numbers starting with 2 are kept free for this worldwide.
    'POST /products/:id/barcode': ({ id }) => tx(() => {
      if (!get('SELECT 1 FROM products WHERE id = ? AND active = 1', id)) fail('Product not found', 404);
      const has = get('SELECT code FROM barcodes WHERE product_id = ? ORDER BY rowid', id);
      if (has) return has;
      let n = 20000000 + id;
      while (get('SELECT 1 FROM barcodes WHERE code = ?', String(n))) n += 100000;
      run('INSERT INTO barcodes VALUES (?,?)', String(n), id);
      return { code: String(n) };
    }),
    'POST /combos': ({ b }) => tx(() => {
      const id = rowId(b.id);
      const name = text(b.name, 'Combo name', { required: true, max: 100 });
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) fail('Add between 1 and 20 parts');
      if (get('SELECT 1 FROM combos WHERE name = ? COLLATE NOCASE AND id != ?', name, id ?? 0)) fail('There is already a combo with that name');
      const parts = b.items.map((i) => ({
        product: get('SELECT id FROM products WHERE id = ? AND active = 1', rowId(i?.product_id)) || fail('Item not found'),
        qty: number(i.qty, 'Quantity', { positive: true }),
      }));
      let comboId = id;
      if (id) {
        if (!get('SELECT 1 FROM combos WHERE id = ?', id)) fail('Combo not found', 404);
        run('UPDATE combos SET name = ? WHERE id = ?', name, id);
        run('DELETE FROM combo_items WHERE combo_id = ?', id);
      } else comboId = run('INSERT INTO combos (name) VALUES (?)', name).lastInsertRowid;
      for (const p of parts) run('INSERT INTO combo_items VALUES (?,?,?)', comboId, p.product.id, p.qty);
      return { id: comboId };
    }),
    'DELETE /combos/:id': ({ id }) => tx(() => {
      run('DELETE FROM combo_items WHERE combo_id = ?', id);
      run('DELETE FROM combos WHERE id = ?', id);
      return { ok: true };
    }),
    'GET /sections': () => all('SELECT s.key, s.name, COUNT(c.id) AS categories FROM sections s LEFT JOIN categories c ON c.section = s.key GROUP BY s.key ORDER BY s.sort, s.rowid'),
    'POST /sections': ({ b }) => tx(() => {
      const name = text(b.name, 'Section name', { required: true, max: 40 });
      const key = typeof b.key === 'string' ? b.key : null;
      if (get('SELECT 1 FROM sections WHERE name = ? AND key != ?', name, key ?? '')) fail('That section already exists');
      if (key) {
        if (!get('SELECT 1 FROM sections WHERE key = ?', key)) fail('Section not found', 404);
        run('UPDATE sections SET name = ? WHERE key = ?', name, key);
      } else {
        run('INSERT INTO sections (key, name, sort) SELECT ?, ?, COALESCE(MAX(sort),0) + 1 FROM sections', `s${randomBytes(4).toString('hex')}`, name);
      }
      return { ok: true };
    }),
    // Printing and Shop items stay: combos and the Excel import use them.
    'POST /sections/remove': ({ b }) => tx(() => {
      const key = String(b.key);
      if (['print', 'goods'].includes(key)) fail('Printing and Shop items cannot be deleted. You can rename them.');
      if (get('SELECT 1 FROM categories WHERE section = ?', key)) fail('This section still has categories. Move or delete them first.');
      run('DELETE FROM sections WHERE key = ?', key);
      return { ok: true };
    }),
    'POST /categories': ({ b }) => tx(() => {
      const id = rowId(b.id);
      const name = text(b.name, 'Category name', { required: true, max: 60 });
      if (name.toLowerCase() === 'all') fail('"All" is already used for showing every product');
      if (get('SELECT 1 FROM categories WHERE name = ? AND id != ?', name, id ?? 0)) fail('That category already exists');
      const section = b.section == null ? null : get('SELECT key FROM sections WHERE key = ?', String(b.section))?.key || fail('Section is not valid');
      if (id) {
        const old = get('SELECT name FROM categories WHERE id = ?', id) || fail('Category not found', 404);
        run('UPDATE categories SET name = ? WHERE id = ?', name, id);
        if (section) run('UPDATE categories SET section = ? WHERE id = ?', section, id);
        run('UPDATE products SET category = ? WHERE category = ?', name, old.name);
      } else {
        run('INSERT INTO categories (name, sort, section) SELECT ?, COALESCE(MAX(sort),0) + 1, ? FROM categories', name, section ?? 'print');
      }
      return { ok: true };
    }),
    'POST /categories/order': ({ b }) => tx(() => {
      if (!Array.isArray(b.ids)) fail('Order is not valid');
      b.ids.forEach((id, n) => run('UPDATE categories SET sort = ? WHERE id = ?', n + 1, rowId(id)));
      return { ok: true };
    }),
    'DELETE /categories/:id': ({ id }) => {
      const c = get('SELECT name FROM categories WHERE id = ?', id) || fail('Category not found', 404);
      if (get('SELECT 1 FROM products WHERE category = ? AND active = 1', c.name)) {
        fail('This category still has products. Move or remove them first.');
      }
      run('DELETE FROM categories WHERE id = ?', id);
      return { ok: true };
    },
    'POST /products': ({ b, user }) => tx(() => ({ id: saveProduct(b, user) })),
    'POST /products/import': ({ b, user }) => tx(() => {
      if (!Array.isArray(b.rows) || !b.rows.length || b.rows.length > 3000) fail('Add between 1 and 3000 rows');
      let added = 0;
      let skipped = 0;
      b.rows.forEach((r, n) => {
        try {
          // An item that is already here is left alone, so importing the same list twice is safe.
          const known = r.barcode ? get('SELECT 1 FROM barcodes WHERE code = ?', String(r.barcode))
            : get('SELECT 1 FROM products WHERE name = ? COLLATE NOCASE AND active = 1', text(r.name, 'Name', { required: true }));
          if (known) { skipped += 1; return; }
          const category = text(r.category, 'Category', { required: true, max: 60 });
          run("INSERT OR IGNORE INTO categories (name, sort, section) SELECT ?, COALESCE(MAX(sort),0) + 1, 'goods' FROM categories", category);
          saveProduct({ ...r, id: null, category, pricing: 'unit', own_stock: true, barcodes: r.barcode ? [String(r.barcode)] : [] }, user);
          added += 1;
        } catch (e) {
          if (e instanceof HttpError) fail(`Row ${n + 1}: ${e.message}. Nothing was imported.`);
          throw e;
        }
      });
      return { added, skipped };
    }),
    'DELETE /products/:id': ({ id }) => tx(() => {
      run('UPDATE products SET active = 0 WHERE id = ?', id);
      run('UPDATE materials SET active = 0 WHERE product_id = ?', id);
      run('DELETE FROM barcodes WHERE product_id = ?', id);
      return { ok: true };
    }),
    // Goods delivered by a supplier: adds stock, updates prices and can record what was paid.
    'POST /receive': ({ b, user }) => tx(() => {
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 500) fail('Add at least one item');
      const supplier = text(b.supplier, 'Supplier', { max: 150 });
      let total = 0;
      for (const i of b.items) {
        const p = get(`SELECT p.id, p.name, p.cost, m.id AS material FROM products p JOIN materials m ON m.id = p.material_id AND m.product_id = p.id
          WHERE p.id = ? AND p.active = 1`, rowId(i.product_id)) || fail('This item does not keep its own stock');
        const qty = number(i.qty, `${p.name}: quantity`, { positive: true });
        const cost = cents(i.cost, `${p.name}: cost price`);
        run('UPDATE products SET cost = ?, price = ? WHERE id = ?', cost || p.cost, cents(i.price, `${p.name}: selling price`), p.id);
        moveStock(p.material, qty, supplier ? `Received: ${supplier}` : 'Received', null, user.id);
        total += Math.round(cost * qty);
      }
      if (b.method) {
        if (!total) fail('Enter the cost prices to record the payment');
        run('INSERT INTO expenses (description, amount, method, user_id, created_at) VALUES (?,?,?,?,?)',
          supplier ? `Goods: ${supplier}` : 'Goods', cents(total, 'Total'), oneOf(b.method, METHODS, 'Payment method'), user.id, now());
      }
      return { total };
    }),
    'POST /materials': ({ b }) => {
      const v = [text(b.name, 'Name', { required: true, max: 200 }), text(b.unit, 'Unit', { required: true, max: 20 }),
        number(b.low_level ?? 0, 'Low stock level')];
      if (b.id) run('UPDATE materials SET name = ?, unit = ?, low_level = ? WHERE id = ?', ...v, rowId(b.id));
      else run('INSERT INTO materials (name, unit, low_level) VALUES (?,?,?)', ...v);
      return { ok: true };
    },
    'POST /materials/:id/adjust': ({ b, id, user }) => tx(() => {
      if (!get('SELECT 1 FROM materials WHERE id = ?', id)) fail('Material not found', 404);
      const qty = number(b.qty, 'Quantity', { negative: true });
      if (!qty) fail('Quantity cannot be 0');
      moveStock(id, qty, text(b.reason, 'Reason', { required: true }), null, user.id);
      return { ok: true };
    }),
    'GET /materials/:id/moves': ({ id }) => all(`SELECT m.*, u.name AS user_name, i.seq FROM stock_moves m
      JOIN users u ON u.id = m.user_id LEFT JOIN invoices i ON i.id = m.invoice_id
      WHERE m.material_id = ? ORDER BY m.id DESC LIMIT 100`, id),
    'DELETE /materials/:id': ({ id }) => {
      if (get('SELECT 1 FROM products WHERE material_id = ? AND active = 1', id)) fail('A product still uses this material');
      run('UPDATE materials SET active = 0 WHERE id = ?', id);
      return { ok: true };
    },
    'DELETE /expenses/:id': ({ id }) => { run('DELETE FROM expenses WHERE id = ?', id); return { ok: true }; },
    'GET /reports': ({ q }) => {
      const r = range(q);
      const byMethod = (table) => Object.fromEntries(METHODS.map((m) => [m,
        get(`SELECT COALESCE(SUM(amount),0) AS n FROM ${table} WHERE method = ? AND created_at BETWEEN ? AND ?`, m, ...r).n]));
      return {
        sales: get(`SELECT COUNT(*) AS bills, COALESCE(SUM(total),0) AS total, COALESCE(SUM(discount),0) AS discount
          FROM invoices WHERE kind = 'sale' AND voided = 0 AND created_at BETWEEN ? AND ?`, ...r),
        itemDiscount: get(`SELECT COALESCE(SUM(x.discount),0) AS n FROM invoice_items x JOIN invoices i ON i.id = x.invoice_id
          WHERE i.kind = 'sale' AND i.voided = 0 AND i.created_at BETWEEN ? AND ?`, ...r).n,
        received: byMethod('payments'),
        expenses: byMethod('expenses'),
        outstanding: get(`SELECT COALESCE(SUM(i.total - ${PAID}),0) AS n FROM invoices i
          WHERE i.kind = 'sale' AND i.voided = 0`).n,
        // Only items with a cost price can show a profit.
        goods: get(`SELECT COALESCE(SUM(x.amount),0) AS sales, COALESCE(SUM(x.cost_total),0) AS cost FROM invoice_items x
          JOIN invoices i ON i.id = x.invoice_id WHERE x.cost_total != 0 AND i.kind = 'sale' AND i.voided = 0
          AND i.created_at BETWEEN ? AND ?`, ...r),
        days: all(`SELECT substr(created_at,1,10) AS day, COUNT(*) AS bills, SUM(total) AS total FROM invoices
          WHERE kind = 'sale' AND voided = 0 AND created_at BETWEEN ? AND ? GROUP BY day ORDER BY day DESC`, ...r),
        items: all(`SELECT COALESCE(p.name, 'Custom items') AS name, SUM(x.qty) AS qty, SUM(x.amount) AS total, SUM(x.cost_total) AS cost
          FROM invoice_items x JOIN invoices i ON i.id = x.invoice_id LEFT JOIN products p ON p.id = x.product_id
          WHERE i.kind = 'sale' AND i.voided = 0 AND i.created_at BETWEEN ? AND ?
          GROUP BY x.product_id ORDER BY total DESC LIMIT 20`, ...r),
      };
    },
    'GET /users': () => all('SELECT id, name, username, role, active, email, email_login FROM users ORDER BY id'),
    'POST /users': ({ b, user }) => tx(() => {
      const id = rowId(b.id);
      const name = text(b.name, 'Name', { required: true, max: 100 });
      const username = text(b.username, 'Username', { required: true, max: 50 });
      const role = oneOf(b.role, ['admin', 'cashier'], 'Role');
      const active = b.active === false ? 0 : 1;
      if (get('SELECT 1 FROM users WHERE username = ? AND id != ?', username, id ?? 0)) fail('That username is already used');
      // Email codes are online only. A user cannot change their own email: that would let a stolen password change it too.
      const email = hosted ? emailOf(b.email) : '';
      const emailLogin = email && b.email_login ? 1 : 0;
      if (id) {
        if (id === user.id && (role !== 'admin' || !active)) fail('You cannot remove your own admin access');
        run('UPDATE users SET name = ?, username = ?, role = ?, active = ? WHERE id = ?', name, username, role, active, id);
        if (hosted && id !== user.id) {
          const before = get('SELECT email, email_login FROM users WHERE id = ?', id);
          run('UPDATE users SET email = ?, email_login = ? WHERE id = ?', email, emailLogin, id);
          if (before.email !== email) run('DELETE FROM trusted WHERE user_id = ?', id);
        }
        if (b.password) {
          if (id !== user.id) run('DELETE FROM trusted WHERE user_id = ?', id);
          const temporary = b.must_change && id !== user.id;
          run('UPDATE users SET pass_hash = ?, must_change = ?, temp_until = ? WHERE id = ?', hashPassword(b.password), temporary ? 1 : 0,
            temporary ? Date.now() + TEMP_PASSWORD_MS : 0, id);
          if (id !== user.id) run('DELETE FROM sessions WHERE user_id = ?', id);
        }
      } else {
        run('INSERT INTO users (name, username, pass_hash, role, must_change, temp_until, email, email_login) VALUES (?,?,?,?,?,?,?,?)', name, username, hashPassword(b.password), role,
          b.must_change ? 1 : 0, b.must_change ? Date.now() + TEMP_PASSWORD_MS : 0, email, emailLogin);
      }
      return { ok: true };
    }),
    'POST /settings': ({ b }) => tx(() => {
      const v = {
        shop_name: text(b.shop_name, 'Shop name', { required: true, max: 100 }), address: text(b.address, 'Address'),
        phone: text(b.phone, 'Phone', { max: 100 }), footer: text(b.footer, 'Footer'),
        currency: text(b.currency, 'Currency', { required: true, max: 8 }), paper: oneOf(b.paper, ['80mm', 'A4'], 'Paper'),
      };
      for (const [k, val] of Object.entries(v)) run('INSERT OR REPLACE INTO settings VALUES (?,?)', k, val);
      return settings();
    }),
    'POST /license': ({ b }) => {
      const l = readLicense(text(b.key, 'License key', { required: true, max: 2000 }), publicKey);
      if (!l) fail('This license key is not valid. Copy the whole key and try again.');
      if (l.computer !== computerId) fail(`This key is for another computer. This computer's ID is ${computerId}.`);
      run("INSERT OR REPLACE INTO settings VALUES ('license_key', ?)", String(b.key).replace(/\s/g, ''));
      return license();
    },
    'GET /recovery': () => ({ exists: !!get("SELECT 1 FROM settings WHERE key = 'recovery_hash'") }),
    'POST /recovery': () => ({ recoveryCode: newRecoveryCode() }),
    'GET /backup-status': () => backupStatus(),
    'POST /backup-now': () => { backup(true); return backupStatus(); },
    'POST /backup-folder': ({ b }) => {
      const folder = text(b.folder, 'Folder', { max: 250 });
      if (folder && !isAbsolute(folder)) fail('Type the full folder path, for example G:\\My Drive\\POS Backup');
      run("INSERT OR REPLACE INTO settings VALUES ('backup_folder', ?)", folder);
      backup(true);
      return backupStatus();
    },
    'GET /backup': ({ res }) => {
      const file = join(dataDir, `download-${randomBytes(6).toString('hex')}.db`);
      let data;
      try { run('VACUUM INTO ?', file); data = readFileSync(file); } finally { rmSync(file, { force: true }); }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="pos-backup-${today()}.db"`,
      });
      res.end(data);
    },
  };

  async function readBody(req) {
    if (req.method !== 'POST') return {};
    if (!/^application\/json/.test(req.headers['content-type'] || '')) fail('JSON expected', 415);
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > 1e6) fail('Request is too large', 413);
      chunks.push(c);
    }
    let b;
    try { b = JSON.parse(Buffer.concat(chunks).toString()); } catch { fail('Invalid JSON'); }
    return b && typeof b === 'object' ? b : fail('Invalid JSON');
  }

  async function api(req, res, url) {
    const path = url.pathname.slice(4);
    const id = /\/(\d+)(?=\/|$)/.exec(path)?.[1];
    const key = `${req.method} ${id ? path.replace(`/${id}`, '/:id') : path}`;
    const ctx = { req, res, q: url.searchParams, id: id && Number(id) };
    // Online, the seller creates each shop, and a shop must never choose a folder on the server.
    if (hosted && ['POST /setup', 'POST /license', 'POST /backup-folder'].includes(key)) fail('This is not used on the online POS', 403);
    let handler = open[key];
    if (!handler) {
      ctx.user = currentUser(req) || fail('Please log in', 401);
      // With a temporary password nothing else works until the user has chosen their own.
      if (ctx.user.must_change && !['POST /logout', 'POST /password'].includes(key)) fail('Choose your new password first', 403);
      if (admin[key] && ctx.user.role !== 'admin') fail('Only the admin can do this', 403);
      handler = staff[key] || admin[key] || fail('Not found', 404);
    }
    ctx.b = await readBody(req);
    const result = await handler(ctx);
    if (result === undefined) return;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(result));
  }

  const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm' };
  const FILES = new Map([['/', 'index.html'], ['/app.js', 'app.js'], ['/pricing.js', 'pricing.js'], ['/style.css', 'style.css'],
    ['/zxing/reader.js', 'zxing/reader.js'], ['/zxing/reader.wasm', 'zxing/reader.wasm']]);

  const server = createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);
      const file = FILES.get(url.pathname) || fail('Not found', 404);
      const data = await readFile(join(ROOT, 'public', file));
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] + (file.endsWith('.wasm') ? '' : '; charset=utf-8'), 'Cache-Control': 'no-cache' });
      res.end(data);
    } catch (e) {
      if (!(e instanceof HttpError)) {
        console.error(e);
        rememberError(`${req.method} ${String(req.url).split('?')[0].replace(/\d+/g, ':id')}`, e);
      }
      if (res.headersSent) return res.end();
      res.writeHead(e instanceof HttpError ? e.status : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e instanceof HttpError ? e.message : 'Something went wrong on the server' }));
    }
  });
  return { server, db, backup };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 4000);
  // Only this computer can connect unless HOST=0.0.0.0 is set (see README).
  const host = process.env.HOST || '127.0.0.1';
  const { server, backup } = createApp(process.env.POS_DATA || join(ROOT, 'data'), { findCloud: findGoogleDrive });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is in use. The POS may already be running: http://localhost:${port}` : e);
    process.exit(1);
  });
  server.listen(port, host, () => {
    backup();
    setInterval(backup, 2 * 60 * 1000);
    console.log(`\n  Printing Shop POS is running: http://localhost:${port}\n  Keep this window open while you work.\n`);
  });
}
