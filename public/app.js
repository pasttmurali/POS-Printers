import { billableQty, tierPrice, lineAmount, lineDiscount, phoneKey, keptLines, returnEffect, code128 } from './pricing.js';

// ---------- helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Template tag that escapes every value, so names typed by users can never become HTML.
class Html { constructor(s) { this.s = s; } toString() { return this.s; } }
const esc = (v) => {
  if (v instanceof Html) return v.s;
  if (Array.isArray(v)) return v.map(esc).join('');
  if (v == null || v === false) return '';
  return String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
};
const h = (parts, ...vals) => new Html(parts.reduce((out, p, i) => out + esc(vals[i - 1]) + p));
const render = (el, content) => { el.innerHTML = esc(content); };

const state = { user: null, settings: {}, products: [], customers: [], view: 'pos' };
const amount = (c) => (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (c) => `${state.settings.currency} ${amount(c)}`;
const plain = (c) => String(c / 100);
const num = (s) => { const t = String(s).replace(/,/g, '').trim(); return t === '' ? 0 : Number(t); };
const toCents = (s) => Math.round(num(s) * 100);
const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const qtyText = (n) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const isAdmin = () => state.user?.role === 'admin';

const STATUS = { pending: 'Pending', designing: 'Designing', printing: 'Printing', ready: 'Ready', delivered: 'Delivered' };
const METHOD = { cash: 'Cash', card: 'Card', bank: 'Bank transfer' };
const options = (map, selected) => Object.entries(map).map(([k, v]) =>
  h`<option value="${k}" ${k === String(selected ?? '') ? 'selected' : ''}>${v}</option>`);

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method, headers: { ...(body && { 'Content-Type': 'application/json' }), ...(/^\/(login|forgot)/.test(path) && body.shop && { 'X-Shop': body.shop }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error('Cannot reach the POS. Check that the start window is still open.');
  }
  const data = await res.json();
  if (res.status === 401 && state.user) { state.user = null; dialog.close(); start(); }
  if (!res.ok) throw new Error(data.error);
  return data;
}

let toastTimer;
function toast(message, bad = false) {
  const t = $('#toast');
  // A popover sits above an open dialog.
  t.popover = 'manual';
  if (t.matches(':popover-open')) t.hidePopover();
  t.showPopover();
  t.textContent = message;
  t.className = `show${bad ? ' bad' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ''; t.hidePopover(); }, bad ? 5000 : 2500);
}
// Runs an action, blocks double clicks and shows any error.
async function act(button, fn) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  try { await fn(); } catch (e) { toast(e.message, true); } finally { if (button) button.disabled = false; }
}

const dialog = $('#dialog');
function openDialog(title, content) {
  render(dialog, h`<div class="dlg"><div class="dlg-head"><h2>${title}</h2>
    <button class="x" data-close aria-label="Close">×</button></div>${content}</div>`);
  $('[data-close]', dialog).onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  // Keep the camera picture above the dialog that just opened.
  if (camera && $('#camera').matches(':popover-open')) { $('#camera').hidePopover(); $('#camera').showPopover(); }
}
function openForm(title, fields, onSave, saveLabel = 'Save') {
  openDialog(title, h`<form class="dlg" style="padding:0">${fields}
    <p class="error"></p><div class="actions"><button class="btn primary">${saveLabel}</button></div></form>`);
  const form = $('form', dialog);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = $('.actions .btn.primary', form);
    button.disabled = true;
    try {
      if (await onSave(Object.fromEntries(new FormData(form)), form) !== 'keep') dialog.close();
    } catch (err) { $('.error', form).textContent = err.message; } finally { button.disabled = false; }
  };
}

// ---------- barcode scanner ----------
// A USB or Bluetooth scanner types the code very fast and then presses Enter. Watching the typing speed lets a scan
// work wherever the cursor is, without the digits landing in a quantity or price field.
let onScan = null; // set by the screen that is open: (code, textTypedBeforeTheScan) => void
const burst = { text: '', last: 0, el: null, before: '' };
document.addEventListener('keydown', (e) => {
  if (!state.user || e.ctrlKey || e.altKey || e.metaKey) return;
  if (e.key.length === 1) {
    if (!burst.text || e.timeStamp - burst.last > 50) Object.assign(burst, { text: '', el: document.activeElement, before: document.activeElement?.value });
    burst.text += e.key;
    burst.last = e.timeStamp;
    return;
  }
  if (e.key !== 'Enter' && e.key !== 'Tab') return;
  const { text, el, before } = burst;
  const scanned = text.length >= 6 && e.timeStamp - burst.last < 100;
  burst.text = '';
  if (!scanned) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  const typed = el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && el.type !== 'checkbox';
  if (typed) { el.value = before; el.dispatchEvent(new Event('input', { bubbles: true })); }
  takeScan(text, typed ? before : '');
}, true);
// Every barcode comes through here, from a scanner or from the camera. Returns false if this screen has no use for it.
function takeScan(text, before) {
  if (dialog.open) {
    const target = $('[data-scan]', dialog);
    if (!target) return false;
    const codes = target.value.split(/\s+/).filter(Boolean);
    if (!codes.includes(text)) target.value = [...codes, text].join('\n');
    return true;
  }
  if (!onScan) return false;
  onScan(text, before);
  return true;
}
// Some scanners add or drop the leading 0 of a 12-digit code.
const findByCode = (products, code) => {
  const key = code.replace(/^0+(?=\d{11,12}$)/, '');
  return products.find((p) => (p.barcodes || []).some((c) => c === code || c.replace(/^0+(?=\d{11,12}$)/, '') === key));
};
let audio;
const errorSound = () => beep(220, 0.35);
function beep(pitch, seconds) {
  try {
    audio ??= new AudioContext();
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    volume.gain.value = 0.15;
    tone.frequency.value = pitch;
    tone.connect(volume).connect(audio.destination);
    tone.start();
    tone.stop(audio.currentTime + seconds);
  } catch { /* Sound is only an extra; the message on screen is enough. */ }
}

// ---------- camera as a scanner ----------
// For trying the POS, or when the scanner is broken. The small camera window stays open while bills are made,
// and a real scanner works at the same time.
let camera = null; // { stream, stop }
let reader; // loaded the first time it is needed
const loadReader = () => (reader ??= new Promise((resolve, reject) => {
  const script = document.createElement('script');
  script.src = '/zxing/reader.js';
  script.onload = () => {
    window.ZXingWASM.prepareZXingModule({ overrides: { locateFile: () => '/zxing/reader.wasm' } });
    resolve(window.ZXingWASM);
  };
  script.onerror = () => { reader = null; script.remove(); reject(new Error('The camera reader could not be loaded')); };
  document.head.append(script);
}));
function closeCamera() {
  camera?.stop();
  camera = null;
  const box = $('#camera');
  if (box.matches(':popover-open')) box.hidePopover();
  render(box, '');
  $('#cam')?.setAttribute('aria-pressed', 'false');
}
// Laptop cameras are soft up close, so thin bars run together. Enlarging and sharpening the middle of the picture
// separates them again.
function sharpened(video, canvas, draw) {
  const w = video.videoWidth * 0.8;
  const h = video.videoHeight * 0.5;
  const scale = Math.min(3, Math.max(1, 1920 / w));
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  const grab = (filter) => {
    draw.filter = filter;
    draw.drawImage(video, video.videoWidth * 0.1, video.videoHeight * 0.25, w, h, 0, 0, canvas.width, canvas.height);
    return draw.getImageData(0, 0, canvas.width, canvas.height);
  };
  const soft = grab(`grayscale(1) blur(${1.3 * scale}px)`).data;
  const image = grab('grayscale(1)');
  const { data } = image; // clamps to 0-255 by itself
  for (let i = 0; i < data.length; i += 4) {
    const v = data[i] + 2.5 * (data[i] - soft[i]);
    data[i] = v;
    data[i + 1] = v;
    data[i + 2] = v;
  }
  return image;
}
async function openCamera(deviceId = localStorage.getItem('camera')) {
  closeCamera();
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('The camera works only on the computer that runs the POS');
  const zxing = await loadReader();
  let stream;
  const ask = (id) => navigator.mediaDevices.getUserMedia({ video: {
    ...(id ? { deviceId: { exact: id } } : { facingMode: 'environment' }), width: { ideal: 1920 }, height: { ideal: 1080 } } });
  try {
    // The camera chosen last time may have been unplugged.
    stream = await ask(deviceId).catch((e) => { if (deviceId && e.name === 'OverconstrainedError') return ask(); throw e; });
  } catch (e) {
    throw new Error({ NotAllowedError: 'The camera is blocked. Click the camera sign beside the address, choose Allow, and try again.',
      NotFoundError: 'No camera was found on this computer.',
      NotReadableError: 'Another program is using the camera. Close it and try again.' }[e.name] || `The camera did not start: ${e.message}`);
  }
  let running = true;
  camera = { stop: () => { running = false; stream.getTracks().forEach((t) => t.stop()); } };
  const using = stream.getVideoTracks()[0].getSettings().deviceId;
  const found = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  const box = $('#camera');
  render(box, h`<div class="cam-head"><b>Camera scan</b><button class="x" aria-label="Close camera">×</button></div>
    <div class="cam-view"><video muted playsinline></video></div><p id="cam-text" role="status">Hold the barcode flat. Move it closer until it fills the red box.</p>
    <p class="muted" id="cam-size"></p>
    ${found.length > 1 && h`<select aria-label="Camera">${options(Object.fromEntries(found.map((d, n) => [d.deviceId, d.label || `Camera ${n + 1}`])), using)}</select>`}`);
  $('.x', box).onclick = closeCamera;
  if ($('select', box)) $('select', box).onchange = (e) => { localStorage.setItem('camera', e.target.value); act(null, () => openCamera(e.target.value)); };
  stream.getVideoTracks()[0].onended = () => { if (running) { closeCamera(); toast('The camera was disconnected', true); } };
  box.showPopover();
  $('#cam')?.setAttribute('aria-pressed', 'true');
  const video = $('video', box);
  video.srcObject = stream;
  await video.play();
  $('#cam-size').textContent = `Camera picture: ${video.videoWidth} × ${video.videoHeight}`;

  const canvas = document.createElement('canvas');
  const draw = canvas.getContext('2d', { willReadFrequently: true });
  let last = ''; // read once, waiting for a second look
  let lastTime = 0;
  let turn = 0;
  let quiet = Date.now(); // when something was last read
  let taken = ''; // already sent; counts again only after it has left the picture
  let seen = 0;
  const look = async () => {
    if (!running) return;
    if (video.videoWidth) {
      let picture;
      turn += 1;
      if (turn % 2) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        draw.drawImage(video, 0, 0);
        picture = draw.getImageData(0, 0, canvas.width, canvas.height);
      } else picture = sharpened(video, canvas, draw);
      const [hit] = await zxing.readBarcodes(picture, {
        formats: ['EAN13', 'EAN8', 'UPCA', 'UPCE', 'Code128', 'Code39'], tryHarder: true, maxNumberOfSymbols: 1 });
      if (!running) return;
      const code = hit?.isValid && hit.text.length >= 6 ? hit.text : '';
      if (code && code === taken) seen = Date.now();
      else if (taken && Date.now() - seen > 1000) taken = '';
      // The same code must be read twice within 2 seconds, so a blurred picture cannot give a wrong number.
      if (code && code === last && Date.now() - lastTime < 2000 && code !== taken) {
        taken = code;
        seen = Date.now();
        const used = takeScan(code, '');
        if (used) beep(1200, 0.1);
        $('#cam-text').textContent = used ? `Read: ${code}. Take it away before the next one.` : `Read ${code}, but this screen does not use barcodes`;
      }
      if (code) { last = code; lastTime = Date.now(); quiet = lastTime; }
      if (Date.now() - quiet > 6000) {
        quiet = Date.now();
        $('#cam-text').textContent = 'Not read yet. Fill the red box, keep still and use good light. Or type the number under the bars and press Enter.';
      }
    }
    setTimeout(look, 120);
  };
  look().catch((e) => { if (running) { closeCamera(); toast(`Camera scan stopped: ${e.message}`, true); } });
}

// A new item for sale, asked for when an unknown barcode is scanned. Calls back with its id.
async function quickItem(code, onSaved, askStock = true) {
  const categories = await api('GET', '/categories');
  const last = sessionStorage.getItem('lastCategory') || 'Pens & Stationery';
  openForm('New item', h`<label>Barcode<textarea name="barcodes" data-scan rows="1">${code}</textarea></label>
    <label>Name<input name="name" required maxlength="200"></label>
    <label>Category<select name="category" required>${options(Object.fromEntries(categories.map((c) => [c.name, c.name])), last)}</select></label>
    <div class="three"><label>Selling price<input name="price" inputmode="decimal" required></label>
      <label>Cost price<input name="cost" inputmode="decimal"></label>
      ${askStock && h`<label>In stock now<input name="stock" inputmode="decimal"></label>`}</div>`, async (v) => {
    const { id } = await api('POST', '/products', {
      name: v.name, category: v.category, pricing: 'unit', price: toCents(v.price), cost: toCents(v.cost), own_stock: true,
      stock: num(v.stock || 0), barcodes: v.barcodes.split(/\s+/).filter(Boolean),
    });
    sessionStorage.setItem('lastCategory', v.category);
    dialog.close();
    await onSaved(id);
    return 'keep';
  }, 'Save item');
  $('[name=name]', dialog).focus();
}

// ---------- start, login ----------
async function start() {
  const s = await api('GET', '/state');
  Object.assign(state, { itemDiscount: s.itemDiscount, returns: s.returns, camera: s.camera, sections: s.sections, hosted: s.hosted, mail: s.mail, user: s.user, settings: s.settings, version: s.version, license: s.license || { status: 'active', until: '-', daysLeft: 999 }, support: s.support });
  state.chooseShop = s.chooseShop;
  if (s.sectionList?.length) {
    for (const k of Object.keys(SECTIONS)) delete SECTIONS[k];
    for (const x of s.sectionList) SECTIONS[x.key] = x.name;
    if (!SECTIONS[section]) section = 'print';
  }
  document.title = `${s.settings.shop_name} POS`;
  if (s.user?.must_change) return choosePassword();
  if (s.user) { if (state.view !== 'pos' && !isAdmin()) state.view = 'pos'; return shell(); }
  const setup = s.needsSetup;
  const dateText = new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  render($('#app'), h`<div class="login"><section class="sheet"><div class="ink-strip"></div>
      <div class="sheet-body"><p class="sheet-date">${dateText}</p>
        <h1 class="sheet-name"></h1>
        <p class="sheet-line">Billing, stock and orders for your shop</p></div>
      <p class="sheet-contact">${!setup && [s.settings.address, s.settings.phone].filter(Boolean).join('  |  ')}</p></section>
    <section class="entry"><form>
    <h2>${setup ? 'Set up your shop' : 'Log in'}</h2>
    ${setup && h`<p class="muted" style="margin:0">This creates the admin login. Keep the password safe.</p>
      <label>Shop name<input name="shop_name" required maxlength="100"></label>
      <label>Your name<input name="name" required></label>`}
    <label>${s.chooseShop ? 'Username and shop, like admin@kadai1' : 'Username'}<input name="username" required autocomplete="username" autocapitalize="none" spellcheck="false"
      value="${s.chooseShop && localStorage.getItem('shopCode') && `@${localStorage.getItem('shopCode')}`}"></label>
    <label>Password ${setup && '(at least 6 characters)'}<input name="password" type="password" required
      minlength="${setup ? 6 : 1}" autocomplete="${setup ? 'new-password' : 'current-password'}"></label>
    <label class="check"><input type="checkbox" id="show-pass"> Show password</label>
    <p class="error" role="alert"></p><button class="btn primary big">${setup ? 'Create shop' : 'Log in'}</button>
    ${!setup && (!s.hosted || s.mail) && h`<button type="button" class="link" id="forgot">Forgot the admin password?</button>`}</form></section></div>`);
  $('.sheet-name').textContent = setup ? 'Your shop' : s.settings.shop_name;
  if (setup) $('[name=shop_name]').oninput = (e) => { $('.sheet-name').textContent = e.target.value.trim() || 'Your shop'; };
  if (!setup && (!s.hosted || s.mail)) $('#forgot').onclick = () => (s.hosted ? forgotOnline(s) : forgotPassword());
  $('#show-pass').onchange = (e) => { $('[name=password]').type = e.target.checked ? 'text' : 'password'; };
  const first = $('.login input');
  first.focus();
  if (first.value.startsWith('@')) first.setSelectionRange(0, 0);
  if (s.notice) $('.login .error').textContent = s.notice;
  $('.login form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const form = Object.fromEntries(new FormData(e.target));
      if (s.chooseShop) {
        // The text after the last @ is the shop; the part before it is the username inside that shop.
        const at = form.username.lastIndexOf('@');
        if (at < 1 || at === form.username.length - 1) throw new Error('Type your username and shop like this: admin@kadai1');
        Object.assign(form, { shop: form.username.slice(at + 1).trim().toLowerCase(), username: form.username.slice(0, at).trim() });
      }
      const done = await api('POST', setup ? '/setup' : '/login', form);
      if (form.shop) localStorage.setItem('shopCode', form.shop.trim().toLowerCase());
      if (done.needCode) return askCode(form, done);
      state.view = 'pos';
      cart = newCart();
      await start();
      if (done.recoveryCode) showRecoveryCode(done.recoveryCode);
    } catch (err) { $('.login .error').textContent = err.message; }
  };
}

// A page with the same look as the login, for the steps that come after the password.
function stepPage(title, intro, fields, button) {
  render($('#app'), h`<div class="login"><section class="sheet"><div class="ink-strip"></div>
      <div class="sheet-body"><p class="sheet-date">${state.settings.shop_name}</p><h1 class="sheet-name">${title}</h1>
        <p class="sheet-line">${intro}</p></div><p class="sheet-contact"></p></section>
    <section class="entry"><form><h2>${title}</h2>${fields}
      <p class="error" role="alert"></p><button class="btn primary big">${button}</button>
      <button type="button" class="link" id="back">Back to log in</button></form></section></div>`);
  $('.login input').focus();
  $('#back').onclick = () => start();
}
const codeField = h`<label>6-digit code<input name="code" required inputmode="numeric" maxlength="6" pattern="[0-9]{6}" autocomplete="one-time-code" placeholder="123456"></label>`;
// The password was right. The code that was emailed finishes the login.
function askCode(login, r) {
  stepPage('Check your email', `We sent a 6-digit code to ${r.hint}. It works for 10 minutes.`,
    h`${codeField}<label class="check"><input type="checkbox" name="trust" checked> Trust this computer for 30 days (do not ask for a code again here)</label>
      <button type="button" class="link" id="resend">Send a new code</button>`, 'Log in');
  $('#resend').onclick = async () => {
    try { r = await api('POST', '/login', login); $('.login .error').textContent = 'A new code was sent.'; } catch (err) { $('.login .error').textContent = err.message; }
  };
  $('.login form').onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    try {
      await api('POST', '/login/code', { shop: login.shop, challenge: r.challenge, code: v.code, trust: !!v.trust });
      state.view = 'pos';
      cart = newCart();
      await start();
    } catch (err) { $('.login .error').textContent = err.message; }
  };
}
// Online: the code goes to the email saved for that user.
function forgotOnline(s) {
  const typed = $('.login [name=username]').value.trim();
  stepPage('Forgot password', 'Type your username. If an email address is saved for it, a code is sent there.',
    h`<label>${s.chooseShop ? 'Username and shop, like admin@kadai1' : 'Username'}<input name="username" required value="${typed}" autocapitalize="none" spellcheck="false"></label>`, 'Send code');
  $('.login form').onsubmit = async (e) => {
    e.preventDefault();
    try {
      const form = { username: e.target.username.value.trim() };
      if (s.chooseShop) {
        const at = form.username.lastIndexOf('@');
        if (at < 1 || at === form.username.length - 1) throw new Error('Type your username and shop like this: admin@kadai1');
        Object.assign(form, { shop: form.username.slice(at + 1).trim().toLowerCase(), username: form.username.slice(0, at).trim() });
      }
      resetStep(form, await api('POST', '/forgot', form));
    } catch (err) { $('.login .error').textContent = err.message; }
  };
}
function resetStep(form, r) {
  stepPage('Set a new password', 'If an email address is saved for this user, a code was sent to it. Type the code and choose a new password.',
    h`${codeField}<label>New password (at least 8 characters, not easy to guess)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      <label>New password again<input name="again" type="password" required minlength="8" autocomplete="new-password"></label>
      <p class="muted" style="margin:0">No email saved for you? Ask the shop admin or your POS seller for a new password.</p>`, 'Save new password');
  $('.login form').onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    try {
      if (v.password !== v.again) throw new Error('The two new passwords are not the same');
      await api('POST', '/forgot/verify', { shop: form.shop, challenge: r.challenge, code: v.code, password: v.password });
      await start();
      $('.login .error').textContent = 'Password changed. Log in with the new password.';
    } catch (err) { $('.login .error').textContent = err.message; }
  };
}

function licenseNotice() {
  const l = state.license;
  const message = l.status === 'trial' ? `Trial: ${l.daysLeft} day${l.daysLeft === 1 ? '' : 's'} left`
    : l.status === 'ended' ? 'Trial ended. A license key is needed for new bills.'
      : l.status === 'expired' ? `Support ended on ${l.until}. Please renew.`
        : l.daysLeft <= 14 ? `Support ends on ${l.until}. Please renew.` : '';
  return message && h`<p class="notice">${message}</p>`;
}
// The user sees, and can change, everything before it is sent.
async function showHelp() {
  const i = await api('GET', '/help');
  const l = i.license;
  const details = ['', '---', `Shop: ${state.settings.shop_name}`, `Version: ${i.version}`, `Computer ID: ${i.computerId}`,
    `License: ${l.status}${l.until ? ` (${l.until})` : ''}`, `Windows: ${i.windows}`, `Backup: ${i.backup}`,
    `Errors: ${i.errors.length ? `\n${i.errors.join('\n')}` : 'none'}`].join('\n');
  openDialog('Help', h`<label>What is the problem?<textarea id="h-problem" rows="3"></textarea></label>
    <label>These details are sent with your message. They do not include customers or bills.<textarea id="h-details" rows="9">${details.trim()}</textarea></label>
    <div class="actions">${state.support && h`<button class="btn primary" id="h-send">Send on WhatsApp</button>`}<button class="btn" id="h-copy">Copy message</button></div>
    ${state.support && h`<p class="muted" style="margin:0">Support: +${state.support}. Add a photo of the screen in WhatsApp if you can.</p>`}`);
  const message = () => `${$('#h-problem').value.trim()}\n\n${$('#h-details').value}`.trim();
  if (state.support) $('#h-send').onclick = () => window.open(`https://wa.me/${state.support}?text=${encodeURIComponent(message())}`, '_blank', 'noopener');
  $('#h-copy').onclick = (e) => act(e.target, async () => { await navigator.clipboard.writeText(message()); toast('Copied'); });
  $('#h-problem').focus();
}

// Shown instead of the POS while a user still has a temporary password.
function choosePassword() {
  render($('#app'), h`<div class="login"><section class="sheet"><div class="ink-strip"></div>
      <div class="sheet-body"><p class="sheet-date">${state.user.name}</p><h1 class="sheet-name">Welcome</h1>
        <p class="sheet-line">Before you start, choose your own password. The temporary one will stop working.</p></div><p class="sheet-contact"></p></section>
    <section class="entry"><form><h2>Choose your password</h2>
      <label>Temporary password (the one you were given)<input name="current" type="password" required autocomplete="current-password"></label>
      <label>New password (at least 8 characters, not easy to guess)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
      <label>New password again<input name="again" type="password" required minlength="8" autocomplete="new-password"></label>
      <p class="error" role="alert"></p><button class="btn primary big">Save and continue</button>
      <button type="button" class="link" id="out">Log out</button></form></section></div>`);
  $('.login input').focus();
  $('#out').onclick = async () => { await api('POST', '/logout', {}); state.user = null; await start(); };
  $('.login form').onsubmit = async (e) => {
    e.preventDefault();
    const v = Object.fromEntries(new FormData(e.target));
    try {
      if (v.password !== v.again) throw new Error('The two new passwords are not the same');
      await api('POST', '/password', { current: v.current, password: v.password });
      await start();
      toast('Password saved');
    } catch (err) { $('.login .error').textContent = err.message; }
  };
}
// Any user can change their own password.
function changeOwnPassword() {
  openForm('Change my password', h`<label>Current password<input name="current" type="password" required autocomplete="current-password"></label>
    <label>New password (at least 8 characters)<input name="password" type="password" required minlength="8" autocomplete="new-password"></label>
    <label>New password again<input name="again" type="password" required minlength="8" autocomplete="new-password"></label>`, async (v) => {
    if (v.password !== v.again) throw new Error('The two new passwords are not the same');
    await api('POST', '/password', { current: v.current, password: v.password });
    toast('Password changed');
  });
}

function showRecoveryCode(code) {
  openDialog('Write down this recovery code', h`<p class="recovery">${code}</p>
    <p style="margin:0">If you forget the admin password, this code is the only way to set a new one yourself. Write it on paper and keep it
      where cashiers cannot see it. It will not be shown again. Any older code has stopped working.</p>
    <div class="actions"><button class="btn primary" id="code-ok">I have written it down</button></div>`);
  $('#code-ok').onclick = () => dialog.close();
}
function forgotPassword() {
  openForm('Set a new admin password', h`<label>Admin username<input name="username" required autocomplete="username"></label>
    <label>Recovery code<input name="code" required autocomplete="off" placeholder="XXXX-XXXX-XXXX-XXXX"></label>
    <label>New password (at least 6 characters)<input name="password" type="password" required minlength="6" autocomplete="new-password"></label>
    <p class="muted" style="margin:0">No recovery code? Contact the person who installed this POS${state.support && ` (WhatsApp +${state.support})`}. A cashier's password can be changed by the admin in Settings.</p>`,
  async (v) => {
    const r = await api('POST', '/recover', v);
    showRecoveryCode(r.recoveryCode);
    toast('Password changed. Log in with the new password.');
    return 'keep';
  }, 'Set new password');
}

const VIEWS = {
  pos: ['New bill', viewPos], jobs: ['Jobs', viewJobs], bills: ['Bills', viewBills],
  customers: ['Customers', viewCustomers], expenses: ['Expenses', viewExpenses], stock: ['Stock', viewStock],
  receive: ['Receive goods', viewReceive, true],
  products: ['Products', viewProducts, true], reports: ['Reports', viewReports, true], settings: ['Settings', viewSettings, true],
};
function shell() {
  render($('#app'), h`<div class="shell"><aside class="side"><div class="ink-strip"></div>
    <div class="shop">${state.settings.shop_name}</div>
    <nav>${Object.entries(VIEWS).filter(([, v]) => !v[2] || isAdmin())
    .map(([k, v]) => h`<button data-view="${k}">${v[0]}</button>`)}</nav>
    <div class="who">${licenseNotice()}${state.camera && h`<button class="btn small" id="cam" aria-pressed="${!!camera}">Camera scan</button> `}<button class="btn small" id="help">Help</button><br>${state.user.name}<br><button class="btn small" id="mypw">Change password</button> <button class="btn small" id="logout">Log out</button></div></aside><main></main></div>`);
  $$('[data-view]').forEach((b) => { b.onclick = () => go(b.dataset.view); });
  $('#help').onclick = (e) => act(e.target, showHelp);
  $('#mypw').onclick = changeOwnPassword;
  if (state.camera) $('#cam').onclick = (e) => act(e.target, async () => { if (camera) closeCamera(); else await openCamera(); });
  $('#logout').onclick = (e) => act(e.target, async () => { await api('POST', '/logout', {}); closeCamera(); state.user = null; await start(); });
  go(state.view);
}
function go(view) {
  state.view = view;
  onScan = null;
  $$('[data-view]').forEach((b) => {
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  const main = document.createElement('main');
  $('main').replaceWith(main);
  act(null, () => VIEWS[view][1](main));
}
const refresh = () => go(state.view);

// ---------- new bill ----------
const newCart = () => ({
  items: [], discount: 0, name: '', phone: '', job: false, due: '', notes: '', method: 'cash', received: null, fromQuote: null,
});
let cart = newCart();
let category = 'All';
// The sections of the shop (Printing, Shop items and any the owner adds). Filled when the app starts.
const SECTIONS = { print: 'Printing', goods: 'Shop items' };
let section = localStorage.getItem('section') || 'print';

function autoPrice(item) {
  if (item.product && !item.manual) item.unit_price = tierPrice(item.product, billableQty(item));
}
// Adds without moving the cursor to the quantity, so the next item can be scanned straight away.
function addScanned(product, count) {
  if (product.pricing === 'sqft') return addProduct(product);
  let item = cart.items.find((i) => i.product?.id === product.id && i.description === product.name && !i.group);
  if (item) item.qty += count;
  else {
    item = { product, description: product.name, pricing: 'unit', qty: count, unit_price: product.price, min_charge: product.min_charge, discount_pct: product.discount_pct || 0 };
    cart.items.push(item);
  }
  autoPrice(item);
  drawLines();
  const row = $(`.line[data-i="${cart.items.indexOf(item)}"]`);
  row.classList.add('fresh');
  row.scrollIntoView({ block: 'nearest' });
  $('#find').focus();
}
async function billScan(code, before) {
  const find = $('#find');
  const times = /^\s*(\d{1,5})\s*\*\s*$/.exec(before || '');
  const count = times ? Math.max(Number(times[1]), 1) : 1;
  find.value = '';
  find.dispatchEvent(new Event('input'));
  let product = findByCode(state.products, code);
  if (!product) {
    // It may have been added on another screen since this one opened.
    state.products = await api('GET', '/products');
    product = findByCode(state.products, code);
  }
  if (product) return addScanned(product, count);
  errorSound();
  if (!isAdmin()) return toast(`Barcode ${code} is not in the system. Ask the admin to add it.`, true);
  await quickItem(code, async (id) => {
    state.products = await api('GET', '/products');
    find.dispatchEvent(new Event('input'));
    addScanned(state.products.find((p) => p.id === id), count);
  });
}
function addProduct(product) {
  const same = product.pricing === 'unit' && cart.items.find((i) => i.product?.id === product.id && i.description === product.name && !i.group);
  if (same) same.qty += 1;
  else {
    cart.items.push({
      product, description: product.name, pricing: product.pricing, qty: 1, width: 1, height: 1, size_unit: 'ft',
      unit_price: product.price, min_charge: product.min_charge, discount_pct: product.discount_pct || 0,
    });
  }
  const index = same ? cart.items.indexOf(same) : cart.items.length - 1;
  autoPrice(cart.items[index]);
  drawLines();
  const field = $(`.line[data-i="${index}"] [data-f="${product.pricing === 'sqft' ? 'width' : 'qty'}"]`);
  field.focus();
  field.select();
}
// Adds every part of a job (printing, cutting...) as its own line, under the name of the job.
function addCombo(combo) {
  const first = cart.items.length;
  for (const part of combo.items) {
    const product = state.products.find((p) => p.id === part.product_id);
    if (!product) continue;
    const item = {
      product, description: product.name, pricing: product.pricing, qty: part.qty, width: 1, height: 1, size_unit: 'ft', group: combo.name,
      unit_price: product.price, min_charge: product.min_charge, discount_pct: product.discount_pct || 0,
    };
    cart.items.push(item);
    autoPrice(item);
  }
  drawLines();
  const rows = $$('.line', $('.lines'));
  rows.slice(first).forEach((r) => r.classList.add('fresh'));
  const field = rows[first]?.querySelector('[data-f=qty], [data-f=width]');
  field?.focus();
  field?.select();
}
const subtotal = () => cart.items.reduce((s, i) => s + lineAmount(i), 0);
const total = () => subtotal() - cart.discount;
// Until someone types an amount: a counter sale is paid in full, a job has no advance yet.
const received = () => cart.received ?? (cart.job ? 0 : total());

async function viewPos(main) {
  const [products, customers, categories, combos] = await Promise.all([api('GET', '/products'), api('GET', '/customers'), api('GET', '/categories'),
    state.sections ? api('GET', '/combos') : []]);
  Object.assign(state, { products, customers });
  main.className = 'pos';
  render(main, h`<section class="catalog"><input id="find" type="search" placeholder="Scan a barcode, or search (F2)" aria-label="Search product">
      <div class="sections"></div><div class="cats"></div><div class="grid"></div></section>
    <section class="bill"><div class="bill-head"><h1>${cart.fromQuote ? 'Bill from quotation' : 'New bill'}</h1>
      <button class="btn small" id="clear">Clear</button></div>
      <div class="lines"></div>
      <div class="checkout">
        <div class="two"><label>Customer name<input id="c-name" list="c-list" value="${cart.name}" autocomplete="off"></label>
          <label>Phone<input id="c-phone" value="${cart.phone}" inputmode="tel" autocomplete="off"></label></div>
        <div class="sum" id="c-history"></div>
        <datalist id="c-list">${customers.map((c) => h`<option value="${c.phone ? `${c.name} | ${c.phone}` : c.name}"></option>`)}</datalist>
        <label class="check"><input type="checkbox" id="job" ${cart.job ? 'checked' : ''}> Job order (customer collects later)</label>
        <div class="two" id="job-fields"><label>Due date<input type="date" id="due" min="${isoDate()}" value="${cart.due}"></label>
          <label>Job notes<input id="notes" value="${cart.notes}"></label></div>
        <div class="sum"><span>Subtotal</span><span id="subtotal"></span></div>
        <div class="three"><label>Bill discount<input id="discount" inputmode="decimal" value="${cart.discount ? plain(cart.discount) : ''}" placeholder="0"></label>
          <label>Paid by<select id="method">${options(METHOD, cart.method)}</select></label>
          <label><span id="received-label"></span><input id="received" inputmode="decimal"></label></div>
        <div id="notes-row" role="group" aria-label="Cash received"></div>
        <div class="total-box"><div class="sum total"><span>Total</span><span id="total"></span></div>
        <div class="sum" id="change"></div></div>
        <div class="finish"><button class="btn" id="quote">Quotation</button><button class="btn" id="save-only">Save (F8)</button>
          <button class="btn primary big" id="save">Save &amp; print (F9)</button></div>
      </div></section>`);

  const find = $('#find');
  const SHOWN = 60;
  const sectionOf = Object.fromEntries(categories.map((c) => [c.name, c.section]));
  const inSection = (p) => !state.sections || sectionOf[p.category] === section;
  const matches = () => {
    const words = find.value.replace(/^\s*\d+\s*\*/, '').toLowerCase().split(/\s+/).filter(Boolean);
    // Searching looks through everything; the section and category only narrow the list when nothing is typed.
    return state.products.filter((p) => (words.length || (category === 'All' ? inSection(p) : p.category === category))
      && words.every((w) => p.name.toLowerCase().includes(w) || (p.barcodes || []).some((c) => c.toLowerCase().includes(w))));
  };
  function drawProducts() {
    const cats = ['All', ...categories.filter((c) => !state.sections || c.section === section).map((c) => c.name)];
    if (!cats.includes(category)) category = 'All';
    render($('.sections'), state.sections && [...Object.entries(SECTIONS).map(([k, v]) => h`<button data-section="${k}" aria-pressed="${k === section}">${v}</button>`),
      isAdmin() && h`<button class="add" data-add-section title="Add a new section" aria-label="Add a new section">+</button>`]);
    render($('.cats'), [...cats.map((c) => h`<button data-cat="${c}" aria-pressed="${c === category}">${c}</button>`),
      isAdmin() && h`<button class="manage" data-new-cat>+ New category</button>`,
      isAdmin() && h`<button class="manage" data-manage>Edit categories</button>`,
      isAdmin() && state.sections && section === 'print' && h`<button class="manage" data-combos>Edit combos</button>`]);
    const found = matches();
    const typed = find.value.replace(/^\s*\d+\s*\*/, '').trim();
    const shownCombos = state.sections && section === 'print' && category === 'All' && !typed ? combos.filter((c) => c.items.length) : [];
    render($('.grid'), [...shownCombos.map((c) => h`<button class="product combo" data-combo="${c.id}"><b>${c.name}</b><span>${c.items.map((i) => state.products.find((p) => p.id === i.product_id)?.name).filter(Boolean).join(' + ')}</span></button>`),
      ...found.slice(0, SHOWN).map((p) => h`<button class="product" data-id="${p.id}"><b>${p.name}</b><span>${money(p.price)}${p.pricing === 'sqft' && ' / sq.ft'}${p.discount_pct > 0 && ` (${p.discount_pct}% off)`}</span></button>`),
    h`<button class="product custom" data-id="custom"><b>Custom item</b><span>Type name and price</span></button>`,
    found.length > SHOWN && h`<p class="muted more">Showing ${SHOWN} of ${found.length}. Scan or search to find the others.</p>`]);
  }
  drawProducts();
  find.oninput = drawProducts;
  find.onkeydown = (e) => {
    if (e.key !== 'Enter' || !find.value.trim()) return;
    // A code typed by hand, or sent by a slow scanner.
    const typed = /^(\s*\d+\s*\*)?\s*(\S+)\s*$/.exec(find.value);
    if (typed && (findByCode(state.products, typed[2]) || /^\d{8,14}$/.test(typed[2]))) { act(null, () => billScan(typed[2], typed[1])); return; }
    const first = matches()[0];
    if (first) { find.value = ''; drawProducts(); addProduct(first); }
  };
  $('.cats').onclick = (e) => {
    if (e.target.closest('[data-manage]')) return act(null, manageCategories);
    if (e.target.closest('[data-new-cat]')) {
      return openForm(`New category in ${SECTIONS[section]}`, h`<label>Category name<input name="name" required maxlength="60" autofocus></label>`, async (v) => {
        await api('POST', '/categories', { name: v.name.trim(), section });
        category = v.name.trim();
        refresh();
      }, 'Add category');
    }
    if (e.target.closest('[data-combos]')) return act(null, manageCombos);
    const b = e.target.closest('[data-cat]'); if (b) { category = b.dataset.cat; find.value = ''; drawProducts(); }
  };
  $('.sections').onclick = (e) => {
    if (e.target.closest('[data-add-section]')) return act(null, manageSections);
    const b = e.target.closest('[data-section]');
    if (!b) return;
    section = b.dataset.section;
    localStorage.setItem('section', section);
    category = 'All';
    find.value = '';
    drawProducts();
  };
  $('.grid').onclick = (e) => {
    const c = e.target.closest('[data-combo]');
    if (c) return addCombo(combos.find((x) => x.id === Number(c.dataset.combo)));
    const b = e.target.closest('[data-id]');
    if (!b) return;
    if (b.dataset.id !== 'custom') return addProduct(state.products.find((p) => p.id === Number(b.dataset.id)));
    cart.items.push({ product: null, description: '', pricing: 'unit', qty: 1, unit_price: 0, min_charge: 0, manual: true });
    drawLines();
    $('.line:last-child [data-f=description]').focus();
  };

  const lines = $('.lines');
  lines.oninput = (e) => {
    const f = e.target.dataset.f;
    const item = cart.items[e.target.closest('.line').dataset.i];
    if (f === 'description' || f === 'size_unit') item[f] = e.target.value;
    else if (f === 'discount') {
      const value = e.target.value.trim();
      item.discount_pct = value.endsWith('%') ? num(value.slice(0, -1)) : 0;
      item.discount = value.endsWith('%') ? 0 : toCents(value);
    } else if (f === 'unit_price') { item.unit_price = toCents(e.target.value); item.manual = true; } else item[f] = num(e.target.value);
    autoPrice(item);
    drawTotals(e.target);
  };
  lines.onclick = (e) => {
    const b = e.target.closest('[data-remove]');
    if (b) { cart.items.splice(b.closest('.line').dataset.i, 1); drawLines(); return; }
    const change = e.target.closest('[data-step], [data-tier]');
    if (!change) return;
    const el = change.closest('.line');
    const item = cart.items[el.dataset.i];
    item.qty = change.dataset.tier ? Number(change.dataset.tier) : Math.max(1, (item.qty || 0) + Number(change.dataset.step));
    $('[data-f=qty]', el).value = item.qty;
    autoPrice(item);
    drawTotals();
  };

  $('#c-name').oninput = (e) => {
    const known = customers.find((c) => c.phone && `${c.name} | ${c.phone}` === e.target.value);
    if (known) { e.target.value = known.name; $('#c-phone').value = known.phone; cart.phone = known.phone; }
    cart.name = e.target.value;
    drawHistory();
  };
  // Shows a returning customer's bills and balance as soon as the phone number is known.
  const samePhone = () => {
    const key = phoneKey(cart.phone);
    return key.length === 9 ? customers.filter((c) => phoneKey(c.phone) === key) : [];
  };
  function drawHistory() {
    const found = samePhone();
    const bills = found.reduce((s, c) => s + c.bills, 0);
    const balance = found.reduce((s, c) => s + c.balance, 0);
    render($('#c-history'), bills > 0 && h`<span><b>${found.map((c) => c.name).join(', ')}</b>: ${bills} old bill${bills > 1 && 's'}
      ${balance > 0 && h`, <span class="owe">owes ${amount(balance)}</span>`}</span><button class="link" id="c-bills">Show bills</button>`);
    if (bills > 0) $('#c-bills').onclick = (e) => act(e.target, () => showPhoneBills(cart.phone));
  }
  $('#c-phone').oninput = (e) => {
    cart.phone = e.target.value;
    const found = samePhone();
    if (found.length && !cart.name.trim()) { cart.name = found[0].name; $('#c-name').value = cart.name; }
    drawHistory();
  };
  drawHistory();
  $('#due').oninput = (e) => { cart.due = e.target.value; };
  $('#notes').oninput = (e) => { cart.notes = e.target.value; };
  $('#job').onchange = (e) => { cart.job = e.target.checked; cart.received = null; drawTotals(); };
  $('#method').onchange = (e) => { cart.method = e.target.value; drawTotals(); };
  $('#discount').oninput = (e) => { cart.discount = toCents(e.target.value); drawTotals(); };
  $('#received').oninput = (e) => { cart.received = e.target.value.trim() === '' ? 0 : toCents(e.target.value); drawTotals(e.target); };
  $('#notes-row').onclick = (e) => {
    const b = e.target.closest('[data-note]');
    if (b) { cart.received = Number(b.dataset.note); drawTotals(); }
  };
  $('#clear').onclick = () => { if (!cart.items.length || confirm('Clear this bill?')) { cart = newCart(); refresh(); } };
  $('#save').onclick = (e) => act(e.target, () => saveBill('sale'));
  $('#save-only').onclick = (e) => act(e.target, () => saveBill('sale', false));
  $('#quote').onclick = (e) => act(e.target, () => saveBill('quote'));
  drawLines();
  onScan = (code, before) => act(null, () => billScan(code, before));
  find.focus();
}

const discountText = (i) => (i.discount_pct ? `${i.discount_pct}%` : i.discount ? plain(i.discount) : '');
const calm = matchMedia('(prefers-reduced-motion: reduce)');
// Amounts a customer is likely to hand over: the total rounded up to the next notes.
const cashNotes = (t) => [...new Set([t, ...[100, 500, 1000, 5000].map((n) => Math.ceil(t / (n * 100)) * n * 100)])].sort((a, b) => a - b).slice(0, 5);
// The banner drawn to scale, so a swapped width and height is easy to notice.
function sizePreview(i) {
  if (!(i.width > 0 && i.height > 0)) return '';
  const scale = Math.min(64 / i.width, 34 / i.height);
  const [w, t] = [Math.max(i.width * scale, 2), Math.max(i.height * scale, 2)];
  return h`<svg class="size" width="${w + 2}" height="${t + 2}" role="img" aria-label="Shape preview"><rect x="1" y="1" width="${w}" height="${t}"/></svg>`;
}
function bulkHint(i) {
  if (!i.product || i.manual) return '';
  const next = i.product.tiers.find((t) => t.min_qty > i.qty && t.price < i.unit_price);
  return next ? h`<button class="hint" data-tier="${next.min_qty}">${qtyText(next.min_qty)} or more: ${amount(next.price)} each</button>` : '';
}
function drawLines() {
  render($('.lines'), cart.items.length ? cart.items.map((i, n) => h`<div class="line" data-i="${n}">
    ${i.group !== (cart.items[n - 1]?.group || '') && (i.group || n > 0) && h`<div class="line-group">${i.group || 'Other items'}</div>`}
    <div class="line-top"><input data-f="description" value="${i.description}" placeholder="Item name" aria-label="Item name"><span class="amt"></span>
      <button class="x" data-remove aria-label="Remove item">×</button></div>
    <div class="line-row">${i.pricing === 'sqft' && h`<input data-f="width" inputmode="decimal" value="${i.width}" aria-label="Width"> ×
      <input data-f="height" inputmode="decimal" value="${i.height}" aria-label="Height">
      <select data-f="size_unit" aria-label="Size unit">${options({ ft: 'ft', in: 'in' }, i.size_unit)}</select>`}
      ${i.pricing === 'sqft' ? h`<span class="muted">Qty</span><input data-f="qty" inputmode="decimal" value="${i.qty}" aria-label="Quantity">`
    : h`<span class="stepper"><button data-step="-1" aria-label="One less">−</button><input data-f="qty" inputmode="decimal" value="${i.qty}" aria-label="Quantity"><button data-step="1" aria-label="One more">+</button></span>`}
      <span class="muted">@</span><input class="price" data-f="unit_price" inputmode="decimal" value="${plain(i.unit_price)}" aria-label="Price">
      ${state.itemDiscount && h`<label class="disc">Disc.<input data-f="discount" value="${discountText(i)}" placeholder="0" title="10% or an amount for the whole line" aria-label="Discount, as 10% or an amount"></label>`}
      </div><div class="muted info"></div></div>`)
    : h`<p class="empty">Choose a product to start the bill.</p>`);
  drawTotals();
}
// Updates numbers in place, leaving the field being typed in alone.
function drawTotals(editing) {
  for (const el of $$('.line')) {
    const i = cart.items[el.dataset.i];
    const price = $('[data-f=unit_price]', el);
    if (price !== editing && !i.manual) price.value = plain(i.unit_price);
    $('.amt', el).textContent = amount(lineAmount(i) || 0);
    const off = lineDiscount(i);
    const min = i.min_charge && lineAmount(i) + off === i.min_charge ? `, minimum charge ${amount(i.min_charge)}` : '';
    render($('.info', el), i.pricing === 'sqft' ? h`${sizePreview(i)}<span>${qtyText(billableQty(i) || 0)} sq.ft${min}</span>${off > 0 && h`<span class="tag ok">Discount ${amount(off)}</span>`}` : h`${off > 0 && h`<span class="tag ok">Discount ${amount(off)}</span>`}${bulkHint(i)}${i.product?.own_stock ? i.qty > i.product.stock && h`<span class="tag low">Only ${qtyText(Math.max(i.product.stock, 0))} in stock</span>` : ''}`);
  }
  const due = total() - received();
  $('#subtotal').textContent = amount(subtotal() || 0);
  const totalText = money(total() || 0);
  if ($('#total').textContent && $('#total').textContent !== totalText && !calm.matches) {
    $('#total').animate([{ transform: 'translateY(-6px)', opacity: 0.3 }, { transform: 'none', opacity: 1 }], { duration: 180, easing: 'ease-out' });
  }
  $('#total').textContent = totalText;
  render($('#notes-row'), cart.method === 'cash' && !cart.job && total() > 0 && cashNotes(total()).map((n) =>
    h`<button data-note="${n}" aria-pressed="${received() === n}">${n === total() ? 'Exact' : (n / 100).toLocaleString('en-US')}</button>`));
  $('#job-fields').hidden = !cart.job;
  $('#received-label').textContent = cart.job ? 'Advance' : 'Received';
  if ($('#received') !== editing) $('#received').value = plain(received() || 0);
  render($('#change'), due > 0 ? h`<span class="owe">Balance to pay</span><span class="owe">${amount(due)}</span>`
    : due < 0 ? h`<b>Change to give</b><b>${amount(-due)}</b>` : '');
}

async function saveBill(kind, print = true) {
  if (!cart.items.length) throw new Error('Add at least one item');
  const t = total();
  const got = received();
  if (Number.isNaN(t) || Number.isNaN(got)) throw new Error('One of the numbers is not valid');
  if (kind === 'sale' && got > t && cart.method !== 'cash') throw new Error('Card or bank payment is more than the total');
  const bill = await api('POST', '/invoices', {
    kind, discount: cart.discount, job: cart.job, due_date: cart.due || null, notes: cart.notes,
    customer: cart.name.trim() || cart.phone.trim() ? { name: cart.name.trim() || cart.phone, phone: cart.phone } : null,
    payment: kind === 'sale' ? { amount: Math.min(got, t), method: cart.method } : null,
    from_quote: kind === 'sale' ? cart.fromQuote : null,
    items: cart.items.map((i) => ({
      product_id: i.product?.id, description: i.description, group_name: i.group || '', qty: i.qty, unit_price: i.unit_price, discount_pct: i.discount_pct || 0, discount: i.discount_pct ? 0 : i.discount || 0,
      ...(i.pricing === 'sqft' && { width: i.width, height: i.height, size_unit: i.size_unit }),
    })),
  });
  cart = newCart();
  refresh();
  toast(`${bill.number} saved${got > t && kind === 'sale' ? `. Change to give: ${money(got - t)}` : ''}`);
  if (print) printBill(bill);
}
// Loads an old bill or quotation into the New bill screen.
async function copyToCart(bill) {
  if (cart.items.length && !confirm('Replace the bill you are working on?')) return;
  const products = await api('GET', '/products');
  cart = {
    ...newCart(), discount: bill.discount, name: bill.customer_name || '', phone: bill.customer_phone || '', notes: bill.notes,
    fromQuote: bill.kind === 'quote' && !bill.converted_to ? bill.id : null,
    items: bill.items.filter((i) => i.return_of == null).map((i) => {
      const product = products.find((p) => p.id === i.product_id && p.pricing === i.pricing) || null;
      const item = {
        product, description: i.description, group: i.group_name || '', pricing: i.pricing, qty: i.qty, unit_price: i.unit_price, manual: true,
        min_charge: product?.min_charge || 0, width: i.width, height: i.height, size_unit: i.size_unit,
        discount_pct: i.discount_pct, discount: i.discount,
      };
      // A removed size-priced product becomes a plain line with the same total.
      if (!product && i.pricing === 'sqft') Object.assign(item, { pricing: 'unit', qty: 1, unit_price: i.amount, discount_pct: 0, discount: 0, description: `${i.description} ${sizeText(i)}` });
      return item;
    }),
  };
  dialog.close();
  go('pos');
}

// ---------- printing ----------
// The name of a job is shown once above its lines on a bill.
const groupRow = (rows, n) => rows[n].group_name !== (rows[n - 1]?.group_name || '') && (rows[n].group_name || n > 0) && h`<tr><td colspan="4"><b>${rows[n].group_name || 'Other items'}</b></td></tr>`;
const sizeText = (i) => (i.pricing === 'sqft' ? `${qtyText(i.width)} × ${qtyText(i.height)} ${i.size_unit}` : '');

function printBill(b, ticket = false) {
  // A job ticket lists what still has to be made, so returned items are taken off it.
  const lines = ticket ? keptLines(b).filter((i) => i.left > 0).map((i) => ({ ...i, qty: i.left })) : b.items;
  const s = state.settings;
  const title = ticket ? 'JOB TICKET' : b.kind === 'quote' ? 'QUOTATION' : b.voided ? 'CANCELLED BILL' : 'BILL';
  const el = $('#print');
  el.className = s.paper === 'A4' ? 'pA4' : 'p80';
  render(el, h`<div class="center"><h1>${s.shop_name}</h1>${!ticket && h`<div class="pre">${s.address}</div><div>${s.phone}</div>`}
    <p><b>${title}</b></p></div>
    <div class="sum"><b>${b.number}</b><span>${b.created_at.slice(0, 16)}</span></div>
    ${b.customer_name && h`<div>Customer: ${b.customer_name} ${b.customer_phone}</div>`}
    ${b.due_date && h`<div><b>Due date: ${b.due_date}</b></div>`}
    ${b.notes && h`<div>Notes: ${b.notes}</div>`}
    <table><thead><tr><th>Item</th><th class="n">Qty</th>${!ticket && h`<th class="n">Amount</th>`}</tr></thead>
    <tbody>${lines.map((i, n) => h`${groupRow(lines, n)}<tr><td>${i.return_of != null && h`<b>Returned:</b> `}${i.description}<div class="muted">${sizeText(i)}
      ${!ticket && ` @ ${amount(i.unit_price)}${i.pricing === 'sqft' ? ' / sq.ft' : ''}`}</div>
      ${!ticket && i.discount > 0 && h`<div class="muted">Discount ${i.discount_pct > 0 && `${i.discount_pct}% `}-${amount(i.discount)}</div>`}</td>
      <td class="n">${qtyText(i.qty)}</td>${!ticket && h`<td class="n">${amount(i.amount)}</td>`}</tr>`)}</tbody></table>
    ${!ticket && h`<hr><div class="totals">
      ${b.discount > 0 && h`<div class="sum"><span>Subtotal</span><span>${amount(b.subtotal)}</span></div>
        <div class="sum"><span>Discount</span><span>-${amount(b.discount)}</span></div>`}
      <div class="sum total"><span>Total</span><span>${money(b.total)}</span></div>
      ${b.kind === 'sale' && !b.voided && h`${b.payments.length > 1 && b.payments.map((p, n) => h`<div class="sum"><span>${p.amount < 0 ? 'Refund' : n ? 'Payment' : 'First payment'} ${p.created_at.slice(0, 10)}</span><span>${amount(p.amount)}</span></div>`)}
        <div class="sum"><span>${b.payments.length > 1 ? 'Total paid' : 'Paid'}</span><span>${amount(b.paid)}</span></div>
        ${b.balance > 0 && h`<div class="sum"><b>Balance</b><b>${amount(b.balance)}</b></div>`}`}</div>
      <hr><p class="center pre">${s.footer}</p>`}`);
  const height = Math.ceil(el.offsetHeight * 25.4 / 96) + 4;
  $('#page-size').textContent = s.paper === 'A4' ? '@page { size: A4; margin: 14mm; }' : `@page { size: 80mm ${Math.max(height, 81)}mm; margin: 0; }`;
  window.print();
}

// ---------- barcode stickers ----------
// Sizes in mm. Sheets have a fixed grid; on a roll every sticker is its own page.
const STICKERS = {
  a65: { name: 'A4 sheet, 65 stickers (38 × 21 mm)', w: 38.1, h: 21.2, cols: 5, rows: 13, left: 4.75, top: 10.7, stepX: 40.6, stepY: 21.2 },
  a40: { name: 'A4 sheet, 40 stickers (52 × 30 mm)', w: 52.5, h: 29.7, cols: 4, rows: 10, left: 0, top: 0, stepX: 52.5, stepY: 29.7 },
  a24: { name: 'A4 sheet, 24 stickers (70 × 37 mm)', w: 70, h: 37, cols: 3, rows: 8, left: 0, top: 0.5, stepX: 70, stepY: 37 },
  r50: { name: 'Label roll 50 × 25 mm', w: 50, h: 25 },
  r40: { name: 'Label roll 40 × 30 mm', w: 40, h: 30 },
  r38: { name: 'Label roll 38 × 25 mm', w: 38, h: 25 },
};
let stickerItems = []; // [{ id, count }], kept until printed

function barcodeSvg(code, room) {
  const widths = code128(code);
  const modules = widths.reduce((a, b) => a + b, 0) + 20; // 10 empty on each side
  // Whole dots of a 203 dpi label printer (0.125 mm) keep the bars sharp.
  const unit = Math.min(0.375, Math.floor(room / modules / 0.125) * 0.125);
  if (unit < 0.25) throw new Error(`Barcode ${code} is too long for this sticker. Choose a bigger sticker.`);
  let x = 10;
  const bars = widths.map((w, n) => { const at = x; x += w; return n % 2 ? '' : h`<rect x="${at}" y="0" width="${w}" height="10"/>`; });
  return h`<svg viewBox="0 0 ${modules} 10" preserveAspectRatio="none" style="width:${modules * unit}mm">${bars}</svg>`;
}

function printStickers(items, size, skip, showPrice) {
  const s = STICKERS[size];
  const sheet = s.cols * s.rows || 1;
  const labels = items.flatMap(({ product: p, code, count }) => {
    const label = h`<div class="st-name">${p.name}</div>${barcodeSvg(code, s.w - 1)}<div class="st-code">${code}</div>${showPrice && h`<div class="st-price">${money(p.price)}</div>`}`;
    return Array(count).fill(label);
  });
  const slots = [...Array(s.cols ? skip : 0).fill(null), ...labels];
  const pages = [];
  for (let n = 0; n < slots.length; n += sheet) pages.push(slots.slice(n, n + sheet));
  const el = $('#print');
  el.className = 'stickers';
  render(el, pages.map((page) => h`<div class="st-page" style="${s.cols ? 'width:210mm;height:296.9mm' : `width:${s.w}mm;height:${s.h - 0.1}mm`}">
    ${page.map((label, n) => label && h`<div class="st" style="width:${s.w}mm;height:${s.h}mm;left:${s.cols ? s.left + (n % s.cols) * s.stepX : 0}mm;top:${s.cols ? s.top + Math.floor(n / s.cols) * s.stepY : 0}mm">${label}</div>`)}</div>`));
  $('#page-size').textContent = `@page { size: ${s.cols ? 'A4' : `${s.w}mm ${s.h}mm`}; margin: 0; }`;
  window.print();
}

// Opens the sticker list. Items can be handed in (from a product, or goods just received) or searched for here.
async function stickers(add = []) {
  const products = await api('GET', '/products');
  for (const a of add) {
    const line = stickerItems.find((i) => i.id === a.id);
    if (line) line.count = a.count; else stickerItems.push({ ...a });
  }
  stickerItems = stickerItems.filter((i) => products.some((p) => p.id === i.id));
  const product = (id) => products.find((p) => p.id === id);
  const saved = localStorage.getItem('stickerSize');
  openForm('Print barcode stickers', h`<label>Add an item by name<input id="st-q" type="search" autocomplete="off"></label><div class="cats" id="st-hits" style="margin:0"></div>
    <div id="st-list"></div>
    <label>Sticker paper<select name="size">${options(Object.fromEntries(Object.entries(STICKERS).map(([k, s]) => [k, s.name])), STICKERS[saved] ? saved : 'a65')}</select></label>
    <label id="st-from">First empty sticker on the sheet (1 = new sheet)<input name="from" inputmode="numeric" value="1"></label>
    <label class="check"><input type="checkbox" name="price" checked> Show the price</label>
    <p class="muted" style="margin:0">Items without a barcode get one now. In the print window set Scale to 100 and Margins to None.</p>`, async (v) => {
    const size = STICKERS[v.size];
    const from = size.cols ? num(v.from) : 1;
    if (!stickerItems.length) throw new Error('Add at least one item');
    if (stickerItems.some((i) => !Number.isInteger(i.count) || i.count < 1)) throw new Error('Enter how many stickers for each item');
    if (stickerItems.reduce((n, i) => n + i.count, 0) > 2000) throw new Error('Print up to 2000 stickers at a time');
    if (!Number.isInteger(from) || from < 1 || from > (size.cols * size.rows || 1)) throw new Error(`The first sticker must be from 1 to ${size.cols * size.rows}`);
    const items = [];
    for (const i of stickerItems) {
      const p = product(i.id);
      if (!p.barcodes.length) p.barcodes = [(await api('POST', `/products/${p.id}/barcode`, {})).code];
      items.push({ product: p, code: p.barcodes[0], count: i.count });
    }
    localStorage.setItem('stickerSize', v.size);
    printStickers(items, v.size, from - 1, !!v.price);
    stickerItems = [];
    if (state.view === 'products') refresh();
  }, 'Print');
  const draw = () => render($('#st-list'), stickerItems.length ? h`<div class="table-wrap" style="margin:0"><table><thead><tr><th>Item</th><th class="n">Stickers</th><th></th></tr></thead>
    <tbody>${stickerItems.map((i, n) => h`<tr><td><b>${product(i.id).name}</b><div class="muted">${product(i.id).barcodes[0] || 'New barcode'}, ${money(product(i.id).price)}</div></td>
      <td class="n"><input class="cell" inputmode="numeric" data-n="${n}" value="${i.count}" aria-label="Stickers for ${product(i.id).name}"></td>
      <td><button type="button" class="x" data-drop="${n}" aria-label="Remove ${product(i.id).name}">×</button></td></tr>`)}</tbody></table></div>` : h`<p class="muted" style="margin:0">No items yet.</p>`);
  const q = $('#st-q');
  const hits = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? products.filter((p) => words.every((w) => p.name.toLowerCase().includes(w))).slice(0, 8) : [];
  };
  const pick = (p) => {
    if (!stickerItems.some((i) => i.id === p.id)) stickerItems.push({ id: p.id, count: 1 });
    q.value = '';
    render($('#st-hits'), '');
    draw();
    q.focus();
  };
  q.oninput = () => render($('#st-hits'), hits().map((p) => h`<button type="button" data-pick="${p.id}">${p.name}</button>`));
  q.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); if (hits()[0]) pick(hits()[0]); } };
  $('#st-hits').onclick = (e) => { const b = e.target.closest('[data-pick]'); if (b) pick(product(Number(b.dataset.pick))); };
  $('#st-list').oninput = (e) => { stickerItems[e.target.dataset.n].count = num(e.target.value); };
  $('#st-list').onclick = (e) => { const b = e.target.closest('[data-drop]'); if (b) { stickerItems.splice(b.dataset.drop, 1); draw(); } };
  const size = $('[name=size]', dialog);
  size.onchange = () => { $('#st-from').hidden = !STICKERS[size.value].cols; };
  size.onchange();
  draw();
  if (!stickerItems.length) q.focus();
}

