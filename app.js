'use strict';

/* ================================================================
   ScanTax — justificatifs déductibles, stockés sur le téléphone
   ================================================================ */

const TARGET_YEAR = 2027;
// À changer à chaque publication (et dans version.json + sw.js)
const APP_VERSION = '2026-12-14.3';

/* ---------------- Utilitaires ---------------- */

const $ = sel => document.querySelector(sel);
const chf = cents => 'CHF ' + (cents / 100).toLocaleString('de-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plain = cents => (cents / 100).toFixed(2);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const todayISO = () => new Date().toISOString().slice(0, 10);
const fmtDate = iso => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
const versionLabel = v => { const [d, n] = v.split('.'); return `${fmtDate(d)}${n && n !== '1' ? ' (n° ' + n + ')' : ''}`; };
const fold = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const MONTHS = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];

function parseAmount(str) {
  if (!str) return null;
  const s = String(str).replace(/[’'\s]/g, '').replace(',', '.').replace(/[^\d.]/g, '');
  const n = parseFloat(s);
  return isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------------- Catégories (modifiables) ---------------- */

const DEFAULT_CATS = [
  { id: 'deplacement', icon: '⛽', name: 'Essence & déplacements' },
  { id: 'repas',       icon: '🍽️', name: 'Restaurant & nourriture' },
  { id: 'habits',      icon: '👕', name: 'Habits' },
  { id: 'formation',   icon: '🎓', name: 'Formation' },
  { id: 'sponsor',     icon: '🤝', name: 'Sponsor & événements' },
];
const CAT_PRESETS = [
  { icon: '💻', name: 'Matériel & électronique' },
  { icon: '📱', name: 'Téléphone & internet' },
  { icon: '📚', name: 'Livres & abonnements' },
  { icon: '🏠', name: 'Bureau à domicile' },
  { icon: '🩺', name: 'Santé' },
  { icon: '📦', name: 'Autre' },
];
let CATEGORIES = [];
let CAT = {};
function loadCats() {
  try {
    const saved = JSON.parse(localStorage.getItem('scantax-cats'));
    CATEGORIES = Array.isArray(saved) && saved.length ? saved : DEFAULT_CATS.map(c => ({ ...c }));
  } catch { CATEGORIES = DEFAULT_CATS.map(c => ({ ...c })); }
  CAT = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));
}
function saveCats() {
  localStorage.setItem('scantax-cats', JSON.stringify(CATEGORIES));
  CAT = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));
}
const visibleCats = () => CATEGORIES.filter(c => !c.hidden);
const catOf = id => CAT[id] || { id, icon: '📄', name: 'Sans catégorie' };
loadCats();

/* ---------------- Base de données (IndexedDB) ---------------- */

