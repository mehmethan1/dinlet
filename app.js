'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* ---------- Depolama (IndexedDB) ---------- */
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('dinlet', 3);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');   // Gemini sesleri (blob)
      if (!db.objectStoreNames.contains('img')) db.createObjectStore('img');       // taranan sayfa resimleri
    };
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
  const tx = async (mode, fn, name = 'docs') => {
    const db = await open();
    return new Promise((ok, no) => {
      const t = db.transaction(name, mode), st = t.objectStore(name);
      const r = fn(st); t.oncomplete = () => ok(r && r.result); t.onerror = () => no(t.error);
    });
  };
  return {
    all: () => tx('readonly', s => s.getAll()),
    put: d => tx('readwrite', s => s.put(d)),
    del: id => tx('readwrite', s => s.delete(id)),
    aget: k => tx('readonly', s => s.get(k), 'audio'),
    aput: (k, blob) => tx('readwrite', s => s.put(blob, k), 'audio'),
    adelDoc: id => tx('readwrite', s => s.delete(IDBKeyRange.bound(id + '|', id + '|￿')), 'audio'),
    iget: k => tx('readonly', s => s.get(k), 'img'),
    iput: (k, blob) => tx('readwrite', s => s.put(blob, k), 'img'),
    pairs: (id, name) => { const r = IDBKeyRange.bound(id + '|', id + '|\uffff'); return Promise.all([tx('readonly', s => s.getAllKeys(r), name), tx('readonly', s => s.getAll(r), name)]); },
    idelDoc: id => tx('readwrite', s => s.delete(IDBKeyRange.bound(id + '|', id + '|￿')), 'img'),
  };
})();

