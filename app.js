'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* ---------- Depolama (IndexedDB) ---------- */
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('dinlet', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('docs', { keyPath: 'id' });
    r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error);
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const t = db.transaction('docs', mode), st = t.objectStore('docs');
      const r = fn(st); t.oncomplete = () => ok(r && r.result); t.onerror = () => no(t.error);
    });
  };
  return {
    all: () => tx('readonly', s => s.getAll()),
    put: d => tx('readwrite', s => s.put(d)),
    del: id => tx('readwrite', s => s.delete(id)),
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
const S = { rate: store.get('rate', 1), voice: store.get('voice', ''), font: store.get('font', 18) };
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
  const parts = text.match(/[^.!?…]+(?:[.!?…]+["'”»)]*|$)\s*/g) || [];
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
    pg.split(/\n\s*\n|\n/).map(x => x.trim()).filter(Boolean).forEach((para, g) => {
      splitSentences(para).forEach(t => { res.push({ t, p, g, c }); c += t.length + 1; });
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
  const list = docs.filter(d => (filter === 'all' || d.kind === filter || (filter === 'text' && d.kind === 'link'))
    && (!q || d.title.toLocaleLowerCase('tr').includes(q)));
  $('#libList').innerHTML = list.length ? list.map(d => `<li data-id="${d.id}">${coverHTML(d)}
    <div class="info"><b>${esc(d.title)}</b><small>%${pct(d)} · ${ago(d.opened || d.created)} · ${kindLbl[d.kind] || ''}</small></div>
    <button class="icon-btn more" data-id="${d.id}">⋯</button></li>`).join('') : '<li class="empty">Sonuç yok</li>';
  updateMini();
}
$('#recent').onclick = e => { const b = e.target.closest('[data-id]'); if (b) openDoc(b.dataset.id); };
$('#libList').onclick = e => {
  const m = e.target.closest('.more'); if (m) return docMenu(m.dataset.id);
  const li = e.target.closest('li[data-id]'); if (li) openDoc(li.dataset.id);
};
$('#search').oninput = render;
$('#chips').onclick = e => { const c = e.target.closest('.chip'); if (!c) return; filter = c.dataset.f; $$('.chip').forEach(x => x.classList.toggle('on', x === c)); render(); };
$$('.nav').forEach(n => n.onclick = () => { $$('.nav').forEach(x => x.classList.toggle('on', x === n)); $$('.view').forEach(v => v.hidden = v.id !== n.dataset.v); });

document.addEventListener('click', e => {
  const b = e.target.closest('[data-act]'); if (!b) return;
  const a = b.dataset.act; closeSheets();
  if (a === 'add') openSheet('#sAdd');
  else if (a === 'file') $('#inFile').click();
  else if (a === 'scan') $('#inScan').click();
  else if (a === 'photos') $('#inPhotos').click();
  else if (a === 'paste') { $('#pasteTitle').value = ''; $('#pasteText').value = ''; openSheet('#sPaste'); }
  else if (a === 'link') { $('#linkUrl').value = ''; openSheet('#sLink'); }
  else if (a === 'dictate') { $('#dictText').value = ''; openSheet('#sDictate'); }
});

/* ---------- Belge oluşturma ---------- */
async function addDoc(title, pages, kind, thumb) {
  pages = pages.map(p => p.trim()).filter(Boolean);
  if (!pages.length) { toast('Okunacak yazı bulunamadı'); return; }
  const d = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), title: title || pages[0].slice(0, 40), kind, thumb: thumb || '',
    pages, created: Date.now(), opened: Date.now(), pos: 0 };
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
async function handleImages(files, kind = 'scan') {
  if (!files.length) return;
  try {
    busy('Yazı tanıma hazırlanıyor (ilk seferde biraz sürer)…', 0);
    const cvs = []; for (const f of files) cvs.push(await fileToCanvas(f));
    const pages = await ocrCanvases(cvs, 'Sayfa');
    busy(); addDoc(files.length === 1 && kind !== 'scan' ? baseName(files[0].name) : 'Tarama ' + new Date().toLocaleDateString('tr-TR'), pages, 'scan', thumbOf(cvs[0]));
  } catch (e) { busy(); toast('Tarama başarısız: ' + e.message); }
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
  if (/pdf$/i.test(f.type) || /\.pdf$/i.test(f.name)) handlePDF(f);
  else if (f.type.startsWith('image/')) handleImages([f], 'file');
  else addDoc(baseName(f.name), [await f.text()], 'text');
};
$('#inScan').onchange = e => { const f = [...e.target.files]; e.target.value = ''; handleImages(f); };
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
  if (i >= sents.length) { setPlaying(false); idx = sents.length - 1; savePos(); toast('Bitti 🎉'); return; }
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
  document.removeEventListener('touchend', unlock);
}, { once: true });
function setPlaying(p) {
  playing = p; const ic = p ? '❚❚' : '▶';
  $('#pPlay').textContent = ic; $('#miniPlay').textContent = ic;
  if (!p) { token++; synth && synth.cancel(); savePos(); }
}
function toggle() { if (!cur) return; if (playing) setPlaying(false); else { setPlaying(true); speakFrom(idx); } }
function jump(i) { i = Math.max(0, Math.min(sents.length - 1, i)); if (playing) speakFrom(i); else setIdx(i); savePos(); }

/* ---------- Oynatıcı ---------- */
async function openDoc(id, autoplay) {
  const d = docs.find(x => x.id === id); if (!d) return;
  if (cur && cur.id !== id) setPlaying(false);
  if (!cur || cur.id !== id) {
    cur = d; sents = buildSentences(d); d.total = sents.length;
    idx = Math.min(d.pos || 0, sents.length - 1);
    renderText();
  }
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
function setIdx(i, center) {
  idx = i;
  if (curEl) { curEl.classList.remove('cur'); curEl.textContent = curEl.textContent; }
  curEl = $(`#pText .s[data-i="${i}"]`);
  if (curEl) {
    curEl.classList.add('cur');
    const box = $('#pText'), r = curEl.getBoundingClientRect(), b = box.getBoundingClientRect();
    if (center || r.top < b.top + 40 || r.bottom > b.bottom - 60) box.scrollTo({ top: box.scrollTop + r.top - b.top - b.height / 3, behavior: center ? 'auto' : 'smooth' });
  }
  updateTime();
}
function markWord(ci, len) {
  if (!curEl) return; const t = sents[idx].t;
  if (!len) { const m = t.slice(ci).match(/^[\p{L}\p{N}'’-]+/u); len = m ? m[0].length : 1; }
  curEl.innerHTML = esc(t.slice(0, ci)) + '<mark>' + esc(t.slice(ci, ci + len)) + '</mark>' + esc(t.slice(ci + len));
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

$('#pText').onclick = e => { const s = e.target.closest('.s'); if (s) jump(+s.dataset.i); };
$('#pPlay').onclick = toggle; $('#miniPlay').onclick = toggle;
$('#pBack').onclick = () => jump(idx - 1); $('#pFwd').onclick = () => jump(idx + 1);
$('#pSeek').oninput = e => { if (playing) { token++; synth.cancel(); } setIdx(+e.target.value); };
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
  updateTime(); if (restart && playing) speakFrom(idx);
}
$('#pSpeed').onclick = () => { const n = RATES.find(x => x > S.rate + 0.01); applyRate(n || RATES[0]); };
$('#rateIn').oninput = e => applyRate(+e.target.value, false);
$('#rateIn').onchange = e => applyRate(+e.target.value);
$('#voiceSel').onchange = e => { S.voice = e.target.value; store.set('voice', S.voice); if (playing) speakFrom(idx); };
$('#voiceTest').onclick = () => { if (playing) setPlaying(false); synth.cancel(); const u = new SpeechSynthesisUtterance('Merhaba! Bu ses ile okuyacağım.'); const v = pickVoice(); if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'tr-TR'; u.rate = S.rate; synth.speak(u); };
function applyFont(f) { S.font = f; store.set('font', f); document.documentElement.style.setProperty('--font', f + 'px'); $('#fontIn').value = f; }
$('#fontIn').oninput = e => applyFont(+e.target.value);

/* Belge menüsü */
let menuId = null;
function docMenu(id) { menuId = id; const d = docs.find(x => x.id === id); $('#docTitle').textContent = d.title; openSheet('#sDoc'); }
const menuDoc = () => docs.find(x => x.id === menuId);
$('#docRename').onclick = async () => { const d = menuDoc(); const n = prompt('Yeni ad', d.title); closeSheets(); if (n && n.trim()) { d.title = n.trim(); await DB.put(d); if (cur === d) $('#pTitle').textContent = d.title; render(); } };
$('#docRestart').onclick = async () => { const d = menuDoc(); closeSheets(); d.pos = 0; await DB.put(d); if (cur === d) jump(0); render(); };
$('#docCopy').onclick = async () => { const d = menuDoc(); closeSheets(); try { await navigator.clipboard.writeText(d.pages.join('\n\n')); toast('Kopyalandı'); } catch { toast('Kopyalanamadı'); } };
$('#docDelete').onclick = async () => {
  const d = menuDoc(); if (!confirm(`"${d.title}" silinsin mi?`)) return; closeSheets();
  if (cur === d) { setPlaying(false); cur = null; $('#player').hidden = true; document.body.style.overflow = ''; }
  await DB.del(d.id); docs = docs.filter(x => x !== d); render();
};

/* Ekran kapanınca / sekme değişince konumu kaydet */
document.addEventListener('visibilitychange', () => { if (document.hidden && cur) { cur.pos = idx; DB.put(cur); } });

/* ---------- Başlat ---------- */
(async () => {
  applyRate(S.rate, false); applyFont(S.font);
  try { docs = await DB.all(); } catch { docs = []; toast('Kayıt alanı açılamadı (gizli sekme olabilir)'); }
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