const db = {
  _p: null,
  open() {
    if (this._p) return this._p;
    this._p = new Promise((resolve, reject) => {
      const req = indexedDB.open('scantax', 1);
      req.onupgradeneeded = () => {
        const s = req.result.createObjectStore('receipts', { keyPath: 'id' });
        s.createIndex('date', 'date');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._p;
  },
  async tx(mode, fn) {
    const d = await this.open();
    return new Promise((resolve, reject) => {
      const t = d.transaction('receipts', mode);
      const store = t.objectStore('receipts');
      let result;
      Promise.resolve(fn(store)).then(r => (result = r));
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  },
  all() {
    return this.tx('readonly', s => new Promise(res => {
      const r = s.getAll();
      r.onsuccess = () => res(r.result);
    }));
  },
  put(rec) { return this.tx('readwrite', s => { s.put(rec); }); },
  del(id) { return this.tx('readwrite', s => { s.delete(id); }); },
};

/* ---------------- État ---------------- */

const state = {
  receipts: [],
  year: null,
  view: 'home',
  category: null,
  editing: null,      // justificatif en cours d'édition
  history: [],
  ocrRun: 0,
  search: { q: '', year: 'current', month: '', cat: '', review: false },
};
const queue = { files: [], pos: 0, total: 0 };   // import de plusieurs fichiers
const thumbUrls = new Map();

function thumbUrl(rec) {
  if (!rec.thumb) return '';
  let u = thumbUrls.get(rec.id);
  if (!u) { u = URL.createObjectURL(rec.thumb); thumbUrls.set(rec.id, u); }
  return u;
}
function dropThumb(id) {
  const u = thumbUrls.get(id);
  if (u) { URL.revokeObjectURL(u); thumbUrls.delete(id); }
}

async function reload() {
  state.receipts = await db.all();
  state.receipts.sort((a, b) => (b.date + b.createdAt).localeCompare(a.date + a.createdAt));
}

/* ---------------- Navigation ---------------- */

function show(view, push = true) {
  if (push && state.view !== view) state.history.push(state.view);
  state.view = view;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  $('#fab-bar').hidden = !(view === 'home' || view === 'category' || view === 'search');
  window.scrollTo(0, 0);
  render();
}
function back() {
  const prev = state.history.pop() || 'home';
  show(prev, false);
}
document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', back));

/* ---------------- Rendu ---------------- */

const yearReceipts = () => state.receipts.filter(r => r.date.startsWith(String(state.year)));

function allYears() {
  const years = new Set([TARGET_YEAR, new Date().getFullYear(), state.year]);
  state.receipts.forEach(r => years.add(+r.date.slice(0, 4)));
  return [...years].filter(Boolean).sort((a, b) => b - a);
}

function renderYearSelect() {
  $('#year-select').innerHTML = allYears().map(y => `<option value="${y}" ${y === state.year ? 'selected' : ''}>${y}</option>`).join('');
}

function itemHTML(r, showCat) {
  const c = catOf(r.category);
  const title = r.merchant || c.name;
  const meta = [fmtDate(r.date), showCat ? c.name : null, r.note].filter(Boolean).join(' · ');
  return `<li class="receipt-item" data-id="${r.id}">
    <img class="receipt-thumb" src="${thumbUrl(r)}" alt="">
    <div class="receipt-main">
      <div class="receipt-title">${esc(title)}${r.review ? ' <span class="badge-review">À vérifier</span>' : ''}${r.pdf ? ' <span class="badge-pdf">PDF</span>' : ''}</div>
      <div class="receipt-meta">${esc(meta)}</div>
    </div>
    <div class="receipt-amount">${chf(r.amount)}</div>
  </li>`;
}

function renderHome() {
  renderYearSelect();
  const rs = yearReceipts();
  const total = rs.reduce((s, r) => s + r.amount, 0);
  $('#total-year').textContent = state.year;
  $('#total-amount').textContent = chf(total);
  $('#total-count').textContent = plural(rs.length, 'justificatif');

  const toReview = rs.filter(r => r.review).length;
  const rb = $('#review-banner');
  rb.hidden = !toReview;
  rb.textContent = `⚠︎ ${toReview} justificatif${toReview > 1 ? 's' : ''} à vérifier`;

  // Catégories visibles + catégories masquées qui contiennent encore des tickets cette année
  const shown = CATEGORIES.filter(c => !c.hidden || rs.some(r => r.category === c.id));
  $('#cat-grid').innerHTML = shown.map(c => {
    const items = rs.filter(r => r.category === c.id);
    const sum = items.reduce((s, r) => s + r.amount, 0);
    return `<button class="cat-card" data-cat="${c.id}">
      <span class="cat-icon">${esc(c.icon)}</span>
      <span class="cat-name">${esc(c.name)}</span>
      <span class="cat-sum">${chf(sum)}</span>
      <span class="cat-count">${plural(items.length, 'ticket')}</span>
    </button>`;
  }).join('');

  const recent = rs.slice(0, 8);
  $('#recent-list').innerHTML = recent.map(r => itemHTML(r, true)).join('');
  document.getElementById('home-empty')?.remove();
  if (!recent.length) {
    $('#recent-list').insertAdjacentHTML('afterend',
      `<p class="empty" id="home-empty">Aucun justificatif pour ${state.year}.<br>Appuie sur « Scanner un ticket » pour commencer.</p>`);
  }
  renderVersion();
}

function renderCategory() {
  const c = catOf(state.category);
  const items = yearReceipts().filter(r => r.category === c.id);
  $('#cat-title').textContent = `${c.icon} ${c.name}`;
  $('#cat-total').textContent = chf(items.reduce((s, r) => s + r.amount, 0));
  $('#cat-count').textContent = `${plural(items.length, 'ticket')} · ${state.year}`;
  $('#cat-list').innerHTML = items.map(r => itemHTML(r, false)).join('');
  document.getElementById('cat-empty')?.remove();
  if (!items.length) $('#cat-list').insertAdjacentHTML('afterend', `<p class="empty" id="cat-empty">Aucun ticket dans cette catégorie.</p>`);
}

async function renderSettings() {
  let info = `${plural(state.receipts.length, 'justificatif')} enregistré${state.receipts.length > 1 ? 's' : ''} au total.`;
  try {
    if (navigator.storage?.estimate) {
      const { usage } = await navigator.storage.estimate();
      info += ` Espace utilisé : ${(usage / 1048576).toFixed(1)} Mo.`;
    }
    if (navigator.storage?.persisted && await navigator.storage.persisted()) info += ' Stockage protégé ✓';
  } catch {}
  $('#storage-info').textContent = info;
  renderVersion();
}

function render() {
  if (state.view === 'home') renderHome();
  else if (state.view === 'category') renderCategory();
  else if (state.view === 'settings') renderSettings();
  else if (state.view === 'search') renderSearch();
  else if (state.view === 'categories') renderCatEditor();
}

/* ---------------- Version / mise à jour automatique ---------------- */

const version = { latest: null, offline: false, checkedAt: 0 };

function renderVersion() {
  let status;
  if (version.offline) status = 'hors ligne';
  else if (!version.latest) status = 'vérification…';
  else if (version.latest > APP_VERSION) status = 'mise à jour disponible';
  else status = '✓ à jour';
  $('#home-version').textContent = `Version du ${versionLabel(APP_VERSION)} · ${status}`;
  $('#version-info').textContent = `Version du ${versionLabel(APP_VERSION)}`;
  $('#version-status').textContent =
    version.offline ? 'Hors ligne : la vérification se fera à la prochaine connexion.'
    : !version.latest ? 'Vérification…'
    : version.latest > APP_VERSION ? `Nouvelle version du ${versionLabel(version.latest)} : elle s'installe à la prochaine ouverture.`
    : '✓ C\'est la dernière version.';
}

async function installUpdate() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
    for (const k of await caches.keys()) if (k.startsWith('scantax-') && k !== 'scantax-cdn') await caches.delete(k);
  } catch {}
  location.reload();
}

// À l'ouverture : si une nouvelle version existe, elle s'installe toute seule (un seul essai par version)
async function autoUpdate() {
  if (Date.now() - version.checkedAt < 60_000) return;
  version.checkedAt = Date.now();
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) throw new Error(r.status);
    version.latest = (await r.json()).version;
    version.offline = false;
  } catch {
    version.offline = true;
    renderVersion();
    return;
  }
  const tried = sessionStorage.getItem('scantax-update-try');
  if (version.latest > APP_VERSION) {
    const busy = state.view === 'edit' || !$('#crop').hidden || queue.total;
    if (tried !== version.latest && !busy) {
      sessionStorage.setItem('scantax-update-try', version.latest);
      return installUpdate();
    }
    $('#update-banner').hidden = false;      // l'installation auto n'a pas pu se faire
  } else {
    $('#update-banner').hidden = true;
    if (tried && tried === APP_VERSION) {
      sessionStorage.removeItem('scantax-update-try');
      toast(`✓ App mise à jour · version du ${versionLabel(APP_VERSION)}`, 3500);
    }
  }
  renderVersion();
}
$('#btn-update-now').addEventListener('click', () => { toast('Mise à jour…'); installUpdate(); });
$('#home-version').addEventListener('click', () => show('settings'));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') autoUpdate(); });

/* ---------------- Interactions accueil / listes ---------------- */

$('#year-select').addEventListener('change', e => {
  state.year = +e.target.value;
  localStorage.setItem('scantax-year', state.year);
  render();
});
$('#btn-settings').addEventListener('click', () => show('settings'));
$('#btn-search').addEventListener('click', () => { state.search.review = false; show('search'); });
$('#review-banner').addEventListener('click', () => {
  Object.assign(state.search, { q: '', year: 'current', month: '', cat: '', review: true });
  show('search');
});
$('#btn-manage-cats').addEventListener('click', () => show('categories'));

$('#cat-grid').addEventListener('click', e => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  state.category = b.dataset.cat;
  show('category');
});