const store = {
  get(k, d) { try { const v = localStorage.getItem('dinlet.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('dinlet.' + k, JSON.stringify(v)); } catch {} },
};

/* ---------- Durum ---------- */
let docs = [];
let cur = null;            // açık belge
let sents = [];            // {t, p, g, c (kümülatif karakter)}
let idx = 0, playing = false, token = 0, filter = 'all';
let folder = null, addTo = null;   // kütüphanede açık klasör; yeni eklenen kitabın gideceği klasör
const S = { rate: store.get('rate', 1), voice: store.get('voice', ''), font: store.get('font', 18),
  engine: store.get('engine', 'device'), gvoice: store.get('gvoice', 'Kore'), gmodel: store.get('gmodel', 'gemini-3.8-flash-tts'), gkey: store.get('gkey', '') };
// Anahtar bağlantıyla da gelebilir: …/dinlet/#gkey=XXXX (sunucuya gitmez, kaydedilip adresten silinir)
(() => { const m = location.hash.match(/gkey=([^&]+)/); if (m) { S.gkey = decodeURIComponent(m[1]); S.engine = 'gemini'; store.set('gkey', S.gkey); store.set('engine', 'gemini'); history.replaceState(null, '', location.pathname); } })();
const CPS = 15; // 1× hızda saniyede yaklaşık karakter

/* ---------- Metin işleme ---------- */
function cleanOCR(t) {
  return t.replace(/\r/g, '')
    .replace(/(^|\s)[|¦!:;,.'"]{1,2}(?=\s|$)/gm, '$1')   // sayfa kenarından gelen tek işaretler
    .replace(/[|¦]/g, '')
    .replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')     // satır sonu hecelemesi
    .replace(/[ \t]+\n/g, '\n')
    .replace(/([^\n.!?:;"”»])\n(?!\n)/g, '$1 ')  // paragraf içi satır sonları
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
function splitSentences(text) {
  const out = [];
  const raw = text.match(/[^.!?…]+(?:[.!?…]+["'”»)]*|$)\s*/g) || [], parts = [];
  for (const s of raw) {   // "3. cümle", "Dr. Ali", "vb. şeyler" gibi yerlerde bölme
    const prev = parts[parts.length - 1];
    if (prev && (/(^|\s)(\d+|[A-ZÇĞİÖŞÜ]|Dr|Prof|Doç|vb|vs|bkz|örn|s|sf|No)\.\s*$/.test(prev) || /^\s*\p{Ll}/u.test(s))) parts[parts.length - 1] += s;
    else parts.push(s);
  }
  for (let s of parts) {
    s = s.trim(); if (!s) continue;
    while (s.length > 260) {                    // çok uzun cümleyi virgülden böl
      let cut = s.lastIndexOf(', ', 240); if (cut < 80) cut = s.lastIndexOf(' ', 240); if (cut < 40) cut = 240;
      out.push(s.slice(0, cut + 1).trim()); s = s.slice(cut + 1).trim();
    }
    if (s) out.push(s);
  }
  return out;
}
function buildSentences(doc) {
  const res = []; let c = 0;
  doc.pages.forEach((pg, p) => {
    let o = 0;
    pg.split(/\n\s*\n|\n/).map(x => x.trim()).filter(Boolean).forEach((para, g) => {
      splitSentences(para).forEach(t => { const f = pg.indexOf(t, o); if (f >= 0) o = f; res.push({ t, p, g, c, o }); o += t.length; c += t.length + 1; });
    });
  });
  return res;
}
const fmt = sec => { sec = Math.max(0, Math.round(sec)); const h = sec / 3600 | 0, m = (sec % 3600) / 60 | 0, s = sec % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0'); };
const totalChars = d => d.pages.reduce((a, p) => a + p.length, 0);
const pct = d => d.total ? Math.round(100 * (d.pos || 0) / Math.max(1, d.total - 1)) : 0;

/* ---------- Arayüz yardımcıları ---------- */
function toast(m, ms = 2600) { const t = $('#toast'); t.textContent = m; t.hidden = false; clearTimeout(toast.h); toast.h = setTimeout(() => t.hidden = true, ms); }
function busy(msg, p) { $('#busy').hidden = msg == null; if (msg != null) { $('#busyMsg').textContent = msg; $('#busyBar').style.width = ((p || 0) * 100) + '%'; } }
function openSheet(id) { closeSheets(); $('#sheetBg').hidden = false; $(id).hidden = false; }
function closeSheets() { $('#sheetBg').hidden = true; $$('.sheet').forEach(s => s.hidden = true); stopDictation(); }
$('#sheetBg').onclick = closeSheets;

function coverHTML(d, cls = 'cv') {
  const bg = d.thumb ? `style="background-image:url(${d.thumb})"` : '';
  const txt = d.thumb ? '' : esc((d.pages[0] || '').slice(0, 220));
  return `<div class="${cls}" ${bg}>${txt}<i class="pr" style="width:${pct(d)}%"></i></div>`;
}
const kindLbl = { scan: 'tarama', pdf: 'pdf', text: 'metin', link: 'bağlantı' };
function ago(t) {
  const d = (Date.now() - t) / 1000;
  if (d < 60) return 'şimdi'; if (d < 3600) return (d / 60 | 0) + ' dk önce'; if (d < 86400) return (d / 3600 | 0) + ' sa önce';
  if (d < 172800) return 'dün'; return new Date(t).toLocaleDateString('tr-TR', { day: 'numeric', month: 'short' });
}

function render() {
  docs.sort((a, b) => (b.opened || b.created) - (a.opened || a.created));
  $('#recent').innerHTML = docs.length ? docs.slice(0, 12).map(d =>
    `<button class="rc" data-id="${d.id}">${coverHTML(d)}<span>${esc(d.title)}</span></button>`).join('')
    : '<div class="empty">Henüz bir şey yok. Aşağıdan bir sayfa tara ya da metin ekle.</div>';
  const q = $('#search').value.trim().toLocaleLowerCase('tr');
  if (folder && !folderNames().includes(folder)) folder = null;
  $('#fBar').hidden = !folder; $('#fNew').hidden = !!folder; if (folder) $('#fName').textContent = '📁 ' + folder;
  const list = docs.filter(d => (filter === 'all' || d.kind === filter || (filter === 'text' && d.kind === 'link'))
    && (!q || d.title.toLocaleLowerCase('tr').includes(q))
    && (folder ? d.folder === folder : q || !d.folder));
  if (folder) list.sort(byOrder);
  let fh = '';
  if (!folder) {
    const fs = folderNames().filter(n => !q || n.toLocaleLowerCase('tr').includes(q));
    fh = fs.map(n => { const ds = inFolder(n), tot = ds.reduce((a, d) => a + (d.total || 0), 0), done = ds.reduce((a, d) => a + Math.min(d.pos || 0, d.total || 0), 0);
      return `<li class="fd" data-f="${esc(n)}"><div class="fcv">📁<b>${ds.length}</b></div>
      <div class="info"><b>${esc(n)}</b><small>${ds.length} kitap${tot ? ' · %' + Math.round(100 * done / tot) : ''}</small></div>
      <button class="icon-btn fmore" data-f="${esc(n)}">⋯</button></li>`; }).join('');
  }
  const dh = list.map((d, i) => `<li data-id="${d.id}">${coverHTML(d)}
    <div class="info"><b>${folder ? (i + 1) + '. ' : ''}${esc(d.title)}</b><small>%${pct(d)} · ${ago(d.opened || d.created)} · ${kindLbl[d.kind] || ''}${!folder && d.folder ? ' · 📁 ' + esc(d.folder) : ''}</small></div>
    <button class="icon-btn more" data-id="${d.id}">⋯</button></li>`).join('');
  $('#libList').innerHTML = fh + dh || `<li class="empty">${folder ? 'Klasör boş. ⋯ menüsünden kitap ekle ya da ＋ ile tara.' : 'Sonuç yok'}</li>`;
  updateMini();
}
$('#recent').onclick = e => { const b = e.target.closest('[data-id]'); if (b) openDoc(b.dataset.id); };
$('#libList').onclick = e => {
  const fm = e.target.closest('.fmore'); if (fm) return folderMenu(fm.dataset.f);
  const fd = e.target.closest('li.fd'); if (fd) { folder = fd.dataset.f; $('#search').value = ''; render(); scrollTo(0, 0); return; }
  const m = e.target.closest('.more'); if (m) return docMenu(m.dataset.id);
  const li = e.target.closest('li[data-id]'); if (li) openDoc(li.dataset.id);
};
$('#search').oninput = render;
$('#chips').onclick = e => { const c = e.target.closest('.chip'); if (!c) return; filter = c.dataset.f; $$('.chip').forEach(x => x.classList.toggle('on', x === c)); render(); };
$$('.nav').forEach(n => n.onclick = () => { $$('.nav').forEach(x => x.classList.toggle('on', x === n)); $$('.view').forEach(v => v.hidden = v.id !== n.dataset.v); });

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const a = b.dataset.act;
  if (!b.closest('#sAdd')) addTo = !$('#vLib').hidden && folder ? folder : null;   // klasör açıkken eklenen kitap oraya gider
  closeSheets();
  if (a === 'add') openSheet('#sAdd');
  else if (a === 'file') $('#inFile').click();
  else if (a === 'import') $('#inImport').click();
  else if (a === 'scan') openScan(true);
  else if (a === 'photos') { openScan(false); $('#inScanPhotos').click(); }
  else if (a === 'paste') { $('#pasteTitle').value = ''; $('#pasteText').value = ''; openSheet('#sPaste'); }
  else if (a === 'link') { $('#linkUrl').value = ''; openSheet('#sLink'); }
  else if (a === 'dictate') { $('#dictText').value = ''; openSheet('#sDictate'); }
});

/* ---------- Belge oluşturma ---------- */
async function addDoc(title, pages, kind, thumb, lay, imgs) {
  if (lay) { const keep = pages.map((p, i) => p.trim() ? i : -1).filter(i => i >= 0); pages = keep.map(i => pages[i]); lay = keep.map(i => lay[i]); imgs = keep.map(i => imgs[i]); }
  else pages = pages.map(p => p.trim()).filter(Boolean);
  if (!pages.length) { toast('Okunacak yazı bulunamadı'); return; }
  const d = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: title || pages[0].slice(0, 40), kind, thumb: thumb || '',
    pages, created: Date.now(), opened: Date.now(), pos: 0 };
  if (addTo && folderNames().includes(addTo)) d.folder = addTo;
  if (lay) { d.lay = lay; await Promise.all(imgs.map((b, i) => DB.iput(d.id + '|' + i, b))); }
  d.total = buildSentences(d).length;
  await DB.put(d); docs.push(d); render();
  openDoc(d.id, true);
}
const baseName = n => n.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ');

$('#pasteSave').onclick = () => {
  const t = $('#pasteText').value.trim(); if (!t) return toast('Önce metin yaz');
  closeSheets(); addDoc($('#pasteTitle').value.trim(), t.split(/\f/), 'text');
};

$('#linkSave').onclick = async () => {
  let url = $('#linkUrl').value.trim(); if (!url) return;
  if (!/^https?:/i.test(url)) url = 'https://' + url;
  closeSheets(); busy('Sayfa getiriliyor…', .3);
  try {
    const r = await fetch('https://r.jina.ai/' + url, { headers: { 'X-Return-Format': 'text' } });
    if (!r.ok) throw new Error(r.status);
    let txt = await r.text();
    let title = (txt.match(/^Title:\s*(.+)$/m) || [])[1] || new URL(url).hostname;
    txt = txt.replace(/^(Title|URL Source|Published Time|Markdown Content):.*$/gm, '')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^[#>*\-\s]+/gm, '').replace(/[*_`]+/g, '').replace(/\n{3,}/g, '\n\n');
    busy(); addDoc(title.trim(), [txt], 'link');
  } catch (e) { busy(); toast('Sayfa açılamadı. Metni kopyalayıp "Yapıştır" ile ekleyebilirsin.', 4000); }
};

/* Sesle yazdır */
let rec = null, recBase = '';
function stopDictation() { if (rec) { rec.onend = null; rec.stop(); rec = null; $('#dictToggle').textContent = '● Kaydı başlat'; } }
$('#dictToggle').onclick = () => {
  if (rec) return stopDictation();
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return toast('Bu tarayıcı sesle yazmayı desteklemiyor. Klavyedeki mikrofonu kullanabilirsin.', 4000);
  rec = new SR(); rec.lang = 'tr-TR'; rec.continuous = true; rec.interimResults = true;
  recBase = $('#dictText').value ? $('#dictText').value.trim() + ' ' : '';
  rec.onresult = e => {
    let fin = '', tmp = '';
    for (let i = e.resultIndex; i < e.results.length; i++) (e.results[i].isFinal ? (fin += e.results[i][0].transcript) : (tmp += e.results[i][0].transcript));
    if (fin) recBase += fin.trim() + ' ';
    $('#dictText').value = recBase + tmp;
  };
  rec.onerror = ev => { toast('Mikrofon hatası: ' + ev.error); stopDictation(); };
  rec.onend = () => { if (rec) try { rec.start(); } catch {} };
  rec.start(); $('#dictToggle').textContent = '■ Durdur';
};
$('#dictSave').onclick = () => { const t = $('#dictText').value.trim(); closeSheets(); if (t) addDoc('', [t], 'text'); };

/* Dosya, tarama ve PDF */
const loaded = {};
const loadScript = src => loaded[src] || (loaded[src] = new Promise((ok, no) => {
  const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => { delete loaded[src]; no(new Error('yüklenemedi')); }; document.head.appendChild(s);
}));
const TESS = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const PDFJS = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js';
const PDFW = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js';

let ocrWorker = null, ocrProg = () => {};
async function getOCR() {
  await loadScript(TESS);
  if (!ocrWorker) ocrWorker = await Tesseract.createWorker('tur', 1, { logger: m => { if (m.status === 'recognizing text') ocrProg(m.progress); } });
  return ocrWorker;
}
function fileToCanvas(file, max = 2200) {
  return new Promise((ok, no) => {
    const img = new Image(); img.onload = () => {
      const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = img.width * k | 0; c.height = img.height * k | 0;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(img.src); ok(c);
    }; img.onerror = no; img.src = URL.createObjectURL(file);
  });
}
function thumbOf(canvas) {
  const w = 180, h = Math.round(canvas.height * w / canvas.width);
  const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(canvas, 0, 0, w, h);
  return c.toDataURL('image/jpeg', .7);
}
async function ocrCanvases(canvases, label) {
  const w = await getOCR(); const out = [];
  for (let i = 0; i < canvases.length; i++) {
    ocrProg = p => busy(`${label} ${i + 1}/${canvases.length} okunuyor…`, (i + p) / canvases.length);
    ocrProg(0);
    const { data } = await w.recognize(canvases[i]);
    out.push(cleanOCR(data.text));
  }
  return out;
}
/* Yazı tanıma + kelime konumları: sayfa metni kelimelerden kurulur, her kelimenin
   metindeki yeri [a,b] ve resimdeki kutusu saklanır (kitap sayfası üstünde takip için) */
function layoutText(data) {
  const paras = data.paragraphs && data.paragraphs.length ? data.paragraphs : (data.blocks || []).flatMap(b => b.paragraphs || []);
  const list = [];
  for (const pa of paras) (pa.lines || []).forEach((ln, li) => (ln.words || []).forEach((w, wi, ws) => {
    const t = (w.text || '').replace(/[|¦]/g, '').trim();
    if (!t || (!/[\p{L}\p{N}]/u.test(t) && t.length <= 2 && (w.confidence || 0) < 60 && !/^[“"'(«—–-]$/.test(t))) return;
    list.push({ t, bb: w.bbox, lineEnd: wi === ws.length - 1, paraStart: li === 0 && wi === 0 });
  }));
  if (!list.length) return null;
  let text = '', join = false; const words = [];
  list.forEach((w, i) => {
    let t = w.t;
    if (text) text += join ? '' : w.paraStart && /[.!?:;"”»]$/.test(text) ? '\n' : ' ';
    join = false;
    const nx = list[i + 1];
    if (w.lineEnd && /\p{L}-$/u.test(t) && nx && /^\p{Ll}/u.test(nx.t)) { t = t.slice(0, -1); join = true; }   // satır sonu hecelemesi
    words.push([text.length, text.length + t.length, w.bb.x0, w.bb.y0, w.bb.x1, w.bb.y1]);
    text += t;
  });
  return { text, words };
}
/* Telefon fotoğrafı için ön işlem: gri ton, ışık/gölge farkını sil (arka plana böl), küçük yazıyı büyüt */
function prepForOCR(c) {
  const k = Math.min(2.5, Math.max(1, 2400 / Math.max(c.width, c.height)));
  const W = Math.round(c.width * k), H = Math.round(c.height * k);
  const o = document.createElement('canvas'); o.width = W; o.height = H;
  const ox = o.getContext('2d', { willReadFrequently: true }); ox.imageSmoothingQuality = 'high'; ox.drawImage(c, 0, 0, W, H);
  const id = ox.getImageData(0, 0, W, H), d = id.data, N = W * H, g = new Uint8ClampedArray(N);
  for (let i = 0, j = 0; i < N; i++, j += 4) g[i] = (d[j] * 77 + d[j + 1] * 150 + d[j + 2] * 29) >> 8;
  // arka plan: küçült, yazıyı yok etmek için en açık komşuyu al, geri büyüt
  const sw = Math.max(8, Math.ceil(W / 24)), sh = Math.max(8, Math.ceil(H / 24));
  const sm = document.createElement('canvas'); sm.width = sw; sm.height = sh; const sx = sm.getContext('2d', { willReadFrequently: true });
  sx.drawImage(o, 0, 0, sw, sh);
  let sd = sx.getImageData(0, 0, sw, sh), a = new Uint8ClampedArray(sw * sh);
  for (let i = 0; i < sw * sh; i++) a[i] = (sd.data[i * 4] * 77 + sd.data[i * 4 + 1] * 150 + sd.data[i * 4 + 2] * 29) >> 8;
  for (let it = 0; it < 2; it++) {
    const b = new Uint8ClampedArray(a.length);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let m = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy >= 0 && yy < sh && xx >= 0 && xx < sw) { const v = a[yy * sw + xx]; if (v > m) m = v; } }
      b[y * sw + x] = m;
    }
    a = b;
  }
  for (let i = 0; i < sw * sh; i++) { sd.data[i * 4] = sd.data[i * 4 + 1] = sd.data[i * 4 + 2] = a[i]; sd.data[i * 4 + 3] = 255; }
  sx.putImageData(sd, 0, 0);
  const bg = document.createElement('canvas'); bg.width = W; bg.height = H; const bx = bg.getContext('2d', { willReadFrequently: true });
  bx.imageSmoothingQuality = 'high'; bx.drawImage(sm, 0, 0, W, H);
  const bd = bx.getImageData(0, 0, W, H).data, hist = new Uint32Array(256), f = new Uint8ClampedArray(N);
  for (let i = 0; i < N; i++) { f[i] = g[i] * 255 / Math.max(24, bd[i * 4]); hist[f[i]]++; }
  let lo = 0, acc = 0; while (lo < 200 && (acc += hist[lo]) < N * .01) lo++;
  for (let i = 0, j = 0; i < N; i++, j += 4) { const v = (f[i] - lo) * 255 / (255 - lo); d[j] = d[j + 1] = d[j + 2] = v; }
  ox.putImageData(id, 0, 0);
  return o;
}

/* Gemini ile yazı tanıma (Türkçede çok daha doğru); kelimelerin yeri Tesseract'tan eşlenir */
// Hızlı model önce (düşünme kapalı ≈ 2 sn); hata/hak biterse sıradakine geçilir
// (zor test sayfasında hepsi 128/128 kelime doğru; Flash/Pro modelleri çok yavaş: 20-120 sn)
const MINI = { thinkingConfig: { thinkingLevel: 'minimal' } };
const GOCR = [['gemini-flash-lite-latest', MINI], ['gemini-3.5-flash-lite', MINI], ['gemini-3.1-flash-lite', MINI], ['gemini-2.5-flash-lite', {}], ['gemini-flash-lite-latest', {}]];
const OCR_PROMPT = 'Bu bir kitap ya da belge sayfasının fotoğrafı. Sayfadaki ana metni kelimesi kelimesine, hiçbir kelimeyi atlamadan, eklemeden ve değiştirmeden yaz. Satır sonundaki heceleme tirelerini kaldırıp kelimeyi birleştir. Satır sonlarını birleştir, paragrafları boş satırla ayır. Sayfa numarasını, üst ve alt bilgiyi yazma. Açıklama ya da biçimlendirme ekleme, sadece metni yaz.';
async function gemOCR(c) {
  const k = Math.min(1, 2000 / Math.max(c.width, c.height)), t = document.createElement('canvas');
  t.width = c.width * k | 0; t.height = c.height * k | 0; t.getContext('2d').drawImage(c, 0, 0, t.width, t.height);
  const data = t.toDataURL('image/jpeg', .88).split(',')[1];
  let last;
  for (let round = 0; round < 2; round++) {            // hepsi yoğunsa biraz bekleyip bir tur daha dene
  if (round) await new Promise(r => setTimeout(r, 2500));
  for (const [m, extra] of GOCR) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.gkey },
      body: JSON.stringify({ contents: [{ parts: [{ inlineData: { mimeType: 'image/jpeg', data } }, { text: OCR_PROMPT }] }], generationConfig: { temperature: 0, ...extra } }),
    }).catch(e => ({ ok: false, status: 0, json: async () => ({ error: { message: e.message } }) }));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { last = new Error((j.error && j.error.message) || 'HTTP ' + r.status); last.status = r.status; if (r.status === 403 || r.status === 401) throw last; continue; }
    const txt = ((((j.candidates || [])[0] || {}).content || {}).parts || []).map(p => p.text || '').join('');
    return txt.replace(/\r/g, '').replace(/[*_#`]+/g, '').replace(/(\p{L})-\n(\p{Ll})/gu, '$1$2')
      .replace(/([^\n])\n(?!\n)/g, '$1 ').replace(/\n{2,}/g, '\n').replace(/[ \t]{2,}/g, ' ').trim();
  }
  }
  throw last || new Error('Gemini yanıt vermedi');
}
function alignGem(gt, L) {      // Gemini kelimelerini Tesseract kutularına eşle (düzenleme mesafesiyle hizalama)
  const norm = x => x.toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}]/gu, '');
  const T = [];
  for (const w of L ? L.words : []) { const z = T[T.length - 1]; if (z && (w[0] === z.b || (w[0] === z.a && w[1] === z.b))) { z.b = w[1]; z.bx.push(w.slice(2)); } else T.push({ a: w[0], b: w[1], bx: [w.slice(2)] }); }
  T.forEach(t => t.n = norm(L.text.slice(t.a, t.b)));
  const G = []; gt.replace(/\S+/g, (m, o) => { G.push({ a: o, b: o + m.length, n: norm(m) }); return m; });
  const n = G.length, m = T.length; if (!n || !m) return { text: gt, words: [] };
  const lev = (a, b) => { if (a === b) return 0; let p = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) { const q = [i]; for (let j = 1; j <= b.length; j++) q[j] = Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = q; } return p[b.length]; };
  const sub = (a, b) => a === b ? 0 : (!a || !b) ? .9 : lev(a, b) / Math.max(a.length, b.length);
  const GAP = .6, D = new Float32Array((n + 1) * (m + 1)), B = new Uint8Array((n + 1) * (m + 1)), at = (i, j) => i * (m + 1) + j;
  for (let i = 1; i <= n; i++) { D[at(i, 0)] = i * GAP; B[at(i, 0)] = 1; }
  for (let j = 1; j <= m; j++) { D[at(0, j)] = j * GAP; B[at(0, j)] = 2; }
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    let v = D[at(i - 1, j - 1)] + sub(G[i - 1].n, T[j - 1].n), b = 0;
    const u = D[at(i - 1, j)] + GAP; if (u < v) { v = u; b = 1; }
    const l = D[at(i, j - 1)] + GAP; if (l < v) { v = l; b = 2; }
    D[at(i, j)] = v; B[at(i, j)] = b;
  }
  const words = []; let i = n, j = m;
  while (i > 0 || j > 0) {
    const b = B[at(i, j)];
    if (i > 0 && j > 0 && b === 0) { for (const bx of T[j - 1].bx) words.push([G[i - 1].a, G[i - 1].b, ...bx]); i--; j--; }
    else if (i > 0 && (j === 0 || b === 1)) i--; else j--;
  }
  return { text: gt, words: words.reverse() };
}

// Bir sayfayı oku: Gemini (varsa) metni verir, Tesseract kelimelerin sayfadaki yerini
async function ocrPage(w, c, useGem, i, n) {
  const gp = useGem ? gemOCR(c).catch(e => ({ err: e })) : null;   // Gemini aynı anda çalışsın
  const pc = prepForOCR(c);
  ocrProg = p => busy(`Sayfa ${i + 1}/${n} okunuyor…`, (i + p) / n);
  const { data } = await w.recognize(pc);
  let L = layoutText(data), src = 'tess', err = null;
  if (gp) {
    busy(`Sayfa ${i + 1}/${n}: Gemini okuyor…`, (i + 1) / n);
    const g = await gp;
    if (typeof g === 'string' && g && (!L || g.split(/\s+/).length >= L.words.length * .5)) { L = alignGem(g, L); src = 'gem'; }
    else err = (g && g.err) || new Error('Gemini metni eksik döndürdü');
  }
  return { text: L ? L.text : cleanOCR(data.text), lay: { w: pc.width, h: pc.height, words: L ? L.words : [], src }, err };
}
async function ocrToDoc(n, getCanvas, title) {
  try {
    busy('Yazı tanıma hazırlanıyor (ilk seferde biraz sürer)…', 0);
    const w = await getOCR(), pages = [], lay = [], imgs = []; let thumb = '', gemErr = null;
    for (let i = 0; i < n; i++) {
      busy(`Sayfa ${i + 1}/${n} hazırlanıyor…`, i / n);
      const c = await getCanvas(i); if (!i) thumb = thumbOf(c);
      const r = await ocrPage(w, c, !!S.gkey, i, n); if (r.err) gemErr = r.err;
      pages.push(r.text); lay.push(r.lay);
      const k = Math.min(1, 1800 / Math.max(c.width, c.height)), sc = document.createElement('canvas');   // saklanacak resim (küçültülmüş)
      sc.width = c.width * k | 0; sc.height = c.height * k | 0; sc.getContext('2d').drawImage(c, 0, 0, sc.width, sc.height);
      imgs.push(await new Promise(ok => sc.toBlob(ok, 'image/jpeg', .82)));
    }
    busy();
    if (gemErr) toast('Bazı sayfalar Gemini ile okunamadı, telefonun yazı tanıması kullanıldı. Sonra ⋯ → "Yeniden oku" ile tekrar deneyebilirsin. (' + gemErr.message + ')', 6000);
    else if (!S.gkey && !store.get('gkeyTip')) { store.set('gkeyTip', 1); toast('Daha doğru yazı tanıma için Ayarlar → Gemini sesi bölümüne anahtarını ekleyebilirsin', 5000); }
    addDoc(title || 'Tarama ' + new Date().toLocaleDateString('tr-TR'), pages, 'scan', thumb, lay, imgs);
  } catch (e) { busy(); toast('Tarama başarısız: ' + e.message); }
}
function handleImages(files, kind = 'scan') {
  if (!files.length) return;
  ocrToDoc(files.length, i => fileToCanvas(files[i]), files.length === 1 && kind !== 'scan' ? baseName(files[0].name) : '');
}
async function handlePDF(file) {
  try {
    busy('PDF açılıyor…', 0);
    await loadScript(PDFJS); pdfjsLib.GlobalWorkerOptions.workerSrc = PDFW;
    const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = []; let thumb = '', scanned = 0;
    for (let i = 1; i <= pdf.numPages; i++) {
      busy(`Sayfa ${i}/${pdf.numPages}…`, i / pdf.numPages);
      const pg = await pdf.getPage(i);
      if (i === 1) { const c = await renderPage(pg, .5); thumb = thumbOf(c); }
      const tc = await pg.getTextContent();
      let t = ''; for (const it of tc.items) t += it.str + (it.hasEOL ? '\n' : '');
      t = cleanOCR(t);
      if (t.replace(/\s/g, '').length < 20) {           // taranmış sayfa: OCR yap
        scanned++; const c = await renderPage(pg, 2);
        t = (await ocrCanvases([c], `Sayfa ${i}/${pdf.numPages} (görüntü)`))[0];
      }
      pages.push(t);
    }
    busy(); addDoc(baseName(file.name), pages, 'pdf', thumb);
  } catch (e) { busy(); toast('PDF açılamadı: ' + e.message); }
}
async function renderPage(pg, scale) {
  const vp = pg.getViewport({ scale }); const c = document.createElement('canvas');
  c.width = vp.width; c.height = vp.height; await pg.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise; return c;
}
$('#inFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  if (await isPack(f)) importPack(f);
  else if (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) handlePDF(f);
  else if (f.type.startsWith('image/')) handleImages([f], 'file');
  else addDoc(baseName(f.name), [await f.text()], 'text');
};
$('#inScan').onchange = e => { const f = [...e.target.files]; e.target.value = ''; $('#scan').hidden ? handleImages(f) : scAddFiles(f); };
$('#inScanPhotos').onchange = e => { const f = [...e.target.files]; e.target.value = ''; scAddFiles(f); };

/* ---------- Çok sayfalı tarama: art arda çek, düzenle, sonra hepsini oku ---------- */
const SC = { pages: [], stream: null, camOn: false };
const FULLQ = () => [[0, 0], [1, 0], [1, 1], [0, 1]];

function openScan(withCam) {
  SC.pages = []; $('#scan').hidden = false; scRender();
  withCam ? startCam() : showGrid();
}
function closeScan() { stopCam(); $('#scan').hidden = true; $('#edit').hidden = true; SC.pages = []; }
async function startCam() {
  SC.camOn = true; scMode();
  if (SC.stream && SC.stream.getVideoTracks().some(t => t.readyState === 'live')) return;
  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('yok');
    SC.stream = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 }, aspectRatio: { ideal: 4 / 3 } } });
    if ($('#scan').hidden || !SC.camOn) return stopCam();
    const v = $('#scVideo'); v.srcObject = SC.stream; await v.play().catch(() => {});
    $('#scNoCam').hidden = true;
  } catch (e) { SC.stream = null; $('#scNoCam').hidden = false; }
}
function stopCam() { if (SC.stream) SC.stream.getTracks().forEach(t => t.stop()); SC.stream = null; $('#scVideo').srcObject = null; }
function showGrid() { SC.camOn = false; stopCam(); scMode(); }
function scMode() {
  $('#scCam').hidden = !SC.camOn; $('#scGrid').hidden = SC.camOn; $('#scStrip').hidden = !SC.camOn;
  $('#scShutter').classList.toggle('cam', !SC.camOn);
  $('#scToggle').innerHTML = SC.camOn ? '<span>▦</span>Sayfalar' : '<span>📷</span>Kamera';
}
function scRender(added) {
  const n = SC.pages.length;
  $('#scCount').textContent = n ? n + ' sayfa' : 'Sayfa çek';
  $('#scDone').disabled = !n;
  const th = (p, i) => `<button class="sc-th${added && i === n - 1 ? ' new' : ''}" data-i="${i}"><img src="${p.thumb}" alt=""><i>${i + 1}</i></button>`;
  $('#scStrip').innerHTML = SC.pages.map(th).join('');
  $('#scGrid').innerHTML = n ? SC.pages.map(th).join('')
    : '<div class="empty">Henüz sayfa yok.<br>Ortadaki düğmeyle kamerayı aç ya da galeriden seç.</div>';
  if (added) $('#scStrip').scrollLeft = 1e6;
}
async function scAddCanvas(c) {
  const blob = await new Promise(ok => c.toBlob(ok, 'image/jpeg', .9));
  SC.pages.push({ blob, rot: 0, quad: null, thumb: thumbOf(c) });
  scRender(true);
}
async function scAddFiles(files) {
  if ($('#scan').hidden) $('#scan').hidden = false;
  for (const f of files) { try { await scAddCanvas(await fileToCanvas(f, 3000)); } catch { toast('Bir fotoğraf açılamadı'); } }
}
function snap() {
  if (!SC.camOn) return startCam();
  if (!SC.stream) return $('#inScan').click();          // canlı kamera yoksa telefonun kamerası
  const v = $('#scVideo'); if (!v.videoWidth) return;
  const k = Math.min(1, 3000 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas'); c.width = v.videoWidth * k | 0; c.height = v.videoHeight * k | 0;
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
  const fl = $('#scFlash'); fl.classList.add('on'); requestAnimationFrame(() => requestAnimationFrame(() => fl.classList.remove('on')));
  if (navigator.vibrate) navigator.vibrate(30);
  scAddCanvas(c);
}
$('#scShutter').onclick = snap;
$('#scGallery').onclick = () => $('#inScanPhotos').click();
$('#scToggle').onclick = () => SC.camOn ? showGrid() : startCam();
$('#scCancel').onclick = () => {
  if (SC.pages.length && !confirm(`Çekilen ${SC.pages.length} sayfa silinsin mi?`)) return;
  closeScan();
};
$('#scStrip').onclick = $('#scGrid').onclick = e => { const b = e.target.closest('[data-i]'); if (b) openEdit(+b.dataset.i); };
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && !$('#scan').hidden && SC.camOn && !(SC.stream && SC.stream.getVideoTracks().some(t => t.readyState === 'live'))) startCam();
});