// ---------- bill details ----------
function whatsappLink(b) {
  let phone = (b.customer_phone || '').replace(/\D/g, '');
  if (/^0\d{9}$/.test(phone)) phone = `94${phone.slice(1)}`;
  if (phone.length < 10) return null;
  const message = b.kind === 'quote' ? `quotation ${b.number}: ${money(b.total)}.`
    : b.status === 'ready' ? `your order ${b.number} is ready to collect.${b.balance > 0 ? ` Balance: ${money(b.balance)}.` : ''}`
      : `bill ${b.number}: total ${money(b.total)}, balance ${money(b.balance)}.`;
  return `https://wa.me/${phone}?text=${encodeURIComponent(`Hello ${b.customer_name}, ${message} - ${state.settings.shop_name}`)}`;
}
const billTag = (b) => h`${mainTag(b)} ${!!b.has_returns && !b.voided && h`<span class="tag low">Return</span>`}`;
const mainTag = (b) => (b.voided ? h`<span class="tag void">Cancelled</span>`
  : b.kind === 'quote' ? h`<span class="tag ${b.converted_to ? 'ok' : ''}">${b.converted_to ? 'Billed' : 'Open'}</span>`
    : h`<span class="tag ${b.status}">${STATUS[b.status]}</span>`);

async function showBill(id) {
  const b = await api('GET', `/invoices/${id}`);
  const sale = b.kind === 'sale' && !b.voided;
  const wa = !b.voided && whatsappLink(b);
  const canReturn = sale && isAdmin() && state.returns && keptLines(b).some((i) => i.left > 0);
  openDialog(b.number, h`<div>${billTag(b)} <span class="muted">${b.created_at.slice(0, 16)}, by ${b.user_name}</span>
      ${b.customer_name && h`<div><b>${b.customer_name}</b> ${b.customer_phone}</div>`}
      ${b.due_date && h`<div>Due date: ${b.due_date}</div>`}${b.notes && h`<div>Notes: ${b.notes}</div>`}
      ${!!b.voided && h`<div class="owe">Cancelled: ${b.void_reason}</div>`}</div>
    <div class="table-wrap" style="margin:0"><table><thead><tr><th>Item</th><th class="n">Qty</th><th class="n">Price</th><th class="n">Amount</th></tr></thead>
      <tbody>${b.items.map((i, n) => h`${groupRow(b.items, n)}<tr><td>${i.return_of != null && h`<b class="owe">Returned ${i.returned_at.slice(0, 10)}:</b> `}${i.description}<div class="muted">${sizeText(i)}${i.discount > 0 && ` Discount ${i.discount_pct > 0 ? `${i.discount_pct}% ` : ''}-${amount(i.discount)}`}</div></td><td class="n">${qtyText(i.qty)}</td>
        <td class="n">${amount(i.unit_price)}</td><td class="n">${amount(i.amount)}</td></tr>`)}</tbody></table></div>
    <div>${b.discount > 0 && h`<div class="sum"><span>Discount</span><span>-${amount(b.discount)}</span></div>`}
      <div class="sum total"><span>Total</span><span>${money(b.total)}</span></div>
      ${b.payments.map((p) => h`<div class="sum muted"><span>${p.created_at.slice(0, 16)} ${METHOD[p.method]}${p.amount < 0 && ' (returned)'}</span><span>${amount(p.amount)}</span></div>`)}
      ${b.balance > 0 && h`<div class="sum owe"><span>Balance to pay</span><span>${money(b.balance)}</span></div>`}</div>
    ${b.balance > 0 && h`<form class="three" id="pay" style="align-items:end"><label>Payment<input name="amount" inputmode="decimal" value="${plain(b.balance)}"></label>
      <label>Paid by<select name="method">${options(METHOD)}</select></label><button class="btn primary">Receive payment</button></form>`}
    ${sale && h`<label>Job status<select id="status">${options(STATUS, b.status)}</select></label>`}
    <div class="actions">${sale && b.status !== 'delivered' && h`<button class="btn primary" id="deliver">Deliver order</button>
        <button class="btn" id="charge">Add extra charge</button>`}
      <button class="btn" id="p-bill">Print</button>
      ${sale && h`<button class="btn" id="p-ticket">Print job ticket</button>`}
      ${wa && h`<a class="btn" style="text-decoration:none;color:inherit" href="${wa}" target="_blank" rel="noopener">WhatsApp</a>`}
      <button class="btn" id="copy">${b.kind === 'quote' && !b.converted_to ? 'Make bill' : 'Copy to new bill'}</button>
      ${canReturn && h`<button class="btn" id="return">Return items</button>`}
      ${sale && isAdmin() && h`<button class="btn danger" id="void">Cancel bill</button>`}</div>`);
  const done = async (message) => { toast(message); if (state.view !== 'pos') refresh(); await showBill(id); };
  $('#p-bill').onclick = () => printBill(b);
  if ($('#charge')) $('#charge').onclick = () => addCharge(b, showBill);
  if ($('#deliver')) $('#deliver').onclick = (e) => act(e.target, () => deliverOrder(id));
  if (sale) $('#p-ticket').onclick = () => printBill(b, true);
  $('#copy').onclick = (e) => act(e.target, () => copyToCart(b));
  if ($('#pay')) {
    $('#pay').onsubmit = (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      act($('button', e.target), async () => {
        await api('POST', `/invoices/${id}/payments`, { amount: toCents(f.get('amount')), method: f.get('method') });
        await done('Payment saved');
      });
    };
  }
  if (sale) {
    $('#status').onchange = (e) => act(null, async () => {
      if (e.target.value === 'delivered') return deliverOrder(id);
      await api('POST', `/invoices/${id}/status`, { status: e.target.value });
      await done('Status changed');
    });
  }
  if (canReturn) $('#return').onclick = () => returnItems(b);
  if ($('#void')) {
    $('#void').onclick = () => openForm(`Cancel ${b.number}`, h`<p style="margin:0">Stock goes back.
      ${b.paid > 0 && `Return ${money(b.paid)} to the customer.`} This cannot be undone.</p>
      <label>Reason<input name="reason" required></label>`, async (v) => {
      await api('POST', `/invoices/${id}/void`, v);
      await done(`${b.number} cancelled`);
      return 'keep';
    }, 'Cancel this bill');
  }
}
// Takes back one or more items without cancelling the whole bill.
function returnItems(b) {
  const lines = keptLines(b).filter((i) => i.left > 0);
  openForm(`Return items from ${b.number}`, h`<div class="table-wrap" style="margin:0"><table><thead><tr><th>Item</th><th class="n">Sold</th><th class="n">Return how many</th></tr></thead>
      <tbody>${lines.map((i) => h`<tr><td>${i.description}<div class="muted">${sizeText(i)}</div></td><td class="n">${qtyText(i.left)}</td>
        <td class="n"><input class="cell" inputmode="decimal" data-id="${i.id}" placeholder="0" aria-label="Return how many of ${i.description}"></td></tr>`)}</tbody></table></div>
    <div id="r-sum"></div>
    <label id="r-method">Give the money back by<select name="method">${options(METHOD)}</select></label>
    <label class="check"><input type="checkbox" name="restock" checked> Put back into stock (untick if damaged)</label>`, async (v, form) => {
    const items = picks();
    if (!items.length) throw new Error('Enter how many are returned');
    returnEffect(b, items);
    const done = await api('POST', `/invoices/${b.id}/return`, { items, method: v.method, restock: !!v.restock });
    if (state.view !== 'pos') refresh();
    toast(done.refund > 0 ? `Returned. Give back ${money(done.refund)}` : 'Returned. Nothing to give back');
    await showBill(b.id);
    return 'keep';
  }, 'Save return');
  const picks = () => $$('[data-id]', dialog).filter((x) => x.value.trim() && num(x.value) !== 0).map((x) => ({ id: Number(x.dataset.id), qty: num(x.value) }));
  const draw = () => {
    let r = null;
    $('.error', dialog).textContent = '';
    if (picks().length) try { r = returnEffect(b, picks()); } catch (e) { $('.error', dialog).textContent = e.message; }
    $('#r-method').hidden = !(r?.refund > 0);
    render($('#r-sum'), r ? h`<div class="sum"><span>New bill total</span><span>${amount(r.total)}</span></div>
      ${b.balance > 0 && h`<div class="sum"><span>Balance to pay</span><span>${amount(r.balance)}</span></div>`}
      <div class="sum total"><span>Give back to customer</span><span>${money(r.refund)}</span></div>` : '');
  };
  $$('[data-id]', dialog).forEach((x) => { x.oninput = draw; });
  if (lines.length === 1 && lines[0].left === 1) $('[data-id]', dialog).value = '1';
  draw();
  $('[data-id]', dialog).focus();
}
// Adds a line to an order that is not delivered yet, then returns to the screen it was opened from.
function addCharge(b, back) {
  openForm(`Extra charge on ${b.number}`, h`<label>What is it for<input name="description" required maxlength="300" placeholder="Extra design work, lamination"></label>
    <label>Amount<input name="amount" inputmode="decimal" required></label>
    <p class="muted" style="margin:0">Total now: ${money(b.total)}. Balance now: ${money(b.balance)}.</p>`, async (v) => {
    await api('POST', `/invoices/${b.id}/charge`, { description: v.description, amount: toCents(v.amount) });
    if (state.view !== 'pos') refresh();
    toast('Extra charge added');
    await back(b.id);
    return 'keep';
  }, 'Add to bill');
}
// Last step of an order: collect the balance, mark it delivered and print the final bill.
async function deliverOrder(id) {
  const b = await api('GET', `/invoices/${id}`);
  openForm(`Deliver ${b.number}`, h`<div><b>${b.customer_name}</b> ${b.customer_phone}
      <div class="muted">${keptLines(b).filter((i) => i.left > 0).map((i) => `${i.description} ${sizeText(i)} × ${qtyText(i.left)}`).join(', ')}</div></div>
    <div><div class="sum"><span>Order total</span><span>${amount(b.total)}</span></div>
      <div class="sum"><span>Already paid</span><span>${amount(b.paid)}</span></div>
      <div class="sum total"><span>Balance to collect</span><span>${money(b.balance)}</span></div></div>
    ${b.balance > 0 && h`<div class="two"><label>Received now<input name="got" inputmode="decimal" value="${plain(b.balance)}"></label>
      <label>Paid by<select name="method">${options(METHOD)}</select></label></div><div class="sum" id="d-change"></div>`}
    <div><button type="button" class="btn small" id="d-charge">Add extra charge</button></div>
    <label class="check"><input type="checkbox" name="print" checked> Print final bill</label>`, async (v) => {
    const got = b.balance > 0 ? toCents(v.got) : 0;
    if (!(got >= 0)) throw new Error('Received amount is not a valid number');
    if (got > b.balance && v.method !== 'cash') throw new Error('Card or bank payment is more than the balance');
    const done = await api('POST', `/invoices/${id}/deliver`, { amount: Math.min(got, b.balance), method: v.method });
    dialog.close();
    if (state.view !== 'pos') refresh();
    toast(`${b.number} delivered${got > b.balance ? `. Change to give: ${money(got - b.balance)}` : done.balance > 0 ? `. ${money(done.balance)} still to pay` : ''}`);
    if (v.print) printBill(done);
  }, b.balance > 0 ? 'Take payment and deliver' : 'Deliver');
  $('#d-charge').onclick = () => addCharge(b, deliverOrder);
  const got = $('[name=got]', dialog);
  if (!got) return;
  got.oninput = () => {
    const left = b.balance - toCents(got.value);
    render($('#d-change'), left > 0 ? h`<span class="owe">Customer will still owe</span><span class="owe">${amount(left)}</span>`
      : left < 0 ? h`<b>Change to give</b><b>${amount(-left)}</b>` : '');
  };
  got.select();
}
function bindBills(root) {
  $$('[data-bill]', root).forEach((el) => {
    el.onclick = (e) => { if (!e.target.closest('select')) act(null, () => showBill(el.dataset.bill)); };
  });
}
const billTable = (rows, emptyText) => (rows.length ? h`<div class="table-wrap" style="margin:0"><table><thead><tr><th>Number</th><th>Date</th><th>Customer</th><th>Items</th>
  <th>Status</th><th class="n">Total</th><th class="n">Balance</th></tr></thead><tbody>${rows.map((b) => h`<tr class="click" data-bill="${b.id}">
  <td><button class="link">${b.number}</button></td><td>${b.created_at.slice(0, 10)}</td>
  <td>${b.customer_name || '-'}<div class="muted">${b.customer_phone}</div></td><td>${b.summary}</td><td>${billTag(b)}</td>
  <td class="n">${amount(b.total)}</td><td class="n ${b.balance > 0 ? 'owe' : ''}">${b.balance > 0 ? amount(b.balance) : '-'}</td></tr>`)}</tbody></table></div>`
  : h`<div class="card empty">${emptyText}</div>`);

