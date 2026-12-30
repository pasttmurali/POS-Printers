const $ = (s, root = document) => root.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const app = $('#app');
const dialog = $('#dialog');
let domain = 'localhost';
let mail = false;

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, { method, headers: body && { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json();
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error(json.error); }
  if (!res.ok) throw new Error(json.error);
  domain = json.domain;
  mail = json.mail;
  return json.data;
}
const mainUrl = () => `${location.protocol}//${domain}${location.port && `:${location.port}`}`;
const field = (label, name, value = '', type = 'text', extra = 'required') =>
  `<label>${label}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}></label>`;

function form(title, fields, save, label = 'Save') {
  dialog.innerHTML = `<div class="dlg"><div class="dlg-head"><h2>${esc(title)}</h2><button class="x" type="button" aria-label="Close">×</button></div>
    <form class="dlg" style="padding:0">${fields}<p class="error"></p><div class="actions"><button class="btn primary">${label}</button></div></form></div>`;
  $('.x', dialog).onclick = () => dialog.close();
  $('form', dialog).onsubmit = async (e) => {
    e.preventDefault();
    try {
      const result = await save(Object.fromEntries(new FormData(e.target)));
      dialog.close();
      await showShops();
      if (result?.password) showCredentials(result);
    } catch (err) { $('.error', dialog).textContent = err.message; }
  };
  dialog.showModal();
}

// The seller sends these details to the shop. The temporary password is shown only now.
function showCredentials(r) {
  const message = `Your POS is ready.\nAddress: ${mainUrl()}\nLogin: ${r.login}\nTemporary password: ${r.password}\nYou will be asked to choose your own password when you first log in. This temporary password works for 3 days.`;
  let phone = String(r.phone || '').replace(/\D/g, '');
  if (/^0\d{9}$/.test(phone)) phone = `94${phone.slice(1)}`;
  dialog.innerHTML = `<div class="dlg"><div class="dlg-head"><h2>Send this to ${esc(r.name)}</h2><button class="x" type="button" aria-label="Close">×</button></div>
    <p style="margin:0">The temporary password is shown only now. The shop owner must choose their own at the first login.</p>
    <textarea rows="6" readonly style="user-select:all">${esc(message)}</textarea>
    <div class="actions"><button class="btn primary" id="copy">Copy</button>${phone.length >= 10 ? `<a class="btn" style="text-decoration:none;color:inherit" target="_blank" rel="noopener" href="https://wa.me/${phone}?text=${encodeURIComponent(message)}">Send on WhatsApp</a>` : ''}</div></div>`;
  $('.x', dialog).onclick = () => dialog.close();
  $('#copy', dialog).onclick = async () => { await navigator.clipboard.writeText(message); $('#copy', dialog).textContent = 'Copied'; };
  dialog.showModal();
}

function showLogin() {
  dialog.close();
  app.innerHTML = `<form class="card dlg" style="max-width:340px;margin:80px auto"><h2 style="margin:0">Seller login</h2>
    ${field('Password', 'password', '', 'password', 'required autofocus')}<p class="error"></p><button class="btn primary">Log in</button></form>`;
  $('form', app).onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api('POST', '/login', Object.fromEntries(new FormData(e.target)));
      await showShops();
    } catch (err) { $('.error', app).textContent = err.message; }
  };
}

