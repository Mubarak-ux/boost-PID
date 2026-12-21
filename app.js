/* Dashboard Boost Converter PID
 * Mode dipilih otomatis dari alamat halaman:
 *  - LOKAL  : dibuka dari ESP32 (http://192.168.4.1). WebSocket /ws, telemetri 10 Hz.
 *  - ONLINE : dibuka lewat https (GitHub Pages) atau dengan ?mqtt. MQTT over WebSocket TLS
 *             ke EMQX Cloud Serverless, telemetri 5 Hz. Login dengan username dari Access Control.
 *  - DEMO   : dibuka sebagai file lokal atau dengan ?demo. Simulasi di browser.
 * Isi: ringkasan kalimat, diagram loop kendali, grafik 30 detik (canvas, tanpa library luar),
 * tuning PID, analisis respons step, rekam CSV.
 */
'use strict';

let WINDOW_S = 30;          // rentang grafik, bisa 30 / 120 / 300 s
const BUFFER_S = 300;       // telemetri yang disimpan untuk grafik (5 menit)
const DUTY_LIMIT = 0.65;   // sama dengan DUTY_MAX_PID di firmware RP2040
const $ = (id) => document.getElementById(id);
const QS = new URLSearchParams(location.search);
const DEMO = location.protocol === 'file:' || QS.has('demo');
const ONLINE = !DEMO && (location.protocol === 'https:' || QS.has('mqtt'));
const CFG = Object.assign({ mqttHost: '', mqttWsPort: 8084, topicPrefix: 'boost' }, window.BOOST_CONFIG || {});
const TEL_HZ = ONLINE ? 5 : 10;
const STALE_MS = ONLINE ? 3000 : 1500;   // internet lebih bergetar daripada WiFi lokal
let VIEWER = false;                      // mode pantau (online): semua kontrol kecuali Stop dimatikan

/* ======================= Status global ======================= */
const buffer = [];          // telemetri 30 detik terakhir
const t0 = performance.now();
let latest = null;
let wsOpen = false;
let rpLinkOk = null;        // null = belum tahu
let lastTelAt = 0;
let frozen = null;          // salinan buffer saat grafik dibekukan
let hover = null;           // { t, chart } saat kursor di atas grafik
let dirty = true;
const stepMarkers = [];
let runSince = null, lastDonutAt = 0;   // tampilan v3: waktu jalan, donut
const GAUGE_MAX = 30;                    // skala gauge Vout (OVP 30 V)   // { t, label } penanda step di grafik Vout

const nowS = () => (performance.now() - t0) / 1000;
const setText = (el, s) => { if (el.textContent !== s) el.textContent = s; };
const f = (v, d) => (+v).toFixed(d);

/* ======================= Grafik ======================= */
function niceStep(range, target) {
  const raw = range / target;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const n = raw / mag;
  return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
}

function nearestIndex(buf, t) {
  let lo = 0, hi = buf.length - 1;
  if (hi < 0) return -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (buf[mid].t < t) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(buf[lo - 1].t - t) < Math.abs(buf[lo].t - t)) lo--;
  return lo;
}

class Chart {
  /** opts: { series:[{key,color,label,fmt,step}], fixed:[lo,hi,step]?, minSpan, limit?, axisFmt, labelFmt } */
  constructor(canvas, tip, opts) {
    this.cv = canvas;
    this.tip = tip;
    this.ctx = canvas.getContext('2d');
    this.o = opts;
    this.h = +canvas.dataset.h;
    this.pad = { l: 48, r: 96, t: 10, b: 26 };
    this.resize();

    canvas.addEventListener('pointermove', (e) => this.onPointer(e));
    canvas.addEventListener('pointerdown', (e) => this.onPointer(e));
    canvas.addEventListener('pointerleave', () => { hover = null; dirty = true; });
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    this.w = this.cv.clientWidth;
    this.pad.r = this.w < 520 ? 90 : 96;
    this.cv.width = Math.round(this.w * dpr);
    this.cv.height = Math.round(this.h * dpr);
    this.cv.style.height = this.h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  get pw() { return this.w - this.pad.l - this.pad.r; }
  get ph() { return this.h - this.pad.t - this.pad.b; }
  xOf(t, now) { return this.pad.l + this.pw * (1 - (now - t) / WINDOW_S); }
  tOf(px, now) { return now - (1 - (px - this.pad.l) / this.pw) * WINDOW_S; }

  onPointer(e) {
    const view = frozen || buffer;
    if (!view.length) return;
    const r = this.cv.getBoundingClientRect();
    const px = e.clientX - r.left;
    if (px < this.pad.l || px > this.w - this.pad.r) { hover = null; dirty = true; return; }
    hover = { t: this.tOf(px, view[view.length - 1].t), chart: this };
    dirty = true;
  }

  yRange(buf) {
    if (this.o.fixed) return this.o.fixed;
    let lo = Infinity, hi = -Infinity;
    for (const p of buf) for (const s of this.o.series) {
      const v = p[s.key];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (!isFinite(lo)) { lo = 0; hi = this.o.minSpan; }
    if (hi - lo < this.o.minSpan) {
      const mid = (hi + lo) / 2;
      lo = mid - this.o.minSpan / 2; hi = mid + this.o.minSpan / 2;
    }
    const step = niceStep(hi - lo, 4);
    lo = Math.floor(lo / step) * step;
    hi = Math.ceil(hi / step) * step;
    if (lo < 0 && this.o.floor0) lo = 0;
    return [lo, hi, step];
  }

  draw(buf, css) {
    const { ctx, w, h, pad, o } = this;
    const pw = this.pw, ph = this.ph;
    ctx.clearRect(0, 0, w, h);

    const [lo, hi, step] = this.yRange(buf);
    const now = buf.length ? buf[buf.length - 1].t : 0;
    const x = (t) => this.xOf(t, now);
    const y = (v) => pad.t + ph * (1 - (v - lo) / (hi - lo));
    const font = css.font;

    // grid horizontal + label sumbu Y
    ctx.lineWidth = 1;
    ctx.font = `400 12px ${font}`;
    ctx.fillStyle = css.ink2;
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = lo; v <= hi + step / 1000; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      ctx.strokeStyle = Math.abs(v - lo) < step / 1000 ? css.axis : css.grid;
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(pad.l + pw, yy); ctx.stroke();
      ctx.fillText(o.axisFmt(v), pad.l - 8, yy);
    }

    // label sumbu X
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    const tick = (WINDOW_S <= 30 ? 5 : WINDOW_S <= 120 ? 20 : 60) * (pw < 420 ? 2 : 1);
    for (let s = 0; s <= WINDOW_S; s += tick) {
      const xx = pad.l + pw * (1 - s / WINDOW_S);
      ctx.textAlign = s === 0 ? 'right' : s === WINDOW_S ? 'left' : 'center';
      ctx.fillText(s === 0 ? (frozen ? 'dibekukan' : 'sekarang') : s >= 60 && s % 60 === 0 ? `−${s / 60} mnt` : `−${s} s`, xx, h - pad.b + 8);
    }

    // garis batas (mis. duty maks)
    if (o.limit) {
      const yy = Math.round(y(o.limit.v)) + 0.5;
      ctx.strokeStyle = css.ink2; ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(pad.l, yy); ctx.lineTo(pad.l + pw, yy); ctx.stroke();
      ctx.setLineDash([]); ctx.lineWidth = 1;
      ctx.textAlign = 'left'; ctx.textBaseline = 'bottom';
      ctx.fillText(o.limit.label, pad.l + 6, yy - 3);
    }

    if (!buf.length) {
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.font = `400 14px ${font}`;
      ctx.fillText('Belum ada data', pad.l + pw / 2, pad.t + ph / 2);
      return;
    }

    // garis data
    ctx.save();
    ctx.beginPath(); ctx.rect(pad.l, pad.t - 2, pw, ph + 4); ctx.clip();

    // pita settling ±2% Vref, hanya selama PID aktif
    if (o.band) {
      ctx.fillStyle = css.band;
      let seg = [];
      const flush = () => {
        if (seg.length > 1) {
          ctx.beginPath();
          seg.forEach((p, i) => (i ? ctx.lineTo : ctx.moveTo).call(ctx, x(p.t), y(o.band(p)[1])));
          for (let i = seg.length - 1; i >= 0; i--) ctx.lineTo(x(seg[i].t), y(o.band(seg[i])[0]));
          ctx.closePath(); ctx.fill();
        }
        seg = [];
      };
      for (const p of buf) { if (p.state === 2) seg.push(p); else flush(); }
      flush();
    }

    // penanda step (garis tipis + label)
    if (o.markers) {
      ctx.font = `500 12px ${font}`; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      // label dari kanan ke kiri; label yang menabrak label lebih baru dilewati (garisnya tetap)
      let room = pad.l + pw;
      for (let i = stepMarkers.length - 1; i >= 0; i--) {
        const m = stepMarkers[i];
        if (m.t < now - WINDOW_S || m.t > now) continue;
        const xx = Math.round(x(m.t)) + 0.5;
        ctx.strokeStyle = css.axis; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + ph); ctx.stroke();
        const tw = ctx.measureText(m.label).width;
        if (xx + 5 + tw <= room) {
          ctx.fillStyle = css.ink2;
          ctx.fillText(m.label, xx + 5, pad.t + 2);
          room = xx - 4;
        }
      }
    }

    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    const trace = (s) => {
      ctx.beginPath();
      buf.forEach((p, i) => {
        const xx = x(p.t), yy = y(p[s.key]);
        if (!i) ctx.moveTo(xx, yy);
        else if (s.step) { ctx.lineTo(xx, y(buf[i - 1][s.key])); ctx.lineTo(xx, yy); }
        else ctx.lineTo(xx, yy);
      });
    };
    for (const s of o.series) {
      if (s.area) {           // isian tipis 10% di bawah garis
        trace(s);
        ctx.lineTo(x(buf[buf.length - 1].t), pad.t + ph);
        ctx.lineTo(x(buf[0].t), pad.t + ph);
        ctx.closePath();
        ctx.globalAlpha = 0.1; ctx.fillStyle = css[s.color]; ctx.fill(); ctx.globalAlpha = 1;
      }
      trace(s);
      if (s.ref) { ctx.lineWidth = 1.5; ctx.setLineDash([6, 4]); ctx.lineCap = 'butt'; }
      else { ctx.lineWidth = 2; ctx.setLineDash([]); ctx.lineCap = 'round'; }
      ctx.strokeStyle = css[s.color];
      ctx.stroke();
    }
    ctx.setLineDash([]); ctx.lineCap = 'round';
    ctx.restore();

    // label langsung di ujung kanan (nilai terbaru)
    const last = buf[buf.length - 1];
    const labels = o.series.map((s) => ({ s, y: Math.min(pad.t + ph, Math.max(pad.t, y(last[s.key]))) }))
      .sort((a, b) => a.y - b.y);
    for (let i = 1; i < labels.length; i++) {
      if (labels[i].y - labels[i - 1].y < 17) labels[i].y = labels[i - 1].y + 17;
    }
    ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
    ctx.font = `500 13px ${font}`;
    for (const { s, y: ly } of labels) {
      const lx = pad.l + pw + 8;
      ctx.strokeStyle = css[s.color]; ctx.lineWidth = s.ref ? 1.5 : 2; ctx.setLineDash(s.ref ? [4, 3] : []);
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(lx + 10, ly); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = css.ink;
      ctx.fillText(o.labelFmt(s, last[s.key]), lx + 15, ly);
    }

    // crosshair (dibagi ke semua grafik)
    if (hover) {
      const i = nearestIndex(buf, hover.t);
      const p = buf[i];
      const xx = Math.round(x(p.t)) + 0.5;
      ctx.strokeStyle = css.ink2; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(xx, pad.t); ctx.lineTo(xx, pad.t + ph); ctx.stroke();
      for (const s of o.series) {
        ctx.beginPath(); ctx.arc(xx, y(p[s.key]), 4, 0, Math.PI * 2);
        ctx.fillStyle = css[s.color]; ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = css.surface; ctx.stroke();
      }
      if (hover.chart === this) this.showTip(p, now, xx);
      else this.tip.hidden = true;
    } else {
      this.tip.hidden = true;
    }
  }