/* Görüntü işlemleri */
function rotCanvas(s, r) {
  if (!r) return s;
  const c = document.createElement('canvas'), sw = r % 2;
  c.width = sw ? s.height : s.width; c.height = sw ? s.width : s.height;
  const x = c.getContext('2d'); x.translate(c.width / 2, c.height / 2); x.rotate(r * Math.PI / 2); x.drawImage(s, -s.width / 2, -s.height / 2);
  return c;
}
function warp(R, q, max) {             // dörtgeni dikdörtgene düzelt (eğik çekilmiş sayfa)
  const P = q.map(([x, y]) => [x * R.width, y * R.height]);
  const d = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  let W = Math.max(d(P[0], P[1]), d(P[3], P[2])), H = Math.max(d(P[0], P[3]), d(P[1], P[2]));
  const k = Math.min(1, max / Math.max(W, H)); W = Math.max(8, W * k | 0); H = Math.max(8, H * k | 0);
  const out = document.createElement('canvas'); out.width = W; out.height = H; const ox = out.getContext('2d');
  const e = 2;
  if (Math.abs(P[0][1] - P[1][1]) < e && Math.abs(P[3][1] - P[2][1]) < e && Math.abs(P[0][0] - P[3][0]) < e && Math.abs(P[1][0] - P[2][0]) < e
      && P[1][0] > P[0][0] && P[3][1] > P[0][1]) {
    ox.drawImage(R, P[0][0], P[0][1], P[1][0] - P[0][0], P[3][1] - P[0][1], 0, 0, W, H); return out;
  }
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = P;
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3, dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3;
  let g = 0, h = 0;
  if (Math.abs(dx3) > 1e-9 || Math.abs(dy3) > 1e-9) { const den = dx1 * dy2 - dx2 * dy1; g = (dx3 * dy2 - dx2 * dy3) / den; h = (dx1 * dy3 - dx3 * dy1) / den; }
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, c = x0, dd = y1 - y0 + g * y1, ee = y3 - y0 + h * y3, f = y0;
  const SW = R.width, SH = R.height, sd = R.getContext('2d').getImageData(0, 0, SW, SH).data;
  const od = ox.createImageData(W, H), o = od.data;
  let p = 0;
  for (let j = 0; j < H; j++) {
    const v = (j + .5) / H;
    for (let i = 0; i < W; i++, p += 4) {
      const u = (i + .5) / W, den = g * u + h * v + 1;
      let sx = (a * u + b * v + c) / den - .5, sy = (dd * u + ee * v + f) / den - .5;
      sx = sx < 0 ? 0 : sx > SW - 1.001 ? SW - 1.001 : sx; sy = sy < 0 ? 0 : sy > SH - 1.001 ? SH - 1.001 : sy;
      const ix = sx | 0, iy = sy | 0, fx = sx - ix, fy = sy - iy, q0 = (iy * SW + ix) * 4, q1 = q0 + SW * 4;
      for (let ch = 0; ch < 3; ch++) {
        const t = sd[q0 + ch] + (sd[q0 + 4 + ch] - sd[q0 + ch]) * fx, bt = sd[q1 + ch] + (sd[q1 + 4 + ch] - sd[q1 + ch]) * fx;
        o[p + ch] = t + (bt - t) * fy;
      }
      o[p + 3] = 255;
    }
  }
  ox.putImageData(od, 0, 0); return out;
}
async function pageCanvas(p, max = 3000) {
  const R = rotCanvas(await fileToCanvas(p.blob, max), p.rot);
  return p.quad ? warp(R, p.quad, max) : R;
}

/* Düzenleyici: kırp (4 köşe + kenarlar), döndür, sırala, sil */
let ED = null;
async function openEdit(i) {
  const p = SC.pages[i]; if (!p) return;
  ED = { i, src: await fileToCanvas(p.blob, 1600), rot: p.rot, quad: (p.quad || FULLQ()).map(q => q.slice()), R: null, box: null };
  $('#edit').hidden = false; edLayout();
}
function edTitle() {
  $('#edTitle').textContent = `Sayfa ${ED.i + 1}/${SC.pages.length}`;
  $('#edPrev').disabled = ED.i === 0; $('#edNext').disabled = ED.i === SC.pages.length - 1;
}
function edLayout() {
  if (!ED) return;
  edTitle();
  const R = ED.R || (ED.R = rotCanvas(ED.src, ED.rot));
  const st = $('#edStage').getBoundingClientRect(), pad = 26;
  const k = Math.min((st.width - pad * 2) / R.width, (st.height - pad * 2) / R.height);
  const w = R.width * k, h = R.height * k, l = (st.width - w) / 2, t = (st.height - h) / 2;
  ED.box = { l, t, w, h };
  const cv = $('#edCanvas'), dpr = Math.min(2, devicePixelRatio || 1);
  cv.width = w * dpr | 0; cv.height = h * dpr | 0; Object.assign(cv.style, { left: l + 'px', top: t + 'px', width: w + 'px', height: h + 'px' });
  cv.getContext('2d').drawImage(R, 0, 0, cv.width, cv.height);
  const sv = $('#edSvg'); Object.assign(sv.style, { left: l + 'px', top: t + 'px', width: w + 'px', height: h + 'px' });
  sv.setAttribute('viewBox', `0 0 ${w} ${h}`);
  edDraw();
}
function edDraw() {
  const { w, h } = ED.box, P = ED.quad.map(([x, y]) => [x * w, y * h]);
  const poly = P.map(p => p.join(',')).join(' ');
  const mids = [0, 1, 2, 3].map(k => { const a = P[k], b = P[(k + 1) % 4]; return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]; });
  const hit = (x, y, k, r) => `<circle cx="${x}" cy="${y}" r="26" fill="transparent" data-h="${k}"/><circle cx="${x}" cy="${y}" r="${r}" fill="#fff" stroke="#4b5cff" stroke-width="3" pointer-events="none"/>`;
  $('#edSvg').innerHTML =
    `<path d="M0 0H${w}V${h}H0Z M${P.map(p => p.join(' ')).join(' L')}Z" fill="#000" fill-opacity=".5" fill-rule="evenodd" pointer-events="none"/>
     <polygon points="${poly}" fill="none" stroke="#7f8bff" stroke-width="2.5" pointer-events="none"/>
     ${mids.map((m, k) => hit(m[0], m[1], k + 4, 6)).join('')}${P.map((p, k) => hit(p[0], p[1], k, 11)).join('')}`;
}
(() => {
  const sv = $('#edSvg'), lp = $('#edLoupe');
  let drag = null;
  const clamp = v => v < 0 ? 0 : v > 1 ? 1 : v;
  sv.addEventListener('pointerdown', e => {
    const hEl = e.target.closest('[data-h]'); if (!hEl || !ED) return;
    e.preventDefault(); sv.setPointerCapture(e.pointerId);
    drag = { h: +hEl.dataset.h, x: e.clientX, y: e.clientY, q: ED.quad.map(q => q.slice()) };
  });
  sv.addEventListener('pointermove', e => {
    if (!drag) return;
    const { w, h } = ED.box, dx = (e.clientX - drag.x) / w, dy = (e.clientY - drag.y) / h, q = drag.q.map(p => p.slice());
    if (drag.h < 4) { q[drag.h] = [clamp(q[drag.h][0] + dx), clamp(q[drag.h][1] + dy)]; }
    else {
      const k = drag.h - 4, a = k, b = (k + 1) % 4;      // 0 üst, 1 sağ, 2 alt, 3 sol kenar
      for (const n of [a, b]) q[n] = k % 2 ? [clamp(q[n][0] + dx), q[n][1]] : [q[n][0], clamp(q[n][1] + dy)];
    }
    ED.quad = q; edDraw();
    // büyüteç: parmağın altını göster
    const sr = sv.getBoundingClientRect(), stg = $('#edStage').getBoundingClientRect(), cv = $('#edCanvas');
    const px = e.clientX - sr.left, py = e.clientY - sr.top, s = cv.width / w, Z = 2.5, L = 240, side = 120 / Z;   // 120 css px'lik büyüteç
    const x = lp.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, L, L);
    x.drawImage(cv, (px - side / 2) * s, (py - side / 2) * s, side * s, side * s, 0, 0, L, L);
    x.strokeStyle = '#4b5cff'; x.lineWidth = 3; x.beginPath(); x.moveTo(L / 2 - 14, L / 2); x.lineTo(L / 2 + 14, L / 2); x.moveTo(L / 2, L / 2 - 14); x.lineTo(L / 2, L / 2 + 14); x.stroke();
    let lx = e.clientX - stg.left - 60, ly = e.clientY - stg.top - 170;
    if (ly < 4) ly = e.clientY - stg.top + 50;
    lp.style.left = Math.max(4, Math.min(stg.width - 124, lx)) + 'px'; lp.style.top = ly + 'px'; lp.style.position = 'absolute'; lp.hidden = false;
  });
  const end = () => { drag = null; lp.hidden = true; };
  sv.addEventListener('pointerup', end); sv.addEventListener('pointercancel', end);
})();
addEventListener('resize', () => { if (ED && !$('#edit').hidden) edLayout(); });
$('#edRot').onclick = () => { ED.rot = (ED.rot + 1) % 4; const q = ED.quad; ED.quad = [q[3], q[0], q[1], q[2]].map(([x, y]) => [1 - y, x]); ED.R = null; edLayout(); };
$('#edReset').onclick = () => { ED.quad = FULLQ(); edDraw(); };
$('#edCancel').onclick = () => { ED = null; $('#edit').hidden = true; };
function edMove(dir) {
  const j = ED.i + dir; if (j < 0 || j >= SC.pages.length) return;
  [SC.pages[ED.i], SC.pages[j]] = [SC.pages[j], SC.pages[ED.i]]; ED.i = j; edTitle(); scRender();
}
$('#edPrev').onclick = () => edMove(-1);
$('#edNext').onclick = () => edMove(1);
$('#edDel').onclick = () => { SC.pages.splice(ED.i, 1); ED = null; $('#edit').hidden = true; scRender(); toast('Sayfa silindi'); };
$('#edSave').onclick = async () => {
  const p = SC.pages[ED.i], full = ED.quad.every((q, k) => Math.abs(q[0] - FULLQ()[k][0]) < .003 && Math.abs(q[1] - FULLQ()[k][1]) < .003);
  p.rot = ED.rot; p.quad = full ? null : ED.quad;
  const R = ED.R; ED = null; $('#edit').hidden = true;
  p.thumb = thumbOf(p.quad ? warp(R, p.quad, 500) : R); scRender();
};

