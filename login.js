/* Halaman login dashboard (mode online).
 * Password tidak diperiksa di sini: akun disimpan di browser lalu dashboard menyambung ke EMQX Cloud,
 * dan broker yang menerima atau menolak. Kalau ditolak, dashboard kembali ke halaman ini dengan ?err=.
 * Tanpa "Ingat saya" akun disimpan di sessionStorage (hilang saat tab ditutup).
 */
'use strict';
const CRED_KEY = 'boost-mqtt-cred';   // sama dengan app.js
const LAST_KEY = 'boost-mqtt-last';   // username terakhir (tanpa password), untuk mengisi form
const CFG = Object.assign({ mqttHost: '' }, window.BOOST_CONFIG || {});
const $ = (id) => document.getElementById(id);
const QS = new URLSearchParams(location.search);
// Di https (GitHub Pages) dashboard otomatis mode online; di http lokal perlu ?mqtt
const DEST = 'index.html' + (location.protocol === 'https:' ? '' : '?mqtt');

const store = (s) => { try { return s(); } catch { return null; } };
const last = store(() => JSON.parse(localStorage.getItem(LAST_KEY) || 'null')) || {};

$('l-host').value = last.host || CFG.mqttHost || '';
$('l-user').value = last.user || '';
$('l-viewer').checked = !!last.viewer;
$('l-remember').checked = !!store(() => localStorage.getItem(CRED_KEY));
function setAdv(open) {
  $('l-adv').hidden = !open;
  $('l-adv-btn').setAttribute('aria-expanded', String(open));
}
setAdv(!$('l-host').value || !!last.viewer);   // alamat kosong atau mode pantau: tampilkan pengaturan
$('l-adv-btn').onclick = () => {
  const open = $('l-adv').hidden;
  setAdv(open);
  if (open) $('l-host').focus();
};

const err = QS.get('err');
if (err) { $('l-err').textContent = err; $('l-err').hidden = false; }
($('l-user').value ? $('l-pass') : $('l-user')).focus();

$('l-show').onclick = () => {
  const show = $('l-pass').type === 'password';
  $('l-pass').type = show ? 'text' : 'password';
  $('l-show').setAttribute('aria-pressed', String(show));
  $('l-show').setAttribute('aria-label', show ? 'Sembunyikan password' : 'Tampilkan password');
  $('l-pass').focus();
};

$('login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = {
    host: $('l-host').value.trim().replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, ''),
    user: $('l-user').value.trim(),
    pass: $('l-pass').value,
    viewer: $('l-viewer').checked,
  };
  const missing = [['l-user', c.user], ['l-pass', c.pass], ['l-host', c.host]].filter(([, v]) => !v);
  for (const id of ['l-user', 'l-pass', 'l-host']) $(id).removeAttribute('aria-invalid');
  if (missing.length) {
    missing.forEach(([id]) => $(id).setAttribute('aria-invalid', 'true'));
    if (!c.host) setAdv(true);
    $('l-err').textContent = !c.user || !c.pass ? 'Isi username dan password.' : 'Isi alamat broker di Pengaturan broker.';
    $('l-err').hidden = false;
    $(missing[0][0]).focus();
    return;
  }
  store(() => {
    localStorage.removeItem(CRED_KEY);
    sessionStorage.removeItem(CRED_KEY);
    ($('l-remember').checked ? localStorage : sessionStorage).setItem(CRED_KEY, JSON.stringify(c));
    localStorage.setItem(LAST_KEY, JSON.stringify({ host: c.host, user: c.user, viewer: c.viewer }));
  });
  $('l-go').disabled = true;
  $('l-go').textContent = 'Membuka dashboard…';
  location.replace(DEST);
});
