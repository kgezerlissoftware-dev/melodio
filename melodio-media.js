// PDF, microphone and audio for the Melodio web app, added to globalThis.melodio.
// The PDF libraries are loaded only the first time they are needed.
const m = globalThis.melodio;

// ---------- PDF: pdf.js shows pages, pdf-lib writes PDFs ----------
let pdfjsPromise = null;
function pdfjs() {
  if (!pdfjsPromise) {
    // Older browsers (the JavaScript build) get pdf.js's build with the newer features filled in
    const dir = globalThis.melodioLegacy ? 'pdfjs/legacy/' : 'pdfjs/';
    pdfjsPromise = import('./' + dir + 'pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = new URL(dir + 'pdf.worker.min.mjs', document.baseURI).href;
      return lib;
    });
  }
  return pdfjsPromise;
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Could not load ' + src));
    document.head.appendChild(s);
  });
}

let pdfLibPromise = null;
function pdfLib() {
  if (!pdfLibPromise) {
    pdfLibPromise = Promise.all([loadScript('pdflib/pdf-lib.min.js'), loadScript('pdflib/fontkit.umd.min.js')])
      .then(() => ({ PDFLib: globalThis.PDFLib, fontkit: globalThis.fontkit }));
  }
  return pdfLibPromise;
}

const FONT_DIR = 'composeResources/kitharoulis.composeapp.generated.resources/font/';
const fontBytes = {};
async function fontFile(name) {
  if (!fontBytes[name]) fontBytes[name] = fetch(FONT_DIR + name).then((r) => r.arrayBuffer());
  return fontBytes[name];
}