/* Bitti: hepsini sırayla oku */
$('#scDone').onclick = async () => {
  const pages = SC.pages.slice(); if (!pages.length) return;
  closeScan();
  ocrToDoc(pages.length, i => pageCanvas(pages[i]));
};
$('#inPhotos').onchange = e => { const f = [...e.target.files]; e.target.value = ''; handleImages(f); };

/* ---------- Seslendirme ---------- */
const synth = window.speechSynthesis;
let voices = [];
function loadVoices() {
  voices = synth ? synth.getVoices() : [];
  const tr = voices.filter(v => /^tr/i.test(v.lang)), other = voices.filter(v => !/^tr/i.test(v.lang));
  const opt = v => `<option value="${esc(v.voiceURI)}">${esc(v.name)} (${v.lang})</option>`;
  $('#voiceSel').innerHTML = '<option value="">Otomatik (Türkçe)</option>' +
    (tr.length ? '<optgroup label="Türkçe">' + tr.map(opt).join('') + '</optgroup>' : '') +
    (other.length ? '<optgroup label="Diğer diller">' + other.map(opt).join('') + '</optgroup>' : '');
  $('#voiceSel').value = S.voice;
}
if (synth) { loadVoices(); synth.onvoiceschanged = loadVoices; }
function pickVoice() {
  return voices.find(v => v.voiceURI === S.voice) ||
    voices.find(v => /^tr/i.test(v.lang) && /enhanced|premium|gelişmiş/i.test(v.name)) ||
    voices.find(v => /^tr/i.test(v.lang)) || null;
}

function speakFrom(i) {
  if (!synth) return toast('Bu tarayıcı sesli okumayı desteklemiyor');
  const my = ++token; const busySynth = synth.speaking || synth.pending; synth.cancel();
  if (i >= sents.length) {
    setPlaying(false); idx = sents.length - 1; savePos();
    const nx = nextInFolder(cur);
    if (nx) { if ((nx.pos || 0) >= (nx.total || 1) - 1) nx.pos = 0; toast('Sıradaki: ' + nx.title); openDoc(nx.id, true); }
    else toast('Bitti 🎉');
    return;
  }
  if (S.engine === 'gemini' && S.gkey) return gemFrom(i, my);
  setIdx(i);
  const u = new SpeechSynthesisUtterance(sents[i].t);
  const v = pickVoice(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'tr-TR';
  u.rate = S.rate;
  u.onboundary = e => { if (my === token && e.name !== 'sentence') markWord(e.charIndex, e.charLength); };
  u.onend = () => { if (my === token && playing) speakFrom(idx + 1); };
  u.onerror = e => { if (my === token && playing && e.error !== 'interrupted' && e.error !== 'canceled') { setPlaying(false); toast('Ses hatası: ' + e.error); } };
  if (busySynth) setTimeout(() => { if (my === token) synth.speak(u); }, 60); // iOS: cancel ardından kısa bekleme
  else synth.speak(u);
}
/* iOS sesi ilk dokunuşta açar; sonradan (ör. tarama bitince) otomatik okuyabilmek için */
document.addEventListener('touchend', function unlock() {
  if (synth) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; synth.speak(u); }
  unlockAudio();
}, { once: true });

/* ---------- Gemini sesleri ---------- */
const GVOICES = [
  ['Kore', 'kadın', 'kararlı'], ['Zephyr', 'kadın', 'parlak'], ['Leda', 'kadın', 'genç'], ['Aoede', 'kadın', 'ferah'],
  ['Callirrhoe', 'kadın', 'rahat'], ['Autonoe', 'kadın', 'parlak'], ['Despina', 'kadın', 'yumuşak'], ['Erinome', 'kadın', 'net'],
  ['Laomedeia', 'kadın', 'neşeli'], ['Achernar', 'kadın', 'yumuşacık'], ['Gacrux', 'kadın', 'olgun'], ['Pulcherrima', 'kadın', 'atılgan'],
  ['Vindemiatrix', 'kadın', 'nazik'], ['Sulafat', 'kadın', 'sıcak'],
  ['Charon', 'erkek', 'bilgilendirici'], ['Puck', 'erkek', 'neşeli'], ['Fenrir', 'erkek', 'heyecanlı'], ['Orus', 'erkek', 'kararlı'],
  ['Enceladus', 'erkek', 'nefesli'], ['Iapetus', 'erkek', 'net'], ['Umbriel', 'erkek', 'rahat'], ['Algieba', 'erkek', 'yumuşak'],
  ['Algenib', 'erkek', 'boğuk'], ['Rasalgethi', 'erkek', 'bilgilendirici'], ['Alnilam', 'erkek', 'kararlı'], ['Schedar', 'erkek', 'dengeli'],
  ['Achird', 'erkek', 'samimi'], ['Zubenelgenubi', 'erkek', 'gündelik'], ['Sadachbia', 'erkek', 'canlı'], ['Sadaltager', 'erkek', 'bilgili'],
];
$('#gVoiceSel').innerHTML = ['kadın', 'erkek'].map(g => `<optgroup label="${g === 'kadın' ? 'Kadın' : 'Erkek'}">` +
  GVOICES.filter(v => v[1] === g).map(v => `<option value="${v[0]}">${v[0]} – ${v[2]}</option>`).join('') + '</optgroup>').join('');

const au = new Audio(); au.preload = 'auto';
let silentURL = null, unlocked = false;
function wavFromPCM(pcm, rate = 24000) {
  const h = new DataView(new ArrayBuffer(44)), w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + pcm.length, true); w(8, 'WAVEfmt '); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, rate, true); h.setUint32(28, rate * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); w(36, 'data'); h.setUint32(40, pcm.length, true);
  return new Blob([h.buffer, pcm], { type: 'audio/wav' });
}
function unlockAudio() {           // iOS: ses çaları dokunuş anında bir kez çalıştır ki sonradan kendiliğinden çalabilsin
  if (unlocked) return; unlocked = true;
  silentURL = silentURL || URL.createObjectURL(wavFromPCM(new Uint8Array(4800)));
  au.src = silentURL; au.play().catch(e => { if (e.name === 'NotAllowedError') unlocked = false; });
}
function setWait(w) { $('#pPlay').classList.toggle('wait', w); }

// Ücretsiz Gemini hakkı az (model başına günde ~10 istek), bu yüzden:
// ilk parça kısa (ses çabuk başlasın), sonrakiler uzun; üretilen sesler cihazda saklanır, geri sarınca tekrar istenmez.
const GMODELS = { 'gemini-3.8-flash-tts': 'Flash', 'gemini-3.8-flash-lite-tts': 'Lite' };
// Sınırı uygulama tahmin etmez: Google "günlük hak bitti" derse o model bugünlük atlanır (hesabın sınırı neyse o geçerli).
const qDay = () => new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);   // Google günü (Pasifik saati) yaklaşık
function quota() { let q = store.get('gq2', {}); if (q.day !== qDay()) q = { day: qDay() }; return q; }
function useQuota(m, out) { const q = quota(); if (out) q[m + '!'] = 1; else q[m] = (q[m] || 0) + 1; store.set('gq2', q); showQuota(); }
const left = m => quota()[m + '!'] ? 0 : 1;
function showQuota() { const el = $('#gQuota'), q = quota(); if (el) el.textContent = 'Bugün kullanılan istek: ' + Object.entries(GMODELS).map(([m, n]) => `${n} ${q[m] || 0}${q[m + '!'] ? ' (hak bitti)' : ''}`).join(' · '); }

function buildChunks() {}
function chunkFrom(a, max) {
  let b = a, len = sents[a].t.length;
  while (b + 1 < sents.length && len + sents[b + 1].t.length + 1 <= max) len += sents[++b].t.length + 1;
  return { a, b };
}
const chunkText = c => sents.slice(c.a, c.b + 1).reduce((t, s, i, arr) =>
  t + s.t + (i < arr.length - 1 ? (arr[i + 1].g !== s.g || arr[i + 1].p !== s.p ? '\n\n' : ' ') : ''), '');
const nextSize = c => chunkText(c).length < 1000 ? 1800 : 4500;

async function gemTTS(text, model = S.gmodel) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': S.gkey },
    body: JSON.stringify({ contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: S.gvoice } } } } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    const e = new Error(msg); e.status = r.status;
    e.daily = /per day|PerDay/i.test(JSON.stringify(j));
    const w = msg.match(/retry in ([\d.]+)s/); e.wait = w ? +w[1] : 0;
    if (e.daily) useQuota(model, true);
    throw e;
  }
  useQuota(model);
  const part = ((((j.candidates || [])[0] || {}).content || {}).parts || []).find(p => p.inlineData);
  if (!part) throw new Error('Ses gelmedi');
  const bin = Uint8Array.from(atob(part.inlineData.data), c => c.charCodeAt(0));
  const mt = part.inlineData.mimeType || '';
  return /wav/i.test(mt) ? new Blob([bin], { type: 'audio/wav' }) : wavFromPCM(bin, +((mt.match(/rate=(\d+)/) || [])[1] || 24000));
}

// Bu belgede, bu sesle hazırlanmış (ya da hazırlanmakta olan) parçalar
const inflight = new Map();   // anahtar → {c, p: Promise<blobURL>}
const urls = new Map();       // anahtar → blobURL
const blobs = new Map(), timings = new Map();
const akey = c => [cur.id, c.a, c.b, S.gvoice].join('|');
function findChunk(i) {
  for (const [k, v] of inflight) if (k.startsWith(cur.id + '|') && k.endsWith('|' + S.gvoice) && v.c.a <= i && i <= v.c.b) return v.c;
  for (const r of cur.ac || []) if (r.v === S.gvoice && r.a <= i && i <= r.b) return { a: r.a, b: r.b };
  return null;
}
async function fetchWithFallback(text) {
  const order = [S.gmodel, ...Object.keys(GMODELS).filter(m => m !== S.gmodel)];
  let last;
  for (const m of order) {
    if (!left(m)) continue;
    try { const b = await gemTTS(text, m); if (m !== S.gmodel) { S.gmodel = m; store.set('gmodel', m); syncSettings(); toast(`${GMODELS[m]} modeline geçildi`); } return b; }
    catch (e) {
      last = e;
      if (e.status === 429 && !e.daily && e.wait && e.wait < 65) { await new Promise(r => setTimeout(r, e.wait * 1000 + 500)); try { return await gemTTS(text, m); } catch (e2) { last = e2; } }
      if (e.status !== 429) throw e;
    }
  }
  const e = last || new Error('Bugünkü ücretsiz Gemini hakkı bitti'); e.status = 429; e.allGone = true; throw e;
}
function chunkAudio(c) {
  const key = akey(c);
  if (urls.has(key)) return Promise.resolve(urls.get(key));
  if (inflight.has(key)) return inflight.get(key).p;
  const doc = cur;
  const p = (async () => {
    let blob = await DB.aget(key).catch(() => null);
    if (!blob) {
      blob = await fetchWithFallback(chunkText(c));
      DB.aput(key, blob).catch(() => {});
      doc.ac = (doc.ac || []).filter(r => !(r.v === S.gvoice && r.a === c.a && r.b === c.b));
      doc.ac.push({ a: c.a, b: c.b, v: S.gvoice }); DB.put(doc);
    }
    blobs.set(key, blob); const u = URL.createObjectURL(blob); urls.set(key, u); return u;
  })();
  inflight.set(key, { c, p });
  p.finally(() => inflight.delete(key)).catch(() => {});
  return p;
}
async function gemFrom(i, my) {
  setIdx(i); markWordAt.last = '';
  const c = findChunk(i) || chunkFrom(i, 600);
  setWait(true);
  let url;
  try { url = await chunkAudio(c); }
  catch (e) {
    if (my !== token) return; setWait(false);
    if (e.status === 429) { toast('Bugünkü ücretsiz Gemini hakkı bitti, telefon sesiyle devam ediliyor', 4500); S.engine = 'device'; syncSettings(); speakFrom(i); }
    else if (e.status === 400 || e.status === 403) { setPlaying(false); toast('Gemini anahtarı geçersiz görünüyor. Ayarlardan kontrol et.', 4000); }
    else { setPlaying(false); toast('Gemini sesi alınamadı: ' + e.message, 4000); }
    return;
  }
  if (my !== token) return;
  // sonraki parçayı şimdiden hazırla (zaten varsa istek gitmez)
  if (c.b + 1 < sents.length && !findChunk(c.b + 1)) { const nc = chunkFrom(c.b + 1, nextSize(c)); chunkAudio(nc).then(() => setTimeout(() => chunkTiming(nc), 1500)).catch(() => {}); }
  const tm = await chunkTiming(c).catch(() => null); if (my !== token) return;
  au.src = url; au.playbackRate = S.rate; au.defaultPlaybackRate = S.rate;
  const offs = chunkOffs(c), total = chunkText(c).length, before = offs[i - c.a];
  const t2c = t => tm ? timeToChar(tm, t) : (t / au.duration) * total;
  const c2t = ch => tm ? charToTime(tm, ch) : au.duration * ch / total;
  const start = () => {
    if (my !== token) return;
    if (before > 0 && isFinite(au.duration)) au.currentTime = Math.max(0, c2t(before) - .05);
    au.play().then(() => setWait(false)).catch(() => { if (my === token) { setWait(false); setPlaying(false); toast('Çalmak için ▶ tuşuna bas'); } });
  };
  if (au.readyState >= 1) start(); else au.addEventListener('loadedmetadata', start, { once: true });
  au.onended = () => { if (my === token && playing) speakFrom(c.b + 1); };
  const follow = () => {
    if (my !== token || !au.duration) return;
    const pos = t2c(au.currentTime + .04);
    let j = c.a; while (j < c.b && offs[j + 1 - c.a] <= pos) j++;
    if (j !== idx) { setIdx(j); savePos(); }
    markWordAt(pos - offs[j - c.a]);
  };
  au.ontimeupdate = follow;
  const loop = () => { if (my !== token) return; if (!au.paused) follow(); requestAnimationFrame(loop); };   // akıcı kelime takibi
  requestAnimationFrame(loop);
}
function chunkOffs(c) {        // her cümlenin parça metnindeki başlangıcı (chunkText ile aynı birleştirme)
  const o = []; let n = 0;
  for (let k = c.a; k <= c.b; k++) { o.push(n); n += sents[k].t.length + (k < c.b ? (sents[k + 1].g !== sents[k].g || sents[k + 1].p !== sents[k].p ? 2 : 1) : 0); }
  return o;
}

