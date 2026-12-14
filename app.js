'use strict';

/* ================================================================
   ScanTax — justificatifs déductibles, stockés sur le téléphone
   ================================================================ */

const CATEGORIES = [
  { id: 'deplacement', icon: '⛽', name: 'Essence & déplacements' },
  { id: 'repas',       icon: '🍽️', name: 'Restaurant & nourriture' },
  { id: 'habits',      icon: '👕', name: 'Habits' },
  { id: 'formation',   icon: '🎓', name: 'Formation' },
  { id: 'sponsor',     icon: '🤝', name: 'Sponsor & événements' },
];
const CAT = Object.fromEntries(CATEGORIES.map(c => [c.id, c]));
const TARGET_YEAR = 2027;
// À changer à chaque publication (et dans version.json + sw.js)
const APP_VERSION = '2026-12-14.2';
const versionLabel = v => { const [d, n] = v.split('.'); return `${fmtDate(d)}${n && n !== '1' ? ' (n° ' + n + ')' : ''}`; };

/* ---------------- Utilitaires ---------------- */

const $ = sel => document.querySelector(sel);
const chf = cents => 'CHF ' + (cents / 100).toLocaleString('de-CH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const plain = cents => (cents / 100).toFixed(2);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const todayISO = () => new Date().toISOString().slice(0, 10);
const fmtDate = iso => { const [y, m, d] = iso.split('-'); return `${d}.${m}.${y}`; };
const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;

function parseAmount(str) {
  if (!str) return null;
  const s = String(str).replace(/[’'\s]/g, '').replace(',', '.').replace(/[^\d.]/g, '');
  const n = parseFloat(s);
  return isFinite(n) && n > 0 ? Math.round(n * 100) : null;
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), 2600);
}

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
  editing: null,      // objet en cours d'édition
  history: [],
  ocrRun: 0,
};
const thumbUrls = new Map();

function thumbUrl(rec) {
  if (!rec.thumb) return '';
  let u = thumbUrls.get(rec.id);
  if (!u) { u = URL.createObjectURL(rec.thumb); thumbUrls.set(rec.id, u); }
  return u;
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
  $('#fab-bar').hidden = !(view === 'home' || view === 'category');
  window.scrollTo(0, 0);
  render();
}
function back() {
  const prev = state.history.pop() || 'home';
  show(prev, false);
}
document.querySelectorAll('[data-back]').forEach(b => b.addEventListener('click', back));

/* ---------------- Rendu ---------------- */

function yearReceipts() {
  return state.receipts.filter(r => r.date.startsWith(String(state.year)));
}

function renderYearSelect() {
  const sel = $('#year-select');
  const years = new Set([TARGET_YEAR, new Date().getFullYear(), state.year]);
  state.receipts.forEach(r => years.add(+r.date.slice(0, 4)));
  const list = [...years].filter(Boolean).sort((a, b) => b - a);
  sel.innerHTML = list.map(y => `<option value="${y}" ${y === state.year ? 'selected' : ''}>${y}</option>`).join('');
}