async function showShops() {
  const shops = await api('GET', '/shops');
  const day = new Date().toLocaleDateString('en-CA');
  const status = (s) => (s.suspended ? '<span class="tag void">Paused</span>' : s.paid_until && s.paid_until < day ? '<span class="tag low">Due</span>' : '');
  app.innerHTML = `<div class="head"><h1>Shops (${shops.length})</h1><a class="btn" style="text-decoration:none;color:inherit" href="${esc(mainUrl())}" target="_blank" rel="noopener">Open ${esc(mainUrl())}</a><button class="btn" id="password">Change password</button>
      <button class="btn" id="logout">Log out</button><button class="btn primary" id="add">Add shop</button></div>
    ${shops.length ? `<div class="table-wrap"><table><thead><tr><th>Shop</th><th>Login name / email</th><th>Paid until</th><th>Users</th><th>Last used</th><th></th></tr></thead><tbody>
      ${shops.map((s, n) => `<tr><td><b>${esc(s.name)}</b><div class="muted">${esc(s.phone)}</div></td>
        <td>${s.admins.map((u) => `<b style="user-select:all">${esc(u)}@${esc(s.slug)}</b>`).join('<br>')}<div class="muted">${s.email ? `${esc(s.email)}${s.codes_off ? ' <span class="tag low">Codes paused</span>' : ''}` : 'No email'}</div></td>
        <td>${esc(s.paid_until || '-')} ${status(s)}</td><td>${s.users} ${s.waiting.map((w) => `<span class="tag ${w.expired ? 'void' : 'low'}">${w.expired ? 'Temp password expired' : 'Not logged in yet'}</span>`).join('')}</td><td>${esc(s.last_used || 'Never')}</td>
        <td class="n"><button class="btn small" data-edit="${n}">Edit</button> <button class="btn small" data-reset="${n}">Reset password</button></td></tr>`).join('')}
      </tbody></table></div>` : '<div class="card empty">No shops yet. Add the first one.</div>'}`;
  if (!mail) app.insertAdjacentHTML('afterbegin', '<p class="card" style="margin:0 0 12px;color:var(--warn)">Email codes are OFF: the server has no SMTP account set (SMTP_HOST, SMTP_USER, SMTP_PASS, SMTP_FROM). Shops log in with the password only.</p>');
  $('#logout').onclick = async () => { await api('POST', '/logout', {}); showLogin(); };
  $('#add').onclick = () => form('Add shop', `${field('Shop name', 'name')}
    ${field('Shop code: small letters or numbers. Users log in as username@code, for example admin@code', 'slug', '', 'text', 'required maxlength="30"')}
    ${field('Owner name', 'owner')}${field('Owner email (login codes are sent here)', 'email', '', 'email', '')}${field('Phone', 'phone', '', 'tel', '')}${field('Admin username', 'username', 'admin')}
    ${field('Temporary password (leave empty to make one)', 'password', '', 'text', 'minlength="6" autocomplete="off"')}
    ${field('Paid until (leave empty for no date)', 'paid_until', '', 'date', '')}`, (v) => api('POST', '/shops', v), 'Create shop');
  $('#password').onclick = () => form('Change your password', `${field('Current password', 'current', '', 'password')}
    ${field('New password', 'password', '', 'password', 'required minlength="6"')}`, (v) => api('POST', '/password', v));
  app.querySelectorAll('[data-edit]').forEach((b) => {
    const s = shops[b.dataset.edit];
    b.onclick = () => form(`Edit ${s.name}`, `${field('Shop name', 'name', s.name)}${field('Phone', 'phone', s.phone, 'tel', '')}
      ${field('Paid until', 'paid_until', s.paid_until, 'date', '')}
      ${field('Owner email (login codes are sent here)', 'email', s.email, 'email', '')}
      <label class="check"><input type="checkbox" name="codes_off" ${s.codes_off ? 'checked' : ''}> Pause email codes for this shop (emergency: the owner cannot open their mailbox)</label>
      <label class="check"><input type="checkbox" name="suspended" ${s.suspended ? 'checked' : ''}> Pause this shop (nobody there can use the POS; data is kept)</label>`,
    (v) => api('POST', '/update', { ...v, slug: s.slug, suspended: !!v.suspended, codes_off: !!v.codes_off }));
  });
  app.querySelectorAll('[data-reset]').forEach((b) => {
    const s = shops[b.dataset.reset];
    b.onclick = () => form(`Reset an admin password: ${s.name}`, `<label>Admin<select name="username">${s.admins.map((u) => `<option>${esc(u)}</option>`).join('')}</select></label>
      ${field('Temporary password (leave empty to make one)', 'password', '', 'text', 'minlength="6" autocomplete="off"')}`, (v) => api('POST', '/reset', { ...v, slug: s.slug }), 'Reset');
  });
}

showShops().catch(() => {});