  showTip(p, now, xx) {
    const dt = p.t - now;
    const rows = [
      ['vout', 'Vout', `${f(p.vout, 2)} V`],
      ['vref', 'Vref', `${f(p.vref, 2)} V`],
      ['', 'Selisih', `${f(p.vref - p.vout, 2)} V`],
      ['duty', 'Duty', `${f(p.duty * 100, 1)} %`],
    ];
    this.tip.innerHTML =
      `<div class="t">${Math.abs(dt) < 0.05 ? 'Sampel terbaru' : `${f(dt, 1).replace('-', '−')} s`}</div>` +
      rows.map(([k, n, v]) =>
        `<div class="row">${k ? `<i class="sw ${k}" style="background:var(--${k})"></i>` : '<i class="sw"></i>'}<span>${n}</span><span>${v}</span></div>`
      ).join('');
    this.tip.hidden = false;
    const tw = this.tip.offsetWidth;
    this.tip.style.left = (xx + 14 + tw > this.w ? xx - 14 - tw : xx + 14) + 'px';
  }
}

const chartV = new Chart($('chart-v'), $('tip-v'), {
  series: [
    { key: 'vref', color: 'vref', label: 'Vref', step: true, ref: true },
    { key: 'vout', color: 'vout', label: 'Vout' },
  ],
  minSpan: 2,
  band: (p) => [p.vref * 0.98, p.vref * 1.02],
  markers: true,
  axisFmt: (v) => `${+v.toFixed(2)} V`,
  labelFmt: (s, v) => `${s.label} ${f(v, 2)}`,
});
const chartD = new Chart($('chart-d'), $('tip-d'), {
  series: [{ key: 'duty', color: 'duty', label: 'Duty', area: true }],
  fixed: [0, 0.7, 0.2],
  limit: { v: DUTY_LIMIT, label: 'batas 65%' },
  axisFmt: (v) => `${Math.round(v * 100)}%`,
  labelFmt: (s, v) => `${f(v * 100, 1)}%`,
});

function readCss() {
  const cs = getComputedStyle(document.documentElement);
  const g = (n) => cs.getPropertyValue(n).trim();
  return {
    font: g('--font'), ink: g('--ink'), ink2: g('--ink-2'), grid: g('--grid'), axis: g('--axis'),
    surface: g('--surface'), vout: g('--vout'), vref: g('--vref'), duty: g('--duty'), band: g('--band'),
  };
}
let css = readCss();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { css = readCss(); dirty = true; });

/* Tombol tema: terang (bawaan) → gelap → otomatis (ikut OS). Disimpan di browser. */
const THEMES = ['light', 'dark', 'auto'];
const THEME_NAMES = { auto: 'otomatis', light: 'terang', dark: 'gelap' };
function applyTheme(t) {
  if (t === 'auto') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  const b = $('b-theme');
  if (b) { b.setAttribute('aria-label', `Tema: ${THEME_NAMES[t]}`); b.title = `Tema: ${THEME_NAMES[t]} (klik untuk ganti)`; }
  css = readCss(); dirty = true;
}
let theme = (() => { try { return localStorage.getItem('boost-theme') || 'light'; } catch { return 'light'; } })();
if (!THEMES.includes(theme)) theme = 'light';
applyTheme(theme);
$('b-theme')?.addEventListener('click', () => {
  theme = THEMES[(THEMES.indexOf(theme) + 1) % THEMES.length];
  try { localStorage.setItem('boost-theme', theme); } catch {}
  applyTheme(theme);
});
window.addEventListener('resize', () => { chartV.resize(); chartD.resize(); dirty = true; });
document.fonts?.ready.then(() => { dirty = true; });

function visibleWindow(buf) {
  if (!buf.length) return buf;
  const tEnd = buf[buf.length - 1].t - WINDOW_S;
  let i = 0;
  while (i < buf.length && buf[i].t < tEnd) i++;
  return i ? buf.slice(i) : buf;
}

function renderLoop() {
  if (dirty) {
    dirty = false;
    const vis = visibleWindow(frozen || buffer);
    chartV.draw(vis, css);
    chartD.draw(vis, css);
  }
  requestAnimationFrame(renderLoop);
}
requestAnimationFrame(renderLoop);

/* ======================= Ringkasan, diagram, tabel ======================= */
const STATE_NAMES = ['Mati', 'Manual', 'PID', 'Fault'];
const FAULTS = {   // sama dengan enum Fault di firmware RP2040 (config.h)
  1: 'OVP, Vout di atas 30 V',
  2: 'feedback putus, Vout terbaca di bawah 1 V',
  3: 'UVLO, Vin di bawah 10.5 V',
  4: 'OCP, arus input di atas 0.8 A',
  5: 'INA226 tidak terbaca saat converter jalan',
};
const faultName = (n) => FAULTS[n] ?? `kode ${n}`;
const FAULT_HELP = {
  1: 'Pastikan beban masih terpasang. Kalau terjadi saat step, gain mungkin terlalu agresif.',
  2: 'Periksa pembagi 100k/10k dan sambungan ke GP26.',
  3: 'Periksa adaptor 12 V dan sekring. IR2113 butuh minimal 10 V.',
  4: 'Periksa beban tidak terlalu kecil dan induktor tidak panas.',
  5: 'Periksa kabel modul INA226 di J3 (SDA/SCL/3V3/GND). Kirim SCAN dari Serial Monitor RP2040.',
};

