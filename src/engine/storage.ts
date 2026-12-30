import { calibrateBox } from './three/boxGeometry';
import { cleanSession } from './privacy';
import { restoreBlankTemplate } from './gemini/template';
import { validatedSavedCutout } from './gemini/perception';
import { mockupName } from './gemini/placementMasks';
/**
 * Local-only persistence:
 * - Gemini API key lives strictly in localStorage (never leaves the user's browser except directly to Google API).
 * - IndexedDB stores every editable project directly, including shared Blobs. The list and its pictures
 *   live in a separate store, so opening History never reads the projects.
 */

import type { AspectRatioOption, TargetResolution, MockupProject } from '../types/mockup';
import { describeProject, type HistoryItem, type HistoryPicture } from './history';

type CachedSessionKind = 'studio' | 'select_variation';

export interface CachedSelectionSession {
  aspectRatio: AspectRatioOption;
  targetResolution: TargetResolution;
  selectedVariationId?: number | null; // Older single-selection sessions
  selectedVariationIds?: number[];
  tiles: Array<{ id: number; blob: Blob; width: number; height: number }>;
  savedAt: number;
}

// Keep the original storage names so the app can reopen existing sessions and API keys.
const API_KEY_STORAGE = 'mockup_creator_gemini_api_key_v1';
const DB_NAME = 'mockup_creator_cache_v1';
const STORE_NAME = 'sessions';
const HISTORY = 'history';
const PROJECTS = 'projects';
/** The list with its small pictures. Each artwork has its own key, so showing the list never reads them. */
const RECENT = 'recent_artworks';
const recentKey = (id: string) => `recent_artwork:${id}`;
const MAX_RECENT = 8;

export interface RecentArtwork { id: string; thumb: Blob }

export function loadLocalApiKey(): string {
  try {
    return localStorage.getItem(API_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

export function saveLocalApiKey(key: string): void {
  try {
    const trimmed = key.trim();
    if (trimmed) {
      localStorage.setItem(API_KEY_STORAGE, trimmed);
    } else {
      localStorage.removeItem(API_KEY_STORAGE);
    }
  } catch {
    // Ignore private-mode storage restrictions
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 3);
    req.onupgradeneeded = ({ oldVersion }) => {
      const db = req.result;
      if (oldVersion < 3) {
        db.createObjectStore(HISTORY, { keyPath: 'id' });
        db.createObjectStore(PROJECTS);
      }
      if (!oldVersion) db.createObjectStore(STORE_NAME);
      if (oldVersion !== 1) return;
      // Upgrade both sessions atomically, even if only one will be reopened.
      const store = req.transaction!.objectStore(STORE_NAME);
      for (const key of ['last_scene', 'last_variations']) {
        const old = store.get(key);
        old.onsuccess = () => {
          if (old.result instanceof Blob) store.put(true, 'legacy_archive');
          else if (old.result) store.put(cleanSession(old.result), key);
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
  });
}

/** Resolves once the data is on disk. Running out of space aborts the transaction, so the caller hears about it. */
async function transact<T>(
  stores: string[], mode: IDBTransactionMode, run: (tx: IDBTransaction, done: (value: T) => void) => void,
): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      let result: T | undefined;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error('Storage unavailable.'));
      run(tx, value => { result = value; });
    });
  } finally {
    db.close();
  }
}

/** With `onlyIfNew`, a file whose photos are already in History waits for its first edit. */
export async function saveProject(id: string, project: MockupProject, { onlyIfNew = false, latest = true } = {}) {
  await transact([HISTORY, PROJECTS, STORE_NAME], 'readwrite', tx => {
    const history = tx.objectStore(HISTORY);
    const all = history.getAll();
    all.onsuccess = () => {
      const items = all.result as HistoryItem[];
      const known = (item: HistoryItem) => item.id !== id && !item.deletedAt
        && project.scenes.every(scene => item.sceneIds.includes(scene.id));
      if (onlyIfNew && items.some(known)) return;
      history.put(describeProject(id, project, items.find(item => item.id === id)));
      tx.objectStore(PROJECTS).put(cleanSession(project), id);
      if (latest) tx.objectStore(STORE_NAME).put('studio' as CachedSessionKind, 'last_session_kind');
    };
  });
}

/** Saves all of them or none, and only while History is empty. Deleted mockups still count until erased. */
export function saveFirstProjects(projects: [id: string, project: MockupProject][]) {
  return transact([HISTORY, PROJECTS], 'readwrite', tx => {
    const history = tx.objectStore(HISTORY);
    const count = history.count();
    count.onsuccess = () => {
      if (count.result) return;
      for (const [id, project] of projects) {
        history.put(describeProject(id, project));
        tx.objectStore(PROJECTS).put(cleanSession(project), id);
      }
    };
  });
}

export async function listHistory(): Promise<HistoryItem[]> {
  return await transact<HistoryItem[]>([HISTORY], 'readonly', (tx, done) => {
    const all = tx.objectStore(HISTORY).getAll();
    all.onsuccess = () => done(all.result);
  }) ?? [];
}

