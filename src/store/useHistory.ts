import { create } from 'zustand';
import { newestFirst, type HistoryItem } from '../engine/history';
import { releaseSceneUrls, restoreProjectUrls } from '../engine/project';
import {
  adoptLastSession, eraseDeleted, hasPendingSelection, listHistory, loadProject, saveHistoryPicture, setHistoryDeleted,
} from '../engine/storage';
import type { MockupProject } from '../types/mockup';
import { requestSync, signedIn } from './useAccount';
import { ACTION_NOTICE_MS, notify } from './useNotificationStore';
import { beginLoad, flushHistory, stageSettled, useAppStore } from './useAppStore';

export type HistoryView = 'grid' | 'list';
const VIEW_KEY = 'mockup_vision_history_view';

function savedView(): HistoryView {
  try { return localStorage.getItem(VIEW_KEY) === 'list' ? 'list' : 'grid'; } catch { return 'grid'; }
}

interface HistoryState {
  /** Newest first. Null until the first read. */
  items: HistoryItem[] | null;
  selectedId: string | null;
  openingId: string | null;
  pendingSelection: boolean;
  /** Revisions whose picture could not be made. Tried again on the next visit. */
  failed: string[];
  view: HistoryView;
  /** Kept while a mockup is open, reset on every visit from Home. */
  scrollTop: number;
}

export const useHistory = create<HistoryState>(() => ({
  items: null, selectedId: null, openingId: null, pendingSelection: false, failed: [], view: savedView(), scrollTop: 0,
}));

export function setHistoryView(view: HistoryView) {
  useHistory.setState({ view });
  try { localStorage.setItem(VIEW_KEY, view); } catch { /* Private mode */ }
}

export function selectHistoryItem(selectedId: string) {
  if (useHistory.getState().selectedId !== selectedId) useHistory.setState({ selectedId });
}

// Holding the image keeps it loaded, so the cards show at once when the list comes back.
const images = new Map<Blob, HTMLImageElement>();
export function pictureImage(blob: Blob) {
  let image = images.get(blob);
  if (!image) {
    image = new Image();
    image.src = URL.createObjectURL(blob);
    images.set(blob, image);
  }
  return image;
}

function show(found: HistoryItem[]) {
  const { items: before, selectedId } = useHistory.getState();
  const known = new Map(before?.map(item => [item.id, item]));
  // Each read returns new blobs. Keep the ones on screen so unchanged pictures never reload.
  const items = newestFirst(found.filter(item => !item.deletedAt)).map(item => {
    const old = known.get(item.id)?.picture;
    return old && old.revision === item.picture?.revision ? { ...item, picture: old } : item;
  });
  const blobs = new Set(items.flatMap(({ picture }) => picture ? [picture.full, picture.thumb] : []));
  for (const [blob, image] of images) {
    if (blobs.has(blob)) continue;
    URL.revokeObjectURL(image.src);
    images.delete(blob);
  }
  useHistory.setState({ items, selectedId: items.some(item => item.id === selectedId) ? selectedId : items[0]?.id ?? null });
}

export async function refreshHistory() {
  await flushHistory();
  try {
    await adoptLastSession().catch(() => notify('The last mockup from an earlier version could not be added to History.', 'error'));
    await eraseDeleted(Date.now() - 2 * ACTION_NOTICE_MS, signedIn());
    await import('../engine/samples').then(({ addSamples }) => addSamples()).catch(() => { /* Optional */ });
    const [items, pendingSelection] = await Promise.all([listHistory(), hasPendingSelection()]);
    useHistory.setState({ pendingSelection, failed: [] });
    show(items);
  } catch {
    useHistory.setState({ items: useHistory.getState().items ?? [] });
    notify('This browser does not allow History. Download your mockups to keep them.', 'error');
    return;
  }
  void renderPictures();
  requestSync();
}

/** The account changed the stored list. */
export async function reloadHistory() {
  show(await listHistory());
  void renderPictures();
}