/* Ses–metin hizalama: Gemini zaman bilgisi vermiyor. Sesteki duraklamaları bulup
   cümle sonu/virgül yerlerine oturtuyoruz; aradaki kelimeler hece sayısına göre dağıtılıyor. */
function parseWav(buf) {
  const dv = new DataView(buf); let p = 12, rate = 24000, data = null;
  while (p + 8 <= dv.byteLength) {
    const id = String.fromCharCode(dv.getUint8(p), dv.getUint8(p + 1), dv.getUint8(p + 2), dv.getUint8(p + 3)), sz = dv.getUint32(p + 4, true);
    if (id === 'fmt ') rate = dv.getUint32(p + 12, true);
    if (id === 'data') { data = new Int16Array(buf, p + 8, Math.min(sz, dv.byteLength - p - 8) >> 1); break; }
    p += 8 + sz + (sz & 1);
  }
  return { rate, data };
}
async function chunkTiming(c) {
  const key = akey(c); if (timings.has(key)) return timings.get(key);
  const blob = blobs.get(key); if (!blob) return null;
  const buf = await blob.arrayBuffer(); if ((buf.byteLength - 44) % 2) return null;
  const { rate, data } = parseWav(buf); if (!data || !data.length) return null;
  const tm = alignAudio(data, rate, chunkText(c)); timings.set(key, tm); return tm;
}
/* Tüm parçayı birlikte hizala (dinamik programlama): duraklamalar ile noktalama yerleri arasında
   konuşma hızına en uygun eşleşme aranır; tek bir yanlış eşleşme sonrakileri kaydırmaz. */
function alignAudio(data, rate, text) {
  // 10 ms çerçevelerde ses yüksekliği
  const F = Math.round(rate * .01), n = data.length / F | 0, rms = new Float32Array(n);
  for (let f = 0; f < n; f++) { let s = 0; for (let k = f * F, e = k + F; k < e; k++) s += data[k] * data[k]; rms[f] = Math.sqrt(s / F); }
  const srt = Float32Array.from(rms).sort(), lo = srt[n * .1 | 0], hi = srt[n * .9 | 0], thr = lo + (hi - lo) * .1;
  let st = 0; while (st < n && rms[st] < thr) st++;
  let en = n - 1; while (en > st && rms[en] < thr) en--;
  const T0 = st / 100, T1 = (en + 1) / 100;
  const P = [{ s: T0, e: T0, d: 0 }];
  for (let f = st; f <= en; f++) if (rms[f] < thr) { let g = f; while (g <= en && rms[g] < thr) g++; if (g - f >= 8) P.push({ s: f / 100, e: g / 100, d: (g - f) / 100 }); f = g; }
  P.push({ s: T1, e: T1, d: 0 });
  // metindeki duraklama yerleri
  const cum = new Float32Array(text.length + 1);
  for (let k = 0; k < text.length; k++) { const ch = text[k]; cum[k + 1] = cum[k] + (/[aeıioöuüâîûAEIİOÖUÜ]/.test(ch) ? 1 : /\d/.test(ch) ? 1.6 : /\p{L}/u.test(ch) ? .15 : 0); }
  const B = [{ pos: 0, next: 0, ty: 0 }];
  const re = /([.!?…:;]+["'”»)]*|[,—–-])(\s+)/g; let m;
  while ((m = re.exec(text))) { const pos = m.index + m[1].length; B.push({ pos, next: pos + m[2].length, ty: /\n/.test(m[2]) ? 3 : /[,—–-]/.test(m[1]) ? 1 : 2 }); }
  B.push({ pos: text.length, next: text.length, ty: 0 });
  const J = B.length - 1, K = P.length - 1;
  const SKIPB = [0, .4, 2, 3.5], MATCH = [0, 1.5, 3, 4];
  const DJ = 12, DK = 12;
  let r = Math.max(.01, (T1 - T0 - P.reduce((a, p) => a + (p.d > .25 ? p.d : 0), 0)) / Math.max(1, cum[text.length]));
  let path;
  for (let it = 0; it < 3; it++) {
    const cost = new Float64Array((J + 1) * (K + 1)).fill(Infinity), from = new Int32Array((J + 1) * (K + 1)).fill(-1);
    cost[0] = 0;
    for (let j = 1; j <= J; j++) for (let k = 1; k <= K; k++) {
      if ((j === J) !== (k === K)) continue;
      const p = P[k], b = B[j];
      const mc = j === J ? 0 : -MATCH[b.ty] * Math.min(1, p.d / (b.ty === 1 ? .25 : .5));
      let best = Infinity, bi = -1;
      for (let j0 = Math.max(0, j - DJ); j0 < j; j0++) {
        let skB = 0; for (let x = j0 + 1; x < j; x++) skB += SKIPB[B[x].ty];
        const W = cum[b.pos] - cum[B[j0].next];
        for (let k0 = Math.max(0, k - DK); k0 < k; k0++) {
          const c0 = cost[j0 * (K + 1) + k0]; if (c0 === Infinity) continue;
          const D = p.s - P[k0].e; if (D <= 0) continue;
          let skP = 0; for (let x = k0 + 1; x < k; x++) skP += .3 + P[x].d * 4;
          const E = r * W, lr = Math.log((D + .15) / (E + .15));
          const c = c0 + 6 * lr * lr + skB + skP + mc;
          if (c < best) { best = c; bi = j0 * (K + 1) + k0; }
        }
      }
      cost[j * (K + 1) + k] = best; from[j * (K + 1) + k] = bi;
    }
    path = []; for (let x = J * (K + 1) + K; x >= 0; x = from[x]) { path.push([x / (K + 1) | 0, x % (K + 1)]); if (x === 0) break; }
    path.reverse();
    // hızı eşleşmelerden yeniden kestir
    let sd = 0, sw = 0; for (let i = 1; i < path.length; i++) { const [j0, k0] = path[i - 1], [j, k] = path[i]; sd += P[k].s - P[k0].e; sw += cum[B[j].pos] - cum[B[j0].next]; }
    if (sw > 0) r = sd / sw;
  }
  const knots = [];
  for (let i = 0; i < path.length; i++) {
    const [j, k] = path[i];
    if (i > 0) {                      // aradaki eşleşmeyen duraklamaları kelime arasına yerleştir
      const [j0, k0] = path[i - 1], a = B[j0].next, z = B[j].pos, t0 = P[k0].e, t1 = P[k].s;
      let sp = t1 - t0; for (let x = k0 + 1; x < k; x++) sp -= P[x].d;
      let acc = 0, lastCh = a;
      for (let x = k0 + 1; x < k; x++) {
        acc += P[x].s - (x === k0 + 1 ? t0 : P[x - 1].e);
        const target = cum[a] + (sp > 0 ? acc / sp : 0) * (cum[z] - cum[a]);
        let ch = a; while (ch < z && cum[ch] < target) ch++;
        let l = ch, rr = ch; while (l > lastCh && !/\s/.test(text[l])) l--; while (rr < z && !/\s/.test(text[rr])) rr++;
        const sCh = (ch - l <= rr - ch && /\s/.test(text[l])) ? l : rr;
        if (sCh > lastCh && sCh < z) { knots.push({ ch: sCh, t: P[x].s }, { ch: sCh + 1, t: P[x].e }); lastCh = sCh + 1; }
      }
    }
    if (j === 0) knots.push({ ch: 0, t: P[k].e });
    else if (j === J) knots.push({ ch: text.length, t: P[k].s });
    else knots.push({ ch: B[j].pos, t: P[k].s }, { ch: B[j].next, t: P[k].e });
  }
  return { knots, cum };
}
function timeToChar({ knots, cum }, t) {
  if (t <= knots[0].t) return 0;
  let i = 0; while (i < knots.length - 2 && knots[i + 1].t <= t) i++;
  const A = knots[i], B = knots[i + 1], f = Math.min(1, (t - A.t) / Math.max(1e-3, B.t - A.t));
  if (B.ch === A.ch) return A.ch;
  const target = cum[A.ch] + f * (cum[B.ch] - cum[A.ch]);
  let lo = A.ch, hi = B.ch; while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid + 1] < target) lo = mid + 1; else hi = mid; }
  return lo;
}
function charToTime({ knots, cum }, ch) {
  let i = 0; while (i < knots.length - 2 && knots[i + 1].ch <= ch) i++;
  const A = knots[i], B = knots[i + 1], span = cum[B.ch] - cum[A.ch];
  return A.t + (span > 0 ? (cum[ch] - cum[A.ch]) / span : 0) * (B.t - A.t);
}
function markWordAt(ch) {
  const t = sents[idx].t; ch = Math.floor(ch); if (!(ch >= 0 && ch < t.length)) return;
  let a = ch; while (a > 0 && /\S/.test(t[a - 1])) a--;
  let b = ch; while (b < t.length && /\S/.test(t[b])) b++;
  if (markWordAt.last === idx + ':' + a) return; markWordAt.last = idx + ':' + a;
  markWord(a, b - a);
}

/* Kilit ekranı / kulaklık düğmeleri */
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  ms.setActionHandler('play', () => !playing && toggle());
  ms.setActionHandler('pause', () => playing && toggle());
  ms.setActionHandler('nexttrack', () => jump(idx + 1));
  ms.setActionHandler('previoustrack', () => jump(idx - 1));
}
function setPlaying(p) {
  playing = p; const ic = p ? '❚❚' : '▶';
  $('#pPlay').textContent = ic; $('#miniPlay').textContent = ic;
  if (!p) { token++; synth && synth.cancel(); au.pause(); setWait(false); savePos(); }
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = p ? 'playing' : 'paused';
}
function toggle() { if (!cur) return; if (playing) setPlaying(false); else { unlockAudio(); setPlaying(true); speakFrom(idx); } }
function jump(i) { i = Math.max(0, Math.min(sents.length - 1, i)); if (playing) speakFrom(i); else setIdx(i); savePos(); }