function onListClick(e) {
  const li = e.target.closest('[data-id]');
  if (!li) return;
  const rec = state.receipts.find(r => r.id === li.dataset.id);
  if (rec) openEditor({ ...rec }, false);
}
['#recent-list', '#cat-list', '#s-list'].forEach(s => $(s).addEventListener('click', onListClick));

/* ---------------- Recherche et filtres ---------------- */

function renderSearch() {
  const s = state.search;
  $('#s-query').value = s.q;
  $('#s-year').innerHTML = `<option value="current">${state.year}</option><option value="all">Toutes les années</option>` +
    allYears().filter(y => y !== state.year).map(y => `<option value="${y}">${y}</option>`).join('');
  $('#s-year').value = s.year;
  $('#s-month').innerHTML = `<option value="">Tous les mois</option>` + MONTHS.map((m, i) => `<option value="${String(i + 1).padStart(2, '0')}">${m[0].toUpperCase() + m.slice(1)}</option>`).join('');
  $('#s-month').value = s.month;
  $('#s-cat').innerHTML = `<option value="">Toutes catégories</option>` + CATEGORIES.map(c => `<option value="${c.id}">${esc(c.icon + ' ' + c.name)}</option>`).join('');
  $('#s-cat').value = s.cat;
  $('#s-review').checked = s.review;
  renderSearchResults();
}

function renderSearchResults() {
  const s = state.search;
  const year = s.year === 'current' ? String(state.year) : s.year === 'all' ? '' : s.year;
  const words = fold(s.q).split(/\s+/).filter(Boolean);
  const items = state.receipts.filter(r => {
    if (year && !r.date.startsWith(year)) return false;
    if (s.month && r.date.slice(5, 7) !== s.month) return false;
    if (s.cat && r.category !== s.cat) return false;
    if (s.review && !r.review) return false;
    if (!words.length) return true;
    const hay = fold([r.merchant, r.note, catOf(r.category).name, plain(r.amount), fmtDate(r.date), MONTHS[+r.date.slice(5, 7) - 1]].join(' '));
    return words.every(w => hay.includes(w.replace(',', '.')));
  });
  $('#s-total').textContent = chf(items.reduce((t, r) => t + r.amount, 0));
  $('#s-count').textContent = plural(items.length, 'justificatif');
  $('#s-list').innerHTML = items.map(r => itemHTML(r, true)).join('');
  document.getElementById('s-empty')?.remove();
  if (!items.length) $('#s-list').insertAdjacentHTML('afterend', `<p class="empty" id="s-empty">Aucun résultat.</p>`);
}
$('#s-query').addEventListener('input', e => { state.search.q = e.target.value; renderSearchResults(); });
$('#s-year').addEventListener('change', e => { state.search.year = e.target.value; renderSearchResults(); });
$('#s-month').addEventListener('change', e => { state.search.month = e.target.value; renderSearchResults(); });
$('#s-cat').addEventListener('change', e => { state.search.cat = e.target.value; renderSearchResults(); });
$('#s-review').addEventListener('change', e => { state.search.review = e.target.checked; renderSearchResults(); });

/* ---------------- Gestion des catégories ---------------- */

function renderCatEditor() {
  const used = id => state.receipts.filter(r => r.category === id).length;
  $('#cat-edit-list').innerHTML = CATEGORIES.map((c, i) => {
    const n = used(c.id);
    return `<li class="cat-edit ${c.hidden ? 'is-hidden' : ''}" data-id="${c.id}">
      <input class="cat-edit-icon" value="${esc(c.icon)}" maxlength="4" aria-label="Icône">
      <div class="cat-edit-main">
        <input class="cat-edit-name" value="${esc(c.name)}" aria-label="Nom">
        <span class="cat-edit-count">${plural(n, 'ticket')}${c.hidden ? ' · masquée' : ''}</span>
      </div>
      <div class="cat-edit-actions">
        <button class="mini-btn" data-act="up" ${i === 0 ? 'disabled' : ''} aria-label="Monter">↑</button>
        <button class="mini-btn" data-act="toggle" aria-label="${c.hidden ? 'Afficher' : 'Masquer'}" title="${c.hidden ? 'Afficher' : 'Masquer'}">${c.hidden ? '🙈' : '👁'}</button>
        ${n ? '' : '<button class="mini-btn danger" data-act="delete" aria-label="Supprimer" title="Supprimer">🗑</button>'}
      </div>
    </li>`;
  }).join('');
  $('#cat-presets').innerHTML = CAT_PRESETS.filter(p => !CATEGORIES.some(c => c.name === p.name))
    .map(p => `<button type="button" class="chip" data-icon="${p.icon}" data-name="${esc(p.name)}">${p.icon} ${esc(p.name)}</button>`).join('');
}

$('#cat-edit-list').addEventListener('change', e => {
  const li = e.target.closest('[data-id]');
  if (!li) return;
  const c = CAT[li.dataset.id];
  if (e.target.classList.contains('cat-edit-icon')) c.icon = e.target.value.trim() || '📄';
  if (e.target.classList.contains('cat-edit-name')) c.name = e.target.value.trim() || c.name;
  saveCats();
  toast('Catégorie modifiée');
});
$('#cat-edit-list').addEventListener('click', e => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const id = b.closest('[data-id]').dataset.id;
  const i = CATEGORIES.findIndex(c => c.id === id);
  if (b.dataset.act === 'up' && i > 0) [CATEGORIES[i - 1], CATEGORIES[i]] = [CATEGORIES[i], CATEGORIES[i - 1]];
  if (b.dataset.act === 'toggle') {
    if (!CATEGORIES[i].hidden && visibleCats().length <= 1) return toast('Il faut garder au moins une catégorie');
    CATEGORIES[i].hidden = !CATEGORIES[i].hidden;
  }
  if (b.dataset.act === 'delete') {
    if (!confirm(`Supprimer la catégorie « ${CATEGORIES[i].name} » ?`)) return;
    CATEGORIES.splice(i, 1);
  }
  saveCats();
  renderCatEditor();
});
$('#cat-presets').addEventListener('click', e => {
  const b = e.target.closest('[data-name]');
  if (!b) return;
  $('#new-cat-icon').value = b.dataset.icon;
  $('#new-cat-name').value = b.dataset.name;
});
$('#btn-add-cat').addEventListener('click', () => {
  const name = $('#new-cat-name').value.trim();
  if (!name) return toast('Indique un nom');
  CATEGORIES.push({ id: 'c-' + uid(), icon: $('#new-cat-icon').value.trim() || '📄', name });
  saveCats();
  $('#new-cat-icon').value = '';
  $('#new-cat-name').value = '';
  renderCatEditor();
  toast(`« ${name} » ajoutée`);
});

