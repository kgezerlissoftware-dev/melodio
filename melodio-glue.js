// Browser side of the Melodio web app (PWA).
// - Keeps the song database (SQLite compiled to WebAssembly) and the app's files in IndexedDB,
//   so everything stays on the phone between visits.
// - Gives the Kotlin code small, synchronous functions to call (globalThis.melodio).
import sqlite3InitModule from './sqlite/sqlite3.mjs';

const IDB_NAME = 'melodio';
const STORE = 'files';
const DB_KEY = '__database__';

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openIdb() {
  const req = indexedDB.open(IDB_NAME, 1);
  req.onupgradeneeded = () => req.result.createObjectStore(STORE);
  return request(req);
}

let idb = null;
let sqlite3 = null;
let db = null;
let saveTimer = null;
const files = new Map();

function store(mode) {
  return idb.transaction(STORE, mode).objectStore(STORE);
}

function saveDatabaseNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (!db) return;
  try {
    const bytes = sqlite3.capi.sqlite3_js_db_export(db.pointer);
    store('readwrite').put(bytes, DB_KEY);
  } catch (e) {
    console.error('Melodio: could not save the database', e);
  }
}

const melodio = {
  ready: false,

  async init() {
    idb = await openIdb();
    sqlite3 = await sqlite3InitModule({ print: () => {}, printErr: (m) => console.warn(m) });
    await new Promise((resolve, reject) => {
      const req = store('readonly').openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) { files.set(cursor.key, cursor.value); cursor.continue(); } else resolve();
      };
      req.onerror = () => reject(req.error);
    });
    // Ask the browser not to clear our storage when space runs low
    try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
    // iOS can close the app at any moment once it's in the background: save first
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveDatabaseNow(); });
    window.addEventListener('pagehide', saveDatabaseNow);
    melodio.ready = true;
  },

  // ---- files ----
  fileGet(key) { return files.get(key) ?? null; },
  filePut(key, bytes) { files.set(key, bytes); store('readwrite').put(bytes, key); },
  fileDelete(key) { const had = files.delete(key); store('readwrite').delete(key); return had; },
  fileKeys(prefix) { return Array.from(files.keys()).filter((k) => !k.startsWith('__') && k.startsWith(prefix)).join('\n'); },

  // ---- database ----
  openDatabase() {
    db = new sqlite3.oo1.DB(':memory:', 'c');
    const saved = files.get(DB_KEY);
    files.delete(DB_KEY);
    if (saved && saved.length) {
      const p = sqlite3.wasm.allocFromTypedArray(saved);
      const flags = sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
      const rc = sqlite3.capi.sqlite3_deserialize(db.pointer, 'main', p, saved.length, saved.length, flags);
      db.checkRc(rc);
    }
  },
  databaseChanged() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDatabaseNow, 700);
  },
  databaseBytes() { return sqlite3.capi.sqlite3_js_db_export(db.pointer); },
  replaceDatabase(bytes) {
    db.close();
    files.set(DB_KEY, bytes);
    melodio.openDatabase();
    saveDatabaseNow();
  },
  prepare(sql) { return db.prepare(sql); },
  bindNull(st, i) { st.bind(i, null); },
  bindLong(st, i, s) { st.bind(i, BigInt(s)); },
  bindDouble(st, i, v) { st.bind(i, v); },
  bindString(st, i, v) { st.bind(i, v); },
  bindBlob(st, i, v) { st.bind(i, v); },
  step(st) { return st.step(); },
  isNull(st, i) { return sqlite3.capi.sqlite3_column_type(st.pointer, i) === sqlite3.capi.SQLITE_NULL; },
  getLong(st, i) { return String(sqlite3.capi.sqlite3_column_int64(st.pointer, i)); },
  getDouble(st, i) { return sqlite3.capi.sqlite3_column_double(st.pointer, i); },
  getString(st, i) { return st.get(i, sqlite3.capi.SQLITE_TEXT); },
  getBlob(st, i) { return st.get(i, sqlite3.capi.SQLITE_BLOB); },
  finalize(st) { st.finalize(); },
  changes() { return db.changes(); },

  // ---- files from and to the phone ----
  // Opens the file picker; resolves with [{name, type, bytes}] (empty when cancelled)
  pickFiles(accept, multiple) {
    return new Promise((resolve) => {
      const input = document.createElement('input');
      input.type = 'file';
      if (accept) input.accept = accept;
      input.multiple = !!multiple;
      input.style.display = 'none';
      let done = false;
      const finish = async () => {
        if (done) return;
        done = true;
        const out = [];
        for (const f of Array.from(input.files || [])) {
          out.push({ name: f.name, type: f.type || '', bytes: new Uint8Array(await f.arrayBuffer()) });
        }
        input.remove();
        resolve(out);
      };
      input.addEventListener('change', finish);
      input.addEventListener('cancel', () => { done = true; input.remove(); resolve([]); });
      document.body.appendChild(input);
      input.click();
    });
  },
  pickedCount(list) { return list.length; },
  pickedName(list, i) { return list[i].name; },
  pickedType(list, i) { return list[i].type; },
  pickedBytes(list, i) { return list[i].bytes; },

  // Shares a file (iPhone share sheet: Files, Mail, Viber…) or downloads it where sharing isn't possible.
  // Resolves "shared", "downloaded" or "cancelled".
  async saveFile(name, mime, bytes) {
    const type = mime || 'application/octet-stream';
    try {
      const file = new File([bytes], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: name });
        return 'shared';
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return 'cancelled';
    }
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    return 'downloaded';
  },

  openUrl(url) { window.open(url, '_blank', 'noopener'); },

  // ---- metronome click ----
  tick() {
    try {
      const ctx = melodio.audio || (melodio.audio = new (window.AudioContext || window.webkitAudioContext)());
      if (ctx.state === 'suspended') ctx.resume();
      const t = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = 1500;
      gain.gain.setValueAtTime(0.6, t);
      gain.gain.exponentialRampToValueAtTime(0.001, t + 0.05);
      osc.connect(gain).connect(ctx.destination);
      osc.start(t);
      osc.stop(t + 0.06);
    } catch (e) {}
  },

  // ---- keep the screen on (stage mode) ----
  async keepScreenOn(on) {
    try {
      if (on) {
        if (!melodio.wakeLock && navigator.wakeLock) melodio.wakeLock = await navigator.wakeLock.request('screen');
      } else if (melodio.wakeLock) {
        await melodio.wakeLock.release();
        melodio.wakeLock = null;
      }
    } catch (e) {}
  },
};

// The screen lock is dropped when the app goes to the background; take it again on return
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && melodio.wakeLock) {
    melodio.wakeLock = null;
    melodio.keepScreenOn(true);
  }
});

globalThis.melodio = melodio;
