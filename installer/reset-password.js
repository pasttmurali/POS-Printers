// For the seller only: sets a new password when a shop has lost both its admin password and its recovery code.
// It is not part of the setup file. Usage, on the shop's computer:
//   node reset-password.js "<data folder>" <admin username> <new password>
// Without a username it lists the admin accounts.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, scryptSync } from 'node:crypto';

const [folder, username, password] = process.argv.slice(2);
const file = folder && join(folder, 'pos.db');
if (!file || !existsSync(file)) {
  console.error('Give the data folder, for example: node reset-password.js "%LOCALAPPDATA%\\PrintShopPOS\\data" admin newpassword');
  process.exit(1);
}
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout = 5000');
if (!username) {
  const admins = db.prepare("SELECT username FROM users WHERE role = 'admin'").all();
  console.log('Admin usernames:', admins.map((u) => u.username).join(', '));
} else {
  if (!password || password.length < 6) {
    console.error('The new password must have at least 6 characters.');
    process.exit(1);
  }
  // Same format as hashPassword in server.js.
  const salt = randomBytes(16);
  const hash = `${salt.toString('hex')}:${scryptSync(password, salt, 32).toString('hex')}`;
  const user = db.prepare("UPDATE users SET pass_hash = ?, active = 1 WHERE username = ? AND role = 'admin' RETURNING id").get(hash, username);
  if (!user) {
    console.error('No admin has that username.');
    process.exit(1);
  }
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
  console.log(`Password changed for ${username}. Ask the shop to make a new recovery code in Settings.`);
}
db.close();