// Pictures are rendered outside Studio, one at a time, so they never compete with editing.
const idle = () => ['home', 'history'].includes(useAppStore.getState().stage) && !useAppStore.getState().exportOpen;
let rendering = false;
async function renderPictures() {
  if (rendering) return;
  rendering = true;
  let rendered = false;
  try {
    while (await stageSettled(), idle()) {
      const { items, selectedId, failed } = useHistory.getState();
      const waiting = items?.filter(item => item.picture?.revision !== item.revision && !failed.includes(item.revision)) ?? [];
      const next = waiting.find(item => item.id === selectedId) ?? waiting[0];
      if (!next) return;
      try {
        const { renderHistoryPicture } = await import('../engine/historyPicture');
        const picture = await renderHistoryPicture(await loadProject(next.id), next.revision);
        await saveHistoryPicture(next.id, picture);
        rendered = true;
      } catch {
        useHistory.setState(s => ({ failed: [...s.failed, next.revision] }));
      }
      show(await listHistory());
    }
  } catch {
    // The next visit tries again.
  } finally {
    rendering = false;
    if (rendered) requestSync();
  }
}

/** Studio shows the artwork in its first frame when the browser has already decoded it. */
function decodeArtwork(project: MockupProject) {
  const scene = project.scenes.find(s => s.id === project.activeSceneId) ?? project.scenes[0];
  return Promise.allSettled(scene.surfaces.flatMap(s => s.elements).filter(el => el.media.kind === 'image').map(el => {
    const image = new Image();
    image.src = el.media.objectUrl;
    return image.decode();
  }));
}

/** `exporting` opens the export menu over the list. Otherwise the mockup opens in Studio. */
export async function openHistoryItem(id: string, exporting = false) {
  const app = useAppStore.getState();
  const item = useHistory.getState().items?.find(item => item.id === id);
  // A trimmed cutout or an outdated picture would not line up with the first frame.
  const ready = item && !item.transparent && item.picture?.revision === item.revision;
  const history = { id, exporting, picture: ready ? { full: pictureImage(item.picture!.full).src, thumb: pictureImage(item.picture!.thumb) } : null };
  useHistory.setState({ selectedId: id });
  if (app.projectId === id && app.scene) {
    useAppStore.setState({ openingPicture: history.picture });
    if (exporting) app.setExportOpen(true);
    else {
      // The same selection as a first open.
      app.setActiveSurfaceId(app.scene.surfaces[0]?.id ?? 1);
      app.setStage('studio');
    }
    return;
  }
  const current = beginLoad();
  useHistory.setState({ openingId: id });
  try {
    await flushHistory();
    const project = restoreProjectUrls(await loadProject(id));
    if (!exporting) await decodeArtwork(project);
    if (current()) app.openProjectInStudio(project, { history });
    else for (const scene of project.scenes) releaseSceneUrls(scene, []);
  } catch (error) {
    if (current()) app.setErrorMessage(error instanceof Error ? error.message : 'Could not open this mockup.');
  } finally {
    if (useHistory.getState().openingId === id) useHistory.setState({ openingId: null });
  }
}

export async function deleteHistoryItem(id: string) {
  const { items, selectedId } = useHistory.getState();
  const index = items?.findIndex(item => item.id === id) ?? -1;
  if (!items || index < 0) return;
  const next = selectedId === id ? items[index + 1] ?? items[index - 1] : undefined;
  try {
    await flushHistory();
    await setHistoryDeleted(id, true);
    if (next) useHistory.setState({ selectedId: next.id });
    show(await listHistory());
  } catch {
    notify('Could not delete this mockup. Try again.', 'error');
    return;
  }
  const timer = window.setTimeout(() => void eraseDeleted(Date.now() - ACTION_NOTICE_MS, signedIn()).then(() => requestSync()).catch(() => {}), ACTION_NOTICE_MS + 500);
  notify('Mockup deleted', 'info', { label: 'Undo', run: () => {
    window.clearTimeout(timer);
    void setHistoryDeleted(id, false).then(listHistory).then(found => {
      useHistory.setState({ selectedId: id });
      show(found);
    }).catch(() => notify('Could not restore this mockup.', 'error'));
  } });
}