Object.assign(m, {
  async pdfOpen(bytes) {
    const lib = await pdfjs();
    return lib.getDocument({
      data: bytes.slice(),
      cMapUrl: 'pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: 'pdfjs/standard_fonts/',
      isEvalSupported: false,
    }).promise;
  },
  pdfPages(doc) { return doc.numPages; },
  async pdfPageSize(doc, index) {
    const page = await doc.getPage(index + 1);
    const vp = page.getViewport({ scale: 1 });
    return [vp.width, vp.height];
  },
  // Renders one page; resolves {width, height, pixels (RGBA bytes)}
  async pdfRender(doc, index, scale) {
    const page = await doc.getPage(index + 1);
    let vp = page.getViewport({ scale });
    // iPhone canvases stop at about 16 million pixels
    const max = 16000000;
    if (vp.width * vp.height > max) vp = page.getViewport({ scale: scale * Math.sqrt(max / (vp.width * vp.height)) * 0.98 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(vp.width));
    canvas.height = Math.max(1, Math.floor(vp.height));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const out = { width: canvas.width, height: canvas.height, pixels: data };
    canvas.width = canvas.height = 0;
    page.cleanup();
    return out;
  },
  renderedWidth(r) { return r.width; },
  renderedHeight(r) { return r.height; },
  renderedPixels(r) { return r.pixels; },
  pdfClose(doc) { try { doc.destroy(); } catch (e) {} },

  async pdfCount(bytes) {
    const { PDFLib } = await pdfLib();
    const doc = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
    return doc.getPageCount();
  },
  async pdfMerge(list) {
    const { PDFLib } = await pdfLib();
    const out = await PDFLib.PDFDocument.create();
    for (const bytes of list) {
      const src = await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true });
      const pages = await out.copyPages(src, src.getPageIndices());
      pages.forEach((p) => out.addPage(p));
    }
    return out.save();
  },

  // Repertoire booklet. plan: JSON from SetListPdfExporter (page size, text pages, source PDF pages with drawings)
  async exportSetlist(planJson) {
    const plan = JSON.parse(planJson);
    const { PDFLib, fontkit } = await pdfLib();
    const { rgb } = PDFLib;
    const doc = await PDFLib.PDFDocument.create();
    doc.registerFontkit(fontkit);
    const fontFiles = { REGULAR: 'roboto_regular.ttf', BOLD: 'roboto_bold.ttf', ITALIC: 'roboto_italic.ttf', MONO: 'droid_sans_mono.ttf', MONO_BOLD: 'droid_sans_mono.ttf' };
    const fonts = {};
    async function font(style) {
      if (!fonts[style]) fonts[style] = doc.embedFont(await fontFile(fontFiles[style] || fontFiles.REGULAR), { subset: true });
      return fonts[style];
    }
    const color = (c) => rgb(((c >> 16) & 255) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255);
    const sources = {};
    for (const p of plan.pages) {
      if (p.type === 'text') {
        const page = doc.addPage([plan.w, plan.h]);
        for (const r of p.rects) page.drawRectangle({ x: r.x, y: plan.h - r.y - r.h, width: r.w, height: r.h, color: color(r.c) });
        for (const run of p.runs) {
          if (!run.t) continue;
          const f = await font(run.s);
          let width = 0;
          try { width = f.widthOfTextAtSize(run.t, run.z); } catch (e) {}
          const x = run.a === 'RIGHT' ? run.x - width : run.x;
          try { page.drawText(run.t, { x, y: plan.h - run.y, size: run.z, font: f, color: color(run.c) }); } catch (e) {}
        }
      } else {
        if (!sources[p.path]) {
          const bytes = m.fileGet(p.path);
          sources[p.path] = bytes ? await PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true }) : null;
        }
        const src = sources[p.path];
        if (!src || p.index >= src.getPageCount()) continue;
        const [page] = await doc.copyPages(src, [p.index]);
        doc.addPage(page);
        const box = page.getCropBox();
        for (const s of p.strokes) {
          if (!s.p.length) continue;
          const pts = s.p.length === 1 ? [s.p[0], [s.p[0][0] + 0.1, s.p[0][1]]] : s.p;
          let d = 'M ' + pts[0][0] + ' ' + pts[0][1];
          for (let i = 1; i < pts.length; i++) d += ' L ' + pts[i][0] + ' ' + pts[i][1];
          // drawSvgPath measures y downwards from the given y
          page.drawSvgPath(d, {
            x: box.x, y: box.y + box.height,
            borderColor: color(s.c), borderWidth: s.w, borderOpacity: s.a,
            borderLineCap: PDFLib.LineCapStyle.Round,
          });
        }
        // Text boxes: y is the baseline from the top of the page
        for (const run of p.runs || []) {
          if (!run.t) continue;
          const f = await font(run.s);
          try { page.drawText(run.t, { x: box.x + run.x, y: box.y + box.height - run.y, size: run.z, font: f, color: color(run.c) }); } catch (e) {}
        }
      }
    }
    return doc.save();
  },

  // ---------- Tuner: microphone samples, about 10 times a second ----------
  pitchStart(onSamples) {
    m.pitchStop();
    const state = { stopped: false };
    m.pitch = state;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      state.ctx = ctx;
      ctx.resume();
      navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
        .then((stream) => {
          if (state.stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
          state.stream = stream;
          const analyser = ctx.createAnalyser();
          analyser.fftSize = 4096;
          ctx.createMediaStreamSource(stream).connect(analyser);
          const buf = new Float32Array(analyser.fftSize);
          state.timer = setInterval(() => {
            if (ctx.state === 'suspended') ctx.resume();
            analyser.getFloatTimeDomainData(buf);
            onSamples(buf, ctx.sampleRate);
          }, 100);
        })
        .catch((e) => { console.warn('Microphone:', e); onSamples(null, 0); });
      return true;
    } catch (e) {
      return false;
    }
  },
  pitchStop() {
    const s = m.pitch;
    if (!s) return;
    s.stopped = true;
    if (s.timer) clearInterval(s.timer);
    if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
    if (s.ctx) s.ctx.close().catch(() => {});
    m.pitch = null;
  },
  floatsLength(a) { return a.length; },
  floatAt(a, i) { return a[i]; },
});

// ---------- Recordings: kept as files "recordings/<folder>/take_<time>.m4a", with their length in __recmeta__ ----------
const META_KEY = '__recmeta__';
let meta = {};
try {
  const saved = m.fileGet(META_KEY);
  if (saved) meta = JSON.parse(new TextDecoder().decode(saved));
} catch (e) { meta = {}; }
function saveMeta() { m.filePut(META_KEY, new TextEncoder().encode(JSON.stringify(meta))); }