/* ---------------- Images ---------------- */

const imgW = img => img.naturalWidth || img.width;
const imgH = img => img.naturalHeight || img.height;

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(url), 1000); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Image illisible')); };
    img.src = url;
  });
}

function drawScaled(img, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(imgW(img), imgH(img)));
  const c = document.createElement('canvas');
  c.width = Math.round(imgW(img) * scale);
  c.height = Math.round(imgH(img) * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
const canvasBlob = (c, q) => new Promise(res => c.toBlob(res, 'image/jpeg', q));

/* ---------------- Recadrage avec correction de perspective ---------------- */

// Résout la transformation (homographie) qui envoie le rectangle de sortie sur les 4 coins choisis
function homography(dst, src) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i], [x, y] = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y);
  }
  for (let c = 0; c < 8; c++) {           // élimination de Gauss
    let p = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < 8; r++) {
      const f = A[r][c] / A[c][c];
      for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const h = new Array(8);
  for (let r = 7; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k];
    h[r] = s / A[r][r];
  }
  return h;
}

function warp(img, pts) {
  // Source réduite à 3000 px max (mémoire de l'iPhone)
  const src = drawScaled(img, 3000);
  const k = src.width / imgW(img);
  const P = pts.map(([x, y]) => [x * k, y * k]);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let W = Math.max(dist(P[0], P[1]), dist(P[3], P[2]));
  let H = Math.max(dist(P[0], P[3]), dist(P[1], P[2]));
  const s = Math.min(1, 2400 / Math.max(W, H));
  W = Math.max(10, Math.round(W * s)); H = Math.max(10, Math.round(H * s));
  const h = homography([[0, 0], [W, 0], [W, H], [0, H]], P);
  const sd = src.getContext('2d').getImageData(0, 0, src.width, src.height).data;
  const sw = src.width, sh = src.height;
  const out = document.createElement('canvas');
  out.width = W; out.height = H;
  const octx = out.getContext('2d');
  const od = octx.createImageData(W, H);
  const o = od.data;
  for (let v = 0; v < H; v++) {
    for (let u = 0; u < W; u++) {
      const den = h[6] * u + h[7] * v + 1;
      const x = (h[0] * u + h[1] * v + h[2]) / den;
      const y = (h[3] * u + h[4] * v + h[5]) / den;
      const x0 = Math.max(0, Math.min(sw - 2, Math.floor(x))), y0 = Math.max(0, Math.min(sh - 2, Math.floor(y)));
      const fx = Math.max(0, Math.min(1, x - x0)), fy = Math.max(0, Math.min(1, y - y0));
      const i00 = (y0 * sw + x0) * 4, i10 = i00 + 4, i01 = i00 + sw * 4, i11 = i01 + 4;
      const j = (v * W + u) * 4;
      for (let c = 0; c < 3; c++) {
        const top = sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx;
        const bot = sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx;
        o[j + c] = top * (1 - fy) + bot * fy;
      }
      o[j + 3] = 255;
    }
  }
  octx.putImageData(od, 0, 0);
  return out;
}