function updateItem(id: string, change: (item: HistoryItem) => HistoryItem | undefined) {
  return transact([HISTORY], 'readwrite', tx => {
    const history = tx.objectStore(HISTORY);
    const current = history.get(id);
    current.onsuccess = () => {
      const next = current.result && change(current.result);
      if (next) history.put(next);
    };
  });
}

/** A picture finished after a newer save is dropped. The next pass renders that save. */
export function saveHistoryPicture(id: string, picture: HistoryPicture) {
  return updateItem(id, item => item.revision === picture.revision ? { ...item, picture } : undefined);
}

export function setHistoryDeleted(id: string, deleted: boolean) {
  return updateItem(id, item => item.erased ? undefined : { ...item, deletedAt: deleted ? Date.now() : undefined });
}

/** Erases mockups whose Undo has expired, including any left behind by a closed tab.
 * With `report`, a synced mockup leaves a record until the account has deleted it too. */
export function eraseDeleted(before: number, report = false) {
  return transact([HISTORY, PROJECTS], 'readwrite', tx => {
    const history = tx.objectStore(HISTORY);
    const all = history.getAll();
    all.onsuccess = () => {
      for (const item of all.result as HistoryItem[]) {
        const { id, deletedAt, synced } = item;
        if (!deletedAt || deletedAt > before) continue;
        if (report && synced) history.put({ ...item, picture: undefined, erased: true });
        else history.delete(id);
        tx.objectStore(PROJECTS).delete(id);
      }
    };
  });
}

/** The entry exactly as saved, for the account. */
export function readEntry(id: string) {
  return transact<{ item: HistoryItem; project: MockupProject }>([HISTORY, PROJECTS], 'readonly', (tx, done) => {
    const item = tx.objectStore(HISTORY).get(id);
    const project = tx.objectStore(PROJECTS).get(id);
    project.onsuccess = () => { if (item.result && project.result) done({ item: item.result, project: project.result }); };
  });
}

/** Writes a version from the account unless this copy changed meanwhile. */
export async function replaceEntry(item: HistoryItem, project: MockupProject, expected: string | undefined) {
  return await transact<boolean>([HISTORY, PROJECTS], 'readwrite', (tx, done) => {
    const history = tx.objectStore(HISTORY);
    const current = history.get(item.id);
    current.onsuccess = () => {
      if (current.result?.revision !== expected) return done(false);
      history.put(item);
      tx.objectStore(PROJECTS).put(project, item.id);
      done(true);
    };
  }) ?? false;
}

export async function removeEntry(id: string, revision: string) {
  await transact([HISTORY, PROJECTS], 'readwrite', tx => {
    const current = tx.objectStore(HISTORY).get(id);
    current.onsuccess = () => {
      if (current.result?.revision !== revision) return;
      tx.objectStore(HISTORY).delete(id);
      tx.objectStore(PROJECTS).delete(id);
    };
  });
}

export async function markSynced(id: string, synced: string) {
  await updateItem(id, item => ({ ...item, synced }));
}

/** Another account knows nothing about these copies. */
export async function forgetSynced() {
  await transact([HISTORY], 'readwrite', tx => {
    const history = tx.objectStore(HISTORY);
    const all = history.getAll();
    all.onsuccess = () => {
      for (const { synced, ...item } of all.result as HistoryItem[]) {
        if (item.erased) history.delete(item.id);
        else if (synced) history.put(item);
      }
    };
  });
}

export async function listRecentArtworks(): Promise<RecentArtwork[]> {
  return await transact<RecentArtwork[]>([STORE_NAME], 'readonly', (tx, done) => {
    const list = tx.objectStore(STORE_NAME).get(RECENT);
    list.onsuccess = () => done(list.result);
  }) ?? [];
}

/** Puts it first and drops the oldest past the limit. Returns the new list. */
export async function saveRecentArtwork(artwork: RecentArtwork, blob: Blob): Promise<RecentArtwork[]> {
  return await transact<RecentArtwork[]>([STORE_NAME], 'readwrite', (tx, done) => {
    const store = tx.objectStore(STORE_NAME);
    const list = store.get(RECENT);
    list.onsuccess = () => {
      const before = (list.result ?? []) as RecentArtwork[];
      const known = before.find(item => item.id === artwork.id);
      const all = [known ?? artwork, ...before.filter(item => item !== known)];
      if (!known) store.put(blob, recentKey(artwork.id));
      for (const { id } of all.splice(MAX_RECENT)) store.delete(recentKey(id));
      store.put(all, RECENT);
      done(all);
    };
  }) ?? [];
}

export function readRecentArtwork(id: string) {
  return transact<Blob>([STORE_NAME], 'readonly', (tx, done) => {
    const artwork = tx.objectStore(STORE_NAME).get(recentKey(id));
    artwork.onsuccess = () => done(artwork.result);
  });
}