function audioType() {
  for (const t of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm']) {
    if (window.MediaRecorder && MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

// Takes restored from a backup have no stored length: measure it in the background
function measure(key) {
  const bytes = m.fileGet(key);
  if (!bytes) return;
  const url = URL.createObjectURL(new Blob([bytes], { type: (meta[key] && meta[key].type) || 'audio/mp4' }));
  const a = new Audio();
  a.preload = 'metadata';
  a.onloadedmetadata = () => {
    if (isFinite(a.duration) && meta[key]) { meta[key].duration = Math.round(a.duration * 1000); saveMeta(); }
    URL.revokeObjectURL(url);
  };
  a.onerror = () => URL.revokeObjectURL(url);
  a.src = url;
}

let rec = null;
let player = null;

Object.assign(m, {
  recStart(key) {
    if (rec) return false;
    if (!navigator.mediaDevices || !window.MediaRecorder) return false;
    const state = { key, chunks: [], started: Date.now(), cancelled: false };
    rec = state;
    navigator.mediaDevices.getUserMedia({ audio: true }).then((stream) => {
      if (state.cancelled) { stream.getTracks().forEach((t) => t.stop()); return; }
      state.stream = stream;
      const type = audioType();
      const mr = type ? new MediaRecorder(stream, { mimeType: type }) : new MediaRecorder(stream);
      state.type = mr.mimeType || type || 'audio/mp4';
      state.recorder = mr;
      mr.ondataavailable = (e) => { if (e.data && e.data.size) state.chunks.push(e.data); };
      mr.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        if (state.duration <= 0 || !state.chunks.length) { delete meta[state.key]; saveMeta(); return; }
        const blob = new Blob(state.chunks, { type: state.type });
        m.filePut(state.key, new Uint8Array(await blob.arrayBuffer()));
        meta[state.key] = { created: state.started, duration: state.duration, type: state.type };
        saveMeta();
      };
      state.started = Date.now();
      mr.start(1000);
    }).catch((e) => { console.warn('Microphone:', e); state.cancelled = true; if (rec === state) rec = null; });
    return true;
  },
  // Returns the take's length in ms (0: nothing recorded). The file is saved a moment later.
  recStop() {
    const state = rec;
    rec = null;
    if (!state) return 0;
    state.cancelled = true;
    state.duration = state.recorder ? Date.now() - state.started : 0;
    if (state.recorder && state.recorder.state !== 'inactive') {
      // Listed straight away; the sound arrives when the recorder hands over its last piece
      meta[state.key] = { created: state.started, duration: state.duration, type: state.type, pending: true };
      state.recorder.stop();
    } else if (state.stream) {
      state.stream.getTracks().forEach((t) => t.stop());
    }
    return state.duration;
  },
  recStartedAt() { return rec ? rec.started : 0; },
  recList(prefix) {
    return JSON.stringify(Object.keys(meta).filter((k) => k.startsWith(prefix))
      .map((k) => ({ path: k, created: meta[k].created || 0, duration: meta[k].duration || 0 })));
  },
  recFolders() {
    const set = new Set();
    Object.keys(meta).forEach((k) => { const parts = k.split('/'); if (parts.length >= 3) set.add(parts[1]); });
    return Array.from(set).join('\n');
  },
  recAdd(key, bytes, created) {
    m.filePut(key, bytes);
    meta[key] = { created, duration: 0, type: key.endsWith('.wav') ? 'audio/wav' : 'audio/mp4' };
    saveMeta();
    measure(key);
  },
  recDelete(key) {
    const had = !!meta[key];
    delete meta[key];
    saveMeta();
    m.fileDelete(key);
    return had;
  },

  recPlay(key, onEnded) {
    m.recStopPlay();
    const info = meta[key];
    const bytes = m.fileGet(key);
    if (!info || !bytes) return false;
    const url = URL.createObjectURL(new Blob([bytes], { type: info.type || 'audio/mp4' }));
    const a = new Audio(url);
    player = { audio: a, url };
    a.onended = () => { m.recStopPlay(); onEnded(); };
    a.play().catch((e) => console.warn('Playback:', e));
    return true;
  },
  recStopPlay() {
    if (!player) return;
    try { player.audio.pause(); } catch (e) {}
    URL.revokeObjectURL(player.url);
    player = null;
  },
  recPause() { if (player) player.audio.pause(); },
  recResume() { if (player) player.audio.play().catch(() => {}); },
  recSeek(ms) { if (player) player.audio.currentTime = ms / 1000; },
  recPosition() { return player ? Math.round(player.audio.currentTime * 1000) : 0; },
});
