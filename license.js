import { createHash, createPublicKey, verify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
export const TRIAL_DAYS = 14;

// A short id for this computer. It is a hash, so the Windows id itself is never shown or sent.
export function readComputerId() {
  let source;
  try {
    const out = execFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe'),
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], { encoding: 'utf8', windowsHide: true });
    source = /REG_SZ\s+(\S+)/.exec(out)[1];
  } catch {
    source = hostname();
  }
  return createHash('sha256').update(`print-shop-pos:${source}`).digest('hex').slice(0, 12).toUpperCase().match(/.{4}/g).join('-');
}

export const readPublicKey = () => createPublicKey(readFileSync(join(ROOT, 'license-public.pem')));

// A key is "<data>.<signature>". Only the seller's private key can make the signature.
// Returns { shop, computer, until } or null.
export function readLicense(key, publicKey) {
  try {
    const [data, signature] = String(key).replace(/\s/g, '').split('.');
    if (!verify(null, Buffer.from(data), publicKey, Buffer.from(signature, 'base64url'))) return null;
    const { shop, computer, until } = JSON.parse(Buffer.from(data, 'base64url').toString());
    return /^\d{4}-\d\d-\d\d$/.test(until) ? { shop, computer, until } : null;
  } catch {
    return null;
  }
}

const dayNumber = (d) => Date.parse(`${d}T00:00:00Z`) / 86400000;

// active: supported. expired: everything works, a reminder shows. trial: no key yet. ended: no new bills.
export function licenseStatus({ license, computerId, trialStart, today }) {
  if (license && license.computer === computerId) {
    const daysLeft = dayNumber(license.until) - dayNumber(today);
    return { status: daysLeft >= 0 ? 'active' : 'expired', until: license.until, shop: license.shop, daysLeft };
  }
  const daysLeft = TRIAL_DAYS - (dayNumber(today) - dayNumber(trialStart));
  return { status: daysLeft > 0 ? 'trial' : 'ended', daysLeft: Math.max(daysLeft, 0) };
}
