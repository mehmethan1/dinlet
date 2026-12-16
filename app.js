'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => s.replace(/[&<>"]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));

/* ---------- Depolama (IndexedDB) ---------- */
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((ok, no) => {
    const r = indexedDB.open('dinlet', 2);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('docs')) db.createObjectStore('docs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio');   // Gemini sesleri (blob)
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
const DAILY = 10;
const qDay = () => new Date(Date.now() - 8 * 3600e3).toISOString().slice(0, 10);   // Google günü (Pasifik saati) yaklaşık
function quota() { let q = store.get('gq', {}); if (q.day !== qDay()) q = { day: qDay() }; return q; }
function useQuota(m, n) { const q = quota(); q[m] = n == null ? (q[m] || 0) + 1 : n; store.set('gq', q); showQuota(); }
const left = m => Math.max(0, DAILY - (quota()[m] || 0));
function showQuota() { const el = $('#gQuota'); if (el) el.textContent = 'Bugün kalan ücretsiz istek: ' + Object.entries(GMODELS).map(([m, n]) => `${n} ${left(m)}/${DAILY}`).join(' · '); }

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
    if (e.daily) useQuota(model, DAILY);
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
    const u = URL.createObjectURL(blob); urls.set(key, u); return u;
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
  if (c.b + 1 < sents.length && !findChunk(c.b + 1)) chunkAudio(chunkFrom(c.b + 1, nextSize(c))).catch(() => {});
  au.src = url; au.playbackRate = S.rate; au.defaultPlaybackRate = S.rate;
  const total = chunkText(c).length, before = sents[i].c - sents[c.a].c;
  const start = () => {
    if (my !== token) return;
    if (before > 0 && isFinite(au.duration)) au.currentTime = au.duration * before / total;
    au.play().then(() => setWait(false)).catch(() => { if (my === token) { setWait(false); setPlaying(false); toast('Çalmak için ▶ tuşuna bas'); } });
  };
  if (au.readyState >= 1) start(); else au.addEventListener('loadedmetadata', start, { once: true });
  au.onended = () => { if (my === token && playing) speakFrom(c.b + 1); };
  au.ontimeupdate = () => {
    if (my !== token || !au.duration) return;
    const pos = sents[c.a].c + (au.currentTime / au.duration) * total;
    let j = c.a; while (j < c.b && sents[j + 1].c <= pos) j++;
    if (j !== idx) { setIdx(j); savePos(); }
    markWordAt(pos - sents[j].c);
  };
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

/* ---------- Oynatıcı ---------- */
async function openDoc(id, autoplay) {
  const d = docs.find(x => x.id === id); if (!d) return;
  if (cur && cur.id !== id) setPlaying(false);
  if (!cur || cur.id !== id) {
    cur = d; sents = buildSentences(d); d.total = sents.length; buildChunks();
    if ('mediaSession' in navigator) navigator.mediaSession.metadata = new MediaMetadata({ title: d.title, artist: 'Dinlet', artwork: [{ src: d.thumb || 'icon-512.png', sizes: '512x512' }] });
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
function docMenu(id) { menuId = id; const d = docs.find(x => x.id === id); $('#docTitle').textContent = d.title; openSheet('#sDoc'); }
const menuDoc = () => docs.find(x => x.id === menuId);
$('#docRename').onclick = async () => { const d = menuDoc(); const n = prompt('Yeni ad', d.title); closeSheets(); if (n && n.trim()) { d.title = n.trim(); await DB.put(d); if (cur === d) $('#pTitle').textContent = d.title; render(); } };
$('#docRestart').onclick = async () => { const d = menuDoc(); closeSheets(); d.pos = 0; await DB.put(d); if (cur === d) jump(0); render(); };
$('#docCopy').onclick = async () => { const d = menuDoc(); closeSheets(); try { await navigator.clipboard.writeText(d.pages.join('\n\n')); toast('Kopyalandı'); } catch { toast('Kopyalanamadı'); } };
$('#docDelete').onclick = async () => {
  const d = menuDoc(); if (!confirm(`"${d.title}" silinsin mi?`)) return; closeSheets();
  if (cur === d) { setPlaying(false); cur = null; $('#player').hidden = true; document.body.style.overflow = ''; }
  await DB.del(d.id); DB.adelDoc(d.id).catch(() => {}); docs = docs.filter(x => x !== d); render();
};

/* Ekran kapanınca / sekme değişince konumu kaydet */
document.addEventListener('visibilitychange', () => { if (document.hidden && cur) { cur.pos = idx; DB.put(cur); } });

/* ---------- Başlat ---------- */
(async () => {
  applyRate(S.rate, false); applyFont(S.font); syncSettings();
  try { docs = await DB.all(); } catch { docs = []; toast('Kayıt alanı açılamadı (gizli sekme olabilir)'); }
  render();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