// Écran de recadrage : renvoie l'image recadrée, l'image entière, ou null (annulé)
function cropImage(img) {
  return new Promise(resolve => {
    const W = imgW(img), H = imgH(img);
    const box = OCR.findReceiptBox(img);
    let pts = box
      ? [[box.x, box.y], [box.x + box.w, box.y], [box.x + box.w, box.y + box.h], [box.x, box.y + box.h]]
      : [[0, 0], [W, 0], [W, H], [0, H]];
    pts = pts.map(([x, y]) => [Math.max(0, Math.min(W, x)), Math.max(0, Math.min(H, y))]);

    const overlay = $('#crop'), stage = $('#crop-stage'), canvas = $('#crop-canvas');
    overlay.hidden = false;
    $('#fab-bar').hidden = true;
    $('#crop-title').textContent = queue.total > 1 ? `Ticket ${queue.pos}/${queue.total} · ajuste les coins` : 'Ajuste les coins du ticket';
    const dpr = window.devicePixelRatio || 1;
    const preview = drawScaled(img, 1600);
    let scale, ox, oy, drag = -1;

    function layout() {
      const cw = stage.clientWidth, ch = stage.clientHeight;
      canvas.width = cw * dpr; canvas.height = ch * dpr;
      canvas.style.width = cw + 'px'; canvas.style.height = ch + 'px';
      scale = Math.min((cw - 40) / W, (ch - 40) / H);
      ox = (cw - W * scale) / 2; oy = (ch - H * scale) / 2;
      draw();
    }
    const toScreen = ([x, y]) => [ox + x * scale, oy + y * scale];
    function draw() {
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(preview, ox, oy, W * scale, H * scale);
      const sp = pts.map(toScreen);
      ctx.beginPath();                                   // assombrit hors du ticket
      ctx.rect(ox, oy, W * scale, H * scale);
      ctx.moveTo(...sp[0]); sp.slice(1).forEach(p => ctx.lineTo(...p)); ctx.closePath();
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fill('evenodd');
      ctx.beginPath();
      ctx.moveTo(...sp[0]); sp.slice(1).forEach(p => ctx.lineTo(...p)); ctx.closePath();
      ctx.strokeStyle = '#5eead4'; ctx.lineWidth = 2; ctx.stroke();
      sp.forEach(([x, y], i) => {
        ctx.beginPath(); ctx.arc(x, y, i === drag ? 15 : 12, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(94,234,212,0.25)'; ctx.fill();
        ctx.lineWidth = 2.5; ctx.strokeStyle = '#fff'; ctx.stroke();
      });
    }
    function pos(e) {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    }
    function down(e) {
      const [x, y] = pos(e);
      let best = -1, bd = 44;
      pts.map(toScreen).forEach(([px, py], i) => { const d = Math.hypot(px - x, py - y); if (d < bd) { bd = d; best = i; } });
      if (best < 0) return;
      drag = best;
      canvas.setPointerCapture(e.pointerId);
      e.preventDefault();
      draw();
    }
    function move(e) {
      if (drag < 0) return;
      const [x, y] = pos(e);
      pts[drag] = [Math.max(0, Math.min(W, (x - ox) / scale)), Math.max(0, Math.min(H, (y - oy) / scale))];
      draw();
    }
    function up() { drag = -1; draw(); }
    function done(result) {
      overlay.hidden = true;
      canvas.removeEventListener('pointerdown', down);
      canvas.removeEventListener('pointermove', move);
      canvas.removeEventListener('pointerup', up);
      canvas.removeEventListener('pointercancel', up);
      window.removeEventListener('resize', layout);
      $('#crop-ok').onclick = $('#crop-full').onclick = $('#crop-cancel').onclick = null;
      $('#fab-bar').hidden = !(state.view === 'home' || state.view === 'category' || state.view === 'search');
      resolve(result);
    }
    canvas.addEventListener('pointerdown', down);
    canvas.addEventListener('pointermove', move);
    canvas.addEventListener('pointerup', up);
    canvas.addEventListener('pointercancel', up);
    window.addEventListener('resize', layout);
    $('#crop-ok').onclick = () => {
      const full = pts.every(([x, y], i) => Math.hypot(x - [0, W, W, 0][i], y - [0, 0, H, H][i]) < 2);
      done(full ? img : warp(img, pts));
    };
    $('#crop-full').onclick = () => done(img);
    $('#crop-cancel').onclick = () => done(null);
    requestAnimationFrame(layout);
  });
}

/* ---------------- Éditeur ---------------- */

function renderChips(selected) {
  const cats = CATEGORIES.filter(c => !c.hidden || c.id === selected);
  $('#f-cat').innerHTML = cats.map(c =>
    `<button type="button" class="chip ${c.id === selected ? 'selected' : ''}" data-cat="${c.id}">${esc(c.icon)} ${esc(c.name)}</button>`
  ).join('');
}
$('#f-cat').addEventListener('click', e => {
  const b = e.target.closest('[data-cat]');
  if (!b) return;
  state.editing.category = b.dataset.cat;
  renderChips(b.dataset.cat);
});

function checkDateWarn() {
  const v = $('#f-date').value;
  const w = $('#date-warn');
  if (v && !v.startsWith(String(state.year))) {
    w.textContent = `⚠︎ Ce ticket date de ${v.slice(0, 4)} : il sera compté dans ${v.slice(0, 4)}, pas dans ${state.year}.`;
    w.hidden = false;
  } else w.hidden = true;
}
$('#f-date').addEventListener('change', checkDateWarn);
['#f-amount', '#f-date', '#f-merchant'].forEach(s =>
  $(s).addEventListener('input', e => e.target.classList.remove('guessed')));

let photoUrl = null;
function setPhoto(blob) {
  if (photoUrl) URL.revokeObjectURL(photoUrl);
  photoUrl = blob ? URL.createObjectURL(blob) : '';
  $('#edit-photo').src = photoUrl;
}

function editTitle(isNew) {
  if (!isNew) return 'Justificatif';
  return queue.total > 1 ? `Ticket ${queue.pos}/${queue.total}` : 'Nouveau ticket';
}

function openEditor(rec, isNew) {
  state.editing = rec;
  state.editing._isNew = isNew;
  $('#edit-title').textContent = editTitle(isNew);
  $('#f-amount').value = rec.amount ? plain(rec.amount) : '';
  $('#f-date').value = rec.date || '';
  $('#f-date').classList.remove('touched');
  $('#f-merchant').value = rec.merchant || '';
  $('#f-note').value = rec.note || '';
  $('#f-review').checked = !!rec.review;
  ['#f-amount', '#f-date', '#f-merchant'].forEach(s => $(s).classList.remove('guessed'));
  renderChips(rec.category);
  setPhoto(rec.photo);
  $('#btn-delete').hidden = isNew;
  $('#edit-cancel').textContent = isNew && queue.total > 1 ? '‹ Passer' : '‹ Annuler';
  $('#ocr-status').hidden = true;
  clearOcrUi();
  updatePdfLink();
  checkDateWarn();
  if (state.view !== 'edit') show('edit');
  else window.scrollTo(0, 0);
}

/* ----- PDF (factures) : pdf.js chargé seulement si besoin ----- */
let pdfjsPromise = null;
function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = new Promise((resolve, reject) => {
      const base = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/legacy/build/';
      const sc = document.createElement('script');
      sc.src = base + 'pdf.min.js';
      sc.onload = () => { pdfjsLib.GlobalWorkerOptions.workerSrc = base + 'pdf.worker.min.js'; resolve(pdfjsLib); };
      sc.onerror = () => { pdfjsPromise = null; reject(new Error('pdf.js indisponible (hors ligne ?)')); };
      document.head.appendChild(sc);
    });
  }
  return pdfjsPromise;
}

// Reconstitue les lignes du PDF à partir de la position des mots
async function pdfText(pdf, maxPages = 3) {
  const lines = [];
  for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
    const page = await pdf.getPage(p);
    const tc = await page.getTextContent();
    const rows = [];
    for (const it of tc.items) {
      if (!it.str || !it.str.trim()) continue;
      const x = it.transform[4], y = it.transform[5];
      let row = rows.find(r => Math.abs(r.y - y) < 3);
      if (!row) rows.push(row = { y, items: [] });
      row.items.push({ x, s: it.str });
    }
    rows.sort((a, b) => b.y - a.y);
    for (const r of rows) lines.push(r.items.sort((a, b) => a.x - b.x).map(i => i.s.trim()).join('  '));
  }
  return lines.join('\n');
}

