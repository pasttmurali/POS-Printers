// For the seller only. Makes the license key for one shop computer.
//   node seller/make-license.js "<shop name>" <computer id> <support until, YYYY-MM-DD>
// license-private.pem is what makes keys valid. Keep a copy somewhere safe and never give it to anyone.
import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const privateFile = join(here, 'license-private.pem');
const publicFile = join(here, '..', 'license-public.pem');

if (process.argv[2] === '--init') {
  // New keys would make every license already given to shops invalid.
  if (existsSync(privateFile) || existsSync(publicFile)) {
    console.error('The seller keys already exist. Nothing was changed.');
    process.exit(1);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(publicFile, publicKey.export({ type: 'spki', format: 'pem' }));
  console.log('Seller keys created.');
  process.exit(0);
}

const [shop, id, until] = process.argv.slice(2);
const computer = String(id || '').toUpperCase();
if (!shop || !/^([0-9A-F]{4}-){2}[0-9A-F]{4}$/.test(computer) || !/^\d{4}-\d\d-\d\d$/.test(until || '')
  || Number.isNaN(Date.parse(until))) {
  console.error('Usage: node seller/make-license.js "Shop name" 1A2B-3C4D-5E6F 2027-12-31');
  process.exit(1);
}
const data = Buffer.from(JSON.stringify({ shop, computer, until })).toString('base64url');
const key = `${data}.${sign(null, Buffer.from(data), createPrivateKey(readFileSync(privateFile))).toString('base64url')}`;

const list = join(here, 'licenses.csv');
if (!existsSync(list)) writeFileSync(list, '\uFEFFMade on,Shop,Computer ID,Support until,Key\r\n');
appendFileSync(list, `${new Date().toISOString().slice(0, 10)},"${shop.replaceAll('"', '""')}",${computer},${until},${key}\r\n`);
console.log(key);
