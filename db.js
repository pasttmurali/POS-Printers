import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readdirSync, rmSync, copyFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pass_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('admin','cashier')),
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, unit TEXT NOT NULL, qty REAL NOT NULL DEFAULT 0,
  low_level REAL NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
  pricing TEXT NOT NULL CHECK (pricing IN ('unit','sqft')),
  price INTEGER NOT NULL, min_charge INTEGER NOT NULL DEFAULT 0,
  material_id INTEGER REFERENCES materials(id), material_per_unit REAL NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE IF NOT EXISTS price_tiers (
  product_id INTEGER NOT NULL REFERENCES products(id), min_qty REAL NOT NULL, price INTEGER NOT NULL,
  PRIMARY KEY (product_id, min_qty));
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL DEFAULT '', address TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS invoices (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('sale','quote')), seq INTEGER NOT NULL,
  customer_id INTEGER REFERENCES customers(id),
  subtotal INTEGER NOT NULL, discount INTEGER NOT NULL, total INTEGER NOT NULL,
  status TEXT NOT NULL, due_date TEXT, notes TEXT NOT NULL DEFAULT '',
  converted_to INTEGER REFERENCES invoices(id),
  voided INTEGER NOT NULL DEFAULT 0, void_reason TEXT,
  user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL,
  UNIQUE (kind, seq));
CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(created_at);
CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
CREATE TABLE IF NOT EXISTS invoice_items (
  id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id),
  product_id INTEGER REFERENCES products(id), description TEXT NOT NULL, pricing TEXT NOT NULL,
  width REAL, height REAL, size_unit TEXT, qty REAL NOT NULL,
  unit_price INTEGER NOT NULL, min_charge INTEGER NOT NULL, amount INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_items_invoice ON invoice_items(invoice_id);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY, invoice_id INTEGER NOT NULL REFERENCES invoices(id), amount INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('cash','card','bank')),
  user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_payments_invoice ON payments(invoice_id);
CREATE INDEX IF NOT EXISTS idx_payments_date ON payments(created_at);
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY, material_id INTEGER NOT NULL REFERENCES materials(id), qty REAL NOT NULL,
  reason TEXT NOT NULL, invoice_id INTEGER REFERENCES invoices(id),
  user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY, description TEXT NOT NULL, amount INTEGER NOT NULL,
  method TEXT NOT NULL CHECK (method IN ('cash','card','bank')),
  user_id INTEGER NOT NULL REFERENCES users(id), created_at TEXT NOT NULL);