const billSummary = (rows) => {
  const valid = rows.filter((b) => !b.voided);
  const sum = (key) => valid.reduce((s, b) => s + b[key], 0);
  return h`<div class="sum"><span><b>${rows.length}</b> bill${rows.length !== 1 && 's'}, total <b>${amount(sum('total'))}</b></span>
    <span class="${sum('balance') > 0 ? 'owe' : ''}">Balance ${amount(sum('balance'))}</span></div>`;
};
async function showPhoneBills(phone) {
  const rows = await api('GET', `/invoices?${new URLSearchParams({ q: phone })}`);
  openDialog(`Bills for ${phone}`, h`${billSummary(rows)}${billTable(rows, 'No bills found.')}`);
  bindBills(dialog);
}

// ---------- jobs ----------
async function viewJobs(main) {
  const jobs = await api('GET', '/invoices?jobs=1');
  const today = isoDate();
  render(main, h`<div class="head"><h1>Jobs</h1><span class="muted">Drag a job to the next column when its work moves on.</span></div><div class="board">${['pending', 'designing', 'printing', 'ready'].map((s) => {
    const list = jobs.filter((j) => j.status === s);
    return h`<section class="col" data-col="${s}"><h2><span>${STATUS[s]}</span><span>${list.length}</span></h2>${list.map((j) => h`<div class="job" draggable="true" data-card="${j.id}">
      <div class="row"><button class="link" data-bill="${j.id}">${j.number}</button>
        ${j.due_date && h`<span class="tag ${j.due_date < today && s !== 'ready' ? 'late' : j.due_date === today ? 'low' : ''}">${j.due_date === today ? 'Due today' : `Due ${j.due_date}`}</span>`}</div>
      <b>${j.customer_name}</b><p>${j.summary}${j.notes && h`<br><span class="muted">${j.notes}</span>`}</p>
      ${j.balance > 0 && h`<p class="owe">Balance ${amount(j.balance)}</p>`}
      <select data-job="${j.id}" aria-label="Status of ${j.number}">${options(STATUS, s)}</select>
      <button class="btn ${s === 'ready' ? 'primary' : ''}" style="width:100%;margin-top:8px" data-deliver="${j.id}">Deliver</button></div>`)}</section>`;
  })}</div>`);
  bindBills(main);
  let dragged = null;
  $$('[data-card]', main).forEach((card) => {
    card.ondragstart = (e) => { dragged = card; e.dataTransfer.setData('text/plain', card.dataset.card); e.dataTransfer.effectAllowed = 'move'; card.classList.add('dragging'); };
    card.ondragend = () => { dragged = null; card.classList.remove('dragging'); $$('.col', main).forEach((c) => c.classList.remove('over')); };
  });
  $$('[data-col]', main).forEach((col) => {
    col.ondragover = (e) => { if (dragged) { e.preventDefault(); col.classList.add('over'); } };
    col.ondragleave = (e) => { if (!col.contains(e.relatedTarget)) col.classList.remove('over'); };
    col.ondrop = (e) => {
      e.preventDefault();
      const card = dragged;
      if (!card || card.closest('[data-col]') === col) return;
      act(null, async () => { await api('POST', `/invoices/${card.dataset.card}/status`, { status: col.dataset.col }); refresh(); });
    };
  });
  $$('[data-deliver]', main).forEach((b) => { b.onclick = () => act(b, () => deliverOrder(b.dataset.deliver)); });
  $$('[data-job]', main).forEach((sel) => {
    sel.onchange = () => act(null, async () => {
      const job = jobs.find((j) => j.id === Number(sel.dataset.job));
      if (sel.value === 'delivered') { sel.value = job.status; await deliverOrder(job.id); return; }
      await api('POST', `/invoices/${job.id}/status`, { status: sel.value });
      refresh();
    });
  });
}

