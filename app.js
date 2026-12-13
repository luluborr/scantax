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

function render() {
  if (state.view === 'home') renderHome();
  else if (state.view === 'category') renderCategory();
  else if (state.view === 'settings') renderSettings();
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
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
const canvasBlob = (c, q) => new Promise(res => c.toBlob(res, 'image/jpeg', q));

/* ---------------- OCR (sur l'appareil, Tesseract.js) ---------------- */

let ocrWorkerPromise = null;
function getOcrWorker(onProgress) {
  if (!window.Tesseract) return Promise.reject(new Error('OCR indisponible (hors ligne ?)'));
  if (!ocrWorkerPromise) {
    ocrWorkerPromise = Tesseract.createWorker(['fra', 'deu'], 1, {
      logger: m => onProgress && onProgress(m),
    }).catch(err => { ocrWorkerPromise = null; throw err; });
  }
  return ocrWorkerPromise;
}

function ocrCanvas(img) {
  // Niveaux de gris + contraste léger pour aider la lecture des tickets thermiques
  const c = drawScaled(img, 2000);
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height);
  const p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    let g = 0.299 * p[i] + 0.587 * p[i + 1] + 0.114 * p[i + 2];
    g = Math.max(0, Math.min(255, (g - 128) * 1.35 + 128));
    p[i] = p[i + 1] = p[i + 2] = g;
  }
  ctx.putImageData(d, 0, 0);
  return c;
}

