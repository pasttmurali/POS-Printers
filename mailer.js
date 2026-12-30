// Sends email through an SMTP account (Gmail, Brevo, Mailgun...). No outside packages: this talks SMTP itself.
// The account details come from the server's environment, never from the code:
//   SMTP_HOST, SMTP_PORT (465 or 587), SMTP_USER, SMTP_PASS, SMTP_FROM ("POS <you@example.com>")
//   SMTP_SECURE: tls (port 465, the default), starttls (port 587) or none (only for tests on this computer)
import net from 'node:net';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

const TIMEOUT_MS = 15000;
const oneLine = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const address = (s) => /<([^<>\s]+@[^<>\s]+)>/.exec(s)?.[1] || /^\s*([^<>\s]+@[^<>\s]+)\s*$/.exec(s)?.[1];
const b64 = (s) => Buffer.from(s).toString('base64');
// Subjects with letters other than plain English must be encoded.
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

export function mailerFromEnv(env = process.env) {
  if (!env.SMTP_HOST) return null;
  const port = Number(env.SMTP_PORT || 465);
  return createMailer({
    host: env.SMTP_HOST, port, secure: env.SMTP_SECURE || (port === 465 ? 'tls' : 'starttls'),
    user: env.SMTP_USER || '', pass: env.SMTP_PASS || '', from: env.SMTP_FROM || env.SMTP_USER,
  });
}

export function createMailer({ host, port, secure = 'tls', user = '', pass = '', from }) {
  if (!address(from || '')) throw new Error('SMTP_FROM (or SMTP_USER) must be an email address');
  return {
    host,
    send: ({ to, subject, text }) => deliver({ host, port, secure, user, pass, from: oneLine(from), to: oneLine(to), subject: oneLine(subject), text: String(text) }),
  };
}

function deliver({ host, port, secure, user, pass, from, to, subject, text }) {
  return new Promise((resolve, reject) => {
    if (!address(to) || /[<>,;\s]/.test(address(to).replace(/@/, ''))) return reject(new Error('The recipient address is not valid'));
    let socket;
    let buffer = '';
    const waiting = [];
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      socket?.destroy();
      for (const w of waiting.splice(0)) w.reject(error || new Error('The mail connection closed'));
      if (error) reject(error); else resolve();
    };
    // One reply from the server may span several lines ("250-..." until "250 ...").
    const flush = () => {
      while (waiting.length) {
        const m = /^(?:\d{3}-[^\r\n]*\r\n)*\d{3} [^\r\n]*\r\n/.exec(buffer);
        if (!m) return;
        buffer = buffer.slice(m[0].length);
        const lines = m[0].trim().split('\r\n');
        waiting.shift().resolve({ code: Number(lines.at(-1).slice(0, 3)), text: lines.join(' | ') });
      }
    };
    const wire = (s) => {
      socket = s;
      s.setEncoding('utf8');
      s.setTimeout(TIMEOUT_MS, () => finish(new Error('The mail server did not answer in time')));
      s.on('data', (d) => { buffer += d; flush(); });
      s.on('error', finish);
      s.on('close', () => finish(new Error('The mail server closed the connection')));
    };
    const reply = () => new Promise((res, rej) => { waiting.push({ resolve: res, reject: rej }); flush(); });
    const expect = async (codes, what) => {
      const r = await reply();
      if (!codes.includes(r.code)) throw new Error(`Mail server refused ${what}: ${r.text.slice(0, 120)}`);
      return r;
    };
    const say = (line) => socket.write(`${line}\r\n`);
    const name = 'pos.local';

    (async () => {
      wire(secure === 'tls' ? tls.connect({ host, port, servername: host }) : net.connect({ host, port }));
      await expect([220], 'the connection');
      say(`EHLO ${name}`);
      let hello = await expect([250], 'EHLO');
      if (secure === 'starttls') {
        say('STARTTLS');
        await expect([220], 'STARTTLS');
        socket.removeAllListeners();
        wire(tls.connect({ socket, servername: host }));
        say(`EHLO ${name}`);
        hello = await expect([250], 'EHLO');
      }
      if (user) {
        if (/AUTH[^|]*\bLOGIN\b/i.test(hello.text)) {
          say('AUTH LOGIN');
          await expect([334], 'login');
          say(b64(user));
          await expect([334], 'the user name');
          say(b64(pass));
          await expect([235], 'the password');
        } else {
          say(`AUTH PLAIN ${b64(`\0${user}\0${pass}`)}`);
          await expect([235], 'the password');
        }
      }
      say(`MAIL FROM:<${address(from)}>`);
      await expect([250], 'the sender');
      say(`RCPT TO:<${address(to)}>`);
      await expect([250, 251], 'the recipient');
      say('DATA');
      await expect([354], 'the message');
      const body = b64(text).match(/.{1,76}/g).join('\r\n');
      say([`From: ${from}`, `To: ${to}`, `Subject: ${header(subject)}`, `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${randomBytes(12).toString('hex')}@${name}>`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8',
        'Content-Transfer-Encoding: base64', '', body, '.'].join('\r\n'));
      await expect([250], 'the message');
      say('QUIT');
      finish();
    })().catch(finish);
  });
}