// ---------- bills ----------
const billFilter = { show: 'all', q: '' };
async function viewBills(main) {
  render(main, h`<div class="head"><h1>Bills</h1><input type="search" id="q" placeholder="Number, name or phone" value="${billFilter.q}" aria-label="Search bills">
    <select id="show" aria-label="Show">${options({ all: 'All bills', unpaid: 'With balance', quote: 'Quotations' }, billFilter.show)}</select></div><div id="list"></div>`);
  let latest = 0;
  const load = async () => {
    const mine = ++latest;
    const p = new URLSearchParams({ q: billFilter.q });
    if (billFilter.show === 'unpaid') p.set('unpaid', 1);
    if (billFilter.show === 'quote') p.set('kind', 'quote');
    const rows = await api('GET', `/invoices?${p}`);
    if (mine !== latest) return;
    render($('#list', main), h`${billFilter.q.trim() && billFilter.show !== 'quote' && rows.length > 0 && h`<div class="card">${billSummary(rows)}</div>`}${billTable(rows, 'No bills found.')}`);
    bindBills(main);
  };
  let timer;
  $('#q', main).oninput = (e) => { billFilter.q = e.target.value; clearTimeout(timer); timer = setTimeout(() => act(null, load), 250); };
  $('#show', main).onchange = (e) => { billFilter.show = e.target.value; act(null, load); };
  await load();
}