const AMOUNT_RE = /(?<![\d.,])(\d{1,3}(?:['’ ]\d{3})+|\d{1,6})[.,](\d{2})(?![\d])/g;

function amountsIn(line) {
  const out = [];
  let m;
  AMOUNT_RE.lastIndex = 0;
  while ((m = AMOUNT_RE.exec(line))) {
    const v = parseInt(m[1].replace(/['’ ]/g, ''), 10) * 100 + parseInt(m[2], 10);
    if (v > 0 && v < 5000000) out.push(v);
  }
  return out;
}

function analyseText(text) {
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const low = lines.map(l => l.toLowerCase());

  // --- Montant total ---
  const KEY = /(total|totaal|à payer|a payer|montant|net à payer|summe|betrag|zu zahlen|gesamt|endbetrag|zahlbetrag|totale)/;
  const NEG = /(tva|mwst|t\.v\.a|ust|vat|rendu|retour|rückgeld|ruckgeld|change|rabais|remise|ristourne|points|cumulus|supercard|taux|satz)/;
  const SUB = /(sous[- ]?total|zwischen|subtotal)/;
  let best = null;
  lines.forEach((line, i) => {
    let amts = amountsIn(line);
    let score = 0;
    if (KEY.test(low[i])) {
      score += 10;
      if (!amts.length && lines[i + 1]) amts = amountsIn(lines[i + 1]); // montant sur la ligne suivante
    }
    if (!amts.length) return;
    if (SUB.test(low[i])) score -= 4;
    if (NEG.test(low[i])) score -= 9;
    if (/chf|fr\.|sfr/.test(low[i])) score += 2;
    const v = Math.max(...amts);
    if (!best || score > best.score || (score === best.score && v > best.v)) best = { score, v };
  });
  let amount = best && best.score >= 0 ? best.v : null;
  if (amount == null) {
    const all = lines.filter((_, i) => !NEG.test(low[i])).flatMap(amountsIn).filter(v => v < 1000000);
    if (all.length) amount = Math.max(...all);
  }

  // --- Date ---
  let date = null;
  const DATE_RE = /(\d{1,2})\s?[.\/-]\s?(\d{1,2})\s?[.\/-]\s?(\d{4}|\d{2})(?!\d)/g;
  const candidates = [];
  for (const line of lines) {
    let m;
    DATE_RE.lastIndex = 0;
    while ((m = DATE_RE.exec(line))) {
      const d = +m[1], mo = +m[2];
      let y = +m[3];
      if (y < 100) y += 2000;
      if (d >= 1 && d <= 31 && mo >= 1 && mo <= 12 && y >= 2015 && y <= 2040) {
        candidates.push(`${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`);
      }
    }
  }
  if (candidates.length) date = candidates[0];

  // --- Commerçant : première ligne « textuelle » ---
  let merchant = '';
  for (const l of lines.slice(0, 6)) {
    const letters = (l.match(/[a-zà-ÿ]/gi) || []).length;
    if (letters >= 3 && letters / l.length > 0.5 && !/quittung|ticket|reçu|facture|rechnung|kasse|caisse/i.test(l)) {
      merchant = l.replace(/[^\p{L}\p{N}&'’ .\-]/gu, '').replace(/\s{2,}/g, ' ').trim().slice(0, 40);
      break;
    }
  }

  // --- Catégorie suggérée ---
  const blob = low.join(' ');
  const RULES = [
    ['deplacement', /(benzin|essence|diesel|bleifrei|sans plomb|carburant|tankstelle|station[- ]service|shell|avia|tamoil|migrol|agrola|socar|eni |esso|bp |ruedi rüssel|parking|parkhaus|péage|vignette|sbb|cff|ffs|billet de train|uber|taxi|mobility|car ?wash|lavage)/],
    ['formation', /(formation|cours|kurs|seminar|séminaire|école|ecole|schule|weiterbildung|udemy|coursera|librairie|buchhandlung|payot|orell|ex libris|workshop|atelier|certificat|diplôme)/],
    ['sponsor',   /(sponsor|événement|evenement|event|inscription|anmeldung|startgeld|dossard|billet|ticketcorner|starticket|eventfrog|festival|tournoi|turnier|stand)/],
    ['habits',    /(h&m|zara|c&a|manor|globus|vögele|ochsner|intersport|decathlon|snipes|chaussure|schuh|vêtement|bekleidung|textile|uniqlo|mango|pull ?& ?bear|bershka)/],
    ['repas',     /(restaurant|resto|café|cafe|bistro|brasserie|pizzeria|pizza|trattoria|boulangerie|bäckerei|confiserie|mcdonald|burger|kebab|sushi|take ?away|migros|coop|denner|aldi|lidl|spar|volg|manor food|starbucks|tibits|boucherie|traiteur|menu|plat du jour|tagesteller|getränk|boisson)/],
  ];
  let category = null;
  for (const [id, re] of RULES) if (re.test(blob)) { category = id; break; }

  return { amount, date, merchant, category };
}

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
  checkDateWarn();
  if (state.view !== 'edit') show('edit');
}

async function handleFile(file) {
  if (!file) return;
  try {
    const img = await loadImage(file);
    const photo = await canvasBlob(drawScaled(img, 1800), 0.78);
    const thumb = await canvasBlob(drawScaled(img, 160), 0.7);

    if (state.view === 'edit' && state.editing) {
      // « Reprendre la photo » : on garde les champs saisis
      state.editing.photo = photo;
      state.editing.thumb = thumb;
      setPhoto(photo);
    } else {
      const defaultDate = String(state.year) === todayISO().slice(0, 4) ? todayISO() : '';
      openEditor({
        id: uid(), createdAt: new Date().toISOString(),
        amount: null, date: defaultDate,
        category: state.view === 'category' ? state.category : null,
        merchant: '', note: '', photo, thumb,
      }, true);
    }
    runOcr(img);
  } catch (err) {
    console.error(err);
    toast("Impossible de lire cette photo.");
  }
}

async function runOcr(img) {
  const run = ++state.ocrRun;
  const status = $('#ocr-status');
  const label = $('#ocr-text');
  status.hidden = false;
  label.textContent = 'Lecture du ticket…';
  try {
    const worker = await getOcrWorker(m => {
      if (run !== state.ocrRun) return;
      if (m.status === 'recognizing text') label.textContent = `Lecture du ticket… ${Math.round(m.progress * 100)} %`;
      else if (/load|initializ/i.test(m.status)) label.textContent = 'Préparation de la lecture (1ʳᵉ fois seulement)…';
    });
    const { data } = await worker.recognize(ocrCanvas(img));
    if (run !== state.ocrRun || state.view !== 'edit') return;
    const res = analyseText(data.text || '');
    console.log('[OCR]', data.text, res);
    let found = 0;
    if (res.amount && !$('#f-amount').value) { $('#f-amount').value = plain(res.amount); $('#f-amount').classList.add('guessed'); found++; }
    if (res.date && (!$('#f-date').value || state.editing._isNew)) {
      if (!$('#f-date').classList.contains('touched')) { $('#f-date').value = res.date; $('#f-date').classList.add('guessed'); found++; }
    }
    if (res.merchant && !$('#f-merchant').value) { $('#f-merchant').value = res.merchant; $('#f-merchant').classList.add('guessed'); }
    if (res.category && !state.editing.category) { state.editing.category = res.category; renderChips(res.category); }
    checkDateWarn();
    status.hidden = true;
    toast(found ? 'Vérifie les champs surlignés' : 'Montant non trouvé, saisis-le à la main');
  } catch (err) {
    console.warn(err);
    if (run === state.ocrRun) {
      status.hidden = true;
      toast('Lecture automatique indisponible, saisie manuelle');
    }
  }
}
$('#f-date').addEventListener('input', e => e.target.classList.add('touched'));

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
    photo: rec.photo, thumb: rec.thumb,
  };
  try {
    await db.put(toSave);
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
  for (const r of rs) if (r.photo) zip.file(names.get(r.id), r.photo);
  const blob = await zip.generateAsync({ type: 'blob', mimeType: 'application/zip' });
  await deliver(blob, `ScanTax_${state.year}_justificatifs.zip`);
});

$('#btn-backup').addEventListener('click', async () => {
  if (!state.receipts.length) return toast('Rien à sauvegarder');
  if (!needZip()) return;
  toast('Préparation de la sauvegarde…');
  const zip = new JSZip();
  const meta = state.receipts.map(({ photo, thumb, ...r }) => r);
  zip.file('scantax-backup.json', JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), receipts: meta }, null, 1));
  for (const r of state.receipts) {
    if (r.photo) zip.file(`photos/${r.id}.jpg`, r.photo);
    if (r.thumb) zip.file(`thumbs/${r.id}.jpg`, r.thumb);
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
})();

// Exposé pour les tests
window.__scantax = { analyseText, parseAmount };