function updateConn() {
  const el = $('conn');
  let cls, txt;
  if (!wsOpen) {
    cls = 'bad';
    txt = !ONLINE ? 'Terputus dari ESP32, mencoba lagi' : mqttUp ? 'Broker terhubung, ESP32 offline' : 'Belum terhubung ke broker';
  }
  else if (rpLinkOk === false) { cls = 'warn'; txt = 'ESP32 terhubung, RP2040 tidak mengirim data'; }
  else { cls = 'ok'; txt = DEMO ? 'Simulasi berjalan' : ONLINE ? `Online lewat EMQX Cloud${VIEWER ? ', mode pantau' : ''}` : 'Terhubung'; }
  el.className = 'conn ' + cls;
  setText(el.lastElementChild, txt);
  updateSummary();
}

function updateSummary() {
  const p = latest;
  let head, sub, tone = '';
  if (!wsOpen) {
    if (!ONLINE) {
      head = 'Belum terhubung ke ESP32';
      sub = 'Sambungkan HP ke WiFi BOOST-PID, lalu buka http://192.168.4.1.';
    } else if (!mqttUp) {
      head = 'Belum terhubung ke broker MQTT';
      sub = mqttNote;
    } else {
      head = 'ESP32 offline';
      sub = 'Broker terhubung, tapi board IoT belum online. Cek hotspot HP dan huruf M di pojok kanan atas OLED.';
    }
    tone = 'crit';
  } else if (rpLinkOk === false) {
    head = 'RP2040 tidak mengirim data';
    sub = 'ESP32 sudah terhubung. Periksa kabel J5 dan pastikan board daya menyala.';
    tone = 'warn';
  } else if (!p) {
    head = 'Menunggu data dari converter';
    sub = `Data masuk ${TEL_HZ} kali per detik setelah ESP32 dan RP2040 terhubung.`;
  } else {
    const e = p.vref - p.vout;
    if (p.state === 3) {
      head = `Fault: ${faultName(p.fault)}`;
      sub = 'PWM dimatikan dan dikunci sampai fault dihapus.';
      tone = 'crit';
    } else if (p.state === 1) {
      head = `Mode manual, duty ${f(p.duty * 100, 1)}%, Vout ${f(p.vout, 2)} V`;
      sub = 'PID tidak bekerja. Tekan Stop untuk keluar dari mode manual.';
      tone = 'warn';
    } else if (p.state === 2) {
      const tol = Math.max(0.2, 0.01 * p.vref);
      head = Math.abs(e) <= tol
        ? `Vout stabil di ${f(p.vout, 2)} V`
        : `Vout ${f(p.vout, 2)} V, menuju Vref ${f(p.vref, 2)} V`;
      sub = `Selisih ${f(Math.abs(e), 2)} V ${e >= 0 ? 'di bawah' : 'di atas'} Vref ${f(p.vref, 2)} V.`;
      if (Math.abs(e) <= tol) tone = 'good';
      if (p.sat) { sub += ' Duty mentok di batas, anti-windup menahan integrator.'; tone = 'warn'; }
    } else {
      head = `Converter mati, Vout ${f(p.vout, 2)} V`;
      sub = 'Atur Vref, lalu tekan Mulai PID.';
    }
  }
  setText($('headline'), head);
  setText($('subline'), sub);
  const s = $('summary');
  if (s.dataset.tone !== tone) s.dataset.tone = tone;

  const isFault = !!p && p.state === 3 && wsOpen && rpLinkOk !== false;
  $('fault-bar').hidden = !isFault;
  if (isFault) {
    setText($('fault-title'), `Fault ${p.fault}: ${faultName(p.fault)}`);
    setText($('fault-help'), FAULT_HELP[p.fault] ?? 'Periksa board daya sebelum menghapus fault.');
  }

  setText($('r-vin'), p ? f(p.vin, 2) : '–');
  setText($('r-iin'), p ? f(p.iin, 3) : '–');
  setText($('r-pin'), p ? f(p.pin, 2) : '–');
  updateKpi(p);
  updateExtras(p);

  // badge state di header
  const b = $('state-badge');
  let bt = 'Belum ada data', btone = '';
  if (p && wsOpen && rpLinkOk !== false) {
    if (p.state === 3) { bt = 'Fault'; btone = 'crit'; }
    else if (p.state === 2) { bt = p.sat ? 'PID, saturasi' : 'PID aktif'; btone = p.sat ? 'warn' : 'good'; }
    else if (p.state === 1) { bt = 'Manual'; btone = 'warn'; }
    else bt = 'Mati';
  }
  setText(b, bt);
  if (b.dataset.tone !== btone) b.dataset.tone = btone;
}

function updateKpi(p) {
  setText($('r-vout'), p ? f(p.vout, 2) : '–');
  setText($('r-vref'), p ? f(p.vref, 2) : '–');
  const e = p ? p.vout - p.vref : 0;
  setText($('r-err'), p && p.state === 2 ? (Math.abs(e) < 0.005 ? '0.00 V' : `${e > 0 ? '+' : '−'}${f(Math.abs(e), 2)} V`) : '–');
  setText($('r-duty'), p ? f(p.duty * 100, 1) : '–');

  // label kondisi di samping Vout (selalu teks + warna)
  const tag = $('r-band');
  let tt = '', tone = '';
  if (p && wsOpen && rpLinkOk !== false) {
    if (p.state === 3) { tt = 'Fault'; tone = 'crit'; }
    else if (p.state === 2) {
      if (p.sat) { tt = 'Duty mentok'; tone = 'warn'; }
      else if (Math.abs(e) <= 0.02 * p.vref) { tt = 'Dalam pita ±2%'; tone = 'good'; }
      else tt = 'Menuju setpoint';
    } else if (p.state === 1) { tt = 'Mode manual'; tone = 'warn'; }
    else tt = 'Converter mati';
  }
  tag.hidden = !tt;
  setText(tag, tt);
  if (tag.dataset.tone !== tone) tag.dataset.tone = tone;

  // meter duty terhadap batas 65%
  const m = $('m-duty');
  const frac = p ? Math.min(1, Math.max(0, p.duty / DUTY_LIMIT)) : 0;
  m.style.width = `${(frac * 100).toFixed(1)}%`;
  const lvl = p && p.state === 3 ? 'crit' : p && (p.sat || frac >= 0.9) ? 'warn' : '';
  if (m.dataset.level !== lvl) m.dataset.level = lvl;
}

function updateLoop(p) {
  const svg = $('loop');
  const st = !p ? 'idle' : ['idle', 'open', 'closed', 'fault'][p.state] || 'idle';
  if (svg.dataset.state !== st) svg.dataset.state = st;
  setText($('lp-vref'), p ? `${f(p.vref, 2)} V` : '–');
  setText($('lp-vout'), p ? `${f(p.vout, 2)} V` : '–');
  setText($('lp-err'), p && p.state === 2 ? `e ${f(p.vref - p.vout, 2)} V` : 'e –');
  setText($('lp-duty'), p ? `duty ${f(p.duty * 100, 1)}%` : 'duty –');
  setText($('lp-duty-mode'), p && p.state === 1 ? 'manual' : '');
  setText($('lp-vin'), p ? `Vin ${f(p.vin, 1)} V` : 'Vin –');
  const sat = !!(p && p.sat);
  $('lp-lim').classList.toggle('sat', sat);
  setText($('lp-lim-txt'), sat ? 'saturasi' : 'batas 0–65%');
  $('lp-plant').classList.toggle('fault', !!p && p.state === 3);
  $('lp-pid').classList.toggle('on', !!p && p.state === 2);
  $('lp-plant').classList.toggle('on', !!p && (p.state === 1 || p.state === 2) && !p.sat);
}

let lastTableAt = 0;
function updateTable() {
  if (!$('table-view').open || performance.now() - lastTableAt < 500) return;
  lastTableAt = performance.now();
  const rows = buffer.slice(-10).reverse();
  const now = nowS();
  $('table-body').innerHTML = rows.map((p) => `<tr>
    <td>${f(p.t - now, 1).replace('-', '−')} s</td><td>${f(p.vref, 2)}</td><td>${f(p.vout, 2)}</td>
    <td>${f(p.vin, 2)}</td><td>${f(p.iin, 3)}</td><td>${f(p.pin, 2)}</td><td>${f(p.duty * 100, 1)}</td>
    <td>${STATE_NAMES[p.state] ?? p.state}${p.sat ? ', saturasi' : ''}${p.fault ? `, fault ${p.fault}` : ''}</td></tr>`).join('');
}
$('table-view').addEventListener('toggle', () => { lastTableAt = 0; updateTable(); });

// Sumbu waktu dari millis() ESP32 (field "ms"), bukan waktu tiba di browser. Lewat internet paket
// datang tidak rata; tanpa ini Tr/Ts di analisis step ikut bergetar. Offset diambil dari paket
// dengan latensi terkecil, jadi waktu sampel tidak pernah melewati "sekarang".
let devOff = null, lastDevMs = -1;
function sampleTime(ms) {
  const local = nowS();
  if (!Number.isFinite(ms)) return local;
  const cand = local - ms / 1000;
  if (devOff === null || ms < lastDevMs || cand - devOff > 3) devOff = cand;   // awal / ESP32 reboot / jeda panjang
  else if (cand < devOff) devOff = cand;
  lastDevMs = ms;
  return ms / 1000 + devOff;
}