function itemHTML(r, showCat) {
  const c = CAT[r.category] || { icon: '📄', name: 'Autre' };
  const title = r.merchant || c.name;
  const meta = [fmtDate(r.date), showCat ? c.name : null, r.note].filter(Boolean).join(' · ');
  return `<li class="receipt-item" data-id="${r.id}">
    <img class="receipt-thumb" src="${thumbUrl(r)}" alt="">
    <div class="receipt-main">
      <div class="receipt-title">${esc(title)}</div>
      <div class="receipt-meta">${esc(meta)}</div>
    </div>
    <div class="receipt-amount">${chf(r.amount)}</div>
  </li>`;
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function renderHome() {
  renderYearSelect();
  const rs = yearReceipts();
  const total = rs.reduce((s, r) => s + r.amount, 0);
  $('#total-year').textContent = state.year;
  $('#total-amount').textContent = chf(total);
  $('#total-count').textContent = plural(rs.length, 'justificatif');

  $('#cat-grid').innerHTML = CATEGORIES.map(c => {
    const items = rs.filter(r => r.category === c.id);
    const sum = items.reduce((s, r) => s + r.amount, 0);
    return `<button class="cat-card" data-cat="${c.id}">
      <span class="cat-icon">${c.icon}</span>
      <span class="cat-name">${c.name}</span>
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
}

function renderCategory() {
  const c = CAT[state.category];
  const items = yearReceipts().filter(r => r.category === c.id);
  $('#cat-title').textContent = `${c.icon} ${c.name}`;
  $('#cat-total').textContent = chf(items.reduce((s, r) => s + r.amount, 0));
  $('#cat-count').textContent = `${plural(items.length, 'ticket')} · ${state.year}`;
  $('#cat-list').innerHTML = items.length
    ? items.map(r => itemHTML(r, false)).join('')
    : '';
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
}

/* ---------------- Version / mises à jour ---------------- */

async function checkVersion() {
  const status = $('#version-status'), btn = $('#btn-update');
  $('#version-info').textContent = `Version du ${versionLabel(APP_VERSION)}`;
  status.textContent = 'Vérification…';
  btn.hidden = true;
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    const { version } = await r.json();
    if (version === APP_VERSION) status.textContent = '✓ C\'est la dernière version.';
    else if (version > APP_VERSION) {
      status.textContent = `Nouvelle version disponible : ${versionLabel(version)}.`;
      btn.hidden = false;
    } else status.textContent = '✓ À jour.';
  } catch {
    status.textContent = 'Hors ligne : impossible de vérifier les mises à jour.';
  }
}

$('#btn-update').addEventListener('click', async () => {
  toast('Mise à jour…');
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) await reg.update();
  } catch {}
  setTimeout(() => location.reload(), 600);
});
$('#home-version').addEventListener('click', () => show('settings'));

function render() {
  if (state.view === 'home') renderHome();
  else if (state.view === 'category') renderCategory();
  else if (state.view === 'settings') { renderSettings(); checkVersion(); }
}

/* ---------------- Interactions accueil / listes ---------------- */

$('#year-select').addEventListener('change', e => {
  state.year = +e.target.value;
  localStorage.setItem('scantax-year', state.year);
  render();
});
$('#btn-settings').addEventListener('click', () => show('settings'));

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
$('#recent-list').addEventListener('click', onListClick);
$('#cat-list').addEventListener('click', onListClick);

/* ---------------- Images ---------------- */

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
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
  const c = document.createElement('canvas');
  c.width = Math.round((img.naturalWidth || img.width) * scale);
  c.height = Math.round((img.naturalHeight || img.height) * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
const canvasBlob = (c, q) => new Promise(res => c.toBlob(res, 'image/jpeg', q));

/* ---------------- Éditeur ---------------- */

function renderChips(selected) {
  $('#f-cat').innerHTML = CATEGORIES.map(c =>
    `<button type="button" class="chip ${c.id === selected ? 'selected' : ''}" data-cat="${c.id}">${c.icon} ${c.name}</button>`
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

function openEditor(rec, isNew) {
  state.editing = rec;
  state.editing._isNew = isNew;
  $('#edit-title').textContent = isNew ? 'Nouveau ticket' : 'Justificatif';
  $('#f-amount').value = rec.amount ? plain(rec.amount) : '';
  $('#f-date').value = rec.date || '';
  $('#f-merchant').value = rec.merchant || '';
  $('#f-note').value = rec.note || '';
  ['#f-amount', '#f-date', '#f-merchant'].forEach(s => $(s).classList.remove('guessed'));
  renderChips(rec.category);
  setPhoto(rec.photo);
  $('#btn-delete').hidden = isNew;
  $('#ocr-status').hidden = true;
  clearOcrUi();
  updatePdfLink();
  checkDateWarn();
  if (state.view !== 'edit') show('edit');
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

async function handleFile(file) {
  if (!file) return;
  try {
    let img, pdfBlob = null, pdfTextContent = '';
    if (isPdf(file)) {
      toast('Ouverture du PDF…');
      const pdfjs = await loadPdfJs();
      const pdf = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
      const page = await pdf.getPage(1);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(3, 1600 / vp0.width) });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      img = c;
      pdfBlob = new Blob([await file.arrayBuffer()], { type: 'application/pdf' });
      pdfTextContent = await pdfText(pdf);
    } else {
      img = await loadImage(file);
    }
    const photo = await canvasBlob(drawScaled(img, 1800), 0.78);
    const thumb = await canvasBlob(drawScaled(img, 160), 0.7);

    if (state.view === 'edit' && state.editing) {
      // « Reprendre la photo » : on garde les champs saisis
      state.editing.photo = photo;
      state.editing.thumb = thumb;
      state.editing.pdf = pdfBlob;
      setPhoto(photo);
    } else {
      const defaultDate = String(state.year) === todayISO().slice(0, 4) ? todayISO() : '';
      openEditor({
        id: uid(), createdAt: new Date().toISOString(),
        amount: null, date: defaultDate,
        category: state.view === 'category' ? state.category : null,
        merchant: '', note: '', photo, thumb, pdf: pdfBlob,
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
  }
}

function updatePdfLink() {
  const btn = $('#btn-open-pdf');
  btn.hidden = !state.editing?.pdf;
}
$('#btn-open-pdf').addEventListener('click', () => {
  const pdf = state.editing?.pdf;
  if (!pdf) return;
  const url = URL.createObjectURL(pdf);
  window.open(url, '_blank');
  setTimeout(() => URL.revokeObjectURL(url), 60000);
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
  const status = $('#ocr-status');
  console.log('[OCR]', res);
  state.editing._rawMerchant = res.rawMerchant || res.merchant;

  let found = 0;
  const amountEl = $('#f-amount'), dateEl = $('#f-date'), merchEl = $('#f-merchant');
  if (res.amount && !amountEl.value) { amountEl.value = plain(res.amount); amountEl.classList.add('guessed'); found++; }
  if (res.date && !dateEl.classList.contains('touched')) { dateEl.value = res.date; dateEl.classList.add('guessed'); found++; }
  if (res.merchant && !merchEl.value) { merchEl.value = res.merchant; merchEl.classList.add('guessed'); }
  if (res.category && !state.editing.category) { state.editing.category = res.category; renderChips(res.category); }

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
  status.hidden = true;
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
      toast('Lecture automatique indisponible, saisie manuelle');
    }
  }
}
$('#f-date').addEventListener('input', e => e.target.classList.add('touched'));
$('#f-merchant').addEventListener('change', e => {
  const cat = OCR.learnedCategory(e.target.value.trim());
  if (cat && state.editing && state.editing.category !== cat) { state.editing.category = cat; renderChips(cat); }
});

$('#camera-input').addEventListener('change', e => { handleFile(e.target.files[0]); e.target.value = ''; });
$('#library-input').addEventListener('change', e => { handleFile(e.target.files[0]); e.target.value = ''; });
$('#btn-retake').addEventListener('click', () => $('#camera-input').click());

$('#edit-cancel').addEventListener('click', () => { state.ocrRun++; state.editing = null; back(); });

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
    photo: rec.photo, thumb: rec.thumb, pdf: rec.pdf || null,
  };
  try {
    await db.put(toSave);
    if (toSave.merchant) OCR.learn(rec._rawMerchant || '', toSave.merchant, toSave.category);
  } catch (err) {
    console.error(err);
    toast("Erreur d'enregistrement (stockage plein ?)");
    return;
  }
  const u = thumbUrls.get(rec.id); if (u) { URL.revokeObjectURL(u); thumbUrls.delete(rec.id); }
  state.ocrRun++;
  state.editing = null;
  await reload();
  const y = +date.slice(0, 4);
  if (y !== state.year) toast(`Enregistré dans ${y}`);
  else toast(`Enregistré · ${CAT[toSave.category].name}`);
  back();
});

$('#btn-delete').addEventListener('click', async () => {
  const rec = state.editing;
  if (!confirm(`Supprimer ce justificatif de ${chf(parseAmount($('#f-amount').value) || 0)} ?\nLa photo sera effacée définitivement.`)) return;
  await db.del(rec.id);
  const u = thumbUrls.get(rec.id); if (u) { URL.revokeObjectURL(u); thumbUrls.delete(rec.id); }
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
  const rows = [['Date', 'Catégorie', 'Commerçant', 'Note', 'Montant CHF'].concat(withPhotos ? ['Photo'] : [])];
  const sorted = [...rs].sort((a, b) => a.category.localeCompare(b.category) || a.date.localeCompare(b.date));
  const names = new Map();
  CATEGORIES.forEach(c => sorted.filter(r => r.category === c.id).forEach((r, i) => names.set(r.id, `${slug(c.name)}/${photoName(r, i)}`)));
  for (const r of sorted) {
    rows.push([fmtDate(r.date), CAT[r.category]?.name || r.category, r.merchant, r.note, plain(r.amount)]
      .concat(withPhotos ? [names.get(r.id)] : []));
  }
  rows.push([]);
  rows.push(['Sous-totaux ' + state.year]);
  let total = 0;
  for (const c of CATEGORIES) {
    const items = rs.filter(r => r.category === c.id);
    const sum = items.reduce((s, r) => s + r.amount, 0);
    total += sum;
    rows.push(['', c.name, plural(items.length, 'ticket'), '', plain(sum)]);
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
  zip.file('scantax-backup.json', JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), receipts: meta }, null, 1));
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
  $('#home-version').textContent = `Version du ${versionLabel(APP_VERSION)}`;
  show('home', false);

  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(err => console.warn('SW', err));
  }
})();

// Exposé pour les tests
window.__scantax = { analyse: OCR.analyse, parseAmount };