/* ---------- Kitap sayfası görünümü: sayfalar alt alta, okunan cümle ortada ---------- */
const PV = { on: store.get('pview', true), page: -1, zoom: store.get('pzoom', 1), built: null, urls: [], userT: 0, io: null };
const hasPV = () => !!(cur && cur.lay && cur.lay.length);
const ZMIN = .35, ZMAX = 3;
function pvMode() {
  const ok = hasPV(), on = ok && PV.on;
  $('#pView').hidden = !ok; $('#pImgBox').hidden = !on; $('#pText').hidden = on;
  $('#pView').innerHTML = on ? '<span>T</span>' : '<span>📖</span>'; $('#pView').title = on ? 'Metin görünümü' : 'Kitap sayfası görünümü';
  if (on) { pvBuild(); pvSentence(true); }
}
$('#pView').onclick = () => { PV.on = !PV.on; store.set('pview', PV.on); pvMode(); if (!PV.on) setIdx(idx, true); };
function pvBuild() {                   // tüm sayfaları alt alta diz; resimler göründükçe yüklenir
  if (PV.built === cur) return;
  pvClear(); PV.built = cur;
  $('#piPages').innerHTML = cur.lay.map((L, p) => `<div class="pi-wrap" data-p="${p}" style="aspect-ratio:${L.w} / ${L.h}"><img alt=""><span class="pi-no">${p + 1}</span></div>`).join('');
  const doc = cur;
  PV.io = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return; const w = e.target, p = +w.dataset.p; PV.io.unobserve(w);
    DB.iget(doc.id + '|' + p).catch(() => null).then(blob => {
      if (PV.built !== doc || !blob) return;
      const u = URL.createObjectURL(blob); PV.urls.push(u); w.querySelector('img').src = u;
    });
  }), { root: $('#pImg'), rootMargin: '150% 0px' });
  $$('#piPages .pi-wrap').forEach(w => PV.io.observe(w));
  pvZoom(PV.zoom);
}
function pvClear() {
  if (PV.io) PV.io.disconnect(); PV.io = null;
  PV.urls.forEach(u => URL.revokeObjectURL(u)); PV.urls = []; PV.built = null; PV.page = -1;
  const keep = [$('#piSent'), $('#piWord')]; $('#piPages').innerHTML = ''; $('#piStash').append(...keep);
}
const pvWrap = p => $(`#piPages .pi-wrap[data-p="${p}"]`);
function pvShow(p) {                   // vurgu katmanlarını okunan sayfaya taşı
  if (PV.page === p) return; const w = pvWrap(p); if (!w) return;
  PV.page = p; w.append($('#piSent'), $('#piWord'));
}
function pvZoom(z, keep) {             // keep: {x,y} ekranda sabit kalacak nokta (iki parmakla büyütme)
  z = Math.max(ZMIN, Math.min(ZMAX, z));
  const box = $('#pImg'), pages = $('#piPages'), b = box.getBoundingClientRect();
  const k = keep || { x: b.width / 2, y: b.height / 2 };
  const ow = pages.offsetWidth || 1, oh = pages.offsetHeight || 1;
  const rx = (box.scrollLeft + k.x - pages.offsetLeft) / ow, ry = (box.scrollTop + k.y - pages.offsetTop) / oh;
  PV.zoom = z; pages.style.width = z * 100 + '%';
  box.scrollLeft = pages.offsetLeft + rx * pages.offsetWidth - k.x;
  box.scrollTop = pages.offsetTop + ry * pages.offsetHeight - k.y;
  $('#piZoomIn').disabled = z >= ZMAX; $('#piZoomOut').disabled = z <= ZMIN;
}
const zoomStep = f => { pvZoom(PV.zoom * f); store.set('pzoom', PV.zoom); PV.userT = 0; pvSentence(true); };
$('#piZoomIn').onclick = () => zoomStep(1.25);
$('#piZoomOut').onclick = () => zoomStep(1 / 1.25);
(() => {                               // iki parmakla büyüt/küçült; elle kaydırınca takip kısa süre durur
  const box = $('#pImg'); let pinch = null;
  const dist = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
  box.addEventListener('touchstart', e => {
    PV.userT = Date.now();
    if (e.touches.length === 2) { const b = box.getBoundingClientRect(); pinch = { d: dist(e.touches), z: PV.zoom, x: (e.touches[0].clientX + e.touches[1].clientX) / 2 - b.left, y: (e.touches[0].clientY + e.touches[1].clientY) / 2 - b.top }; }
  }, { passive: true });
  box.addEventListener('touchmove', e => {
    PV.userT = Date.now();
    if (pinch && e.touches.length === 2) { e.preventDefault(); pvZoom(pinch.z * dist(e.touches) / pinch.d, pinch); }
  }, { passive: false });
  box.addEventListener('touchend', e => { PV.userT = Date.now(); if (pinch && e.touches.length < 2) { pinch = null; store.set('pzoom', PV.zoom); } });
  box.addEventListener('wheel', e => {
    PV.userT = Date.now();
    if (e.ctrlKey) { e.preventDefault(); const b = box.getBoundingClientRect(); pvZoom(PV.zoom * Math.exp(-e.deltaY / 300), { x: e.clientX - b.left, y: e.clientY - b.top }); store.set('pzoom', PV.zoom); }
  }, { passive: false });
})();
function pvRects(p, a, b) {            // [a,b) aralığındaki kelimelerin kutuları, aynı satırdakiler birleşik
  const out = [];
  for (const w of cur.lay[p].words) {
    if (!(w[1] > a && w[0] < b)) continue;
    const r = out[out.length - 1], h = w[5] - w[3];
    if (r && w[2] >= r.x0 && Math.min(w[5], r.y1) - Math.max(w[3], r.y0) > h * .4) { r.x1 = Math.max(r.x1, w[4]); r.y0 = Math.min(r.y0, w[3]); r.y1 = Math.max(r.y1, w[5]); }
    else out.push({ x0: w[2], y0: w[3], x1: w[4], y1: w[5] });
  }
  return out;
}
function pvHTML(rs, L, cls) {
  return rs.map(r => { const pd = (r.y1 - r.y0) * .15, pb = cls === 'pw' ? (r.y1 - r.y0) * .4 : pd;   // alt çizgi harflerin altında kalsın
    return `<i class="${cls}" style="left:${(r.x0 - pd) / L.w * 100}%;top:${(r.y0 - pd) / L.h * 100}%;width:${(r.x1 - r.x0 + 2 * pd) / L.w * 100}%;height:${(r.y1 - r.y0 + pd + pb) / L.h * 100}%"></i>`; }).join('');
}
function pvSentence(center) {
  if (!hasPV() || !PV.on || !sents[idx]) return;
  pvBuild();
  const s = sents[idx], L = cur.lay[s.p]; pvShow(s.p);
  $('#piSent').innerHTML = s.o == null ? '' : pvHTML(pvRects(s.p, s.o, s.o + s.t.length), L, 'ps');
  $('#piWord').innerHTML = '';
  pvFollow(center);
}
function pvWord(ci, len) {
  if (!hasPV() || !PV.on || !sents[idx]) return;
  const s = sents[idx]; if (s.o == null) return;
  $('#piWord').innerHTML = pvHTML(pvRects(s.p, s.o + ci, s.o + ci + len), cur.lay[s.p], 'pw');
  pvFollow(false, $('#piWord').firstElementChild);
}
function pvFollow(force, wordEl) {     // okunan cümleyi ekranın ortasında tut
  if (!force && Date.now() - PV.userT < 3500) return;     // kullanıcı az önce elle kaydırdı
  const box = $('#pImg'), b = box.getBoundingClientRect(); if (!b.height) return;
  const R = [...$('#piSent').children].map(x => x.getBoundingClientRect());
  let top, bot, left, right;
  if (R.length) { top = Math.min(...R.map(r => r.top)); bot = Math.max(...R.map(r => r.bottom)); left = Math.min(...R.map(r => r.left)); right = Math.max(...R.map(r => r.right)); }
  else { const w = pvWrap(sents[idx].p); if (!w) return; const r = w.getBoundingClientRect(); top = r.top; bot = Math.min(r.bottom, r.top + b.height / 2); left = r.left; right = r.right; }
  const wr = wordEl && wordEl.getBoundingClientRect();
  if (wr && bot - top > b.height * .6) { top = wr.top; bot = wr.bottom; }          // ekrana sığmayan uzun cümlede kelimeyi izle
  const to = {}, dy = (top + bot) / 2 - b.top - b.height / 2;
  if (Math.abs(dy) > (wordEl ? b.height * .12 : 6)) to.top = box.scrollTop + dy;  // kelime için küçük kaymalarda sallanmasın
  if (box.scrollWidth > box.clientWidth + 2) {
    const [l, r] = (wr && right - left > b.width * .9) ? [wr.left, wr.right] : [left, right];
    const dx = (l + r) / 2 - b.left - b.width / 2;
    if (Math.abs(dx) > (wordEl ? b.width * .25 : 6)) to.left = box.scrollLeft + dx;
  }
  if ('top' in to || 'left' in to) box.scrollTo({ ...to, behavior: force ? 'auto' : 'smooth' });
}
$('#piPages').onclick = e => {         // fotoğrafta bir kelimeye dokun → oradan oku
  const w = e.target.closest('.pi-wrap'); if (!w || !hasPV()) return;
  const p = +w.dataset.p, L = cur.lay[p], r = w.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width * L.w, y = (e.clientY - r.top) / r.height * L.h;
  let best = null, bd = 1e9;
  for (const wd of L.words) { const dx = Math.max(wd[2] - x, 0, x - wd[4]), dy = Math.max(wd[3] - y, 0, y - wd[5]), d = dx * dx + dy * dy * 4; if (d < bd) { bd = d; best = wd; } }
  if (!best) return;
  const i = sents.findIndex(s => s.p === p && s.o != null && best[0] >= s.o && best[0] <= s.o + s.t.length);
  if (i >= 0) { PV.userT = 0; jump(i); }
};