function onTelemetry(d) {
  const p = {
    t: sampleTime(+d.ms), vref: +d.vref, vout: +d.vout, vin: +d.vin, iin: +d.iin, pin: +d.pin,
    duty: +d.duty, state: d.state | 0, fault: d.fault | 0, sat: d.sat | 0,
  };
  latest = p;
  lastTelAt = performance.now();
  if (rpLinkOk !== true) {
    rpLinkOk = true;
    updateConn();
    if (!ONLINE && !VIEWER) send({ cmd: 'get' });   // online: parameter datang dari topik retained boost/params
  }

  stepTrack(p, buffer[buffer.length - 1]);
  buffer.push(p);
  while (buffer.length && p.t - buffer[0].t > BUFFER_S) buffer.shift();
  while (stepMarkers.length && p.t - stepMarkers[0].t > BUFFER_S) stepMarkers.shift();
  updateChips(p);
  if (!frozen) dirty = true;

  updateSummary();
  updateLoop(p);
  updateTable();

  if (recording) {
    recData.push(p);
    setText($('rec-info'), `Merekam: ${recData.length} sampel, ${f(p.t - recStart, 1)} s`);
    const sec = Math.floor(p.t - recStart);
    setText($('rec-badge'), `Merekam ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`);
  }
}

/* ======================= Log ======================= */
const logLines = [];
const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function logClass(msg, dir) {
  if (dir === '!' || /^(ERR|FAULT)/.test(msg)) return 'l-err';
  if (/^WARN/.test(msg)) return 'l-warn';
  if (dir === '>') return 'l-out';
  if (dir === '•') return 'l-info';
  return 'l-in';
}
function log(msg, dir = '<') {
  const ts = new Date().toLocaleTimeString('id-ID', { hour12: false });
  logLines.push(`<span class="${logClass(msg, dir)}">${ts}  ${esc(dir)} ${esc(msg)}</span>`);
  if (logLines.length > 200) logLines.shift();
  const el = $('log');
  const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  el.innerHTML = logLines.join('\n');
  if (atBottom) el.scrollTop = el.scrollHeight;

  // Balasan perintah GET dari RP2040: "P,kp,ki,kd,vref,cal" (firmware lama tanpa cal)
  const m = dir === '<' && /^P,([^,]+),([^,]+),([^,]+),([^,\s]+)(?:,([^,\s]+))?/.exec(msg);
  if (m) {
    ['kp', 'ki', 'kd'].forEach((k, i) => { applied[k] = +m[i + 1]; setPair(k, +m[i + 1]); });
    setPair('vref', +m[4]);
    if (m[5] !== undefined) setText($('cal-note'), `Faktor kalibrasi aktif: ${f(m[5], 4)}`);
    refreshGains();
  }
}

/* ======================= Koneksi ======================= */
let ws = null;
let retryMs = 500;

function connect() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { wsOpen = true; retryMs = 500; updateConn(); log('WebSocket terhubung', '•'); };
  ws.onclose = () => {
    if (wsOpen) log('WebSocket terputus, mencoba lagi', '•');
    wsOpen = false; rpLinkOk = null; updateConn();
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 5000);
  };
  ws.onerror = () => ws.close();
  ws.onmessage = (ev) => {
    let d;
    try { d = JSON.parse(ev.data); } catch { log('JSON tidak valid: ' + ev.data, '!'); return; }
    if (d.t === 'tel') onTelemetry(d);
    else if (d.t === 'log') log(String(d.msg));
    else if (d.t === 'link') { rpLinkOk = !!d.ok; updateConn(); }
    else if (d.t === 'mqtt') log(d.ok ? `ESP32 terhubung ke broker cloud (${d.host})` : 'ESP32 terputus dari broker cloud, dashboard lokal tetap jalan', '•');
  };
}

/* ---------- Mode online: MQTT over WebSocket TLS ke EMQX Cloud Serverless ---------- */
const MQTT_JS = 'https://unpkg.com/mqtt@5.10.1/dist/mqtt.min.js';
const CRED_KEY = 'boost-mqtt-cred';
const topic = (s) => `${CFG.topicPrefix}/${s}`;
let mq = null, mqttUp = false, espOnline = false, watchTimer = null;
let mqttNote = 'Tekan tombol Akun di kanan atas untuk masuk.';

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('gagal memuat ' + src));
    document.head.appendChild(s);
  });
}

// Di mode online, "gateway terbuka" = broker tersambung DAN ESP32 online
function setGateway() {
  const open = mqttUp && espOnline;
  if (open !== wsOpen) { wsOpen = open; if (!open) rpLinkOk = null; }
  updateConn();
}

function savedCred() {
  try { return JSON.parse(localStorage.getItem(CRED_KEY) || sessionStorage.getItem(CRED_KEY) || 'null'); }
  catch { return null; }
}

function openLogin(msg) {
  const c = savedCred() || {};
  $('l-host').value = c.host || CFG.mqttHost || '';
  $('l-user').value = c.user || '';
  $('l-pass').value = c.pass || '';
  $('l-viewer').checked = !!c.viewer;
  $('l-remember').checked = !!localStorage.getItem(CRED_KEY);
  $('l-err').hidden = !msg;
  setText($('l-err'), msg || '');
  $('l-cancel').hidden = !mq;           // halaman login pertama: tidak bisa dilewati
  $('login').querySelector('.lg-adv').open = !$('l-host').value;   // alamat kosong: buka pengaturan broker
  if (!$('login').open) $('login').showModal();
  document.documentElement.classList.add('login-open');
  ($('l-host').value ? ($('l-user').value ? $('l-pass') : $('l-user')) : $('l-host')).focus();
}

$('login-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = {
    host: $('l-host').value.trim().replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, ''),
    user: $('l-user').value.trim(),
    pass: $('l-pass').value,
    viewer: $('l-viewer').checked,
  };
  if (!c.host || !c.user || !c.pass) return;
  localStorage.removeItem(CRED_KEY);
  sessionStorage.removeItem(CRED_KEY);
  // Tanpa "ingat": disimpan sampai tab ditutup, supaya reload tidak minta login lagi
  ($('l-remember').checked ? localStorage : sessionStorage).setItem(CRED_KEY, JSON.stringify(c));
  closeLogin();
  connectMqtt(c);
});
function closeLogin() { $('login').close(); document.documentElement.classList.remove('login-open'); }
$('l-cancel').onclick = closeLogin;
// Esc tidak boleh menutup halaman login pertama
$('login').addEventListener('cancel', (e) => { if (!mq) e.preventDefault(); else document.documentElement.classList.remove('login-open'); });
$('b-logout').onclick = () => {
  if (!confirm('Keluar dari akun broker? Converter tetap berjalan seperti sekarang.')) return;
  localStorage.removeItem(CRED_KEY); sessionStorage.removeItem(CRED_KEY);
  if (mq) { mq.end(true); mq = null; }
  mqttUp = false; espOnline = false; setGateway();
  openLogin();
};
$('b-account').onclick = () => openLogin();

function setViewer(v) {
  VIEWER = v;
  document.querySelectorAll('.controls button, .controls input, #b-clr2').forEach((el) => { el.disabled = v; });
  refreshGains();
  updateConn();
}