const isPdf = f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name || '');
// Capture d'écran / image déjà « à plat » : pas besoin de recadrer
const isFlatImage = f => /png|gif|webp/i.test(f.type) || /capture|screenshot|bildschirmfoto/i.test(f.name || '');

/* ----- File d'attente : un ou plusieurs fichiers ----- */

function enqueue(files) {
  files = [...files].filter(f => f && (f.type.startsWith('image/') || isPdf(f)));
  if (!files.length) return;
  const idle = !queue.total;
  queue.files.push(...files);
  queue.total += files.length;
  if (idle) nextInQueue();
  else if (state.view === 'edit' && state.editing?._isNew) $('#edit-title').textContent = editTitle(true);
}

async function nextInQueue() {
  const f = queue.files.shift();
  if (!f) { queue.total = 0; queue.pos = 0; return false; }
  queue.pos++;
  await handleFile(f);
  return true;
}

// Après Enregistrer / Passer / Annuler : fichier suivant ou retour
async function afterItem() {
  if (queue.files.length) return nextInQueue();
  const wasBatch = queue.total > 1;
  queue.total = 0; queue.pos = 0;
  if (state.view === 'edit') back();
  if (wasBatch) toast('Import terminé');
}

async function handleFile(file, { retake = false } = {}) {
  try {
    let img, pdfBlob = null, pdfTextContent = '';
    if (isPdf(file)) {
      toast('Ouverture du PDF…');
      const pdfjs = await loadPdfJs();
      const buf = await file.arrayBuffer();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(buf.slice(0)) }).promise;
      const page = await pdf.getPage(1);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(3, 1600 / vp0.width) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      img = c;
      pdfBlob = new Blob([buf], { type: 'application/pdf' });
      pdfTextContent = await pdfText(pdf);
    } else {
      const raw = await loadImage(file);
      img = isFlatImage(file) ? raw : await cropImage(raw);
      if (!img) { if (!retake) await afterItem(); return; }   // recadrage annulé
    }
    const photo = await canvasBlob(drawScaled(img, 1800), 0.8);
    const thumb = await canvasBlob(drawScaled(img, 160), 0.7);

    if (retake && state.editing) {
      // « Reprendre la photo » : on garde les champs saisis
      Object.assign(state.editing, { photo, thumb, pdf: pdfBlob });
      setPhoto(photo);
    } else {
      const defaultDate = String(state.year) === todayISO().slice(0, 4) ? todayISO() : '';
      openEditor({
        id: uid(), createdAt: new Date().toISOString(),
        amount: null, date: defaultDate,
        category: state.view === 'category' ? state.category : null,
        merchant: '', note: '', photo, thumb, pdf: pdfBlob, review: false,
      }, true);
    }
    updatePdfLink();

    // PDF avec du texte : lecture directe, exacte et instantanée
    if (pdfTextContent.replace(/\s/g, '').length > 30) {
      const run = ++state.ocrRun;
      clearOcrUi();
      applyResult(OCR.analyse(pdfTextContent), run);
    } else {
      runOcr(img);
    }
  } catch (err) {
    console.error(err);
    toast(isPdf(file) ? 'Impossible de lire ce PDF.' : 'Impossible de lire cette photo.');
    if (!retake && state.view !== 'edit') await afterItem();
  }
}