/* ---------- Oynatıcı ---------- */
async function openDoc(id, autoplay) {
  const d = docs.find(x => x.id === id); if (!d) return;
  if (cur && cur.id !== id) setPlaying(false);
  if (!cur || cur.id !== id) {
    cur = d; sents = buildSentences(d); d.total = sents.length; buildChunks();
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: d.title, artist: 'Dinlet', artwork: [{ src: d.thumb || 'icon-512.png', sizes: '512x512' }] });
    idx = Math.min(d.pos || 0, sents.length - 1);
    renderText(); pvClear();
  }
  pvMode();
  d.opened = Date.now(); DB.put(d);
  $('#pTitle').textContent = d.title; $('#pSeek').max = Math.max(0, sents.length - 1);
  $('#player').hidden = false; document.body.style.overflow = 'hidden';
  setIdx(idx, true); render();
  if (autoplay && !playing) toggle();
}
function renderText() {
  let h = '', lastP = -1, lastG = -1;
  sents.forEach((s, i) => {
    if (s.p !== lastP) { if (lastP >= 0) h += '</p>'; if (cur.pages.length > 1) h += `<div class="pg">SAYFA ${s.p + 1}</div>`; h += '<p>'; lastP = s.p; lastG = s.g; }
    else if (s.g !== lastG) { h += '</p><p>'; lastG = s.g; }
    h += `<span class="s" data-i="${i}">${esc(s.t)}</span> `;
  });
  $('#pText').innerHTML = h + '</p>';
}
let curEl = null;
const TV = { userT: 0 };      // metin görünümünde elle kaydırma zamanı
['touchstart', 'touchmove', 'wheel'].forEach(ev => $('#pText').addEventListener(ev, () => TV.userT = Date.now(), { passive: true }));
function setIdx(i, center) {
  statSentence(i);
  idx = i;
  if (curEl) { curEl.classList.remove('cur'); curEl.textContent = curEl.textContent; }
  curEl = $(`#pText .s[data-i="${i}"]`);
  if (curEl) {
    curEl.classList.add('cur');
    const box = $('#pText'), r = curEl.getBoundingClientRect(), b = box.getBoundingClientRect();
    const to = box.scrollTop + (r.top + r.bottom) / 2 - b.top - b.height / 2;
    if (center || (Date.now() - TV.userT > 3500 && Math.abs(to - box.scrollTop) > 6)) box.scrollTo({ top: to, behavior: center ? 'auto' : 'smooth' });
  }
  pvSentence(center);
  updateTime();
}
function markWord(ci, len) {
  if (!curEl) return; const t = sents[idx].t;
  if (!len) { const m = t.slice(ci).match(/^[\p{L}\p{N}'’-]+/u); len = m ? m[0].length : 1; }
  curEl.innerHTML = esc(t.slice(0, ci)) + '<mark>' + esc(t.slice(ci, ci + len)) + '</mark>' + esc(t.slice(ci + len));
  pvWord(ci, len);
}
function updateTime() {
  if (!cur || !sents.length) return;
  const all = sents[sents.length - 1].c + sents[sents.length - 1].t.length, now = sents[idx].c, k = CPS * S.rate;
  const t = `${fmt(now / k)} / ${fmt(all / k)}`;
  $('#pTime').textContent = t; $('#miniTime').textContent = t;
  $('#pPage').textContent = cur.pages.length > 1 ? `Sayfa ${sents[idx].p + 1}/${cur.pages.length}` : `%${Math.round(100 * idx / Math.max(1, sents.length - 1))}`;
  $('#pSeek').value = idx;
}
let saveT;
function savePos() { if (!cur) return; cur.pos = idx; clearTimeout(saveT); saveT = setTimeout(() => { DB.put(cur); render(); }, 400); }
function updateMini() {
  $('#mini').hidden = !cur || !$('#player').hidden;
  if (cur) { $('#miniTitle').textContent = cur.title; $('#miniCover').style.backgroundImage = cur.thumb ? `url(${cur.thumb})` : ''; }
}

$('#pText').onclick = e => { const s = e.target.closest('.s'); if (s) { TV.userT = 0; jump(+s.dataset.i); } };
$('#pPlay').onclick = toggle; $('#miniPlay').onclick = toggle;
$('#pBack').onclick = () => jump(idx - 1); $('#pFwd').onclick = () => jump(idx + 1);
$('#pSeek').oninput = e => { if (playing) { token++; synth.cancel(); au.pause(); } setIdx(+e.target.value); };
$('#pSeek').onchange = e => jump(+e.target.value);
$('#pClose').onclick = () => { $('#player').hidden = true; document.body.style.overflow = ''; updateMini(); };
$('#miniOpen').onclick = () => cur && openDoc(cur.id);
$('#miniClose').onclick = () => { setPlaying(false); cur = null; updateMini(); };
$('#pMore').onclick = () => cur && docMenu(cur.id);
$('#pVoice').onclick = () => openSheet('#sSettings');
$('#btnSettings').onclick = () => openSheet('#sSettings');

const RATES = [0.5, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3];
function applyRate(r, restart = true) {
  S.rate = r; store.set('rate', r);
  $('#pSpeed').textContent = (+r.toFixed(2)) + '×'; $('#rateLbl').textContent = (+r.toFixed(2)) + '×'; $('#rateIn').value = r;
  updateTime();
  if (S.engine === 'gemini' && S.gkey) { au.playbackRate = r; au.defaultPlaybackRate = r; }
  else if (restart && playing) speakFrom(idx);
}
$('#pSpeed').onclick = () => { const n = RATES.find(x => x > S.rate + 0.01); applyRate(n || RATES[0]); };
$('#rateIn').oninput = e => applyRate(+e.target.value, false);
$('#rateIn').onchange = e => applyRate(+e.target.value);
$('#voiceSel').onchange = e => { S.voice = e.target.value; store.set('voice', S.voice); if (playing) speakFrom(idx); };
function syncSettings() {
  $$('#engSeg button').forEach(b => b.classList.toggle('on', b.dataset.e === S.engine));
  $('#devBox').hidden = $('#devHint').hidden = S.engine !== 'device'; $('#gemBox').hidden = S.engine !== 'gemini';
  $('#gVoiceSel').value = S.gvoice; $('#gModelSel').value = S.gmodel; $('#gKey').value = S.gkey;
  showQuota();
}
$('#engSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; S.engine = b.dataset.e; store.set('engine', S.engine); syncSettings(); if (playing) speakFrom(idx); };
$('#gVoiceSel').onchange = e => { S.gvoice = e.target.value; store.set('gvoice', S.gvoice); if (playing) speakFrom(idx); };
$('#gModelSel').onchange = e => { S.gmodel = e.target.value; store.set('gmodel', S.gmodel); if (playing) speakFrom(idx); };
$('#gKey').onchange = e => { S.gkey = e.target.value.trim(); store.set('gkey', S.gkey); };
$('#voiceTest').onclick = async () => {
  if (S.engine === 'gemini') {
    if (!S.gkey) return toast('Önce Gemini anahtarını yapıştır');
    if (playing) setPlaying(false); unlockAudio(); token++;
    const b = $('#voiceTest'); b.textContent = 'Hazırlanıyor…';
    try {
      const k = 'ornek|' + S.gvoice;   // her sesin örneği bir kez üretilip saklanır
      let blob = await DB.aget(k).catch(() => null);
      if (!blob) { blob = await fetchWithFallback(`Merhaba! Ben ${S.gvoice}. Kitaplarını bu sesle okuyacağım.`); DB.aput(k, blob).catch(() => {}); }
      au.src = URL.createObjectURL(blob); au.playbackRate = S.rate; await au.play();
    }
    catch (e) { toast(e.status === 400 || e.status === 403 ? 'Anahtar geçersiz görünüyor' : e.status === 429 ? 'Bugünkü ücretsiz Gemini hakkı bitti' : 'Ses alınamadı: ' + e.message, 4000); }
    b.textContent = 'Sesi dene'; return;
  }
  if (playing) setPlaying(false); synth.cancel(); const u = new SpeechSynthesisUtterance('Merhaba! Bu ses ile okuyacağım.'); const v = pickVoice(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'tr-TR'; u.rate = S.rate; synth.speak(u); };
function applyFont(f) { S.font = f; store.set('font', f); document.documentElement.style.setProperty('--font', f + 'px'); $('#fontIn').value = f; }
$('#fontIn').oninput = e => applyFont(+e.target.value);

/* Belge menüsü */
let menuId = null;
function docMenu(id) {
  menuId = id; const d = docs.find(x => x.id === id); $('#docTitle').textContent = d.title;
  $('#docReocr').hidden = !d.lay;
  $('#docFolder').textContent = d.folder ? '📁 Klasör: ' + d.folder + ' (değiştir)' : '📁 Klasöre koy';
  let info = '';
  if (d.lay) { const g = d.lay.filter(L => L.src === 'gem').length, e = d.lay.filter(L => L.src === 'edit').length, o = d.lay.filter(L => !L.src).length;
    info = 'Yazı tanıma: ' + [g && `${g} sayfa Gemini`, d.lay.length - g - e - o && `${d.lay.length - g - e - o} sayfa telefon`, e && `${e} sayfa elle düzeltildi`, o && `${o} sayfa eski yöntem`].filter(Boolean).join(', '); }
  $('#docInfo').textContent = info; $('#docInfo').hidden = !info;
  openSheet('#sDoc');
}
/* Metin değişince (düzeltme / yeniden okuma): cümleleri yeniden kur, eski sesleri at */
async function setDocText(d, pages, lay) {
  const isCur = cur === d, keepP = isCur && sents[idx] ? sents[idx].p : 0;
  if (isCur) setPlaying(false);
  d.pages = pages; if (lay) d.lay = lay;
  for (const m of [urls, inflight, blobs, timings]) for (const k of [...m.keys()]) if (k.startsWith(d.id + '|')) { if (m === urls) URL.revokeObjectURL(m.get(k)); m.delete(k); }
  d.ac = []; DB.adelDoc(d.id).catch(() => {});
  const ss = buildSentences(d); d.total = ss.length;
  if (isCur) {
    sents = ss; idx = Math.max(0, ss.findIndex(x => x.p >= keepP)); d.pos = idx;
    renderText(); pvClear(); pvMode(); $('#pSeek').max = Math.max(0, ss.length - 1); setIdx(idx, true);
  } else d.pos = Math.min(d.pos || 0, Math.max(0, ss.length - 1));
  await DB.put(d); render();
}
$('#docReocr').onclick = async () => {
  const d = menuDoc(); closeSheets(); if (!d || !d.lay) return;
  if (!S.gkey && !confirm('Gemini anahtarı yok; sayfalar telefonun yazı tanımasıyla (iyileştirilmiş) yeniden okunacak. Devam edilsin mi?')) return;
  try {
    busy('Yazı tanıma hazırlanıyor…', 0);
    const w = await getOCR(), n = d.pages.length, pages = [], lay = []; let err = null, miss = 0;
    for (let p = 0; p < n; p++) {
      const blob = await DB.iget(d.id + '|' + p).catch(() => null);
      if (!blob) { pages.push(d.pages[p]); lay.push(d.lay[p]); miss++; continue; }
      const r = await ocrPage(w, await fileToCanvas(blob, 3000), !!S.gkey, p, n); if (r.err) err = r.err;
      pages.push(r.text); lay.push(r.lay);
    }
    await setDocText(d, pages, lay); busy();
    toast(err ? 'Bazı sayfalar Gemini ile okunamadı: ' + err.message : miss ? `Yeniden okundu (${miss} sayfanın fotoğrafı yoktu)` : 'Yeniden okundu ✓', 4500);
  } catch (e) { busy(); toast('Yeniden okunamadı: ' + e.message); }
};
/* Elle düzeltme: sayfa sayfa metin; kitap sayfasındaki kutular yeni metne yeniden eşlenir */
const FX = { d: null, p: 0, pages: [] };
function fixShow() {
  $('#fixPg').textContent = FX.pages.length > 1 ? `Sayfa ${FX.p + 1}/${FX.pages.length}` : '';
  $('#fixPrev').disabled = FX.p === 0; $('#fixNext').disabled = FX.p >= FX.pages.length - 1;
  $('#fixNav').hidden = FX.pages.length < 2; $('#fixText').value = FX.pages[FX.p];
}
$('#docFix').onclick = () => {
  const d = menuDoc(); if (!d) return;
  FX.d = d; FX.pages = d.pages.slice(); FX.p = cur === d && sents[idx] ? sents[idx].p : 0;
  openSheet('#sFix'); fixShow();
  if (cur === d && sents[idx] && sents[idx].o != null) { const ta = $('#fixText'), s0 = sents[idx]; ta.focus(); ta.setSelectionRange(s0.o, s0.o + s0.t.length); }
};
const fixKeep = () => { FX.pages[FX.p] = $('#fixText').value; };
$('#fixPrev').onclick = () => { fixKeep(); FX.p--; fixShow(); };
$('#fixNext').onclick = () => { fixKeep(); FX.p++; fixShow(); };
$('#fixSave').onclick = async () => {
  fixKeep(); const d = FX.d; closeSheets();
  const pages = FX.pages.map(t => t.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n+ */g, '\n').trim());
  if (pages.every((t, i) => t === d.pages[i])) return;
  const lay = d.lay ? d.lay.map((L, i) => pages[i] === d.pages[i] ? L : { ...L, words: alignGem(pages[i], { text: d.pages[i], words: L.words }).words, src: 'edit' }) : null;
  await setDocText(d, pages, lay); toast('Metin düzeltildi ✓');
};
const menuDoc = () => docs.find(x => x.id === menuId);
$('#docRename').onclick = async () => { const d = menuDoc(); const n = prompt('Yeni ad', d.title); closeSheets(); if (n && n.trim()) { d.title = n.trim(); await DB.put(d); if (cur === d) $('#pTitle').textContent = d.title; render(); } };
$('#docRestart').onclick = async () => { const d = menuDoc(); closeSheets(); d.pos = 0; await DB.put(d); if (cur === d) jump(0); render(); };
$('#docCopy').onclick = async () => { const d = menuDoc(); closeSheets(); try { await navigator.clipboard.writeText(d.pages.join('\n\n')); toast('Kopyalandı'); } catch { toast('Kopyalanamadı'); } };
$('#docDelete').onclick = async () => {
  const d = menuDoc(); if (!confirm(`"${d.title}" silinsin mi?`)) return; closeSheets();
  if (cur === d) { setPlaying(false); cur = null; $('#player').hidden = true; document.body.style.overflow = ''; }
  await DB.del(d.id); DB.adelDoc(d.id).catch(() => {}); DB.idelDoc(d.id).catch(() => {}); docs = docs.filter(x => x !== d); render();
};

/* ---------- Klasörler: kitap d.folder = klasör adı; boş klasörler de saklanır ---------- */
const byOrder = (a, b) => a.created - b.created;
function folderNames() {
  const set = new Set(store.get('folders', [])); docs.forEach(d => d.folder && set.add(d.folder));
  return [...set].sort((a, b) => a.localeCompare(b, 'tr'));
}
const inFolder = n => docs.filter(d => d.folder === n).sort(byOrder);
function nextInFolder(d) {
  if (!d || !d.folder) return null;
  const ds = inFolder(d.folder), i = ds.indexOf(d); return ds[i + 1] || null;
}
function saveFolders(add, drop) {
  const f = store.get('folders', []).filter(n => n !== drop); if (add && !f.includes(add)) f.push(add); store.set('folders', f);
}
function askName(old) {
  const n = (prompt('Klasör adı', old || '') || '').trim(); if (!n || n === old) return null;
  if (folderNames().includes(n) && !confirm(`"${n}" adında bir klasör zaten var. Birleştirilsin mi?`)) return null;
  return n;
}
async function setFolder(ds, n) {
  for (const d of ds) { if (n) d.folder = n; else delete d.folder; await DB.put(d); }
  if (n) saveFolders(n); render();
}
$('#fBack').onclick = () => { folder = null; render(); };
$('#fMore').onclick = () => folder && folderMenu(folder);
$('#fPlay').onclick = () => {
  const ds = inFolder(folder); if (!ds.length) return toast('Klasör boş');
  let d = ds.find(x => (x.pos || 0) < (x.total || 1) - 1);
  if (!d) { ds.forEach(x => x.pos = 0); d = ds[0]; }
  openDoc(d.id, true);
};
/* Kitap menüsünden: hangi klasöre */
$('#docFolder').onclick = () => {
  const d = menuDoc(); if (!d) return;
  const fs = folderNames();
  $('#fdList').innerHTML = fs.length ? fs.map(n => `<button class="row" data-f="${esc(n)}">${n === d.folder ? '✓ ' : '📁 '}${esc(n)}</button>`).join('') : '<p class="hint">Henüz klasör yok.</p>';
  $('#fdOut').hidden = !d.folder; openSheet('#sFolder');
};
$('#fdList').onclick = e => { const b = e.target.closest('[data-f]'); if (!b) return; const d = menuDoc(); closeSheets(); setFolder([d], b.dataset.f); toast('📁 ' + b.dataset.f + ' klasörüne kondu'); };
$('#fdNew').onclick = () => { const d = menuDoc(); const n = askName(); if (!n) return; closeSheets(); setFolder([d], n); toast('📁 ' + n + ' klasörüne kondu'); };
$('#fdOut').onclick = () => { const d = menuDoc(); closeSheets(); setFolder([d], null); toast('Klasörden çıkarıldı'); };
/* Yeni klasör / klasöre kitap ekle: işaretli liste */
const FP = { name: null };
function openPick(name) {
  FP.name = name;
  $('#fpTitle').textContent = name ? name + ' klasörüne ekle' : 'Yeni klasör';
  $('#fpNameL').hidden = !!name; $('#fpName').value = '';
  const ds = docs.filter(d => !name || d.folder !== name).sort((a, b) => !!a.folder - !!b.folder || byOrder(a, b));
  $('#fpHint').hidden = !ds.length;
  $('#fpList').innerHTML = ds.map(d => `<label class="sh-chk"><input type="checkbox" value="${d.id}"><span>${esc(d.title)}${d.folder ? ` <small>· 📁 ${esc(d.folder)}</small>` : ''}</span></label>`).join('') || '<p class="hint">Eklenecek kitap yok.</p>';
  openSheet('#sFPick'); if (!name) setTimeout(() => $('#fpName').focus(), 50);
}
$('#fNew').onclick = () => openPick(null);
$('#fpSave').onclick = async () => {
  let n = FP.name;
  if (!n) { n = $('#fpName').value.trim(); if (!n) return toast('Klasöre bir ad ver'); }
  const ids = $$('#fpList input:checked').map(x => x.value);
  closeSheets(); saveFolders(n); await setFolder(docs.filter(d => ids.includes(d.id)), n);
  folder = n; render(); scrollTo(0, 0);
  toast(ids.length ? `📁 ${n}: ${ids.length} kitap kondu` : `📁 ${n} oluşturuldu`);
};
/* Klasör menüsü */
let fmName = null;
function folderMenu(n) { fmName = n; $('#fmTitle').textContent = '📁 ' + n; openSheet('#sFMenu'); }
$('#fmAdd').onclick = () => openPick(fmName);
$('#fmScan').onclick = () => { closeSheets(); addTo = fmName; folder = fmName; render(); openScan(true); };
$('#fmRename').onclick = async () => {
  const o = fmName, n = askName(o); closeSheets(); if (!n) return;
  saveFolders(n, o); await setFolder(inFolder(o), n); if (folder === o) folder = n; render();
};
$('#fmDelete').onclick = async () => {
  const o = fmName, ds = inFolder(o);
  if (!confirm(`"${o}" klasörü silinsin mi?${ds.length ? ` İçindeki ${ds.length} kitap kütüphanede kalır.` : ''}`)) return;
  closeSheets(); saveFolders(null, o); if (folder === o) folder = null; await setFolder(ds, null);
};

/* ---------- Başka cihaza gönder / al: tek bir .dinlet dosyası (kitap + sayfa fotoğrafları + istenirse Gemini sesleri) ---------- */
const PACK = 'DINLET1\n';
const mb = n => (n / 1048576).toFixed(n < 10485760 ? 1 : 0).replace('.', ',') + ' MB';
const SH = { doc: null, img: null, audio: null };
$('#docExport').onclick = async () => {
  const d = menuDoc(); closeSheets(); if (!d) return;
  busy('Hazırlanıyor…', .3);
  try {
    const [img, audio] = await Promise.all([DB.pairs(d.id, 'img'), DB.pairs(d.id, 'audio')]);
    Object.assign(SH, { doc: d, img, audio });
    const isz = img[1].reduce((a, b) => a + b.size, 0), asz = audio[1].reduce((a, b) => a + b.size, 0);
    $('#shTitle').textContent = d.title;
    $('#shInfo').textContent = `${d.pages.length} sayfa${img[0].length ? ', sayfa fotoğraflarıyla' : ''} · ${mb(isz + JSON.stringify(d).length)}. Öbür cihazda Dinlet → Ekle → "Başka cihazdan gelen kitabı aç" ile açılır; kaldığın yer de taşınır.`;
    $('#shAudioRow').hidden = !audio[0].length;
    $('#shAudioTxt').textContent = `Hazır Gemini seslerini de ekle (+${mb(asz)}) — öbür cihazda hak harcamaz`;
    busy(); openSheet('#sShare');
  } catch (e) { busy(); toast('Hazırlanamadı: ' + e.message); }
};
function packFile() {
  const d = SH.doc, withA = !$('#shAudioRow').hidden && $('#shAudio').checked;
  const doc = { ...d, pos: cur === d ? idx : d.pos }; if (!withA) delete doc.ac;
  const files = [], blobs = [];
  const add = (st, [ks, vs]) => ks.forEach((k, i) => { files.push({ s: st, k, t: vs[i].type, n: vs[i].size }); blobs.push(vs[i]); });
  add('img', SH.img); if (withA) add('audio', SH.audio);
  const head = new TextEncoder().encode(JSON.stringify({ v: 1, doc, files }));
  const name = (d.title.replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'kitap') + '.dinlet';
  return new File([PACK, String(head.length).padStart(10, '0'), head, ...blobs], name, { type: 'application/octet-stream' });
}
function saveFile(f) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(f); a.download = f.name;
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
$('#shSend').onclick = () => {                 // paylaşım menüsü dokunuşun içinde açılmalı (iOS), o yüzden beklemeden
  const f = packFile();
  if (navigator.canShare && navigator.canShare({ files: [f] })) {
    navigator.share({ files: [f], title: SH.doc.title }).then(() => closeSheets()).catch(e => { if (e.name !== 'AbortError') { saveFile(f); closeSheets(); } });
  } else { saveFile(f); closeSheets(); toast('Dosya indirildi, öbür cihaza gönderebilirsin'); }
};
$('#shSave').onclick = () => { saveFile(packFile()); closeSheets(); };
async function isPack(f) { return /\.dinlet$/i.test(f.name) || (await f.slice(0, PACK.length).text().catch(() => '')) === PACK; }
async function importPack(f) {
  busy('Kitap açılıyor…', .2);
  try {
    if ((await f.slice(0, PACK.length).text()) !== PACK) throw new Error('Bu bir Dinlet dosyası değil');
    const hl = +(await f.slice(PACK.length, PACK.length + 10).text()), o0 = PACK.length + 10;
    const { doc, files } = JSON.parse(new TextDecoder().decode(await f.slice(o0, o0 + hl).arrayBuffer()));
    if (!doc || !doc.id || !Array.isArray(doc.pages)) throw new Error('Dosya bozuk');
    let o = o0 + hl;
    for (let i = 0; i < files.length; i++) {
      const x = files[i], b = new Blob([await f.slice(o, o + x.n).arrayBuffer()], { type: x.t }); o += x.n;
      if (!x.k.startsWith(doc.id + '|')) continue;
      await (x.s === 'img' ? DB.iput(x.k, b) : x.s === 'audio' ? DB.aput(x.k, b) : null);
      busy('Kitap açılıyor…', .2 + .8 * (i + 1) / files.length);
    }
    const old = docs.find(x => x.id === doc.id);
    if (old) { if (cur === old) { setPlaying(false); cur = null; $('#player').hidden = true; document.body.style.overflow = ''; } docs = docs.filter(x => x !== old); }
    doc.opened = Date.now(); doc.total = buildSentences(doc).length;
    await DB.put(doc); docs.push(doc); busy(); render();
    toast(old ? 'Kitap güncellendi' : 'Kitap eklendi 📚');
  } catch (e) { busy(); toast('Açılamadı: ' + e.message, 4000); }
}
$('#inImport').onchange = e => { const f = e.target.files[0]; e.target.value = ''; if (f) importPack(f); };

/* Ekran kapanınca / sekme değişince konumu kaydet */
document.addEventListener('visibilitychange', () => { if (document.hidden && cur) { cur.pos = idx; DB.put(cur); } });

/* ---------- Dinleme istatistikleri: gün gün dinlenen süre, kelime ve kitap (sadece bu cihazda) ---------- */
const STA = { last: 0, idx: -1, r: 'w', off: 0, sel: -1 };
const dKey = t => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
const statsAll = () => store.get('stats', {});
const wordsIn = t => (t.match(/[\p{L}\p{N}]+/gu) || []).length;
function statAdd(sec, words) {
  if (!cur || (!sec && !words)) return;
  const all = statsAll(), k = dKey(new Date()), d = all[k] || (all[k] = { s: 0, w: 0, d: {} });
  d.s = Math.round((d.s + sec) * 10) / 10; d.w += words; if (sec) d.d[cur.id] = Math.round(((d.d[cur.id] || 0) + sec) * 10) / 10;
  store.set('stats', all);
  const T = store.get('statT', {}); if (T[cur.id] !== cur.title) { T[cur.id] = cur.title; store.set('statT', T); }
  if (!$('#vStats').hidden && sec && Math.random() < .2) renderStats();
}
function audible() {                   // gerçekten ses çıkıyor mu (hazırlanırken / duraklatılmışken sayma)
  if (!playing || $('#pPlay').classList.contains('wait')) return false;
  return S.engine === 'gemini' && S.gkey ? !au.paused : true;
}
setInterval(() => {
  const now = Date.now(), on = audible();
  if (on && STA.last) statAdd(Math.min(120, (now - STA.last) / 1000), 0);
  STA.last = on ? now : 0;
}, 1000);
function statSentence(i) {             // bir cümle bitip sıradakine geçilince kelimeleri say
  if (playing && cur && i === STA.idx + 1 && sents[STA.idx]) statAdd(0, wordsIn(sents[STA.idx].t));
  STA.idx = i;
}

const fmtDur = s => { s = Math.round(s); if (s < 60) return s ? s + ' sn' : '0 dk'; const m = Math.round(s / 60); return m < 60 ? m + ' dk' : `${m / 60 | 0} sa ${m % 60 ? (m % 60) + ' dk' : ''}`.trim(); };
const fmtN = n => n.toLocaleString('tr-TR');
const GUN = ['Pzt', 'Sal', 'Çar', 'Per', 'Cum', 'Cmt', 'Paz'], AY = ['Oca', 'Şub', 'Mar', 'Nis', 'May', 'Haz', 'Tem', 'Ağu', 'Eyl', 'Eki', 'Kas', 'Ara'];
const AYTAM = ['Ocak', 'Şubat', 'Mart', 'Nisan', 'Mayıs', 'Haziran', 'Temmuz', 'Ağustos', 'Eylül', 'Ekim', 'Kasım', 'Aralık'];
const addDays = (t, n) => { const x = new Date(t); x.setDate(x.getDate() + n); return x; };
const monday = t => { const x = new Date(t.getFullYear(), t.getMonth(), t.getDate()); return addDays(x, -((x.getDay() + 6) % 7)); };
function sumDays(all, a, n) {          // a gününden başlayarak n gün
  const r = { s: 0, w: 0, d: {}, days: 0 };
  for (let i = 0; i < n; i++) { const e = all[dKey(addDays(a, i))]; if (!e) continue; r.s += e.s; r.w += e.w; if (e.s >= 60) r.days++; for (const k in e.d) r.d[k] = (r.d[k] || 0) + e.d[k]; }
  return r;
}
function period(r, off) {              // seçili dönem: başlangıç, gün sayısı, sütunlar
  const now = new Date();
  if (r === 'w') {
    const a = addDays(monday(now), off * 7), e = addDays(a, 6);
    return { a, n: 7, prev: addDays(a, -7), pn: 7, label: off === 0 ? 'Bu hafta' : off === -1 ? 'Geçen hafta' : `${a.getDate()} ${AY[a.getMonth()]} – ${e.getDate()} ${AY[e.getMonth()]}`,
      cols: GUN.map((g, i) => ({ a: addDays(a, i), n: 1, x: g, tip: `${g} ${addDays(a, i).getDate()} ${AY[addDays(a, i).getMonth()]}` })), unit: 'gün' };
  }
  if (r === 'm') {
    const a = new Date(now.getFullYear(), now.getMonth() + off, 1), n = new Date(a.getFullYear(), a.getMonth() + 1, 0).getDate();
    const pa = new Date(a.getFullYear(), a.getMonth() - 1, 1);
    return { a, n, prev: pa, pn: new Date(pa.getFullYear(), pa.getMonth() + 1, 0).getDate(), label: `${AYTAM[a.getMonth()]} ${a.getFullYear()}`,
      cols: Array.from({ length: n }, (_, i) => ({ a: addDays(a, i), n: 1, x: (i === 0 || (i + 1) % 5 === 0) ? String(i + 1) : '', tip: `${i + 1} ${AYTAM[a.getMonth()]}` })), unit: 'gün' };
  }
  const y = now.getFullYear() + off, a = new Date(y, 0, 1);
  const days = (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 366 : 365;
  return { a, n: days, prev: new Date(y - 1, 0, 1), pn: days === 366 ? 365 : 365, label: String(y),
    cols: AY.map((m, i) => ({ a: new Date(y, i, 1), n: new Date(y, i + 1, 0).getDate(), x: m, tip: `${AYTAM[i]} ${y}` })), unit: 'ay' };
}
function streak(all) {
  let t = new Date(), n = 0;
  if (!(all[dKey(t)] && all[dKey(t)].s >= 60)) t = addDays(t, -1);
  while (all[dKey(t)] && all[dKey(t)].s >= 60) { n++; t = addDays(t, -1); }
  return n;
}
function niceStep(max) { for (const s of [1, 2, 5, 10, 15, 20, 30, 60, 90, 120, 180, 240, 300, 600]) if (max / s <= 4) return s; return Math.ceil(max / 4 / 60) * 60; }
function renderStats() {
  const all = statsAll(), now = new Date(), T = store.get('statT', {});
  const titleOf = id => (docs.find(d => d.id === id) || {}).title || T[id] || 'Silinmiş kitap';
  $('#stToday').textContent = fmtDur((all[dKey(now)] || { s: 0 }).s);
  $('#stWeek').textContent = fmtDur(sumDays(all, monday(now), 7).s);
  $('#stMonth').textContent = fmtDur(sumDays(all, new Date(now.getFullYear(), now.getMonth(), 1), 31).s);
  const sk = streak(all); $('#stStreak').textContent = sk ? sk + ' gün' : '—';
  $$('#stSeg button').forEach(b => b.classList.toggle('on', b.dataset.r === STA.r));
  const P = period(STA.r, STA.off); $('#stRange').textContent = P.label; $('#stNext').disabled = STA.off >= 0;
  const tot = sumDays(all, P.a, P.n), prev = sumDays(all, P.prev, P.pn);
  // geçen gün sayısı (içinde bulunulan dönemde bugüne kadar)
  const elapsed = Math.max(1, Math.min(P.n, Math.floor((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - P.a) / 864e5) + 1));
  const cols = P.cols.map(c => { const r = sumDays(all, c.a, c.n); return { ...c, s: r.s, w: r.w }; });
  const best = cols.reduce((b, c) => c.s > b.s ? c : b, { s: 0 });
  const pname = { w: 'geçen haftaya', m: 'geçen aya', y: 'geçen yıla' }[STA.r];
  // karşılaştırma günlük ortalamayla (dönem henüz bitmediyse toplam yanıltır)
  let cmp = ''; if (prev.s >= 60 && tot.s > 0) { const d = Math.round((tot.s / elapsed - prev.s / P.pn) / (prev.s / P.pn) * 100); cmp = ` · ${pname} göre <b>${d >= 0 ? '+' : ''}${d}%</b>`; }
  $('#stSum').innerHTML = tot.s < 1 ? 'Bu dönemde dinleme yok.' :
    `Toplam <b>${fmtDur(tot.s)}</b> · günde ort. <b>${fmtDur(tot.s / elapsed)}</b>${cmp}<br>` +
    `<b>${fmtN(tot.w)}</b> kelime · <b>${tot.days}</b> gün dinledin` + (best.s ? ` · en çok: <b>${best.tip}</b> (${fmtDur(best.s)})` : '');
  // sütun grafiği (dakika)
  const mins = cols.map(c => c.s / 60), max = Math.max(...mins), step = niceStep(Math.max(max, 1)), top = Math.max(step, Math.ceil(max / step) * step);
  const H = 168, y = v => (1 - v / top) * H;
  let h = '';
  for (let v = 0; v <= top + 1e-9; v += step) h += `<div class="st-grid" style="top:${y(v)}px"></div><div class="st-yl" style="top:${y(v)}px">${v >= 60 && v % 60 === 0 ? v / 60 + ' sa' : v + (v + step > top + 1e-9 && v ? ' dk' : '')}</div>`;
  const avgM = tot.s / 60 / (STA.r === 'y' ? Math.max(1, Math.min(12, STA.off === 0 ? now.getMonth() + 1 : 12)) : elapsed);
  if (max > 0 && avgM > 0) h += `<div class="st-avg" style="top:${y(avgM)}px"><span>ort. ${fmtDur(avgM * 60)}</span></div>`;
  const tk = dKey(now);
  h += '<div class="st-cols">' + cols.map((c, i) => `<div class="st-col${STA.r !== 'y' && dKey(c.a) === tk ? ' today' : ''}${STA.sel === i ? ' on' : ''}" data-i="${i}" role="img" aria-label="${c.tip}: ${fmtDur(c.s)}">` +
    `<div class="st-bar" style="height:${c.s ? Math.max(2, mins[i] / top * H) : 0}px"></div><span class="st-x">${c.x}</span></div>`).join('') + '</div>';
  if (max === 0) h += '<div class="st-empty">Bu dönemde dinleme yok</div>';
  if (STA.sel >= 0 && cols[STA.sel]) {
    const c = cols[STA.sel], left = 34 + (STA.sel + .5) / cols.length * ($('#stChart').clientWidth - 34);
    h += `<div class="st-tip" style="left:${Math.max(70, Math.min($('#stChart').clientWidth - 70, left))}px;top:${Math.max(0, y(mins[STA.sel]) - 52)}px"><b>${c.tip}</b><br>${fmtDur(c.s)} · ${fmtN(c.w)} kelime</div>`;
  }
  $('#stChart').innerHTML = h;
  // kitaplar
  const books = Object.entries(tot.d).sort((a, b) => b[1] - a[1]), bmax = books.length ? books[0][1] : 1;
  $('#stBooks').innerHTML = books.length ? books.map(([id, s]) => `<li><span>${esc(titleOf(id))}</span><b>${fmtDur(s)}</b><i style="--w:${Math.max(2, s / bmax * 100)}%"></i></li>`).join('') : '<li class="empty">Bu dönemde kitap yok</li>';
  $('#stTable').innerHTML = `<table><tr><th>${P.unit === 'ay' ? 'Ay' : 'Gün'}</th><th>Süre</th><th>Kelime</th></tr>` +
    cols.map(c => `<tr><td>${c.tip}</td><td>${fmtDur(c.s)}</td><td>${fmtN(c.w)}</td></tr>`).join('') + '</table>';
}
$('#stSeg').onclick = e => { const b = e.target.closest('button'); if (!b) return; STA.r = b.dataset.r; STA.off = 0; STA.sel = -1; renderStats(); };
$('#stPrev').onclick = () => { STA.off--; STA.sel = -1; renderStats(); };
$('#stNext').onclick = () => { if (STA.off < 0) { STA.off++; STA.sel = -1; renderStats(); } };
$('#stChart').onclick = e => { const c = e.target.closest('.st-col'); STA.sel = c && +c.dataset.i !== STA.sel ? +c.dataset.i : -1; renderStats(); };
$('#stChart').addEventListener('mousemove', e => { const c = e.target.closest('.st-col'); const i = c ? +c.dataset.i : -1; if (i !== STA.sel && matchMedia('(hover:hover)').matches) { STA.sel = i; renderStats(); } });
$('#stChart').addEventListener('mouseleave', () => { if (matchMedia('(hover:hover)').matches && STA.sel >= 0) { STA.sel = -1; renderStats(); } });
$$('.nav').forEach(n => n.addEventListener('click', () => { if (n.dataset.v === 'vStats') renderStats(); }));
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('#vStats').hidden) renderStats(); });

/* ---------- Başlat ---------- */
(async () => {
  applyRate(S.rate, false); applyFont(S.font); syncSettings();
  try { docs = await DB.all(); } catch { docs = []; toast('Kayıt alanı açılamadı (gizli sekme olabilir)'); }
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