// ---------- customers ----------
async function viewCustomers(main) {
  const rows = await api('GET', '/customers');
  render(main, h`<div class="head"><h1>Customers</h1><input type="search" id="q" placeholder="Name or phone" aria-label="Search customers"><button class="btn primary" id="add">Add customer</button></div>
    ${rows.length ? h`<div class="table-wrap"><table><thead><tr><th>Name</th><th>Phone</th><th>Address</th><th class="n">Bills</th><th class="n">Balance</th><th></th></tr></thead>
    <tbody>${rows.map((c) => h`<tr data-text="${`${c.name} ${c.phone}`.toLowerCase()}"><td><button class="link" data-open="${c.id}">${c.name}</button></td><td>${c.phone}</td><td>${c.address}</td>
      <td class="n">${c.bills}</td><td class="n ${c.balance > 0 ? 'owe' : ''}">${amount(c.balance)}</td>
      <td class="n"><button class="btn small" data-edit="${c.id}">Edit</button></td></tr>`)}</tbody></table></div>`
    : h`<div class="card empty">No customers yet. They are added when you type a name on a bill.</div>`}`);
  const form = (c = {}) => openForm(c.id ? 'Edit customer' : 'Add customer', h`<label>Name<input name="name" required value="${c.name}"></label>
    <label>Phone<input name="phone" value="${c.phone}"></label><label>Address<input name="address" value="${c.address}"></label>`,
  async (v) => { await api('POST', '/customers', { ...v, id: c.id }); refresh(); });
  const find = (id) => rows.find((c) => c.id === Number(id));
  $('#add', main).onclick = () => form();
  $('#q', main).oninput = (e) => $$('tbody tr', main).forEach((r) => { r.hidden = !r.dataset.text.includes(e.target.value.trim().toLowerCase()); });
  $$('[data-edit]', main).forEach((b) => { b.onclick = () => form(find(b.dataset.edit)); });
  $$('[data-open]', main).forEach((b) => {
    b.onclick = () => act(b, async () => {
      const bills = await api('GET', `/invoices?customer=${b.dataset.open}`);
      openDialog(find(b.dataset.open).name, billTable(bills, 'No bills yet.'));
      bindBills(dialog);
    });
  });
}