async function connectMqtt(c) {
  if (mq) { mq.end(true); mq = null; }
  mqttUp = false; espOnline = false;
  setViewer(!!c.viewer);
  setGateway();
  try {
    if (!window.mqtt) await loadScript(MQTT_JS);
  } catch {
    mqttNote = 'Library MQTT gagal dimuat. Periksa koneksi internet lalu muat ulang halaman.';
    log(mqttNote, '!');
    updateConn();
    return;
  }
  mqttNote = `Menyambung ke ${c.host}…`;
  updateConn();

  const client = window.mqtt.connect(`wss://${c.host}:${CFG.mqttWsPort}/mqtt`, {
    username: c.user,
    password: c.pass,
    protocolVersion: 5,
    clean: true,
    clientId: 'dash-' + Math.random().toString(16).slice(2, 10),
    reconnectPeriod: 4000,
    connectTimeout: 10000,
    keepalive: 30,
  });
  mq = client;

  client.on('connect', () => {
    mqttUp = true;
    mqttNote = '';
    log(`Terhubung ke broker ${c.host}${c.viewer ? ' (mode pantau)' : ''}`, '•');
    client.subscribe([topic('tel'), topic('log'), topic('status'), topic('params')], { qos: 0 }, (err) => {
      if (err) log('Gagal subscribe: ' + err.message, '!');
    });
    // "Sedang menonton": ESP32 mengirim telemetri 5 Hz hanya selama pesan ini datang (hemat kuota broker)
    const watch = () => { if (client.connected && !document.hidden) client.publish(topic('watch'), '1', { qos: 0 }); };
    clearInterval(watchTimer);
    watch();
    watchTimer = setInterval(watch, 15000);
    setGateway();
  });
  client.on('close', () => {
    if (mq !== client) return;
    if (mqttUp) log('Koneksi ke broker terputus, mencoba lagi', '•');
    mqttUp = false;
    mqttNote = 'Koneksi ke broker terputus, mencoba lagi…';
    setGateway();
  });
  client.on('error', (err) => {
    const code = err && err.code;
    if (code === 134 || code === 135 || code === 4 || code === 5) {   // username/password salah, tidak diizinkan
      client.end(true);
      if (mq === client) mq = null;
      mqttNote = 'Username atau password ditolak broker.';
      updateConn();
      openLogin('Username atau password ditolak broker. Periksa di EMQX Cloud → Access Control → Authentication.');
      return;
    }
    log('MQTT: ' + ((err && err.message) || err), '!');
  });
  client.on('message', (t, payload) => {
    const text = payload.toString();
    if (t === topic('tel')) {
      let d;
      try { d = JSON.parse(text); } catch { return; }
      if (!espOnline) { espOnline = true; setGateway(); }
      onTelemetry(d);
    } else if (t === topic('log') || t === topic('params')) {
      log(text);
    } else if (t === topic('status')) {
      let st;
      try { st = JSON.parse(text); } catch { return; }
      espOnline = !!st.online;
      if (espOnline && !st.rp) rpLinkOk = false;
      setGateway();
    }
  });
}

function mqttPublish(obj) {
  if (!mq || !mqttUp) { log('Perintah tidak terkirim: belum terhubung ke broker', '!'); return false; }
  if (!espOnline) log('ESP32 sedang offline: perintah baru sampai kalau ESP32 online lagi (atau hilang)', '!');
  mq.publish(topic('cmd'), JSON.stringify(obj), { qos: 1 }, (err) => {
    if (err) log(`Perintah ditolak broker (${err.message}). Username ini mungkin tidak diizinkan mengirim perintah.`, '!');
  });
  return true;
}

function send(obj) {
  if (VIEWER && obj.cmd !== 'stop') { log('Mode pantau: hanya Stop yang bisa dikirim', '!'); return false; }
  // Dari internet, perintah yang menyalakan PWM butuh konfirmasi. ESP32 menolak tanpa "ack".
  if (ONLINE && (obj.cmd === 'start' || (obj.cmd === 'duty' && obj.d > 0))) {
    const what = obj.cmd === 'start' ? 'Menyalakan PID' : `Menyalakan PWM manual (duty ${f(obj.d * 100, 0)}%)`;
    if (!confirm(`${what} dari jarak jauh.\n\nPastikan beban terpasang di J2, multimeter di output, dan ada orang di dekat board yang bisa mencabut daya.\n\nLanjutkan?`)) {
      log('Dibatalkan', '•');
      return false;
    }
    obj = { ...obj, ack: true };
  }
  log(JSON.stringify(obj), '>');
  if (obj.cmd === 'set') stepArmFor(obj.v);
  if (DEMO) { sim.command(obj); return true; }
  if (ONLINE) return mqttPublish(obj);
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(obj)); return true; }
  log('Perintah tidak terkirim: belum terhubung ke ESP32', '!');
  return false;
}

// Gateway terhubung tapi telemetri berhenti
setInterval(() => {
  if (wsOpen && rpLinkOk && performance.now() - lastTelAt > STALE_MS) { rpLinkOk = false; updateConn(); }
}, 500);

/* ======================= Kontrol ======================= */
const DEC = { vref: 1, kp: 4, ki: 1, kd: 6, duty: 2 };

function clampTo(input, v) { return Math.min(+input.getAttribute('max'), Math.max(+input.getAttribute('min'), v)); }
const num = (s) => parseFloat(String(s).trim().replace(',', '.'));   // terima 0.5 maupun 0,5
function setPair(name, v) {
  if (!isFinite(v)) return;
  $('s-' + name).value = v;
  $('n-' + name).value = (+v).toFixed(DEC[name]);
}
function getPair(name) {
  const n = $('n-' + name);
  const v = clampTo(n, num(n.value));
  return isFinite(v) ? +v.toFixed(DEC[name]) : +$('s-' + name).value;
}
/** slider ↔ kotak angka. onCommit(true) saat slider dilepas atau angka dikonfirmasi. */
function bindPair(name, onCommit) {
  const s = $('s-' + name), n = $('n-' + name);
  s.addEventListener('input', () => { n.value = (+s.value).toFixed(DEC[name]); onCommit?.(false); });
  s.addEventListener('change', () => onCommit?.(true));
  n.addEventListener('change', () => {
    const v = clampTo(n, num(n.value));
    if (!isFinite(v)) { n.value = (+s.value).toFixed(DEC[name]); return; }
    setPair(name, v);
    onCommit?.(true);
  });
  n.addEventListener('keydown', (e) => { if (e.key === 'Enter') n.blur(); });
  setPair(name, +s.value);
}

// Vref
bindPair('vref', (commit) => { if (commit) send({ cmd: 'set', v: getPair('vref') }); });
function nudgeVref(dv) {
  const v = clampTo($('n-vref'), getPair('vref') + dv);
  setPair('vref', v);
  send({ cmd: 'set', v });
}
$('b-vdown').onclick = () => nudgeVref(-0.5);
$('b-vup').onclick = () => nudgeVref(0.5);
$('b-start').onclick = () => send({ cmd: 'start' });

// Gain PID: tampilkan nilai aktif, kirim hanya saat tombol ditekan
const applied = { kp: null, ki: null, kd: null };
function refreshGains() {
  let changed = false;
  const unknown = applied.kp === null;
  for (const k of ['kp', 'ki', 'kd']) {
    const diff = applied[k] !== null && getPair(k) !== applied[k];
    changed ||= diff;
    $('n-' + k).classList.toggle('changed', diff);
  }
  const b = $('b-pid');
  b.disabled = VIEWER || (!changed && !unknown);
  b.classList.toggle('pending', changed);
  const note = $('pid-note');
  note.classList.toggle('pending', changed);
  setText(note, unknown
    ? 'Aktif di RP2040: belum diketahui'
    : `${changed ? 'Belum diterapkan. Aktif' : 'Aktif'} di RP2040: Kp ${+applied.kp.toFixed(DEC.kp)}, Ki ${+applied.ki.toFixed(DEC.ki)}, Kd ${+applied.kd.toFixed(DEC.kd)}`);
}
['kp', 'ki', 'kd'].forEach((k) => bindPair(k, refreshGains));
$('b-pid').onclick = () => {
  const g = { kp: getPair('kp'), ki: getPair('ki'), kd: getPair('kd') };
  if (send({ cmd: 'pid', ...g })) { Object.assign(applied, g); refreshGains(); }
};

// Duty manual & perawatan
bindPair('duty');
$('b-duty').onclick = () => send({ cmd: 'duty', d: getPair('duty') });
$('b-stop').onclick = () => send({ cmd: 'stop' });
$('b-clr').onclick = () => send({ cmd: 'clr' });
$('b-cal').onclick = () => {
  const v = num($('n-cal').value);
  if (!isFinite(v) || v <= 0) { log('Isi Vout dari multimeter dulu, contoh 11.72', '!'); $('n-cal').focus(); return; }
  send({ cmd: 'cal', v });
};

// Esc = Stop, dari mana saja
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); send({ cmd: 'stop' }); }
});

// Bekukan grafik
$('b-freeze').onclick = () => {
  const b = $('b-freeze');
  if (frozen) {
    frozen = null;
    b.textContent = 'Bekukan';
    b.setAttribute('aria-pressed', 'false');
    setText($('plot-meta'), rangeLabel());
  } else {
    frozen = buffer.slice();
    b.textContent = 'Lanjutkan';
    b.setAttribute('aria-pressed', 'true');
    const ts = new Date().toLocaleTimeString('id-ID', { hour12: false });
    setText($('plot-meta'), `Dibekukan pukul ${ts}, rekaman tetap berjalan`);
  }
  dirty = true;
};

// Tombol lompat Vref (untuk uji step)
document.querySelectorAll('.chip').forEach((b) => {
  b.onclick = () => { const v = +b.dataset.v; setPair('vref', v); send({ cmd: 'set', v }); };
});
function updateChips(p) {
  document.querySelectorAll('.chip').forEach((b) => {
    const on = Math.abs(+b.dataset.v - getPair('vref')) < 0.01;
    if (b.getAttribute('aria-pressed') !== String(on)) b.setAttribute('aria-pressed', String(on));
  });
}
$('b-clr2').onclick = () => send({ cmd: 'clr' });