/** Removes every mockup the account holds, samples and recent artworks. Returns how many had to stay. */
export async function removeSynced() {
  return await transact<number>([HISTORY, PROJECTS, STORE_NAME], 'readwrite', (tx, done) => {
    const history = tx.objectStore(HISTORY);
    const all = history.getAll();
    all.onsuccess = () => {
      const items = all.result as HistoryItem[];
      const safe = items.filter(item => (item.deletedAt ? !item.synced : item.synced === item.revision) || (item.id.startsWith('sample-') && !item.edited));
      // All or nothing: a half-emptied History would look like lost work.
      if (safe.length === items.length) {
        for (const { id } of safe) {
          history.delete(id);
          tx.objectStore(PROJECTS).delete(id);
        }
        const sessions = tx.objectStore(STORE_NAME);
        sessions.delete(RECENT);
        sessions.delete(IDBKeyRange.bound(recentKey(''), recentKey('\uffff')));
      }
      done(items.length - safe.length);
    };
  }) ?? 0;
}

export async function loadProject(id: string): Promise<MockupProject> {
  const project = await transact<MockupProject>([PROJECTS], 'readonly', (tx, done) => {
    const saved = tx.objectStore(PROJECTS).get(id);
    saved.onsuccess = () => done(saved.result);
  });
  if (!project) throw new Error('This mockup is no longer in History.');
  await refreshLayers(project);
  return project;
}

/** Bring projects saved by earlier versions up to date. */
async function refreshLayers(project: MockupProject) {
  for (const scene of project.scenes) {
    const { layers } = scene;
    if (scene.geometryMode === 'multi_face_3d') {
      scene.surfaces = calibrateBox(scene.surfaces, scene.masterWidth, scene.masterHeight);
    }
    layers.objectMaskBlob = await validatedSavedCutout(layers.maskBlob, layers.objectMaskBlob, layers.perception);
    if (!layers.objectMaskBlob) {
      delete layers.objectMaskUrl;
      delete layers.objectBbox;
      scene.transparentBg = false;
    }
    layers.masterBlob = await restoreBlankTemplate(layers.masterBlob, layers.maskBlob, layers.perception, layers.objectMaskBlob);
  }
}

/** Earlier versions kept one project. Move it into History before removing the old copy. */
export async function adoptLastSession() {
  const read = () => transact<Blob | MockupProject>([STORE_NAME], 'readonly', (tx, done) => {
    const last = tx.objectStore(STORE_NAME).get('last_scene');
    last.onsuccess = () => done(last.result);
  });
  let last = await read();
  if (!last) return;
  if (last instanceof Blob) {
    const db = await openDb();
    try { await upgradeArchive(db); } finally { db.close(); }
    const { importMockupProject } = await import('./mockupArchive');
    const { releaseSceneUrls } = await import('./project');
    last = await importMockupProject((await read()) as Blob);
    for (const scene of last.scenes) releaseSceneUrls(scene, []);
  }
  for (const scene of last.scenes) {
    const analysis = scene.layers.perception?.analysis;
    if (analysis && scene.name === 'studio-mockup') scene.name = mockupName(analysis);
  }
  // The photo id keeps this to one entry if two tabs migrate at once.
  await saveProject(last.scenes[0].id, last, { latest: false });
  await transact([STORE_NAME], 'readwrite', tx => { tx.objectStore(STORE_NAME).delete('last_scene'); });
}

export async function cacheLastSelectionSession(session: CachedSelectionSession): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(cleanSession(session), 'last_variations');
      store.put('select_variation' as CachedSessionKind, 'last_session_kind');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Cache is best-effort
  }
}

export async function loadCachedSelectionSession(): Promise<CachedSelectionSession | null> {
  try {
    const db = await openDb();
    const result = await new Promise<CachedSelectionSession | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get('last_variations');
      req.onsuccess = () => resolve((req.result as CachedSelectionSession) || null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    return result;
  } catch {
    return null;
  }
}

// Pre-structured-clone sessions contained a PNG + ZIP. Convert without touching
// the user's files. Keep the old copy on decoding failures or a concurrent edit.
async function upgradeArchive(db: IDBDatabase) {
  const old = await new Promise<Blob | undefined>((resolve, reject) => {
    const store = db.transaction(STORE_NAME).objectStore(STORE_NAME);
    const flag = store.get('legacy_archive');
    flag.onerror = () => reject(flag.error);
    flag.onsuccess = () => {
      if (!flag.result) return resolve(undefined);
      const req = store.get('last_scene');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    };
  });
  if (!(old instanceof Blob)) return;
  const { scrubLegacyArchive } = await import('./mockupArchive');
  const cleaned = await scrubLegacyArchive(old);
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const flag = store.get('legacy_archive');
    flag.onsuccess = () => {
      if (flag.result) {
        store.put(cleaned, 'last_scene');
        store.delete('legacy_archive');
      }
    };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

/** Generated previews that were never opened in Studio. They cost a request, so they stay recoverable. */
export async function hasPendingSelection(): Promise<boolean> {
  try {
    return await transact<boolean>([STORE_NAME], 'readonly', (tx, done) => {
      const store = tx.objectStore(STORE_NAME);
      const kind = store.get('last_session_kind');
      const saved = store.getKey('last_variations');
      saved.onsuccess = () => done(kind.result === 'select_variation' && saved.result !== undefined);
    }) ?? false;
  } catch {
    return false;
  }
}