function updatePdfLink() {
  $('#btn-open-pdf').hidden = !state.editing?.pdf;
  $('#btn-recrop').hidden = !state.editing?.photo || !!state.editing?.pdf;
}
$('#btn-open-pdf').addEventListener('click', () => {
  const pdf = state.editing?.pdf;
  if (!pdf) return;
  const url = URL.createObjectURL(pdf);
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
$('#btn-recrop').addEventListener('click', async () => {
  const rec = state.editing;
  if (!rec?.photo) return;
  const img = await loadImage(rec.photo);
  const out = await cropImage(img);
  if (!out || out === img) return;
  rec.photo = await canvasBlob(drawScaled(out, 1800), 0.8);
  rec.thumb = await canvasBlob(drawScaled(out, 160), 0.7);
  setPhoto(rec.photo);
  if (!$('#f-amount').value || !$('#f-date').value) runOcr(out);
});

function renderSuggest(el, values, current, fmt, onPick) {
  const vals = values.filter(v => String(v) !== current && fmt(v) !== current).slice(0, 4);
  el.innerHTML = vals.length
    ? '<span>Autres valeurs lues :</span>' + vals.map(v => `<button type="button" class="suggest-chip" data-v="${esc(v)}">${esc(fmt(v))}</button>`).join('')
    : '';
  el.onclick = e => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    onPick(b.dataset.v);
    el.innerHTML = '';
  };
}

function clearOcrUi() {
  $('#amount-suggest').innerHTML = '';
  $('#date-suggest').innerHTML = '';
  $('#ocr-raw').textContent = '';
  $('#ocr-details').hidden = true;
  $('#currency-warn').hidden = true;
}

function applyResult(res, run) {
  if (!res || run !== state.ocrRun || state.view !== 'edit') return;
  console.log('[OCR]', res);
  state.editing._rawMerchant = res.rawMerchant || res.merchant;
  state.editing._ocrMerchant = res.merchant || '';

  let found = 0;
  const amountEl = $('#f-amount'), dateEl = $('#f-date'), merchEl = $('#f-merchant');
  if (res.amount && !amountEl.value) { amountEl.value = plain(res.amount); amountEl.classList.add('guessed'); found++; }
  if (res.date && !dateEl.classList.contains('touched')) { dateEl.value = res.date; dateEl.classList.add('guessed'); found++; }
  if (res.merchant && !merchEl.value) { merchEl.value = res.merchant; merchEl.classList.add('guessed'); }
  const cat = res.category && CAT[res.category] && !CAT[res.category].hidden ? res.category : null;
  if (cat && !state.editing.category) { state.editing.category = cat; renderChips(cat); }

  // Lecture incertaine → marqué « à vérifier » (décochable)
  if (state.editing._isNew) {
    const unsure = !res.amount || res.amountScore < 10 || !res.date || (res.currency && res.currency !== 'CHF');
    $('#f-review').checked = unsure;
  }

  renderSuggest($('#amount-suggest'), res.amounts, amountEl.value, v => plain(+v), v => {
    amountEl.value = plain(+v); amountEl.classList.remove('guessed');
  });
  renderSuggest($('#date-suggest'), res.dates, dateEl.value, v => (v.includes('-') ? fmtDate(v) : v), v => {
    dateEl.value = v; dateEl.classList.remove('guessed'); dateEl.classList.add('touched'); checkDateWarn();
  });
  $('#ocr-raw').textContent = res.text || '(aucun texte lu)';
  $('#ocr-details').hidden = false;

  // Devise étrangère : il faut le montant en CHF (celui du relevé bancaire)
  const cw = $('#currency-warn');
  if (res.currency && res.currency !== 'CHF') {
    cw.textContent = `⚠︎ Montant en ${res.currency} sur le justificatif : remplace-le par le montant débité en CHF (relevé bancaire).`;
    cw.hidden = false;
    const noteEl = $('#f-note');
    if (!noteEl.value && res.amount) noteEl.value = `Montant original ${plain(res.amount)} ${res.currency}`;
  }

  checkDateWarn();
  $('#ocr-status').hidden = true;
  toast(found ? 'Vérifie les champs surlignés' : 'Montant non trouvé, saisis-le à la main');
}

async function runOcr(img) {
  const run = ++state.ocrRun;
  const status = $('#ocr-status');
  const label = $('#ocr-text');
  status.hidden = false;
  label.textContent = 'Lecture du ticket…';
  clearOcrUi();
  let pass = 1;
  try {
    const res = await OCR.read(img, m => {
      if (run !== state.ocrRun) return;
      if (m.status === 'pass') { pass = m.pass; label.textContent = pass === 1 ? 'Lecture du ticket…' : '2ᵉ lecture pour plus de précision…'; }
      else if (m.status === 'recognizing text') label.textContent = `${pass === 1 ? 'Lecture du ticket' : '2ᵉ lecture'}… ${Math.round(m.progress * 100)} %`;
      else if (/load|initializ/i.test(m.status)) label.textContent = 'Préparation de la lecture (1ʳᵉ fois seulement)…';
    }, () => run !== state.ocrRun);
    applyResult(res, run);
  } catch (err) {
    console.warn(err);
    if (run === state.ocrRun) {
      status.hidden = true;
      if (state.editing?._isNew) $('#f-review').checked = true;
      toast('Lecture automatique indisponible, saisie manuelle');
    }
  }
}
$('#f-date').addEventListener('input', e => e.target.classList.add('touched'));
$('#f-merchant').addEventListener('change', e => {
  const cat = OCR.learnedCategory(e.target.value.trim());
  if (cat && CAT[cat] && state.editing && state.editing.category !== cat) { state.editing.category = cat; renderChips(cat); }
});

$('#camera-input').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  if (e.target.dataset.retake) { delete e.target.dataset.retake; handleFile(f, { retake: true }); }
  else enqueue([f]);
});
$('#library-input').addEventListener('change', e => { enqueue(e.target.files); e.target.value = ''; });
$('#btn-retake').addEventListener('click', () => { $('#camera-input').dataset.retake = '1'; $('#camera-input').click(); });

// Glisser-déposer (ordinateur)
let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types?.includes('Files')) { dragDepth++; $('#drop-overlay').hidden = false; } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop-overlay').hidden = true; } });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault();
  dragDepth = 0;
  $('#drop-overlay').hidden = true;
  if (e.dataTransfer?.files?.length) enqueue(e.dataTransfer.files);
});

$('#edit-cancel').addEventListener('click', async () => {
  const isNew = state.editing?._isNew;
  state.ocrRun++;
  state.editing = null;
  if (isNew && queue.total) await afterItem();
  else back();
});

$('#edit-form').addEventListener('submit', async e => {
  e.preventDefault();
  const rec = state.editing;
  const amount = parseAmount($('#f-amount').value);
  if (!amount) { toast('Indique le montant'); $('#f-amount').focus(); return; }
  const date = $('#f-date').value;
  if (!date) { toast('Indique la date'); $('#f-date').focus(); return; }
  if (!rec.category) { toast('Choisis une catégorie'); return; }

  const toSave = {
    id: rec.id, createdAt: rec.createdAt, updatedAt: new Date().toISOString(),
    amount, date, category: rec.category,
    merchant: $('#f-merchant').value.trim(),
    note: $('#f-note').value.trim(),
    review: $('#f-review').checked,
    photo: rec.photo, thumb: rec.thumb, pdf: rec.pdf || null,
  };
  try {
    await db.put(toSave);
    if (toSave.merchant) {
      const corrected = rec._ocrMerchant !== undefined && toSave.merchant !== rec._ocrMerchant;
      OCR.learn(rec._rawMerchant || '', toSave.merchant, toSave.category, corrected);
    }
  } catch (err) {
    console.error(err);
    toast("Erreur d'enregistrement (stockage plein ?)");
    return;
  }
  dropThumb(rec.id);
  state.ocrRun++;
  state.editing = null;
  await reload();
  const y = +date.slice(0, 4);
  toast(y !== state.year ? `Enregistré dans ${y}` : `Enregistré · ${catOf(toSave.category).name}`);
  if (rec._isNew && queue.total) await afterItem();
  else back();
});

$('#btn-delete').addEventListener('click', async () => {
  const rec = state.editing;
  if (!confirm(`Supprimer ce justificatif de ${chf(parseAmount($('#f-amount').value) || 0)} ?\nLa photo sera effacée définitivement.`)) return;
  await db.del(rec.id);
  dropThumb(rec.id);
  state.editing = null;
  await reload();
  toast('Supprimé');
  back();
});

$('#edit-photo').addEventListener('click', () => {
  if (!photoUrl) return;
  $('#lightbox-img').src = photoUrl;
  $('#lightbox').hidden = false;
});
$('#lightbox').addEventListener('click', () => ($('#lightbox').hidden = true));

/* ---------------- Export ---------------- */