/* ======================= Analisis respons step =======================
 * Definisi mengikuti simulink/hitung_kinerja.m supaya hasil hardware bisa dibandingkan
 * langsung dengan simulasi:
 *   Tr  : 10% → 90% dari (nilai akhir − nilai awal)
 *   Tp  : waktu puncak;  OS : (puncak − Vref) / Vref × 100
 *   Ts  : masuk dan tetap di pita ±2% Vref;  Ess : Vref − rata-rata 20% akhir jendela
 */
const STEP_WINDOW_S = 5;
const HIST_KEY = 'boost-tuning-v1';
let stepArm = null;   // menunggu Vref baru terlihat di telemetri
let stepRun = null;   // sedang mengumpulkan sampel
let history = [];
try { history = JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); } catch { history = []; }

function stepArmFor(v) {
  if (!latest || latest.state !== 2) return;
  let r0 = latest.vref;
  if (stepRun) {   // Vref diubah lagi sebelum 5 detik: hasil lama tidak valid
    r0 = stepRun.r1;
    if (stepMarkers.at(-1) === stepRun.marker) stepMarkers.pop();
    stepRun = null;
    $('metrics').classList.remove('measuring');
  }
  if (Math.abs(v - r0) < 0.5) { setText($('step-status'), 'Step di bawah 0.5 V tidak dianalisis'); return; }
  stepArm = { r0, r1: v, at: nowS(), gains: applied.kp === null ? null : { ...applied } };
  setText($('step-status'), `Menunggu RP2040 menerapkan Vref ${f(v, 1)} V`);
}

function stepTrack(p, prev) {
  if (stepArm) {
    if (p.state !== 2) { stepArm = null; setText($('step-status'), 'Step dibatalkan, PID tidak aktif'); }
    else if (Math.abs(p.vref - stepArm.r1) < 0.05 && prev) {
      const marker = { t: prev.t, label: `${f(stepArm.r0, 1)} → ${f(stepArm.r1, 1)} V` };
      stepMarkers.push(marker);
      stepRun = { ...stepArm, t0: prev.t, samples: [prev, p], marker };
      stepArm = null;
      $('metrics').classList.add('measuring');
    } else if (nowS() - stepArm.at > 2) { stepArm = null; setText($('step-status'), 'Vref baru tidak terlihat di telemetri'); }
  }
  if (!stepRun) return;
  if (p.state !== 2 || Math.abs(p.vref - stepRun.r1) > 0.05) {
    if (stepMarkers.at(-1) === stepRun.marker) stepMarkers.pop();
    stepRun = null;
    $('metrics').classList.remove('measuring');
    setText($('step-status'), p.state !== 2 ? 'Pengukuran dibatalkan karena PID berhenti' : 'Pengukuran dibatalkan karena Vref berubah');
    return;
  }
  if (stepRun.samples[stepRun.samples.length - 1] !== p) stepRun.samples.push(p);
  const el = p.t - stepRun.t0;
  setText($('step-status'), `Mengukur step ${f(stepRun.r0, 1)} → ${f(stepRun.r1, 1)} V, ${f(Math.min(el, STEP_WINDOW_S), 1)} dari ${STEP_WINDOW_S} s`);
  if (el >= STEP_WINDOW_S) finishStep();
}

function crossing(t, y, y0, level) {
  for (let i = 1; i < y.length; i++) {
    if ((y[i] - y0) >= level) {
      const a = y[i - 1] - y0, b = y[i] - y0;
      return b === a ? t[i] : t[i - 1] + (level - a) / (b - a) * (t[i] - t[i - 1]);
    }
  }
  return NaN;
}

function computeMetrics(samples, t0, yref) {
  const t = samples.map((s) => s.t - t0), y = samples.map((s) => s.vout);
  const n = y.length;
  const ss = y.slice(Math.max(0, Math.round(0.8 * n) - 1));
  const yf = ss.reduce((a, b) => a + b, 0) / ss.length;
  const y0 = y[0], dy = yf - y0, up = dy >= 0;
  // untuk step turun, balik tanda supaya rumus 10%/90% tetap berlaku
  const sgn = up ? 1 : -1;
  const ys = y.map((v) => v * sgn);
  const tr = crossing(t, ys, y0 * sgn, 0.9 * Math.abs(dy)) - crossing(t, ys, y0 * sgn, 0.1 * Math.abs(dy));
  let ip = 0;
  for (let i = 1; i < n; i++) if (ys[i] > ys[ip]) ip = i;
  const os = Math.max(0, (y[ip] - yref) * sgn / yref * 100);
  let out = -1;
  for (let i = 0; i < n; i++) if (Math.abs(y[i] - yref) > 0.02 * yref) out = i;
  const ts = out < 0 ? 0 : out === n - 1 ? NaN : t[out + 1];
  // Tanpa puncak yang jelas (di bawah 0.5% Vref di atas nilai akhir), Tp hanya menunjuk riak acak
  const tp = (ys[ip] - yf * sgn) > 0.005 * yref ? t[ip] : NaN;
  return { tr, tp, os, ts, ess: yref - yf, vss: yf };
}

function finishStep() {
  const r = stepRun;
  stepRun = null;
  $('metrics').classList.remove('measuring');
  const m = computeMetrics(r.samples, r.t0, r.r1);
  history.push({
    no: (history.at(-1)?.no ?? 0) + 1,
    kp: r.gains?.kp ?? null, ki: r.gains?.ki ?? null, kd: r.gains?.kd ?? null,
    r0: r.r0, r1: r.r1, ...m, note: '',
  });
  saveHistory();
  renderHistory();
  setText($('step-status'), `Selesai: step ${f(r.r0, 1)} → ${f(r.r1, 1)} V, percobaan ${history.at(-1).no}`);
}

function saveHistory() {
  try { localStorage.setItem(HIST_KEY, JSON.stringify(history)); } catch { /* penyimpanan penuh / diblokir */ }
}

const fs = (v, d = 2) => (v === null || !isFinite(v)) ? null : f(v, d).replace(/^-(0\.0*)$/, '$1');   // tanpa "-0.00"
function metricText(k, v) {
  if (k === 'ts' && !Number.isFinite(v)) return 'belum settle';
  if (k === 'tp' && !Number.isFinite(v)) return 'tanpa puncak';   // NaN tersimpan sebagai null
  const val = fs(v, k === 'os' ? 1 : 2);
  if (val === null) return '–';
  if ((k === 'tr' || k === 'tp' || k === 'ts') && v < 0.1) return '< 0.1 s';   // di bawah resolusi 10 Hz
  return k === 'os' ? `${val}%` : k === 'ess' ? `${val} V` : `${val} s`;
}
function compareText(k, cur, prev) {
  if (!prev || !Number.isFinite(cur) || !Number.isFinite(prev[k])) return prev ? `percobaan ${prev.no}: ${metricText(k, prev[k])}` : '';
  const d = cur - prev[k];
  const unit = k === 'os' ? ' poin' : k === 'ess' ? ' V' : ' s';
  const tol = k === 'os' ? 0.05 : k === 'ess' ? 0.005 : 0.05;   // waktu: setengah periode sampel
  if (Math.abs(d) < tol || (k !== 'os' && k !== 'ess' && cur < 0.1 && prev[k] < 0.1)) return `sama dengan percobaan ${prev.no}`;
  return `${d > 0 ? 'naik' : 'turun'} ${f(Math.abs(d), k === 'os' ? 1 : 2)}${unit} dari percobaan ${prev.no}`;
}

function renderHistory() {
  const last = history.at(-1), prev = history.at(-2);
  for (const k of ['tr', 'tp', 'os', 'ts', 'ess']) {
    setText($('m-' + k), last ? metricText(k, last[k]) : '–');
    setText($('c-' + k), last ? compareText(k, last[k], prev) : '');
  }
  $('hist-empty').hidden = history.length > 0;
  $('hist-wrap').hidden = history.length === 0;
  $('b-hist-csv').disabled = $('b-hist-clear').disabled = history.length === 0;
  const g = (v, d) => v === null ? '?' : String(+(+v).toFixed(d));
  renderBars();
  $('hist-body').innerHTML = history.slice().reverse().map((h, i) => `<tr class="${i === 0 ? 'latest' : ''}">
    <td>${h.no}</td><td>${g(h.kp, 4)}</td><td>${g(h.ki, 2)}</td><td>${g(h.kd, 6)}</td>
    <td>${f(h.r0, 1)} → ${f(h.r1, 1)}</td>
    <td>${Number.isFinite(h.tr) && h.tr < 0.1 ? '< 0.1' : fs(h.tr) ?? '–'}</td><td>${Number.isFinite(h.tp) ? fs(h.tp) : 'tanpa'}</td><td>${fs(h.os, 1) ?? '–'}</td>
    <td>${!Number.isFinite(h.ts) ? 'belum' : h.ts < 0.1 ? '< 0.1' : fs(h.ts)}</td><td>${fs(h.ess, 3) ?? '–'}</td>
    <td><input data-no="${h.no}" value="${esc(h.note || '')}" placeholder="Tambah catatan" aria-label="Keterangan percobaan ${h.no}"></td></tr>`).join('');
}
$('hist-body').addEventListener('change', (e) => {
  const h = history.find((x) => x.no === +e.target.dataset.no);
  if (h) { h.note = e.target.value; saveHistory(); }
});