`;

// Sample data only: the shop edits these in Products and Stock.
function seed(db) {
  const mat = db.prepare('INSERT INTO materials (name, unit, low_level) VALUES (?,?,?)');
  const ids = {};
  for (const [key, name, unit, low] of [
    ['a4', 'A4 paper 80gsm', 'sheets', 500],
    ['a3', 'A3 paper 80gsm', 'sheets', 250],
    ['photo', 'Photo paper 4x6', 'sheets', 50],
    ['flex', 'Flex banner roll', 'sq.ft', 200],
    ['sticker', 'Vinyl sticker roll', 'sq.ft', 100],
    ['mug', 'Blank mugs', 'pcs', 10],
  ]) ids[key] = mat.run(name, unit, low).lastInsertRowid;

  const prod = db.prepare(`INSERT INTO products
    (name, category, pricing, price, min_charge, material_id, material_per_unit) VALUES (?,?,?,?,?,?,?)`);
  const tier = db.prepare('INSERT INTO price_tiers VALUES (?,?,?)');
  for (const [name, cat, pricing, price, min, m, tiers] of [
    ['Photocopy A4 B/W', 'Copy & Print', 'unit', 10, 0, 'a4', [[100, 8], [500, 6]]],
    ['Photocopy A4 B/W (both sides)', 'Copy & Print', 'unit', 18, 0, 'a4', [[100, 14]]],
    ['Printout A4 B/W', 'Copy & Print', 'unit', 20, 0, 'a4', []],
    ['Printout A4 Colour', 'Copy & Print', 'unit', 60, 0, 'a4', [[50, 50]]],
    ['Photocopy A3 B/W', 'Copy & Print', 'unit', 25, 0, 'a3', []],
    ['Printout A3 Colour', 'Copy & Print', 'unit', 150, 0, 'a3', []],
    ['Scanning (page)', 'Copy & Print', 'unit', 30, 0, null, []],
    ['Flex banner', 'Large Format', 'sqft', 120, 500, 'flex', [[100, 100]]],
    ['Vinyl sticker', 'Large Format', 'sqft', 200, 500, 'sticker', []],
    ['Photo print 4x6', 'Photo & Gifts', 'unit', 60, 0, 'photo', []],
    ['Passport photo set', 'Photo & Gifts', 'unit', 400, 0, 'photo', []],
    ['Mug printing', 'Photo & Gifts', 'unit', 1200, 0, 'mug', []],
    ['Visiting cards (100)', 'Cards & Books', 'unit', 1500, 0, null, [[5, 1200]]],
    ['Invitation card', 'Cards & Books', 'unit', 80, 0, null, [[200, 65]]],
    ['Bill book', 'Cards & Books', 'unit', 650, 0, null, []],
    ['Laminating A4', 'Finishing', 'unit', 100, 0, null, []],
    ['Spiral binding', 'Finishing', 'unit', 200, 0, null, []],
    ['Design charge', 'Design', 'unit', 1000, 0, null, []],
  ]) {
    const id = prod.run(name, cat, pricing, price * 100, min * 100, m && ids[m], m ? 1 : 0).lastInsertRowid;
    for (const [q, p] of tiers) tier.run(id, q, p * 100);
  }
  const set = db.prepare('INSERT INTO settings VALUES (?,?)');
  for (const [k, v] of Object.entries({
    shop_name: 'My Printing Shop', address: '', phone: '', footer: 'Thank you! Come again.',
    currency: 'Rs.', paper: '80mm',
  })) set.run(k, v);
}

// Databases made before categories had their own table only have the names on products.
function syncCategories(db) {
  db.exec(`INSERT OR IGNORE INTO categories (name, sort)
    SELECT category, MIN(id) FROM products WHERE active = 1 GROUP BY category ORDER BY MIN(id);
    UPDATE products SET category = (SELECT name FROM categories c WHERE c.name = products.category)
    WHERE EXISTS (SELECT 1 FROM categories c WHERE c.name = products.category);`);
}

// Changes to databases that shops already use. Only ever add a new step; never edit an old one.
function upgrade(db) {
  const { user_version: version } = db.prepare('PRAGMA user_version').get();
  if (version < 1) {
    // Goods for sale: barcodes, cost prices, and stock that belongs to one product.
    db.exec(`
      ALTER TABLE products ADD COLUMN cost INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE materials ADD COLUMN product_id INTEGER REFERENCES products(id);
      ALTER TABLE invoice_items ADD COLUMN cost_total INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE barcodes (code TEXT PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id));
      CREATE INDEX idx_barcodes_product ON barcodes(product_id);
      INSERT OR IGNORE INTO categories (name, sort) SELECT 'Books & Copies', MAX(sort) + 1 FROM categories;
      INSERT OR IGNORE INTO categories (name, sort) SELECT 'Pens & Stationery', MAX(sort) + 1 FROM categories;
      PRAGMA user_version = 1;`);
  }
  if (version < 2) {
    // Optional discount on each item. invoice_items.amount is what is left after it.
    db.exec(`
      ALTER TABLE products ADD COLUMN discount_pct REAL NOT NULL DEFAULT 0;
      ALTER TABLE invoice_items ADD COLUMN discount INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE invoice_items ADD COLUMN discount_pct REAL NOT NULL DEFAULT 0;
      PRAGMA user_version = 2;`);
  }
  if (version < 3) {
    // A returned item is a line with negative quantity and amount that points at the line it came from.
    db.exec(`
      ALTER TABLE invoice_items ADD COLUMN return_of INTEGER REFERENCES invoice_items(id);
      ALTER TABLE invoice_items ADD COLUMN returned_at TEXT;
      PRAGMA user_version = 3;`);
  }
  if (version < 4) {
    // Two parts of the shop: printing work and goods for sale. Combos add the parts of a job (print, cutting) in one tap.
    db.exec(`
      ALTER TABLE categories ADD COLUMN section TEXT NOT NULL DEFAULT 'print' CHECK (section IN ('print','goods'));
      UPDATE categories SET section = 'goods' WHERE name IN ('Books & Copies', 'Pens & Stationery')
        OR (EXISTS (SELECT 1 FROM products p WHERE p.category = categories.name AND p.active = 1)
          AND NOT EXISTS (SELECT 1 FROM products p WHERE p.category = categories.name AND p.active = 1
            AND NOT EXISTS (SELECT 1 FROM materials m WHERE m.product_id = p.id)));
      ALTER TABLE invoice_items ADD COLUMN group_name TEXT NOT NULL DEFAULT '';
      CREATE TABLE combos (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE combo_items (combo_id INTEGER NOT NULL REFERENCES combos(id), product_id INTEGER NOT NULL REFERENCES products(id), qty REAL NOT NULL);
      PRAGMA user_version = 4;`);
  }
  if (version < 5) {
    // A user given a temporary password must choose their own before doing anything else.
    db.exec(`
      ALTER TABLE users ADD COLUMN must_change INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 5;`);
  }
  if (version < 6) {
    // A temporary password stops working after a few days. 0 = never (older users).
    db.exec(`
      ALTER TABLE users ADD COLUMN temp_until INTEGER NOT NULL DEFAULT 0;
      PRAGMA user_version = 6;`);
  }
  if (version < 7) {
    // Online system only: login codes sent by email, one-time codes in progress, and computers that were trusted.
    db.exec(`
      ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';
      ALTER TABLE users ADD COLUMN email_login INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE challenges (id TEXT PRIMARY KEY, user_id INTEGER NOT NULL, code_hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, purpose TEXT NOT NULL);
      CREATE TABLE trusted (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
      PRAGMA user_version = 7;`);
  }
  if (version < 8) {
    // The shop can add its own sections besides Printing and Shop items. The old check on categories.section is dropped by rebuilding the table.
    db.exec(`
      CREATE TABLE sections (key TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort INTEGER NOT NULL DEFAULT 0);
      INSERT INTO sections VALUES ('print', 'Printing', 1), ('goods', 'Shop items', 2);
      CREATE TABLE categories_new (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, sort INTEGER NOT NULL DEFAULT 0, section TEXT NOT NULL DEFAULT 'print');
      INSERT INTO categories_new SELECT id, name, sort, section FROM categories;
      DROP TABLE categories;
      ALTER TABLE categories_new RENAME TO categories;
      PRAGMA user_version = 8;`);
  }
}

export function openDb(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'pos.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  if (!db.prepare('SELECT 1 FROM settings LIMIT 1').get()) transaction(db, () => seed(db));
  transaction(db, () => { syncCategories(db); upgrade(db); });
  return db;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// Writes today's backup into each folder, replacing the earlier one from today. Newest 30 days are kept.
// Returns one { folder, error } per folder, so a missing cloud folder never stops the local backup.
export function writeBackups(db, dir, folders, today) {
  const temp = join(dir, 'backup.tmp');
  rmSync(temp, { force: true });
  db.prepare('VACUUM INTO ?').run(temp);
  try {
    return folders.map((folder) => {
      try {
        mkdirSync(folder, { recursive: true });
        const file = join(folder, `pos-${today}.db`);
        // Copy under another name first: a crash half way must not damage the good backup.
        copyFileSync(temp, `${file}.tmp`);
        renameSync(`${file}.tmp`, file);
        const old = readdirSync(folder).filter((f) => /^pos-\d{4}-\d\d-\d\d\.db$/.test(f)).sort().slice(0, -30);
        for (const f of old) rmSync(join(folder, f));
        return { folder, error: null };
      } catch (e) {
        return { folder, error: e.message };
      }
    });
  } finally {
    rmSync(temp, { force: true });
  }
}

// Google Drive for desktop shows up as its own drive letter (usually G:) or as a folder in the user's home.
export function findGoogleDrive() {
  const roots = [...'GHIJKLMNOPQRSTUVWXYZDEF'].map((l) => `${l}:\\My Drive`);
  roots.push(join(homedir(), 'My Drive'), join(homedir(), 'Google Drive', 'My Drive'), join(homedir(), 'Google Drive'));
  const found = roots.find((r) => existsSync(r));
  return found ? join(found, 'POS Backup') : null;
}