// ---------- expenses ----------
const monthStart = () => `${isoDate().slice(0, 8)}01`;
const rangeFields = (r) => h`<label>From<input type="date" id="from" value="${r.from}"></label><label>To<input type="date" id="to" value="${r.to}"></label>`;
function bindRange(main, r) {
  for (const k of ['from', 'to']) $(`#${k}`, main).onchange = (e) => { if (e.target.value) { r[k] = e.target.value; refresh(); } };
}
const expenseRange = { from: monthStart(), to: isoDate() };
async function viewExpenses(main) {
  const rows = await api('GET', `/expenses?${new URLSearchParams(expenseRange)}`);
  render(main, h`<div class="head"><h1>Expenses</h1>${rangeFields(expenseRange)}<button class="btn primary" id="add">Add expense</button></div>
    ${rows.length ? h`<div class="table-wrap"><table><thead><tr><th>Date</th><th>Description</th><th>Paid by</th><th>Added by</th><th class="n">Amount</th>${isAdmin() && h`<th></th>`}</tr></thead>
    <tbody>${rows.map((e) => h`<tr><td>${e.created_at.slice(0, 16)}</td><td>${e.description}</td><td>${METHOD[e.method]}</td><td>${e.user_name}</td><td class="n">${amount(e.amount)}</td>
      ${isAdmin() && h`<td class="n"><button class="btn small danger" data-del="${e.id}">Delete</button></td>`}</tr>`)}
      <tr><td colspan="4"><b>Total</b></td><td class="n"><b>${amount(rows.reduce((s, e) => s + e.amount, 0))}</b></td>${isAdmin() && h`<td></td>`}</tr></tbody></table></div>`
    : h`<div class="card empty">No expenses in these dates.</div>`}`);
  bindRange(main, expenseRange);
  $('#add', main).onclick = () => openForm('Add expense', h`<label>Description<input name="description" required placeholder="Ink, electricity, transport"></label>
    <div class="two"><label>Amount<input name="amount" inputmode="decimal" required></label><label>Paid by<select name="method">${options(METHOD)}</select></label></div>`,
  async (v) => { await api('POST', '/expenses', { ...v, amount: toCents(v.amount) }); refresh(); });
  $$('[data-del]', main).forEach((b) => {
    b.onclick = () => { if (confirm('Delete this expense?')) act(b, async () => { await api('DELETE', `/expenses/${b.dataset.del}`); refresh(); }); };
  });
}

// ---------- stock ----------
const stockFilter = { q: '', low: false };
async function viewStock(main) {
  const [rows, products] = await Promise.all([api('GET', '/materials'), api('GET', '/products')]);
  render(main, h`<div class="head"><h1>Stock</h1><input type="search" id="q" placeholder="Scan or search" value="${stockFilter.q}" aria-label="Search stock">
      <label class="check"><input type="checkbox" id="low" ${stockFilter.low ? 'checked' : ''}> Low stock only</label>
      ${isAdmin() && h`<button class="btn" id="receive">Receive goods</button><button class="btn primary" id="add">Add material</button>`}</div>
    <div id="list"></div>`);
  const draw = () => {
    const words = stockFilter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const found = rows.filter((m) => (!stockFilter.low || m.qty <= m.low_level) && words.every((w) => m.name.toLowerCase().includes(w)));
    render($('#list', main), h`<div class="table-wrap"><table><thead><tr><th>Item</th><th class="n">In stock</th><th>Unit</th><th class="n">Low level</th><th></th><th></th></tr></thead>
      <tbody>${found.slice(0, 200).map((m) => h`<tr><td><b>${m.name}</b></td><td class="n ${m.qty < 0 ? 'owe' : ''}">${qtyText(m.qty)}</td><td>${m.unit}</td><td class="n">${qtyText(m.low_level)}</td>
      <td>${m.qty <= m.low_level && h`<span class="tag low">Low</span>`}</td>
      <td class="n">${isAdmin() && h`<button class="btn small" data-adjust="${m.id}">Add or remove</button>
        <button class="btn small" data-moves="${m.id}">History</button> ${!m.product_id && h`<button class="btn small" data-edit="${m.id}">Edit</button>`}`}</td></tr>`)}</tbody></table></div>
      <p class="muted">${found.length > 200 ? `Showing 200 of ${found.length}. Scan or search to find the others.` : found.length ? 'Stock goes down by itself when an item is billed.' : 'Nothing found.'}</p>`);
  };
  draw();
  $('#q', main).oninput = (e) => { stockFilter.q = e.target.value; draw(); };
  $('#low', main).onchange = (e) => { stockFilter.low = e.target.checked; draw(); };
  onScan = (code) => {
    const p = findByCode(products, code);
    if (!p) { errorSound(); toast(`Barcode ${code} is not in the system.`, true); return; }
    Object.assign(stockFilter, { q: p.name, low: false });
    $('#q', main).value = p.name;
    $('#low', main).checked = false;
    draw();
  };
  if (!isAdmin()) return;
  const find = (id) => rows.find((m) => m.id === Number(id));
  const actions = {};
  const on = (attr, fn) => { actions[attr] = fn; };
  $('#list', main).onclick = (e) => {
    const b = e.target.closest('button');
    const attr = b && Object.keys(actions).find((a) => b.dataset[a]);
    if (attr) act(b, async () => actions[attr](find(b.dataset[attr])));
  };
  $('#receive', main).onclick = () => go('receive');
  const form = (m = {}) => {
    openForm(m.id ? 'Edit material' : 'Add material', h`<label>Name<input name="name" required value="${m.name}"></label>
      <div class="two"><label>Unit<input name="unit" required value="${m.unit}" placeholder="sheets, sq.ft, pcs"></label>
      <label>Warn when stock is at or below<input name="low_level" inputmode="decimal" value="${m.low_level ?? 0}"></label></div>
      ${m.id && h`<div><button type="button" class="btn small danger" id="del">Remove material</button></div>`}`,
    async (v) => { await api('POST', '/materials', { ...v, id: m.id, low_level: num(v.low_level) }); refresh(); });
    if (m.id) {
      $('#del').onclick = (e) => {
        if (confirm(`Remove ${m.name}?`)) act(e.target, async () => { await api('DELETE', `/materials/${m.id}`); dialog.close(); refresh(); });
      };
    }
  };
  $('#add', main).onclick = () => form();
  on('edit', form);
  on('adjust', (m) => openForm(m.name, h`<p style="margin:0">In stock now: <b>${qtyText(m.qty)} ${m.unit}</b></p>
    <div class="two"><label>Type<select name="type">${options({ in: 'Add (purchase)', out: 'Remove (waste, damage)', count: 'Set to counted amount' })}</select></label>
    <label>Quantity (${m.unit})<input name="qty" inputmode="decimal" required></label></div><label>Note<input name="reason"></label>`,
  async (v) => {
    const q = num(v.qty);
    if (!(q >= 0)) throw new Error('Quantity is not a valid number');
    const label = { in: 'Purchase', out: 'Waste', count: 'Stock count' }[v.type];
    await api('POST', `/materials/${m.id}/adjust`, {
      qty: v.type === 'in' ? q : v.type === 'out' ? -q : q - m.qty, reason: v.reason ? `${label}: ${v.reason}` : label,
    });
    refresh();
  }));
  on('moves', async (m) => {
    const moves = await api('GET', `/materials/${m.id}/moves`);
    openDialog(`${m.name} history`, moves.length ? h`<div class="table-wrap" style="margin:0"><table><thead><tr><th>Date</th><th>Reason</th><th>By</th><th class="n">Change</th></tr></thead>
      <tbody>${moves.map((x) => h`<tr><td>${x.created_at.slice(0, 16)}</td><td>${x.reason}${x.seq && ` (INV-${String(x.seq).padStart(5, '0')})`}</td><td>${x.user_name}</td>
      <td class="n">${x.qty > 0 && '+'}${qtyText(x.qty)}</td></tr>`)}</tbody></table></div>` : h`<p>No stock changes yet.</p>`);
  });
}