$('b-hist-csv').onclick = () => {
  // Kolom sama dengan simulink/hasil_tuning.csv
  const head = 'Percobaan,Kp,Ki,Kd,Tr_ms,Tp_ms,OS_persen,Ts_ms,Ess_V,Vss_V,Ripple_Vpp,Keterangan';
  const ms = (v) => (v === null || !isFinite(v)) ? 'NaN' : (v * 1000).toFixed(1);
  const rows = history.map((h) => [
    h.no, h.kp ?? 'NaN', h.ki ?? 'NaN', h.kd ?? 'NaN', ms(h.tr), ms(h.tp), f(h.os, 3), ms(h.ts),
    f(h.ess, 4), f(h.vss, 4), 'NaN',
    `"${(`Hardware, step ${f(h.r0, 1)}->${f(h.r1, 1)} V` + (h.note ? `, ${h.note}` : '')).replace(/"/g, '""')}"`,
  ].join(','));
  const blob = new Blob([head + '\n' + rows.join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `hasil_tuning_hardware_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$('b-hist-clear').onclick = () => {
  if (!confirm(`Hapus ${history.length} percobaan dari riwayat? Unduh CSV dulu kalau masih dibutuhkan.`)) return;
  history = [];
  saveHistory();
  renderHistory();
  setText($('step-status'), 'Menunggu step');
};

/* ======================= Rekam CSV ======================= */
let recording = false, recData = [], recStart = 0;

$('b-rec').onclick = () => {
  const b = $('b-rec');
  recording = !recording;
  b.setAttribute('aria-pressed', String(recording));
  b.classList.toggle('recording', recording);
  if (recording) {
    recData = [];
    recStart = nowS();
    b.textContent = 'Hentikan rekam';
    $('rec-badge').hidden = false;
    setText($('rec-badge'), 'Merekam 0:00');
    $('b-csv').disabled = true;
    setText($('rec-info'), 'Merekam: 0 sampel');
    log('Mulai merekam', '•');
  } else {
    b.textContent = 'Mulai rekam';
    $('rec-badge').hidden = true;
    $('b-csv').disabled = recData.length === 0;
    setText($('rec-info'), recData.length
      ? `${recData.length} sampel (${f(recData[recData.length - 1].t - recStart, 1)} s) siap diunduh.`
      : 'Tidak ada sampel yang terekam. Pastikan data masuk, lalu rekam lagi.');
    log(`Rekaman selesai: ${recData.length} sampel`, '•');
  }
};

$('b-csv').onclick = () => {
  const head = 't_s,vref,vout,vin,iin,pin,duty,state,fault,sat';
  const rows = recData.map((p) => [
    (p.t - recStart).toFixed(3), p.vref, p.vout, p.vin, p.iin, p.pin, p.duty, p.state, p.fault, p.sat,
  ].join(','));
  const blob = new Blob([head + '\n' + rows.join('\n') + '\n'], { type: 'text/csv' });
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  a.href = URL.createObjectURL(blob);
  a.download = `boost_${stamp}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};

/* ======================= Simulator (mode demo) =======================
 * Model kasar boost converter + PID dengan anti-windup (clamping),
 * meniru protokol RP2040 supaya dashboard bisa dicoba tanpa hardware.
 */
const sim = {
  vin: 12, R: 220, eta: 0.9, tau: 0.02,
  vout: 0, duty: 0, state: 0, fault: 0, sat: 0,
  vref: 24, vrefRamp: 0, kp: 0.002, ki: 3, kd: 0,
  integ: 0, prevErr: 0, manualDuty: 0, cal: 1,

  command(c) {
    const reply = (m) => setTimeout(() => log(m), 30);
    switch (c.cmd) {
      case 'stop': this.state = 0; this.duty = 0; this.integ = 0; reply('OK STOP'); break;
      case 'start':
        if (this.fault) { reply('ERR fault aktif, kirim CLR'); break; }
        this.state = 2; this.integ = this.duty; this.vrefRamp = Math.max(this.vout, this.vin); this.soft = true;
        reply('OK START'); break;
      case 'set': this.vref = Math.min(28, Math.max(0, c.v)); reply(`OK SET ${this.vref.toFixed(2)}`); break;
      case 'duty':
        if (this.fault) { reply('ERR fault aktif, kirim CLR'); break; }
        this.manualDuty = Math.min(0.5, Math.max(0, c.d)); this.state = 1;
        reply(`OK DUTY ${this.manualDuty.toFixed(3)}`); break;
      case 'pid': this.kp = c.kp; this.ki = c.ki; this.kd = c.kd;
        reply(`OK PID ${c.kp} ${c.ki} ${c.kd}`); break;
      case 'cal': this.cal *= c.v / Math.max(0.1, this.vout); reply(`OK CAL ${c.v}`); break;
      case 'clr': this.fault = 0; if (this.state === 3) this.state = 0; reply('OK CLR'); break;
      case 'get': reply(`P,${this.kp},${this.ki},${this.kd},${this.vref},${this.cal.toFixed(4)}`); break;
    }
  },

  step() {
    const dt = 1e-4, N = 1000; // 10 kHz selama 100 ms
    for (let i = 0; i < N; i++) {
      if (this.state === 2) {
        if (this.soft) {   // soft-start 10 V/s, hanya setelah START (sama dengan firmware)
          this.vrefRamp += 10 * dt;
          if (this.vrefRamp >= this.vref) this.soft = false;
        }
        if (!this.soft) this.vrefRamp = this.vref;
        const err = this.vrefRamp - this.vout;
        const deriv = (err - this.prevErr) / dt;
        this.prevErr = err;
        const u = this.kp * err + this.integ + this.kd * deriv;
        const uc = Math.min(DUTY_LIMIT, Math.max(0, u));
        this.sat = uc !== u ? 1 : 0;
        if (!this.sat || Math.sign(err) !== Math.sign(u - uc)) this.integ += this.ki * err * dt; // anti-windup
        this.integ = Math.min(DUTY_LIMIT, Math.max(0, this.integ));
        this.duty = uc;
      } else if (this.state === 1) {
        this.duty = this.manualDuty; this.sat = 0;
      } else {
        this.duty = 0; this.sat = 0;
      }
      const target = this.vin * this.eta / (1 - this.duty) - 0.4;
      this.vout += (Math.max(0, target) - this.vout) * dt / this.tau;
      if (this.vout > 30 && !this.fault && this.state) { this.fault = 1; this.state = 3; this.duty = 0; log('FAULT OVP'); }
    }
    const n = () => (Math.random() - 0.5);
    const vout = this.vout * this.cal + n() * 0.04;
    const pout = this.vout ** 2 / this.R;
    const vin = this.vin + n() * 0.02;
    const iin = (pout / this.eta + 0.05) / vin + n() * 0.004;
    return {
      t: 'tel', vref: this.state === 2 ? this.vrefRamp : this.vref, vout, vin, iin, pin: vin * iin,
      duty: this.duty, state: this.state, fault: this.fault, sat: this.sat,
    };
  },
};

/* ======================= Mulai ======================= */
refreshGains();
updateLoop(null);
renderHistory();
if (DEMO) {
  $('demo-badge').hidden = false;
  Object.assign(applied, { kp: sim.kp, ki: sim.ki, kd: sim.kd });
  refreshGains();
  wsOpen = true; updateConn();
  log('Mode demo: data berasal dari simulasi di browser, bukan dari board.', '•');
  setTimeout(() => log('BOOT ina226=OK (simulasi)'), 200);
  setInterval(() => onTelemetry(sim.step()), 100);
} else if (ONLINE) {
  $('b-account').hidden = false;
  $('b-logout').hidden = false;
  updateConn();
  const c = savedCred();
  if (c) connectMqtt(c); else openLogin();
} else {
  updateConn();
  connect();
}


/* ======================= Tampilan v3: halaman, gauge, donut, proteksi ======================= */
const VIEWS = { monitor: 'Dashboard utama', tuning: 'Tuning PID', analisis: 'Analisis respons step', rekaman: 'Rekaman dan log' };
function showView(v) {
  if (!VIEWS[v]) v = 'monitor';
  document.querySelectorAll('[data-panel]').forEach((el) => { el.hidden = el.dataset.panel !== v; });
  document.querySelectorAll('.nav-a').forEach((a) => {
    if (a.dataset.view === v) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  setText($('page-title'), VIEWS[v]);
  chartV.resize(); chartD.resize(); dirty = true;
}
window.addEventListener('hashchange', () => showView(location.hash.slice(1)));
showView(location.hash.slice(1));

// rentang grafik
function rangeLabel() { return WINDOW_S < 60 ? `${WINDOW_S} detik terakhir` : `${WINDOW_S / 60} menit terakhir`; }
document.querySelectorAll('[data-range]').forEach((b) => {
  b.onclick = () => {
    WINDOW_S = +b.dataset.range;
    document.querySelectorAll('[data-range]').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    if (!frozen) setText($('plot-meta'), rangeLabel());
    lastDonutAt = 0; dirty = true;
  };
});

// tanggal dan jam di header
function tickClock() {
  const d = new Date();
  setText($('page-date'), d.toLocaleDateString('id-ID', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }) +
    ' · ' + d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }));
}
tickClock(); setInterval(tickClock, 15000);

// kartu pengguna di sidebar
function updateUser() {
  const c = ONLINE ? savedCred() : null;
  const name = DEMO ? 'demo' : ONLINE ? (c?.user || 'belum masuk') : 'operator lokal';
  setText($('u-name'), name);
  setText($('u-avatar'), name.charAt(0).toUpperCase());
  setText($('u-role'), VIEWER ? 'Pemantau' : 'Operator');
  setText($('u-link'), DEMO ? 'Simulasi di browser' : ONLINE ? 'MQTT EMQX Cloud · 5 Hz' : 'WebSocket lokal · 10 Hz');
}
updateUser();
const setViewerBase = setViewer;
setViewer = (v) => { setViewerBase(v); updateUser(); };
$('login-form').addEventListener('submit', () => setTimeout(updateUser, 0));

// selisih terhadap ±10 detik lalu, untuk kartu KPI
function sampleAgo(sec) {
  if (buffer.length < 2) return null;
  const i = nearestIndex(buffer, buffer[buffer.length - 1].t - sec);
  const p = buffer[i];
  return buffer[buffer.length - 1].t - p.t > sec * 0.6 ? p : null;
}
function setDelta(id, cur, old, d, unit) {
  const el = $(id);
  if (cur === null || old === null || old === undefined) { setText(el, '–'); return; }
  const dv = cur - old;
  const tol = 0.5 * 10 ** -d;
  const cls = Math.abs(dv) < tol ? '' : dv > 0 ? 'up' : 'down';
  const txt = Math.abs(dv) < tol ? 'tetap vs 10 s lalu' : `${f(Math.abs(dv), d)} ${unit} vs 10 s lalu`;
  if (el.textContent !== txt || el.firstElementChild?.className !== cls) el.innerHTML = `<span class="${cls}">${txt}</span>`;
}

const gaugePt = (v, r) => {
  const a = Math.PI * (1 - Math.min(GAUGE_MAX, Math.max(0, v)) / GAUGE_MAX);
  return [120 + r * Math.cos(a), 126 - r * Math.sin(a)];
};
function updateExtras(p) {
  const live = !!p && wsOpen && rpLinkOk !== false;
  const old = live ? sampleAgo(10) : null;
  setDelta('d-vout', live ? p.vout : null, old?.vout, 2, 'V');
  setDelta('d-vin', live ? p.vin : null, old?.vin, 2, 'V');
  setDelta('d-iin', live ? p.iin : null, old?.iin, 3, 'A');
  setDelta('d-pin', live ? p.pin : null, old?.pin, 2, 'W');
  setText($('d-vref'), !live ? '–' : p.state === 2 ? 'PID aktif' : p.state === 1 ? 'mode manual' : p.state === 3 ? 'fault' : 'converter mati');

  // waktu jalan sejak START
  const running = live && (p.state === 1 || p.state === 2);
  if (running && runSince === null) runSince = p.t;
  if (!running) runSince = null;
  if (running) {
    const s = Math.max(0, p.t - runSince);
    setText($('r-up'), s < 60 ? `${Math.floor(s)} s` : s < 3600 ? `${Math.floor(s / 60)} m ${Math.floor(s % 60)} s` : `${Math.floor(s / 3600)} j ${Math.floor(s / 60 % 60)} m`);
    setText($('d-up'), p.state === 2 ? 'sejak Mulai PID' : 'sejak mode manual');
  } else {
    setText($('r-up'), '–');
    setText($('d-up'), live && p.state === 3 ? 'berhenti karena fault' : 'converter mati');
  }

  // gauge
  const v = p ? p.vout : 0;
  $('g-arc').setAttribute('stroke-dasharray', `${(Math.min(GAUGE_MAX, Math.max(0, v)) / GAUGE_MAX * 100).toFixed(2)} 100`);
  setText($('g-num'), p ? f(p.vout, 2) : '–');
  setText($('g-vref'), p ? `${f(p.vref, 1)} V` : '–');
  const ref = $('g-ref');
  if (p) {
    const [x1, y1] = gaugePt(p.vref, 84), [x2, y2] = gaugePt(p.vref, 108);
    ref.setAttribute('x1', x1.toFixed(1)); ref.setAttribute('y1', y1.toFixed(1));
    ref.setAttribute('x2', x2.toFixed(1)); ref.setAttribute('y2', y2.toFixed(1));
  }
  ref.style.display = p ? '' : 'none';

  updateProtection(live ? p : null);
  if (performance.now() - lastDonutAt > 500) { lastDonutAt = performance.now(); updateDonut(); }
}

function setTile(key, value, status, tone) {
  setText($('pv-' + key), value);
  setText($('ps-' + key), status);
  const t = $('pt-' + key);
  if (t.dataset.tone !== tone) t.dataset.tone = tone;
}
function updateProtection(p) {
  if (!p) { for (const k of ['ovp', 'uvlo', 'ocp', 'fb']) setTile(k, '–', 'tidak ada data', ''); return; }
  const trip = (code) => p.state === 3 && p.fault === code;
  setTile('ovp', `${f(p.vout, 1)} V`, trip(1) ? 'Trip' : p.vout > 28 ? 'Dekat batas' : 'Aman', trip(1) ? 'crit' : p.vout > 28 ? 'warn' : 'good');
  setTile('uvlo', `${f(p.vin, 1)} V`, trip(3) ? 'Trip' : p.vin < 11.5 ? 'Dekat batas' : 'Aman', trip(3) ? 'crit' : p.vin < 11.5 ? 'warn' : 'good');
  setTile('ocp', `${f(p.iin, 3)} A`, trip(4) ? 'Trip' : p.iin > 0.64 ? 'Dekat batas' : 'Aman', trip(4) ? 'crit' : p.iin > 0.64 ? 'warn' : 'good');
  const run = p.state === 1 || p.state === 2;
  setTile('fb', run ? `${f(p.vout, 1)} V` : 'siaga', trip(2) ? 'Trip' : run ? 'Terbaca' : 'Siaga', trip(2) ? 'crit' : run ? 'good' : '');
}

function updateDonut() {
  const vis = visibleWindow(frozen || buffer);
  let inB = 0, outB = 0, off = 0;
  for (const q of vis) {
    if (q.state !== 2) off++;
    else if (Math.abs(q.vout - q.vref) <= 0.02 * q.vref) inB++;
    else outB++;
  }
  const n = inB + outB, all = vis.length || 1;
  const pct = n ? inB / n * 100 : 0;
  $('dn-arc').setAttribute('stroke-dasharray', `${pct.toFixed(1)} 100`);
  setText($('dn-num'), n ? `${f(pct, pct >= 99.95 || pct < 10 ? 0 : 1)}%` : '–');
  const secs = (k) => `${f(k / TEL_HZ, 1)} s`;
  setText($('dn-in'), n ? secs(inB) : '–');
  setText($('dn-out'), n ? secs(outB) : '–');
  setText($('dn-off'), vis.length ? `${Math.round(off / all * 100)}%` : '–');
  setText($('dn-meta'), `selama PID aktif · ${rangeLabel()}`);
}

// batang per percobaan (6 terakhir)
function renderBars() {
  const last = history.slice(-6).reverse();
  const draw = (id, key, fmt) => {
    const el = $(id);
    const vals = last.map((h) => (Number.isFinite(h[key]) ? h[key] : null));
    const max = Math.max(...vals.filter((v) => v !== null), 0) || 1;
    el.innerHTML = last.length ? last.map((h, i) => {
      const v = vals[i];
      const w = v === null ? 0 : Math.max(2, v / max * 100);
      return `<li><span class="b-no">${h.no}</span><span class="b-body"><span class="b-lbl">${f(h.r0, 1)} → ${f(h.r1, 1)} V · Kp ${h.kp ?? '?'} · Ki ${h.ki ?? '?'}</span>` +
        `<span class="b-track"><span class="b-fill" style="width:${w.toFixed(1)}%"></span></span></span><span class="b-val">${fmt(v, h)}</span></li>`;
    }).join('') : '<li class="b-empty">Belum ada percobaan.</li>';
  };
  draw('bars-os', 'os', (v) => v === null ? '–' : `${f(v, 1)}%`);
  draw('bars-ts', 'ts', (v) => v === null ? 'belum' : v < 0.1 ? '< 0.1 s' : `${f(v, 2)} s`);
}
renderBars();
updateExtras(latest);