const slug = s => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
const csvCell = v => {
  const s = String(v ?? '');
  return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function photoName(r, i) {
  return `${r.date}_${String(i + 1).padStart(3, '0')}_${plain(r.amount)}${r.merchant ? '_' + slug(r.merchant) : ''}.jpg`;
}

function buildCsv(rs, withPhotos) {
  const rows = [['Date', 'Catégorie', 'Commerçant', 'Note', 'Montant CHF', 'À vérifier'].concat(withPhotos ? ['Photo'] : [])];
  const order = id => { const i = CATEGORIES.findIndex(c => c.id === id); return i < 0 ? 999 : i; };
  const sorted = [...rs].sort((a, b) => order(a.category) - order(b.category) || a.date.localeCompare(b.date));
  const names = new Map();
  const catIds = [...new Set(sorted.map(r => r.category))];
  catIds.forEach(id => sorted.filter(r => r.category === id).forEach((r, i) => names.set(r.id, `${slug(catOf(id).name)}/${photoName(r, i)}`)));
  for (const r of sorted) {
    rows.push([fmtDate(r.date), catOf(r.category).name, r.merchant, r.note, plain(r.amount), r.review ? 'oui' : '']
      .concat(withPhotos ? [names.get(r.id)] : []));
  }
  rows.push([]);
  rows.push(['Sous-totaux ' + state.year]);
  let total = 0;
  for (const id of catIds) {
    const items = rs.filter(r => r.category === id);
    const sum = items.reduce((s, r) => s + r.amount, 0);
    total += sum;
    rows.push(['', catOf(id).name, plural(items.length, 'ticket'), '', plain(sum)]);
  }
  rows.push(['', 'TOTAL', plural(rs.length, 'justificatif'), '', plain(total)]);
  const csv = '﻿' + rows.map(r => r.map(csvCell).join(';')).join('\r\n');
  return { csv, names };
}

async function deliver(blob, filename) {
  const file = new File([blob], filename, { type: blob.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: filename }); return; }
    catch (err) { if (err.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
}

function needZip() {
  if (!window.JSZip) { toast('Connexion nécessaire la 1ʳᵉ fois pour créer un ZIP'); return false; }
  return true;
}

$('#btn-export-csv').addEventListener('click', async () => {
  const rs = yearReceipts();
  if (!rs.length) return toast(`Aucun justificatif en ${state.year}`);
  const { csv } = buildCsv(rs, false);
  await deliver(new Blob([csv], { type: 'text/csv' }), `ScanTax_${state.year}.csv`);
});

$('#btn-export-zip').addEventListener('click', async () => {
  const rs = yearReceipts();
  if (!rs.length) return toast(`Aucun justificatif en ${state.year}`);
  if (!needZip()) return;
  toast('Préparation du ZIP…');
  const { csv, names } = buildCsv(rs, true);
  const zip = new JSZip();
  zip.file(`ScanTax_${state.year}.csv`, csv);
  for (const r of rs) {
    if (r.photo) zip.file(names.get(r.id), r.photo);
    if (r.pdf) zip.file(names.get(r.id).replace(/\.jpg$/, '.pdf'), r.pdf);
  }
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
  await deliver(blob, `ScanTax_${state.year}_justificatifs.zip`);
});

$('#btn-backup').addEventListener('click', async () => {
  if (!state.receipts.length) return toast('Rien à sauvegarder');
  if (!needZip()) return;
  toast('Préparation de la sauvegarde…');
  const zip = new JSZip();
  const meta = state.receipts.map(({ photo, thumb, pdf, ...r }) => r);
  zip.file('scantax-backup.json', JSON.stringify({
    version: 2, exportedAt: new Date().toISOString(), receipts: meta,
    categories: CATEGORIES, learn: OCR.exportLearn(),
  }, null, 1));
  for (const r of state.receipts) {
    if (r.photo) zip.file(`photos/${r.id}.jpg`, r.photo);
    if (r.thumb) zip.file(`thumbs/${r.id}.jpg`, r.thumb);
    if (r.pdf) zip.file(`pdfs/${r.id}.pdf`, r.pdf);
  }
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
  await deliver(blob, `ScanTax_sauvegarde_${todayISO()}.zip`);
});

$('#restore-input').addEventListener('change', async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file || !needZip()) return;
  try {
    const zip = await JSZip.loadAsync(file);
    const jf = zip.file('scantax-backup.json');
    if (!jf) throw new Error('Pas une sauvegarde ScanTax');
    const data = JSON.parse(await jf.async('string'));
    // Catégories et apprentissage : on ajoute ce qui manque
    for (const c of data.categories || []) if (!CAT[c.id]) CATEGORIES.push(c);
    saveCats();
    if (data.learn) {
      const L = OCR.exportLearn();
      OCR.importLearn({ aliases: { ...data.learn.aliases, ...L.aliases }, cats: { ...data.learn.cats, ...L.cats } });
    }
    const existing = new Set(state.receipts.map(r => r.id));
    let added = 0;
    for (const r of data.receipts) {
      if (existing.has(r.id)) continue;
      const p = zip.file(`photos/${r.id}.jpg`);
      const t = zip.file(`thumbs/${r.id}.jpg`);
      r.photo = p ? new Blob([await p.async('arraybuffer')], { type: 'image/jpeg' }) : null;
      r.thumb = t ? new Blob([await t.async('arraybuffer')], { type: 'image/jpeg' }) : r.photo;
      const d = zip.file(`pdfs/${r.id}.pdf`);
      r.pdf = d ? new Blob([await d.async('arraybuffer')], { type: 'application/pdf' }) : null;
      await db.put(r);
      added++;
    }
    await reload();
    render();
    toast(`${plural(added, 'justificatif')} restauré${added > 1 ? 's' : ''}`);
  } catch (err) {
    console.error(err);
    toast('Sauvegarde illisible');
  }
});

/* ---------------- Démarrage ---------------- */

(async function init() {
  const saved = +localStorage.getItem('scantax-year');
  state.year = saved || Math.max(TARGET_YEAR, new Date().getFullYear());
  await reload();
  show('home', false);

  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW', err));
  }
  autoUpdate();
})();

// Exposé pour les tests
window.__scantax = { analyse: OCR.analyse, parseAmount, warp, homography };
