// IndexedDB storage: sessions / segments / slide blobs.
// Used by the service worker (writes while recording) and the side panel
// (reads, export, delete). Model-pack caching is Builder B's store, not here.

export const MAX_SLIDES_PER_SESSION = 600; // ~2h class, unique slide / 12s
export const MAX_SEGMENTS_PER_SESSION = 20000;

const DB_NAME = 'darsnegar';
const DB_VERSION = 1;

let dbPromise = null;

export class QuotaError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuotaError';
  }
}

function wrapError(err) {
  if (err?.name === 'QuotaExceededError') {
    return new QuotaError(
      'فضای ذخیره‌سازی پر شده است. یک جلسه‌ی قدیمی را حذف کن. (Storage quota exceeded — delete an old session.)',
    );
  }
  return err instanceof Error ? err : new Error(String(err));
}

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('sessions')) {
        db.createObjectStore('sessions', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('segments')) {
        const s = db.createObjectStore('segments', { keyPath: 'id' });
        s.createIndex('bySession', 'sessionId', { unique: false });
      }
      if (!db.objectStoreNames.contains('slides')) {
        const s = db.createObjectStore('slides', { keyPath: 'id' });
        s.createIndex('bySession', 'sessionId', { unique: false });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // If another context upgrades the DB, close so it is not blocked.
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbPromise = null;
      reject(wrapError(req.error));
    };
  });
  return dbPromise;
}

function tx(storeNames, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const transaction = db.transaction(storeNames, mode);
        let result;
        transaction.oncomplete = () => resolve(result);
        transaction.onerror = () => reject(wrapError(transaction.error));
        transaction.onabort = () => reject(wrapError(transaction.error ?? new Error('transaction aborted')));
        try {
          result = fn(transaction);
        } catch (err) {
          transaction.abort();
          reject(wrapError(err));
        }
      }),
  );
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(wrapError(req.error));
  });
}

/**
 * Origin + path only. Class links carry join tokens in query/fragment;
 * they must never reach a stored session or an exported study pack.
 * Returns null for non-http(s) or unparseable URLs.
 */
export function sanitizeSourceUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return url.origin + url.pathname;
}

/**
 * Near-uniform black frame: likely a DRM/protected player (or a genuinely
 * black screen), not a slide. Flagged so export/panel warn instead of
 * presenting a black rectangle as slide content. Mean/std are 0-255
 * grayscale stats over the 16x16 hash grid.
 */
export function isLikelyBlack(mean, std) {
  return Number.isFinite(mean) && Number.isFinite(std) && mean <= 10 && std <= 8;
}

/** Slide metadata projection (no blob); old records default to periodic. */
export function slideMetaFromRecord(record) {
  const {
    id, sessionId, tMs, hash, meanLuminance, width, height,
    reason, segmentId, segmentIds, keywords, sources, likelyBlack,
    importantAtMs, lastImportantAtMs, partialText, detectedAtMs, partialTStart,
  } = record;
  return {
    id,
    sessionId,
    tMs,
    hash,
    meanLuminance: meanLuminance ?? null,
    width,
    height,
    reason: reason ?? 'periodic',
    segmentId: segmentId ?? null,
    segmentIds: segmentIds ?? [],
    keywords: keywords ?? [],
    sources: sources ?? [],
    likelyBlack: !!likelyBlack,
    importantAtMs: importantAtMs ?? null,
    lastImportantAtMs: lastImportantAtMs ?? null,
    partialText: partialText ?? null,
    detectedAtMs: detectedAtMs ?? null,
    partialTStart: partialTStart ?? null,
  };
}

// ---- sessions ----

export function putSession(session) {
  return tx(['sessions'], 'readwrite', (t) => t.objectStore('sessions').put(session));
}

export async function getSession(id) {
  const db = await openDb();
  return requestToPromise(db.transaction('sessions').objectStore('sessions').get(id));
}

export async function listSessions() {
  const db = await openDb();
  const all = await requestToPromise(db.transaction('sessions').objectStore('sessions').getAll());
  return all.sort((a, b) => b.startedAt - a.startedAt);
}

export async function updateSession(id, patch) {
  const existing = await getSession(id);
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  await putSession(updated);
  return updated;
}

// ---- segments ----

export function putSegment(segment) {
  return tx(['segments'], 'readwrite', (t) => t.objectStore('segments').put(segment));
}

export async function getSegment(id) {
  const db = await openDb();
  return requestToPromise(db.transaction('segments').objectStore('segments').get(id));
}

export async function getSegments(sessionId) {
  const db = await openDb();
  const rows = await requestToPromise(
    db.transaction('segments').objectStore('segments').index('bySession').getAll(sessionId),
  );
  return rows.sort((a, b) => a.tStart - b.tStart || a.seq - b.seq);
}

/** Rewrite flagged/keywords for many segments (after keyword-list edit). */
export function putSegments(segments) {
  return tx(['segments'], 'readwrite', (t) => {
    const store = t.objectStore('segments');
    for (const seg of segments) store.put(seg);
  });
}

// ---- slides ----

export function putSlide(slide) {
  return tx(['slides'], 'readwrite', (t) => t.objectStore('slides').put(slide));
}

export async function getSlides(sessionId) {
  const db = await openDb();
  const rows = await requestToPromise(
    db.transaction('slides').objectStore('slides').index('bySession').getAll(sessionId),
  );
  return rows.sort((a, b) => a.tMs - b.tMs);
}

// ---- delete / usage ----

export async function deleteSession(sessionId) {
  // Key-cursor delete: walk primary keys via the bySession index and delete
  // by key. Slide blobs are never loaded into memory just to be deleted.
  await tx(['sessions', 'segments', 'slides'], 'readwrite', (t) => {
    t.objectStore('sessions').delete(sessionId);
    for (const storeName of ['segments', 'slides']) {
      const store = t.objectStore(storeName);
      const req = store.index('bySession').openKeyCursor(IDBKeyRange.only(sessionId));
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        cursor.continue();
      };
      req.onerror = () => t.abort();
    }
  });
}

export async function storageEstimate() {
  if (!navigator.storage?.estimate) return null;
  try {
    const { usage, quota } = await navigator.storage.estimate();
    return { usage: usage ?? 0, quota: quota ?? 0 };
  } catch {
    return null;
  }
}

export async function getSlide(id) {
  const db = await openDb();
  return requestToPromise(db.transaction('slides').objectStore('slides').get(id));
}

/** Slide metadata without retaining blobs (thumbnails load blobs on demand). */
export async function getSlideMetas(sessionId) {
  const db = await openDb();
  const metas = await new Promise((resolve, reject) => {
    const out = [];
    const req = db
      .transaction('slides')
      .objectStore('slides')
      .index('bySession')
      .openCursor(IDBKeyRange.only(sessionId));
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        resolve(out);
        return;
      }
      out.push(slideMetaFromRecord(cursor.value));
      cursor.continue();
    };
    req.onerror = () => reject(wrapError(req.error));
  });
  return metas.sort((a, b) => a.tMs - b.tMs);
}