// ---------- categories ----------
async function manageCategories() {
  const rows = await api('GET', '/categories');
  openDialog('Categories', h`${rows.map((c, n) => h`<form class="cat-row" data-id="${c.id}">
      <button type="button" class="btn small" data-move="-1" ${n === 0 ? 'disabled' : ''} aria-label="Move ${c.name} up">↑</button>
      <button type="button" class="btn small" data-move="1" ${n === rows.length - 1 ? 'disabled' : ''} aria-label="Move ${c.name} down">↓</button>
      <input name="name" value="${c.name}" required maxlength="60" aria-label="Category name">
      ${state.sections && h`<select name="section" style="width:auto" aria-label="Section of ${c.name}">${options(SECTIONS, c.section)}</select>`}
      <span class="muted">${c.products} products</span>
      <button class="btn small">Rename</button>
      <button type="button" class="btn small danger" data-del ${c.products ? 'disabled title="Move or remove its products first"' : ''}>Delete</button></form>`)}
    <form class="cat-row" id="cat-add"><input name="name" required maxlength="60" placeholder="New category name" aria-label="New category name">
      ${state.sections && h`<select name="section" style="width:auto" aria-label="Section of the new category">${options(SECTIONS, section)}</select>`}
      <button class="btn primary">Add category</button></form>
    <p class="muted" style="margin:0">A category can be deleted when it has no products.</p>`);
  dialog.addEventListener('close', () => { if (state.user) refresh(); }, { once: true, signal: categoryDialog() });
  const save = (button, fn, message) => act(button, async () => { await fn(); await manageCategories(); toast(message); });
  for (const form of $$('.cat-row', dialog)) {
    const id = Number(form.dataset.id) || undefined;
    form.onsubmit = (e) => {
      e.preventDefault();
      const name = form.elements.name.value.trim();
      save(e.submitter, async () => {
        await api('POST', '/categories', { id, name, ...(form.elements.section && { section: form.elements.section.value }) });
        // Keep the renamed category selected on the New bill screen.
        if (id && category === rows.find((c) => c.id === id).name) category = name;
      }, id ? 'Category saved' : 'Category added');
    };
    $$('[data-move]', form).forEach((b) => {
      b.onclick = () => {
        const ids = rows.map((c) => c.id);
        const from = ids.indexOf(id);
        ids.splice(from + Number(b.dataset.move), 0, ids.splice(from, 1)[0]);
        save(b, () => api('POST', '/categories/order', { ids }), 'Order changed');
      };
    });
    // Moving a category between Printing and Shop items saves straight away.
    if (id && form.elements.section) form.elements.section.onchange = () => form.requestSubmit();
    const del = $('[data-del]', form);
    if (del) del.onclick = () => { if (confirm('Delete this category?')) save(del, () => api('DELETE', `/categories/${id}`), 'Category deleted'); };
  }
}
// ---------- sections ----------
async function manageSections() {
  const rows = await api('GET', '/sections');
  openDialog('Sections', h`<p class="muted" style="margin:0">A section is a part of your shop on the New bill screen, like Printing or Shop items. Add your own, for example Photo studio or Laminating. Then choose it when you add a product or a category.</p>
    ${rows.map((x) => h`<form class="cat-row" data-key="${x.key}"><input name="name" value="${x.name}" required maxlength="40" aria-label="Section name">
      <span class="muted">${x.categories} categories</span><button class="btn small">Rename</button>
      <button type="button" class="btn small danger" data-del ${x.categories || x.key === 'print' || x.key === 'goods' ? 'disabled title="Built-in, or it still has categories"' : ''}>Delete</button></form>`)}
    <form class="cat-row" id="sec-add"><input name="name" required maxlength="40" placeholder="New section name" aria-label="New section name"><button class="btn primary">Add section</button></form>`);
  dialog.addEventListener('close', () => { if (state.user) start(); }, { once: true, signal: categoryDialog() });
  const save = (button, fn, message) => act(button, async () => { await fn(); await manageSections(); toast(message); });
  for (const form of $$('.cat-row', dialog)) {
    const key = form.dataset.key;
    form.onsubmit = (e) => {
      e.preventDefault();
      save(e.submitter, () => api('POST', '/sections', { key, name: form.elements.name.value.trim() }), key ? 'Section saved' : 'Section added');
    };
    const del = $('[data-del]', form);
    if (del) del.onclick = () => { if (confirm('Delete this section?')) save(del, () => api('POST', '/sections/remove', { key }), 'Section deleted'); };
  }
}
// ---------- combos ----------
async function manageCombos() {
  const [rows, products] = await Promise.all([api('GET', '/combos'), api('GET', '/products')]);
  const name = (id) => products.find((p) => p.id === id)?.name;
  openDialog('Combos', h`<p class="muted" style="margin:0">A combo puts all the parts of one kind of job on the bill with one tap, for example
      a bookmark = printing + cutting. On the bill you can still change the quantity or price of every part.</p>
    ${rows.map((c) => h`<div class="cat-row"><b style="flex:1">${c.name}</b><span class="muted" style="white-space:normal">${c.items.map((i) => `${name(i.product_id)} × ${qtyText(i.qty)}`).join(' + ')}</span>
      <button class="btn small" data-edit="${c.id}">Edit</button></div>`)}
    ${!rows.length && h`<p class="muted" style="margin:0">No combos yet.</p>`}
    <div><button class="btn primary" id="new-combo">New combo</button></div>`);
  const form = (c) => comboForm(c, products);
  $('#new-combo', dialog).onclick = () => form({ items: [{}, {}] });
  $$('[data-edit]', dialog).forEach((b) => { b.onclick = () => form(rows.find((c) => c.id === Number(b.dataset.edit))); });
}
async function comboForm(c, products) {
  const categories = await api('GET', '/categories');
  const printing = new Set(categories.filter((k) => k.section === 'print').map((k) => k.name));
  const part = (i = {}) => h`<div class="two part"><label>Item<select data-product><option value="">Choose an item</option>
      ${products.filter((p) => printing.has(p.category) || p.id === i.product_id).map((p) => h`<option value="${p.id}" ${p.id === i.product_id ? 'selected' : ''}>${p.name}</option>`)}</select></label>
    <label>Quantity (change it on the bill)<input data-qty inputmode="decimal" value="${i.qty ?? 1}"></label></div>`;
  const back = async () => { if (state.view === 'pos') refresh(); await manageCombos(); return 'keep'; };
  openForm(c.id ? 'Edit combo' : 'New combo', h`<label>Name of the job<input name="name" required maxlength="100" value="${c.name}" placeholder="Bookmark, Sticker, Book printing"></label>
    <p class="muted" style="margin:0">Add each part of the job: the printing, the cutting, binding. Leave a part empty to skip it.</p>
    <div id="parts">${[...c.items, {}].map(part)}</div>
    <div><button type="button" class="btn small" id="more-part">Add another part</button>
      ${c.id && h`<button type="button" class="btn small danger" id="del-combo">Delete combo</button>`}</div>`, async (v, el) => {
    const items = $$('.part', el).map((r) => ({ product_id: Number($('[data-product]', r).value), qty: num($('[data-qty]', r).value) })).filter((i) => i.product_id);
    if (items.some((i) => !(i.qty > 0))) throw new Error('Each part needs a quantity');
    if (!items.length) throw new Error('Choose at least one item');
    await api('POST', '/combos', { id: c.id, name: v.name, items });
    toast('Combo saved');
    dialog.close();
    return back();
  });
  $('#more-part').onclick = () => $('#parts').insertAdjacentHTML('beforeend', esc(part()));
  if (c.id) {
    $('#del-combo').onclick = (e) => {
      if (confirm(`Delete the combo ${c.name}? Old bills are not changed.`)) act(e.target, async () => { await api('DELETE', `/combos/${c.id}`); dialog.close(); await back(); });
    };
  }
}
// The dialog is redrawn after each change; only its latest close listener should stay.
let categoryAbort;
function categoryDialog() {
  categoryAbort?.abort();
  categoryAbort = new AbortController();
  return categoryAbort.signal;
}

// ---------- products ----------
const productFilter = { q: '', category: 'All' };
async function viewProducts(main) {
  const [rows, materials, categories] = await Promise.all([api('GET', '/products'), api('GET', '/materials'), api('GET', '/categories')]);
  const names = categories.map((c) => c.name);
  if (!names.includes(productFilter.category)) productFilter.category = 'All';
  rows.sort((a, b) => names.indexOf(a.category) - names.indexOf(b.category) || a.id - b.id);
  render(main, h`<div class="head"><h1>Products and prices</h1><input type="search" id="q" placeholder="Scan or search" value="${productFilter.q}" aria-label="Search products">
      <select id="category" aria-label="Category">${options(Object.fromEntries(['All', ...names].map((n) => [n, n === 'All' ? 'All categories' : n])), productFilter.category)}</select>
      <button class="btn" id="cats">Edit categories</button>${state.sections && isAdmin() && h`<button class="btn" id="secs">Sections</button>`}<button class="btn" id="import">Import from Excel</button>${state.sections && h`<button class="btn" id="combos">Combos</button>`}${state.returns && h`<button class="btn" id="stickers">Print stickers</button>`}<button class="btn primary" id="add">Add product</button></div>
    <div id="list"></div>`);
  const draw = () => {
    const words = productFilter.q.toLowerCase().split(/\s+/).filter(Boolean);
    const found = rows.filter((p) => (productFilter.category === 'All' || p.category === productFilter.category)
      && words.every((w) => p.name.toLowerCase().includes(w) || (p.barcodes || []).some((c) => c.toLowerCase().includes(w))));
    render($('#list', main), h`<div class="table-wrap"><table><thead><tr><th>Product</th><th>Category</th><th class="n">Cost</th><th class="n">Price</th><th>Bulk prices</th><th>Stock</th></tr></thead>
      <tbody>${found.slice(0, 200).map((p) => h`<tr class="click" data-edit="${p.id}"><td><button class="link">${p.name}</button><div class="muted">${(p.barcodes || []).join(', ')}</div></td><td>${p.category}</td>
      <td class="n">${p.cost > 0 ? amount(p.cost) : '-'}</td><td class="n">${amount(p.price)}${p.pricing === 'sqft' && ' / sq.ft'}${p.discount_pct > 0 && h`<div><span class="tag ok">${p.discount_pct}% off</span></div>`}</td><td>${p.tiers.map((t) => `${qtyText(t.min_qty)}+: ${amount(t.price)}`).join(', ')}</td>
      <td>${p.own_stock ? h`${qtyText(p.stock)} ${p.stock <= p.low_level && h`<span class="tag low">Low</span>`}` : h`<span class="muted">${materials.find((m) => m.id === p.material_id)?.name}</span>`}</td></tr>`)}</tbody></table></div>
      ${found.length > 200 ? h`<p class="muted">Showing 200 of ${found.length}. Scan or search to find the others.</p>` : !found.length && h`<p class="muted">Nothing found.</p>`}`);
  };
  draw();
  $('#q', main).oninput = (e) => { productFilter.q = e.target.value; draw(); };
  $('#category', main).onchange = (e) => { productFilter.category = e.target.value; draw(); };
  const tierRow = (t = {}) => h`<div class="two tier"><label>From quantity<input data-min inputmode="decimal" value="${t.min_qty}"></label>
    <label>Price each<input data-price inputmode="decimal" value="${t.price != null && plain(t.price)}"></label></div>`;
  const form = (p = { tiers: [], own_stock: true, category: productFilter.category }) => {
    const shared = materials.filter((m) => !m.product_id);
    const uses = p.own_stock ? 'own' : p.material_id || '';
    // The section is chosen here; the category list shows only the categories of that section.
    const inMySection = (sec) => categories.filter((c) => !state.sections || c.section === sec).map((c) => c.name);
    const mySection = categories.find((c) => c.name === p.category)?.section || section;
    openForm(p.id ? 'Edit product' : 'Add product', h`<label>Name<input name="name" required value="${p.name}"></label>
      <label>Barcode, optional (scan it now; one per line if there are several)<textarea name="barcodes" data-scan rows="2" placeholder="No barcode? Leave empty">${(p.barcodes || []).join('\n')}</textarea></label>
      <div class="two">${state.sections && h`<label>Section<select name="section">${options(SECTIONS, mySection)}</select></label>`}
        <label>Category<select name="category" required>${options(Object.fromEntries(inMySection(mySection).map((n) => [n, n])), p.category)}</select></label>
        <label>Price is for<select name="pricing">${options({ unit: 'Each piece or page', sqft: 'Square foot (width × height)' }, p.pricing)}</select></label>
        <label>Selling price<input name="price" inputmode="decimal" required value="${p.price != null && plain(p.price)}"></label>
        <label>Cost price (to see profit)<input name="cost" inputmode="decimal" value="${p.cost > 0 && plain(p.cost)}"></label>
        <label>Discount % (optional)<input name="discount_pct" inputmode="decimal" value="${p.discount_pct > 0 && p.discount_pct}" placeholder="0"></label></div>
      <label>Stock<select name="uses">${options({ own: 'Count this item (books, pens, other goods)', '': 'Do not count (services)' }, uses)}
        <optgroup label="Uses up a shared material">${options(Object.fromEntries(shared.map((m) => [m.id, `${m.name} (${m.unit})`])), uses)}</optgroup></select></label>
      <div class="two" data-for="own">${p.own_stock && p.id ? h`<p class="muted" style="margin:0;align-self:end">In stock: ${qtyText(p.stock)}. Change it in Stock or Receive goods.</p>` : h`<label>In stock now<input name="stock" inputmode="decimal"></label>`}
        <label>Warn when stock is at or below<input name="low_level" inputmode="decimal" value="${p.low_level ?? 0}"></label></div>
      <label data-for="shared">Material used for 1 piece or sq.ft<input name="material_per_unit" inputmode="decimal" value="${!p.own_stock && p.material_id ? p.material_per_unit : 1}"></label>
      <details ${p.tiers.length || p.min_charge ? 'open' : ''}><summary>Bulk prices and minimum charge</summary><div id="tiers">${[...p.tiers, {}].map(tierRow)}</div>
        <button type="button" class="btn small" id="more" style="margin:8px 0">Add another bulk price</button>
        <label>Minimum charge per line<input name="min_charge" inputmode="decimal" value="${plain(p.min_charge || 0)}"></label></details>
      ${p.id && h`<div>${state.returns && h`<button type="button" class="btn small" id="sticker">Print stickers</button> `}<button type="button" class="btn small danger" id="del">Remove product</button></div>`}`,
    async (v, el) => {
      const tiers = $$('.tier', el).map((r) => [$('[data-min]', r).value.trim(), $('[data-price]', r).value.trim()]).filter(([a, b]) => a || b);
      if (tiers.some(([a, b]) => !a || !b)) throw new Error('Each bulk price needs both a quantity and a price');
      await api('POST', '/products', {
        id: p.id, name: v.name, category: v.category, pricing: v.pricing, price: toCents(v.price), min_charge: toCents(v.min_charge), cost: toCents(v.cost), discount_pct: num(v.discount_pct.replace('%', '')),
        own_stock: v.uses === 'own', stock: num(v.stock || 0), low_level: num(v.low_level), barcodes: v.barcodes.split(/\s+/).filter(Boolean),
        material_id: Number(v.uses) || null, material_per_unit: num(v.material_per_unit),
        tiers: tiers.map(([a, b]) => ({ min_qty: num(a), price: toCents(b) })),
      });
      refresh();
    });
    const toggle = () => {
      const { value } = $('[name=uses]', dialog);
      $('[data-for=own]', dialog).hidden = value !== 'own';
      $('[data-for=shared]', dialog).hidden = value === 'own' || value === '';
    };
    $('[name=uses]', dialog).onchange = toggle;
    toggle();
    if (state.sections) {
      $('[name=section]', dialog).onchange = (e) => {
        const list = inMySection(e.target.value);
        $('[name=category]', dialog).innerHTML = esc(options(Object.fromEntries(list.map((n) => [n, n])), list[0]));
      };
    }
    $('#more').onclick = () => $('#tiers').insertAdjacentHTML('beforeend', esc(tierRow()));
    if (p.id) {
      if (state.returns) $('#sticker').onclick = (e) => act(e.target, () => stickers([{ id: p.id, count: 1 }]));
      $('#del').onclick = (e) => {
        if (confirm(`Remove ${p.name}? Old bills keep it.`)) act(e.target, async () => { await api('DELETE', `/products/${p.id}`); dialog.close(); refresh(); });
      };
    }
  };
  onScan = (code) => {
    const p = findByCode(rows, code);
    if (p) form(p); else act(null, () => quickItem(code, refresh));
  };
  $('#cats', main).onclick = (e) => act(e.target, manageCategories);
  if (state.sections && isAdmin()) $('#secs', main).onclick = (e) => act(e.target, manageSections);
  $('#import', main).onclick = importItems;
  if (state.sections) $('#combos', main).onclick = (e) => act(e.target, manageCombos);
  if (state.returns) $('#stickers', main).onclick = (e) => act(e.target, () => stickers());
  $('#add', main).onclick = () => form();
  $('#list', main).onclick = (e) => { const r = e.target.closest('[data-edit]'); if (r) form(rows.find((p) => p.id === Number(r.dataset.edit))); };
}

// Copying cells in Excel gives lines of text with tabs between the columns.
function importItems() {
  openForm('Import items from Excel', h`<p style="margin:0">In Excel, put the columns in this order, then copy the cells and paste them below:<br>
      <b>Barcode, Name, Category, Selling price, Cost price, Stock</b></p>
    <p class="muted" style="margin:0">Barcode, cost and stock can be empty. New categories are created. Items already here are skipped.
      In Excel, set the barcode column to the Number format with 0 decimal places, or long codes are cut to 4.79E+12.</p>
    <label>Paste here<textarea name="rows" rows="9" required style="white-space:pre;overflow-x:auto"></textarea></label>`, async (v) => {
    const lines = v.rows.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.split('\t').map((c) => c.trim()));
    if (/barcode|name/i.test(lines[0].slice(0, 2).join(' ')) && Number.isNaN(num(lines[0][3] || 'x'))) lines.shift();
    const rows = lines.map(([barcode = '', name = '', group = '', price = '', cost = '', stock = ''], n) => {
      const bad = (what) => { throw new Error(`Row ${n + 1} (${name || barcode}): ${what}`); };
      if (/^\d(\.\d+)?E\+\d+$/i.test(barcode)) bad('Excel shortened the barcode. Change that column to Number with 0 decimals and copy again.');
      if (!price || !(num(price) >= 0)) bad('the selling price is not a number');
      if (!(num(cost) >= 0) || !(num(stock) >= 0)) bad('the cost or stock is not a number');
      return { barcode: barcode.replace(/\s/g, ''), name, category: group || 'Pens & Stationery', price: toCents(price), cost: toCents(cost), stock: num(stock) };
    });
    const r = await api('POST', '/products/import', { rows });
    refresh();
    toast(`${r.added} items added${r.skipped ? `, ${r.skipped} already here` : ''}`);
  }, 'Import');
}

