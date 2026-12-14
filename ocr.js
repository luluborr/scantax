'use strict';

/* ================================================================
   ScanTax — lecture des tickets sur l'appareil
   1. préparation de l'image (recadrage, contraste, binarisation adaptative)
   2. OCR Tesseract (2 passes si besoin)
   3. analyse : total, date, commerçant, catégorie
   4. apprentissage à partir des corrections de l'utilisateur
   ================================================================ */

const OCR = (() => {

  /* ---------------- 1. Préparation de l'image ---------------- */

  function grayOf(data) {
    const g = new Uint8ClampedArray(data.length / 4);
    for (let i = 0, j = 0; i < data.length; i += 4, j++) {
      g[j] = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
    }
    return g;
  }

  function otsu(gray) {
    const hist = new Array(256).fill(0);
    for (const v of gray) hist[v]++;
    const total = gray.length;
    let sum = 0;
    for (let i = 0; i < 256; i++) sum += i * hist[i];
    let sumB = 0, wB = 0, best = 0, thr = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) ** 2;
      if (between > best) { best = between; thr = t; }
    }
    return thr;
  }

  // Plus longue zone continue où la proportion de pixels clairs dépasse `min`
  function longestRun(frac, min, maxGap) {
    let best = [0, frac.length - 1, 0], start = -1, gap = 0, lastGood = -1;
    for (let i = 0; i <= frac.length; i++) {
      const ok = i < frac.length && frac[i] >= min;
      if (ok) {
        if (start < 0) start = i;
        lastGood = i; gap = 0;
      } else if (start >= 0) {
        gap++;
        if (gap > maxGap || i === frac.length) {
          const len = lastGood - start + 1;
          if (len > best[2]) best = [start, lastGood, len];
          start = -1; gap = 0;
        }
      }
    }
    return best;
  }

  // Repère le ticket (zone claire) sur le fond (table, main…)
  function findReceiptBox(img) {
    const W = img.naturalWidth || img.width, H = img.naturalHeight || img.height;
    const s = Math.min(1, 360 / Math.max(W, H));
    const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const g = grayOf(ctx.getImageData(0, 0, w, h).data);
    const thr = Math.max(otsu(g), 90);
    const cols = new Float32Array(w), rows = new Float32Array(h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (g[y * w + x] > thr) { cols[x]++; rows[y]++; }
    }
    for (let x = 0; x < w; x++) cols[x] /= h;
    for (let y = 0; y < h; y++) rows[y] /= w;
    const [x0, x1] = longestRun(cols, 0.25, Math.round(w * 0.03));
    const [y0, y1] = longestRun(rows, 0.15, Math.round(h * 0.03));
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    const area = (bw * bh) / (w * h);
    if (area < 0.08 || area > 0.92) return null; // pas de ticket net ou déjà plein cadre
    // On ne recadre que si le fond est nettement plus sombre que le ticket
    // (une capture d'écran ou un scan a un fond clair : on garde tout)
    let inS = 0, inN = 0, outS = 0, outN = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = g[y * w + x];
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1) { inS += v; inN++; } else { outS += v; outN++; }
    }
    if (!outN || outS / outN > 0.7 * (inS / inN)) return null;
    const pad = Math.round(Math.max(w, h) * 0.02);
    const X0 = Math.max(0, x0 - pad), Y0 = Math.max(0, y0 - pad);
    const X1 = Math.min(w - 1, x1 + pad), Y1 = Math.min(h - 1, y1 + pad);
    return { x: X0 / s, y: Y0 / s, w: (X1 - X0 + 1) / s, h: (Y1 - Y0 + 1) / s };
  }

  // Binarisation adaptative (Bradley) : supporte l'éclairage inégal et l'encre pâle
  function adaptiveThreshold(gray, w, h) {
    const integral = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let rowSum = 0;
      for (let x = 0; x < w; x++) {
        rowSum += gray[y * w + x];
        integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + rowSum;
      }
    }
    const out = new Uint8ClampedArray(w * h);
    const r = Math.max(8, Math.round(w / 24));
    const T = 0.16;
    for (let y = 0; y < h; y++) {
      const ya = Math.max(0, y - r), yb = Math.min(h - 1, y + r);
      for (let x = 0; x < w; x++) {
        const xa = Math.max(0, x - r), xb = Math.min(w - 1, x + r);
        const count = (xb - xa + 1) * (yb - ya + 1);
        const sum = integral[(yb + 1) * (w + 1) + xb + 1] - integral[ya * (w + 1) + xb + 1]
                  - integral[(yb + 1) * (w + 1) + xa] + integral[ya * (w + 1) + xa];
        out[y * w + x] = gray[y * w + x] * count < sum * (1 - T) ? 0 : 255;
      }
    }
    return out;
  }

  function grayToCanvas(gray, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const id = ctx.createImageData(w, h);
    for (let i = 0, j = 0; j < gray.length; i += 4, j++) {
      id.data[i] = id.data[i + 1] = id.data[i + 2] = gray[j];
      id.data[i + 3] = 255;
    }
    ctx.putImageData(id, 0, 0);
    return c;
  }

  function integralOf(gray, w, h) {
    const I = new Float64Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      for (let x = 0; x < w; x++) {
        row += gray[y * w + x];
        I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row;
      }
    }
    return I;
  }
  function localMean(I, w, h, x, y, r) {
    const xa = Math.max(0, x - r), xb = Math.min(w - 1, x + r);
    const ya = Math.max(0, y - r), yb = Math.min(h - 1, y + r);
    const sum = I[(yb + 1) * (w + 1) + xb + 1] - I[ya * (w + 1) + xb + 1] - I[(yb + 1) * (w + 1) + xa] + I[ya * (w + 1) + xa];
    return sum / ((xb - xa + 1) * (yb - ya + 1));
  }

  function boxBlur3(g, w, h) {
    const out = new Uint8ClampedArray(g.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= w) continue;
          s += g[yy * w + xx]; n++;
        }
      }
      out[y * w + x] = s / n;
    }
    return out;
  }

  // Divise par le fond local : le papier devient uniformément blanc.
  // Les zones sombres hors du ticket (table, main…) sont effacées.
  function flatten(g, w, h) {
    const I = integralOf(g, w, h);
    const r = Math.max(15, Math.round(w / 20));
    const means = new Uint8ClampedArray(g.length);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) means[y * w + x] = localMean(I, w, h, x, y, r);
    // On n'efface que si le fond est nettement plus sombre que le papier
    // (sinon une simple ombre sur le ticket serait effacée)
    const t = otsu(means);
    let lo = 0, nl = 0, hi = 0, nh = 0;
    for (const m of means) { if (m < t) { lo += m; nl++; } else { hi += m; nh++; } }
    const paperThr = nl && nh && lo / nl < 0.6 * (hi / nh) ? t * 0.9 : -1;
    const out = new Uint8ClampedArray(g.length);
    for (let i = 0; i < g.length; i++) {
      out[i] = means[i] < paperThr ? 255 : Math.min(255, (g[i] / Math.max(means[i], 1)) * 230);
    }
    return out;
  }

  function stretch(g) {
    const hist = new Array(256).fill(0);
    for (const v of g) hist[v]++;
    const n = g.length;
    let lo = 0, hi = 255, acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > n * 0.005) { lo = i; break; } }
    acc = 0;
    for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > n * 0.3) { hi = i; break; } } // papier = pixels les plus clairs
    const range = Math.max(20, hi - lo);
    for (let i = 0; i < n; i++) g[i] = Math.max(0, Math.min(255, ((g[i] - lo) * 255) / range));
  }

  // Retire les points noirs isolés (grain)
  function despeckle(b, w, h) {
    const out = b.slice();
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (b[i]) continue;
      let dark = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && !b[i + dy * w + dx]) dark++;
      if (dark <= 1) out[i] = 255;
    }
    return out;
  }

  // Retourne deux versions : niveaux de gris contrastés et noir/blanc adaptatif
  function prepare(img) {
    const box = findReceiptBox(img) || { x: 0, y: 0, w: img.naturalWidth || img.width, h: img.naturalHeight || img.height };
    // Le texte d'un ticket doit faire ~30 px de haut : on vise ~1400 px de large
    let scale = Math.min(2.5, 1200 / box.w);
    const maxPixels = 3_500_000;
    if (box.w * box.h * scale * scale > maxPixels) scale = Math.sqrt(maxPixels / (box.w * box.h));
    const w = Math.max(1, Math.round(box.w * scale)), h = Math.max(1, Math.round(box.h * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, box.x, box.y, box.w, box.h, 0, 0, w, h);
    let gray = grayOf(ctx.getImageData(0, 0, w, h).data);
    gray = boxBlur3(gray, w, h);                 // atténue le grain de la photo
    gray = flatten(gray, w, h);                  // compense ombres et éclairage inégal
    stretch(gray);                               // renforce le contraste encre / papier
    const bin = despeckle(adaptiveThreshold(gray, w, h), w, h);
    return { gray: grayToCanvas(gray, w, h), bin: grayToCanvas(bin, w, h) };
  }

  /* ---------------- 2. Correction du texte OCR ---------------- */

  const fixDigits = s => s.replace(/[Oo]/g, '0').replace(/[Il|!]/g, '1').replace(/S/g, '5').replace(/B/g, '8').replace(/Z/g, '2');

  function cleanLine(line) {
    let l = line
      .replace(/[‚¸]/g, ',')
      .replace(/(\d)\s*([.,])\s*(\d{2})(?!\d)/g, '$1$2$3')        // « 75. 75 » → « 75.75 »
      .replace(/(\d)\s*[.,]\s*[-–—]{1,2}(?![\d])/g, '$1.00')        // « 20.- » → « 20.00 »
      .replace(/(\d)\s+'\s*(\d{3})/g, "$1'$2");                     // « 1 '129 » → « 1'129 »
    // Lettres confondues avec des chiffres dans un montant ou une date
    l = l.replace(/\b[0-9OoIlSBZ|]{1,6}[.,:][0-9OoIlSBZ]{2}\b/g, m => /\d/.test(m) ? fixDigits(m) : m);
    l = l.replace(/\b[0-9OoIl|]{1,2}[.\/-][0-9OoIl|]{1,2}[.\/-][0-9OoIl|]{2,4}\b/g, m => /\d/.test(m) ? fixDigits(m) : m);
    return l;
  }

  /* ---------------- 3. Analyse ---------------- */

  const AMOUNT_RE = /(?<![\d.,'’])(\d{1,3}(?:['’]\d{3})+|\d{1,6})[.,](\d{2})(?![\d%]|[.,\/]\d)/g;

  function amountsIn(line) {
    const out = [];
    let m;
    AMOUNT_RE.lastIndex = 0;
    while ((m = AMOUNT_RE.exec(line))) {
      const before = line[m.index - 1], after = line[m.index + m[0].length];
      if (before === '-' || after === '-') continue; // rabais / remboursement
      const v = parseInt(m[1].replace(/['’]/g, ''), 10) * 100 + parseInt(m[2], 10);
      if (v > 0 && v < 5_000_000) out.push(v);
    }
    return out;
  }

  const KEY = /(\bto[t7][ae][l1i|t]\b|total|totale|totaal|somme|summe|betrag|montant total|total de la facture|total-eft|à payer|a payer|zu zahlen|gesamt|montant|endbetrag|zahlbetrag|importo|bezahlt|payé|paye|net à|netto)/;
  const PAY = /(visa|master ?card|maestro|twint|postfinance|post ?card|carte|karte|debit|v ?pay|amex|american express|bar\b|espèces|especes|cash|kreditkarte|ec[- ]karte|contactless|kontaktlos)/;
  const NEG = /(tva|t\.v\.a|mwst|m\.w\.st|ust\b|vat\b|iva\b|rendu|retour|argent retour|rückgeld|économisez|economisez|vous economisez|gespart|eingespart|sparen|montant d[uû]|offen|solde|saldo|payement effectu|paiement effectu|ruckgeld|ruckgabe|change\b|monnaie|rabais|remise|ristourne|réduction|reduktion|points|punkte|cumulus|supercard|taux|satz|netto ?betrag|hors taxe|ht\b|exkl|excl)/;
  const SUB = /(sous[- ]?total|zwischen ?summe|subtotal|sub-total|zwischentotal)/;

  function findAmounts(lines) {
    const low = lines.map(l => l.toLowerCase());
    const cand = new Map(); // valeur → meilleur score
    const freq = new Map();
    lines.forEach(l => amountsIn(l).forEach(v => freq.set(v, (freq.get(v) || 0) + 1)));
    const plainMax = Math.max(0, ...lines.flatMap((l, i) => NEG.test(low[i]) || PAY.test(low[i]) ? [] : amountsIn(l)));

    lines.forEach((line, i) => {
      let amts = amountsIn(line);
      let score = 0;
      // En-tête de tableau (« Prix  Qté  Total ») : ce n'est pas le total
      const header = /(prix|preis|qt[eé]|quantit|menge|anzahl|statut|status|article|artikel|d[eé]signation|description)/.test(low[i]);
      const key = KEY.test(low[i]) && !header;
      if (key) {
        score += 10;
        // Montant seul sur la ligne suivante (« Total : » puis « 22.86 »)
        const next = lines[i + 1] || '';
        if (!amts.length && (next.match(/\p{L}/gu) || []).length <= 4) amts = amountsIn(next);
      }
      if (!amts.length) return;
      if (PAY.test(low[i])) score += 4;
      if (SUB.test(low[i])) score -= 4;
      if (NEG.test(low[i])) score -= 9;
      if (/%/.test(line)) score -= 4;
      if (/\bchf\b|\bfr\.|\bsfr\b/.test(low[i])) score += 2;
      if (/\d\s*[x×*]\s*\d|\bstk\b|\bpce?s?\b/i.test(low[i])) score -= 2; // ligne d'article (quantité)
      for (const v of amts) {
        let s = score;
        if ((freq.get(v) || 0) >= 2) s += 3;          // le total apparaît souvent 2 fois (total + paiement)
        if (v === plainMax) s += 2;
        if (v < plainMax * 0.3) s -= 2;
        if (!cand.has(v) || cand.get(v) < s) cand.set(v, s);
      }
    });
    return [...cand.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]).map(([v, score]) => ({ v, score }));
  }

  const MONTHS = {
    jan: 1, janv: 1, janvier: 1, januar: 1, january: 1, gen: 1, gennaio: 1,
    feb: 2, fev: 2, fevr: 2, fevrier: 2, februar: 2, february: 2, febbraio: 2,
    mar: 3, mars: 3, marz: 3, maerz: 3, march: 3, marzo: 3,
    apr: 4, avr: 4, avril: 4, april: 4, aprile: 4,
    mai: 5, may: 5, mag: 5, maggio: 5,
    jun: 6, juin: 6, juni: 6, june: 6, giu: 6, giugno: 6,
    jul: 7, juil: 7, juillet: 7, juli: 7, july: 7, lug: 7, luglio: 7,
    aug: 8, aout: 8, august: 8, ago: 8, agosto: 8,
    sep: 9, sept: 9, septembre: 9, september: 9, set: 9, settembre: 9,
    oct: 10, octobre: 10, okt: 10, oktober: 10, october: 10, ott: 10, ottobre: 10,
    nov: 11, novembre: 11, november: 11,
    dec: 12, decembre: 12, dez: 12, dezember: 12, december: 12, dic: 12, dicembre: 12,
  };
  const stripAccents = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');

  function findDates(lines) {
    const out = new Map();
    const maxYear = new Date().getFullYear() + 2;
    const add = (y, mo, d, score) => {
      if (y < 100) y += 2000;
      if (!(d >= 1 && d <= 31 && mo >= 1 && mo <= 12 && y >= 2018 && y <= maxYear)) return;
      const dt = new Date(y, mo - 1, d);
      if (dt.getMonth() !== mo - 1) return; // 31.02 etc.
      const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      out.set(iso, Math.max(out.get(iso) ?? -99, score));
    };
    lines.forEach((line, i) => {
      const low = stripAccents(line.toLowerCase());
      let bonus = 0;
      if (/(date|datum|data|le )/.test(low)) bonus += 3;
      if (/\d{1,2}:\d{2}/.test(low)) bonus += 2;            // heure à côté
      if (/(valable|gultig|gueltig|echeance|expir|bis\b|jusqu)/.test(low)) bonus -= 5;
      bonus -= i / lines.length;                              // en haut, plutôt la date d'achat
      let m;
      const R1 = /(?<!\d)(\d{1,2})\s?[.\/-]\s?(\d{1,2})\s?[.\/-]\s?(\d{4}|\d{2})(?!\d)/g;
      while ((m = R1.exec(low))) add(+m[3], +m[2], +m[1], bonus + (m[3].length === 4 ? 1 : 0));
      const R2 = /(?<!\d)(20\d{2})[.\/-](\d{1,2})[.\/-](\d{1,2})(?!\d)/g;
      while ((m = R2.exec(low))) add(+m[1], +m[2], +m[3], bonus + 1);
      const R3 = /(?<!\d)(\d{1,2})\.?\s*([a-z]{3,9})\.?\s*(\d{4}|\d{2})(?!\d)/g;
      while ((m = R3.exec(low))) { const mo = MONTHS[m[2]]; if (mo) add(+m[3], mo, +m[1], bonus + 1); }
    });
    return [...out.entries()].sort((a, b) => b[1] - a[1]).map(([iso]) => iso);
  }

  /* ----- Magasins connus (Suisse) ----- */
  const BRANDS = [
    // Essence & déplacements
    ['Coop Pronto', 'deplacement'], ['Migrolino', 'deplacement'], ['Migrol', 'deplacement'],
    ['Shell', 'deplacement'], ['BP', 'deplacement'], ['Avia', 'deplacement'], ['Tamoil', 'deplacement'],
    ['Agrola', 'deplacement'], ['Socar', 'deplacement'], ['Eni', 'deplacement'], ['Esso', 'deplacement'],
    ['Ruedi Rüssel', 'deplacement'], ['Gulf', 'deplacement'], ['Q8', 'deplacement'], ['Oel-Pool', 'deplacement'],
    ['Piccadilly', 'deplacement'], ['SBB CFF FFS', 'deplacement', 'sbb|cff|ffs'], ['Mobility', 'deplacement'],
    ['Uber', 'deplacement'], ['Publibike', 'deplacement'],
    ['Easyjet', 'deplacement'], ['Swiss', 'deplacement', 'swiss international|swiss\\.com'],
    ['TPG', 'deplacement'], ['TL Lausanne', 'deplacement', 'transports publics'], ['Postauto', 'deplacement', 'postauto|car postal'],
    // Restaurant & nourriture
    ['Migros', 'repas'], ['Coop', 'repas'], ['Denner', 'repas'], ['Aldi', 'repas'], ['Lidl', 'repas'],
    ['Spar', 'repas'], ['Volg', 'repas'], ['Landi', 'repas'], ['Manor Food', 'repas'], ['Globus Delicatessa', 'repas'],
    ["McDonald's", 'repas', 'mc ?donald'], ['Burger King', 'repas'], ['Starbucks', 'repas'], ['Subway', 'repas'],
    ['KFC', 'repas'], ['Holy Cow', 'repas'], ['Tibits', 'repas'], ['Manora', 'repas'], ['Vapiano', 'repas'],
    ['Pizza Hut', 'repas'], ['Five Guys', 'repas'], ['Domino’s', 'repas', 'domino'], ['Brezelkönig', 'repas'],
    ['Caffè Spettacolo', 'repas', 'spettacolo'], ['Sprüngli', 'repas'], ['Läderach', 'repas'], ['Just Eat', 'repas'], ['Uber Eats', 'repas'], ['Smood', 'repas'],
    // Habits
    ['H&M', 'habits', 'h ?& ?m\\b|hennes'], ['Zara', 'habits'], ['C&A', 'habits', 'c ?& ?a\\b'], ['Manor', 'habits'],
    ['Globus', 'habits'], ['Jelmoli', 'habits'], ['PKZ', 'habits'], ['Ochsner Sport', 'habits'], ['Ochsner Shoes', 'habits'],
    ['Intersport', 'habits'], ['Decathlon', 'habits'], ['SportX', 'habits'], ['Uniqlo', 'habits'], ['Mango', 'habits'],
    ['Bershka', 'habits'], ['Pull&Bear', 'habits', 'pull ?& ?bear'], ['Massimo Dutti', 'habits'], ['Snipes', 'habits'],
    ['Dosenbach', 'habits'], ['Vögele', 'habits', 'v[oö]gele'], ['Tally Weijl', 'habits'], ['Bata', 'habits'],
    ['Foot Locker', 'habits'], ['Calida', 'habits'], ['Navyboot', 'habits'], ['Primark', 'habits'], ['Zalando', 'habits'],
    ['Nike', 'habits'], ['Adidas', 'habits'], ['Bayard', 'habits'], ['Schild', 'habits'], ['New Yorker', 'habits'],
    // Formation
    ['Payot', 'formation'], ['Orell Füssli', 'formation', 'orell'], ['Thalia', 'formation'], ['Ex Libris', 'formation'],
    ['Fnac', 'formation'], ['Udemy', 'formation'], ['Coursera', 'formation'], ['Ecole-club Migros', 'formation', 'ecole[- ]?club|klubschule'],
    // Sponsor & événements
    ['Ticketcorner', 'sponsor'], ['Eventfrog', 'sponsor'], ['Starticket', 'sponsor'], ['Ticketmaster', 'sponsor'],
    ['Datasport', 'sponsor'], ['Mikatiming', 'sponsor'],
    // Magasins sans catégorie évidente (le nom suffit, la catégorie est à choisir)
    ['Interdiscount', null, 'inter[^a-z]{0,8}(?:[a-z][^a-z]{1,8})?d[il1]scount'], ['Digitec', null, 'digitec'], ['Galaxus', null], ['Brack', null, 'brack\\.ch'],
    ['Microspot', null], ['Fust', null], ['MediaMarkt', null, 'media ?markt'], ['Apple Store', null], ['IKEA', null], ['Jumbo', null],
    ['Hornbach', null], ['Do it + Garden', null, 'do it ?\\+? ?garden'], ['Pfister', null], ['Conforama', null],
    ['VBV/AFA', 'formation', 'vbv|afa\\b'],
  ];

  // Normalisation tolérante aux erreurs OCR (0/o, 1/l/i, 5/s…)
  const norm = s => stripAccents(String(s).toLowerCase())
    .replace(/0/g, 'o').replace(/[1l|!]/g, 'i').replace(/5/g, 's').replace(/[^a-z0-9&]/g, '');

  const BRAND_MATCHERS = BRANDS.map(([name, cat, extra]) => {
    const key = norm(name);
    const re = extra ? new RegExp('(' + extra + ')', 'i') : null;
    return { name, cat, key, re, short: key.length <= 3 };
  }).sort((a, b) => b.key.length - a.key.length);

  // Le magasin cité le plus haut sur le ticket gagne (à égalité, le nom le plus long)
  function findBrand(lines) {
    let best = null;
    lines.forEach((line, i) => {
      const low = stripAccents(line.toLowerCase());
      const n = norm(line);
      // Logo sur deux lignes (« Inter / Discount ») : on teste aussi avec la ligne suivante
      const pair = low + ' ' + stripAccents((lines[i + 1] || '').toLowerCase());
      const pairN = n + norm(lines[i + 1] || '');
      for (const b of BRAND_MATCHERS) {
        let hit;
        if (b.re) hit = b.re.test(low) || (i < 10 && b.re.test(pair));
        else if (b.short) hit = i < 10 && new RegExp('(^|[^a-z0-9])' + b.key.replace(/&/g, '\\&') + '([^a-z0-9]|$)').test(low.replace(/0/g, 'o'));
        else hit = (n.includes(b.key) || (i < 10 && pairN.includes(b.key))) && (i < 10 || b.key.length >= 6);
        if (!hit) continue;
        if (!best || i < best.i || (i === best.i && b.key.length > best.b.key.length)) best = { i, b };
      }
    });
    return best && best.b;
  }

  const SKIP_LINE = /(^sous|total|somme|summe|prix|preis|statut|commande|bestellung|order|num[eé]ro|nummer|n[°o]\s|datum|client|kunde|livraison|lieferung|adresse|produit|artikel|article|^date|bienvenue|willkommen|benvenuti|welcome|merci|danke|grazie|quittung|ticket|re[cç]u|facture|rechnung|kasse|caisse|kassenbon|beleg|tel\b|t[eé]l[eé]phone|www|http|@|uid|che-|mwst|tva|iva|n[°o] ?tva|filiale|succursale|^\*+$)/i;
  const ADDRESS = /(\brue\b|strasse|str\.|\bav\.|avenue|chemin|\bch\.|platz|gasse|\bweg\b|route|place|quai|boulevard|\bbd\b|\d{4}\s+[a-zà-ü]+$)/i;

  function titleCase(s) {
    if (s !== s.toUpperCase()) return s;
    return s.toLowerCase().replace(/(^|[\s\-'’&])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }

  function guessMerchantLine(lines) {
    let skipUntil = -1;
    for (const [i, raw] of lines.slice(0, 10).entries()) {
      const l = raw.trim();
      // Bloc d'adresse de livraison / facturation : c'est ton adresse, pas le magasin
      if (/(livraison|lieferung|liefer|shipping|billing|adresse de factur|rechnungsadresse|destinataire|empf[aä]nger)/i.test(l)) { skipUntil = i + 5; continue; }
      if (i <= skipUntil) continue;
      if (l.length < 3 || SKIP_LINE.test(l) || ADDRESS.test(l)) continue;
      const letters = (l.match(/\p{L}/gu) || []).length;
      if (letters < 3 || letters / l.replace(/\s/g, '').length < 0.6) continue;
      const clean = l.replace(/[^\p{L}\p{N}&'’ .\-]/gu, '').replace(/\s{2,}/g, ' ').trim();
      if (clean.length >= 3) return titleCase(clean.slice(0, 40));
    }
    return '';
  }

  const CAT_RULES = [
    ['deplacement', /(benzin|essence|diesel|bleifrei|sans plomb|super ?95|super ?98|unleaded|carburant|treibstoff|tankstelle|station[- ]service|zapfs[aä]ule|parking|parkhaus|parkuhr|p[eé]age|vignette|billet de train|demi-tarif|halbtax|car ?wash|lavage|waschanlage)/],
    ['formation', /\b(formations?|formation professionnelle|cours|kurs|seminar|s[eé]minaire|[eé]cole|schule|weiterbildung|workshop|atelier|certificat|zertifikat|dipl[oô]me|lehrgang|livres?|b[uü]cher|buch|manuel)\b/],
    ['sponsor',   /\b(sponsor|[eé]v[eé]nements?\b|events?\b|inscription|anmeldung|startgeld|startnummer|dossard|festival|tournoi|turnier|stand\b|eintritt|entr[eé]e)/],
    ['habits',    /\b(v[eê]tement|bekleidung|textil|chaussure|schuh|pantalon|hose|jacke|veste|chemise|hemd|t-shirt|pull\b|sweat|jean|robe|kleid|taille|gr[oö]sse)/],
    ['repas',     /\b(restaurant|resto\b|bistro|brasserie|pizz|trattoria|boulangerie|b[aä]ckerei|confiserie|burger|kebab|sushi|take ?away|menu|plat du jour|tagesteller|getr[aä]nk|boisson|caf[eé]\b|kaffee|cappuccino|espresso|bi[eè]re|bier|vin\b|wein|sandwich|salade|salat|dessert|tisch|table\s?\d|couvert|serveur|bedienung)/],
  ];

  /* ---------------- 4. Apprentissage ---------------- */

  const LEARN_KEY = 'scantax-learn';
  function loadLearn() {
    try { return JSON.parse(localStorage.getItem(LEARN_KEY)) || { aliases: {}, cats: {} }; }
    catch { return { aliases: {}, cats: {} }; }
  }

  // raw = nom lu par l'OCR, merchant = nom corrigé, category = catégorie choisie
  // Mots trop courants pour servir d'alias (présents sur beaucoup de factures)
  const ALIAS_STOP = /^(facture|facturation|confirmation|quittung|rechnung|ticket|recu|kassenbon|beleg|total|somme|summe|merci|bienvenue|willkommen|date|datum|commande|bestellung|client|kunde|caisse|kasse)/;

  // aliasOk : seulement si l'utilisateur a corrigé le nom proposé par la lecture
  function learn(raw, merchant, category, aliasOk = false) {
    const L = loadLearn();
    const nm = norm(merchant);
    if (nm.length >= 3) {
      L.cats[nm] = { name: merchant, cat: category };
      const nr = norm(raw);
      if (aliasOk && nr.length >= 5 && nr !== nm && !ALIAS_STOP.test(nr)) L.aliases[nr] = merchant;
    }
    localStorage.setItem(LEARN_KEY, JSON.stringify(L));
  }

  function findLearned(lines) {
    const L = loadLearn();
    const normTop = lines.slice(0, 10).map(norm);
    const normAll = lines.map(norm).join('|');
    const hit = key => key.length >= 4 && (normTop.some(l => l.includes(key)) || (key.length >= 6 && normAll.includes(key)));
    // Les plus longs d'abord (« coop pronto » avant « coop »)
    const aliasKeys = Object.keys(L.aliases).sort((a, b) => b.length - a.length);
    for (const k of aliasKeys) if (hit(k)) return { name: L.aliases[k], cat: L.cats[norm(L.aliases[k])]?.cat || null };
    const catKeys = Object.keys(L.cats).sort((a, b) => b.length - a.length);
    for (const k of catKeys) if (hit(k)) return { name: L.cats[k].name, cat: L.cats[k].cat };
    return null;
  }
  const learnedCategory = merchant => loadLearn().cats[norm(merchant)]?.cat || null;

  /* ---------------- Analyse complète d'un texte ---------------- */

  function analyse(text) {
    const lines = text.split('\n').map(l => cleanLine(l.trim())).filter(l => l.replace(/[\s\W_]/g, '').length);
    const blob = stripAccents(lines.join(' ').toLowerCase());

    const amounts = findAmounts(lines);
    const dates = findDates(lines);
    const rawMerchant = guessMerchantLine(lines);

    let merchant = '', category = null, merchantSource = '';
    const learned = findLearned(lines);
    const brand = !learned && findBrand(lines);
    if (learned) { merchant = learned.name; category = learned.cat; merchantSource = 'learned'; }
    else if (brand) { merchant = brand.name; category = brand.cat; merchantSource = 'brand'; }
    else { merchant = rawMerchant; merchantSource = 'line'; }

    // Des mots de carburant l'emportent (ex. shop d'une station-service)
    const fuel = /(benzin|essence|diesel|bleifrei|sans plomb|super ?9[58]|unleaded|carburant|treibstoff|zapfs[aä]ule)/.test(blob);
    if (!learned?.cat && fuel) category = 'deplacement';
    if (!category) for (const [id, re] of CAT_RULES) if (re.test(blob)) { category = id; break; }

    // Devise : par défaut CHF, avertir si EUR / USD
    let currency = 'CHF';
    const eur = (blob.match(/€|\beur\b|euro/g) || []).length;
    const usd = (blob.match(/\$|\busd\b/g) || []).length;
    const chfN = (blob.match(/\bchf\b|\bfr\.|\bsfr\b/g) || []).length;
    if (eur > chfN && eur >= usd) currency = 'EUR';
    else if (usd > chfN) currency = 'USD';

    return {
      currency,
      amount: amounts[0]?.v ?? null,
      amountScore: amounts[0]?.score ?? -99,
      amounts: amounts.slice(0, 5).map(a => a.v),
      date: dates[0] || null,
      dates: dates.slice(0, 3),
      merchant, rawMerchant, merchantSource, category,
      text: lines.join('\n'),
    };
  }

  // Fusionne deux passes : garde le meilleur total, complète les champs manquants
  function merge(a, b) {
    if (!b) return a;
    const best = b.amountScore > a.amountScore ? b : a;
    const other = best === a ? b : a;
    const uniq = arr => [...new Set(arr)];
    return {
      ...best,
      amounts: uniq([...best.amounts, ...other.amounts]).slice(0, 6),
      date: best.date || other.date,
      dates: uniq([...best.dates, ...other.dates]).slice(0, 3),
      merchant: (best.merchantSource !== 'line' ? best.merchant : null) || (other.merchantSource !== 'line' ? other.merchant : null) || best.merchant || other.merchant,
      merchantSource: best.merchantSource !== 'line' ? best.merchantSource : other.merchantSource,
      rawMerchant: best.rawMerchant || other.rawMerchant,
      category: best.category || other.category,
      currency: best.currency !== 'CHF' ? best.currency : other.currency,
      text: best.text + '\n\n——— 2ᵉ lecture ———\n' + other.text,
    };
  }

  /* ---------------- Lecture complète ---------------- */

  let workerPromise = null;
  let progressCb = null;
  function getWorker() {
    if (!window.Tesseract) return Promise.reject(new Error('OCR indisponible (hors ligne ?)'));
    if (!workerPromise) {
      workerPromise = Tesseract.createWorker(['fra', 'deu'], 1, {
        logger: m => progressCb && progressCb(m),
      }).catch(err => { workerPromise = null; throw err; });
    }
    return workerPromise;
  }

  async function read(img, onProgress, isCancelled = () => false) {
    progressCb = onProgress;
    const worker = await getWorker();
    const { bin } = prepare(img);
    if (isCancelled()) return null;

    onProgress?.({ status: 'pass', pass: 1 });
    await worker.setParameters({ tessedit_pageseg_mode: '4', preserve_interword_spaces: '1', user_defined_dpi: '300' });
    const r1 = analyse((await worker.recognize(bin)).data.text || '');
    if (isCancelled()) return null;

    // 2ᵉ passe si le total ou la date manquent : mode « texte épars »,
    // qui retrouve les éléments isolés (factures, captures d'écran, colonnes)
    if (r1.amountScore >= 10 && r1.date) return r1;
    onProgress?.({ status: 'pass', pass: 2 });
    await worker.setParameters({ tessedit_pageseg_mode: '11' });
    const r2 = analyse((await worker.recognize(bin)).data.text || '');
    return merge(r1, r2);
  }

  return { read, analyse, learn, learnedCategory, prepare, norm, findReceiptBox, exportLearn: loadLearn, importLearn: L => localStorage.setItem(LEARN_KEY, JSON.stringify(L)) };
})();