// ---------- receive goods ----------
const newIntake = () => ({ items: [], supplier: '', method: '' });
let intake = newIntake();
async function viewReceive(main) {
  let products = await api('GET', '/products');
  render(main, h`<div class="head"><h1>Receive goods</h1></div>
    <div class="card"><label>Scan each item, or search by name and press Enter<input id="q" type="search" autocomplete="off"></label><div class="cats" id="hits" style="margin:8px 0 0"></div></div>
    <div id="list"></div>
    <div class="card intake-end"><label>Supplier or bill number<input id="supplier" value="${intake.supplier}"></label>
      <label>Record payment as an expense<select id="method"><option value="">No, not paid now</option>${options(METHOD, intake.method)}</select></label>
      <div class="sum total"><span>Total cost</span><span id="sum"></span></div><button class="btn primary big" id="save">Add to stock</button></div>`);
  const q = $('#q', main);
  const goods = () => products.filter((p) => p.own_stock);
  const hits = () => {
    const words = q.value.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? goods().filter((p) => words.every((w) => p.name.toLowerCase().includes(w))).slice(0, 8) : [];
  };
  const total = () => intake.items.reduce((s, i) => s + Math.round(i.cost * i.qty), 0);
  const drawTotal = () => { $('#sum', main).textContent = money(total() || 0); };
  const draw = () => {
    render($('#list', main), intake.items.length ? h`<div class="table-wrap"><table><thead><tr><th>Item</th><th class="n">In stock</th><th class="n">Quantity received</th><th class="n">Cost each</th><th class="n">Selling price</th><th></th></tr></thead>
      <tbody>${intake.items.map((i, n) => h`<tr data-i="${n}"><td><b>${i.name}</b></td><td class="n">${qtyText(i.stock)}</td>
        ${['qty', 'cost', 'price'].map((f) => h`<td class="n"><input class="cell" inputmode="decimal" data-f="${f}" value="${f === 'qty' ? i.qty : plain(i[f])}" aria-label="${f} of ${i.name}"></td>`)}
        <td><button class="x" data-remove aria-label="Remove ${i.name}">×</button></td></tr>`)}</tbody></table></div>` : h`<div class="card empty">Scan the first item. Scanning the same item again adds one more.</div>`);
    drawTotal();
  };
  const add = (p) => {
    if (!p.own_stock) { errorSound(); toast(`${p.name} is not set to count its own stock. Change it in Products.`, true); return; }
    const line = intake.items.find((i) => i.id === p.id);
    if (line) line.qty += 1; else intake.items.unshift({ id: p.id, name: p.name, stock: p.stock, qty: 1, cost: p.cost, price: p.price });
    q.value = '';
    render($('#hits', main), '');
    draw();
    q.focus();
  };
  const scan = (code) => act(null, async () => {
    const p = findByCode(products, code);
    if (p) return add(p);
    errorSound();
    await quickItem(code, async (id) => { products = await api('GET', '/products'); add(products.find((x) => x.id === id)); }, false);
  });
  onScan = scan;
  q.oninput = () => render($('#hits', main), hits().map((p) => h`<button data-add="${p.id}">${p.name}</button>`));
  q.onkeydown = (e) => {
    if (e.key !== 'Enter' || !q.value.trim()) return;
    if (findByCode(products, q.value.trim()) || /^\d{8,14}$/.test(q.value.trim())) scan(q.value.trim());
    else if (hits()[0]) add(hits()[0]);
  };
  $('#hits', main).onclick = (e) => { const b = e.target.closest('[data-add]'); if (b) add(products.find((p) => p.id === Number(b.dataset.add))); };
  $('#list', main).oninput = (e) => {
    const { f } = e.target.dataset;
    intake.items[e.target.closest('tr').dataset.i][f] = f === 'qty' ? num(e.target.value) : toCents(e.target.value);
    drawTotal();
  };
  $('#list', main).onclick = (e) => { const b = e.target.closest('[data-remove]'); if (b) { intake.items.splice(b.closest('tr').dataset.i, 1); draw(); } };
  $('#supplier', main).oninput = (e) => { intake.supplier = e.target.value; };
  $('#method', main).onchange = (e) => { intake.method = e.target.value; };
  $('#save', main).onclick = (e) => act(e.target, async () => {
    if (!intake.items.length) throw new Error('Scan at least one item');
    await api('POST', '/receive', {
      supplier: intake.supplier, method: intake.method || null,
      items: intake.items.map((i) => ({ product_id: i.id, qty: i.qty, cost: i.cost, price: i.price })),
    });
    const n = intake.items.length;
    // Goods that came without a barcode need stickers: one for each piece received.
    const bare = intake.items.filter((i) => !products.find((p) => p.id === i.id)?.barcodes.length).map((i) => ({ id: i.id, count: Math.max(1, Math.round(i.qty)) }));
    intake = newIntake();
    refresh();
    toast(`${n} item${n === 1 ? '' : 's'} added to stock`);
    if (state.returns && bare.length) await stickers(bare);
  });
  draw();
  q.focus();
}

// ---------- reports ----------
const reportRange = { from: isoDate(), to: isoDate() };
async function viewReports(main) {
  const r = await api('GET', `/reports?${new URLSearchParams(reportRange)}`);
  const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
  render(main, h`<div class="head"><h1>Reports</h1><button class="btn small" data-range="today">Today</button><button class="btn small" data-range="month">This month</button>${rangeFields(reportRange)}</div>
    <div class="stats"><div class="card">Sales<b>${amount(r.sales.total)}</b><span class="muted">${r.sales.bills} bills, discount ${amount(r.sales.discount + (r.itemDiscount || 0))}</span></div>
      <div class="card">Money received<b>${amount(sum(r.received))}</b><span class="muted">Includes old balances paid</span></div>
      <div class="card">Profit on goods<b>${amount(r.goods.sales - r.goods.cost)}</b><span class="muted">Items with a cost price, before bill discounts</span></div>
      <div class="card">Expenses<b>${amount(sum(r.expenses))}</b></div>
      <div class="card">Customers owe (all dates)<b>${amount(r.outstanding)}</b></div></div>
    <div class="table-wrap"><table><thead><tr><th>Paid by</th><th class="n">Received</th><th class="n">Expenses</th><th class="n">Net</th></tr></thead>
      <tbody>${Object.entries(METHOD).map(([k, v]) => h`<tr><td>${v}</td><td class="n">${amount(r.received[k])}</td><td class="n">${amount(r.expenses[k])}</td><td class="n"><b>${amount(r.received[k] - r.expenses[k])}</b></td></tr>`)}</tbody></table></div>
    <p class="muted">At closing time, cash in the drawer should be your opening cash plus the Cash net amount.</p>
    <div class="cols"><div class="table-wrap"><table><thead><tr><th>Product (before bill discount)</th><th class="n">Quantity</th><th class="n">Sales</th><th class="n">Profit</th></tr></thead>
      <tbody>${r.items.length ? r.items.map((i) => h`<tr><td>${i.name}</td><td class="n">${qtyText(i.qty)}</td><td class="n">${amount(i.total)}</td><td class="n">${i.cost > 0 ? amount(i.total - i.cost) : '-'}</td></tr>`) : h`<tr><td colspan="4" class="empty">No sales in these dates.</td></tr>`}</tbody></table></div>
    <div class="table-wrap"><table><thead><tr><th>Day</th><th class="n">Bills</th><th class="n">Sales</th></tr></thead>
      <tbody>${r.days.length ? r.days.map((d) => h`<tr><td>${d.day}</td><td class="n">${d.bills}</td><td class="n">${amount(d.total)}</td></tr>`) : h`<tr><td colspan="3" class="empty">No sales in these dates.</td></tr>`}</tbody></table></div></div>`);
  bindRange(main, reportRange);
  $$('[data-range]', main).forEach((b) => {
    b.onclick = () => { Object.assign(reportRange, { from: b.dataset.range === 'today' ? isoDate() : monthStart(), to: isoDate() }); refresh(); };
  });
}

// ---------- settings ----------
async function viewSettings(main) {
  const users = await api('GET', '/users');
  const s = state.settings;
  render(main, h`<div class="head"><h1>Settings</h1></div><div class="cols"><form class="card dlg" id="shop"><h2 style="margin:0">Shop and bill</h2>
      <label>Shop name<input name="shop_name" required value="${s.shop_name}"></label><label>Address<textarea name="address" rows="2">${s.address}</textarea></label>
      <label>Phone<input name="phone" value="${s.phone}"></label><label>Message at the bottom of the bill<input name="footer" value="${s.footer}"></label>
      <div class="two"><label>Currency<input name="currency" required value="${s.currency}"></label>
        <label>Bill paper<select name="paper">${options({ '80mm': '80mm roll (thermal printer)', A4: 'A4 sheet' }, s.paper)}</select></label></div>
      <div><button class="btn primary">Save</button></div></form>
    <div><div class="card"><h2>Users</h2><table><tbody>${users.map((u) => h`<tr><td><b>${u.name}</b><div class="muted">${u.username}</div></td>
        <td>${u.role === 'admin' ? 'Admin' : 'Cashier'} ${!u.active && h`<span class="tag void">Blocked</span>`}</td><td class="n"><button class="btn small" data-user="${u.id}">Edit</button></td></tr>`)}</tbody></table>
        <p class="muted">Cashiers cannot see reports, change products, cancel bills or open settings.</p><button class="btn" id="add">Add user</button>
        <button class="btn" id="recovery">New recovery code</button><p class="muted" id="recovery-info" style="margin-bottom:0"></p></div>
      <form class="card" id="license" ${state.hosted && 'hidden'}><h2>License</h2><p>${{ active: `Active. Support until ${state.license.until}.`, expired: `Support ended on ${state.license.until}. Everything still works. Renew to get updates and help.`,
    trial: `Trial: ${state.license.daysLeft} days left.`, ended: 'The trial has ended. New bills need a license key. Old bills, payments and backups still work.' }[state.license.status]}<br>
        Computer ID: <b style="user-select:all" id="computer-id"></b></p>
        <label>License key<textarea name="key" rows="3" required></textarea></label><p><button class="btn">Activate</button></p></form>
      <div class="card"><h2>Backup</h2><div id="backup-info" ${state.hosted && 'hidden'}></div>
        ${state.hosted && h`<p>The server keeps a backup every day. You can also keep your own copy.</p>`}
        <a class="btn" style="text-decoration:none;color:inherit" href="/api/backup" download>Download backup</a></div></div></div>`);
  act(null, async () => { $('#computer-id').textContent = (await api('GET', '/help')).computerId; });
  $('#license').onsubmit = (e) => {
    e.preventDefault();
    act($('button', e.target), async () => {
      state.license = await api('POST', '/license', { key: e.target.elements.key.value });
      shell();
      toast('License activated');
    });
  };
  const drawBackup = (b) => {
    render($('#backup-info'), h`<p>${b.folder ? h`Google Drive folder: <b>${b.folder}</b><br>${b.time ? `Last copied: ${b.time.slice(0, 16)}` : 'Not copied yet'}`
      : h`<span class="tag low">Google Drive not found</span> Install Google Drive for desktop on this computer and sign in. The POS then finds it by itself.`}</p>
      ${b.error && h`<p class="owe">Backup problem: ${b.error}</p>`}
      <p class="muted">A backup is saved within 2 minutes of any change, on this computer (data\\backups) and in the folder above. The last 30 days are kept.</p>
      <div class="actions" style="margin-bottom:8px"><button class="btn" id="b-now">Back up now</button><button class="btn" id="b-folder">Change folder</button></div>`);
    $('#b-now').onclick = (e) => act(e.target, async () => {
      const r = await api('POST', '/backup-now', {});
      drawBackup(r);
      if (r.error) throw new Error(`Backup problem: ${r.error}`);
      toast(r.folder ? 'Backup copied to the Google Drive folder' : 'Backup saved on this computer only');
    });
    $('#b-folder').onclick = () => openForm('Backup folder', h`<label>Folder path<input name="folder" value="${b.custom}" placeholder="G:\\My Drive\\POS Backup"></label>
      <p class="muted" style="margin:0">Leave empty to find Google Drive automatically.</p>`, async (v) => { drawBackup(await api('POST', '/backup-folder', v)); });
  };
  act(null, async () => drawBackup(await api('GET', '/backup-status')));
  $('#recovery').onclick = (e) => {
    if (confirm('Make a new recovery code? The old one will stop working.')) {
      act(e.target, async () => { const r = await api('POST', '/recovery', {}); refresh(); showRecoveryCode(r.recoveryCode); });
    }
  };
  act(null, async () => {
    const r = await api('GET', '/recovery');
    render($('#recovery-info'), r.exists ? 'A recovery code is set. It is needed if you forget the admin password.'
      : h`<span class="tag low">No recovery code</span> Make one now, so you can get in if you forget the admin password.`);
  });
  main.insertAdjacentHTML('beforeend', esc(h`<p class="muted">Version ${state.version}</p>`));
  $('#shop').onsubmit = (e) => {
    e.preventDefault();
    act($('button', e.target), async () => {
      state.settings = await api('POST', '/settings', Object.fromEntries(new FormData(e.target)));
      shell();
      toast('Settings saved');
    });
  };
  const form = (u = {}) => openForm(u.id ? 'Edit user' : 'Add user', h`<label>Name<input name="name" required value="${u.name}"></label>
    <label>Username<input name="username" required value="${u.username}" autocomplete="off"></label>
    <label>${u.id ? 'New temporary password (leave empty to keep)' : 'Temporary password (at least 6 characters)'}<input type="password" name="password" autocomplete="new-password" ${u.id ? '' : 'required'}></label>
    <label class="check"><input type="checkbox" name="must_change" checked> They choose their own password when they next log in</label>
    <label>Role<select name="role">${options({ cashier: 'Cashier', admin: 'Admin' }, u.role)}</select></label>
    ${state.mail && (u.id === state.user.id ? h`<p class="muted" style="margin:0">Your email: ${u.email || 'none'}. Only your seller can change it.</p>` : h`<label>Email (their own, optional)<input type="email" name="email" value="${u.email}" autocomplete="off"></label>
      <label class="check"><input type="checkbox" name="email_login" ${u.email_login ? 'checked' : ''}> Ask for a code sent to this email when they log in</label>`)}
    ${u.id && h`<label class="check"><input type="checkbox" name="blocked" ${u.active ? '' : 'checked'}> Block this user from logging in</label>`}`,
  async (v) => { await api('POST', '/users', { ...v, id: u.id, active: !v.blocked, email_login: !!v.email_login }); refresh(); });
  $('#add', main).onclick = () => form();
  $$('[data-user]', main).forEach((b) => { b.onclick = () => form(users.find((u) => u.id === Number(b.dataset.user))); });
}

document.addEventListener('keydown', (e) => {
  if (!state.user || dialog.open || state.view !== 'pos') return;
  if (e.key === 'F2') { e.preventDefault(); $('#find')?.focus(); }
  if (e.key === 'F8') { e.preventDefault(); $('#save-only')?.click(); }
  if (e.key === 'F9') { e.preventDefault(); $('#save')?.click(); }
});
start().catch((e) => toast(e.message, true));
