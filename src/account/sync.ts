import { uniqueName, type HistoryItem, type HistoryPicture } from '../engine/history';
import type { MockupProject } from '../types/mockup';
import { contentName, packProject, unpackProject } from './pack';

/** One mockup in the account. Files are listed so unused ones can be found later. */
export interface RemoteMockup {
  id: string;
  revision: string;
  item: Pick<HistoryItem, 'name' | 'createdAt' | 'sceneIds' | 'palette' | 'transparent'>;
  project: string;
  files: string[];
  picture: { revision: string; width: number; height: number; full: string; thumb: string } | null;
  deleted: boolean;
}

export interface Cloud {
  list(): Promise<RemoteMockup[]>;
  /** Writes only if the account still holds `expected`. Null means the mockup must not exist yet. */
  commit(mockup: RemoteMockup, expected: string | null): Promise<boolean>;
  put(name: string, blob: Blob): Promise<void>;
  get(name: string): Promise<Blob>;
}

export interface Local {
  list(): Promise<HistoryItem[]>;
  read(id: string): Promise<{ item: HistoryItem; project: MockupProject } | undefined>;
  /** Writes only if this browser still holds `expected`. */
  replace(item: HistoryItem, project: MockupProject, expected: string | undefined): Promise<boolean>;
  remove(id: string, revision: string): Promise<void>;
  markSynced(id: string, revision: string): Promise<void>;
  savePicture(id: string, picture: HistoryPicture): Promise<unknown>;
  /** Open for editing here or in another tab, so it must not change underneath. */
  isOpen(id: string): Promise<boolean>;
}

/** Stops a pass at once: no connection, no access, or logged out. */
export class SyncStopped extends Error {
  constructor(readonly reason: 'offline' | 'denied' | 'out') { super(reason); }
}

export interface SyncResult { failed: number; changed: boolean; conflicts: number; waiting: number }

const untouchedSample = (item: HistoryItem) => item.id.startsWith('sample-') && !item.edited;

/**
 * Compares both lists and settles each difference. `item.synced` is the account revision this copy came from,
 * so a mockup has unsent edits when its own revision differs. Every write states what it expects to replace:
 * if another computer was faster, nothing is written and the next pass looks again.
 */
export async function syncHistory(cloud: Cloud, local: Local, onProgress: (done: number, total: number) => void = () => {}): Promise<SyncResult> {
  const remotes = await cloud.list();
  const items = await local.list();
  const result: SyncResult = { failed: 0, changed: false, conflicts: 0, waiting: 0 };
  const stored = new Set(remotes.flatMap(({ project, files, picture }) => [project, ...files, ...picture ? [picture.full, picture.thumb] : []]));
  const names = (except: RemoteMockup) => [...items, ...remotes.filter(r => r !== except).map(r => r.item)].map(item => item.name);

  const put = async (name: string, blob: Blob) => {
    if (stored.has(name)) return;
    await cloud.put(name, blob);
    stored.add(name);
  };
  const get = async (name: string) => {
    const blob = await cloud.get(name);
    if (await contentName(blob) !== name) throw new Error('A file arrived damaged.');
    return blob;
  };
  const send = async (item: HistoryItem, project: MockupProject, expected: string | null) => {
    const packed = await packProject(project);
    for (const [name, blob] of packed.files) await put(name, blob);
    let picture: RemoteMockup['picture'] = null;
    if (item.picture?.revision === item.revision) {
      const { revision, width, height, full, thumb } = item.picture;
      picture = { revision, width, height, full: await contentName(full), thumb: await contentName(thumb) };
      await put(picture.full, full);
      await put(picture.thumb, thumb);
    }
    const { id, revision, name, createdAt, sceneIds, palette, transparent } = item;
    const files = [...packed.files.keys()].filter(file => file !== packed.project);
    return cloud.commit({ id, revision, item: { name, createdAt, sceneIds, palette, transparent },
      project: packed.project, files, picture, deleted: false }, expected);
  };
  const receive = async (remote: RemoteMockup, have?: MockupProject) => {
    // An edit elsewhere rarely changes the photos, so reuse the ones already here.
    const here = have ? (await packProject(have)).files : new Map<string, Blob>();
    const project = await unpackProject(await get(remote.project), async name => here.get(name) ?? get(name));
    const picture = remote.picture?.revision === remote.revision ? await receivePicture(remote.picture) : undefined;
    const item: HistoryItem = { id: remote.id, revision: remote.revision, ...remote.item, synced: remote.revision, edited: true, picture };
    return { item, project };
  };
  const receivePicture = async (picture: NonNullable<RemoteMockup['picture']>): Promise<HistoryPicture> => {
    const image = async (name: string) => new Blob([await get(name)], { type: 'image/webp' });
    return { ...picture, full: await image(picture.full), thumb: await image(picture.thumb) };
  };
  const upload = async (id: string, expected: string | null) => {
    const entry = await local.read(id);
    if (!entry || entry.item.deletedAt) return;
    if (await send(entry.item, entry.project, expected)) await local.markSynced(id, entry.item.revision);
    else result.waiting++;
  };
  const download = async (remote: RemoteMockup, expected: string | undefined) => {
    if (await local.isOpen(remote.id)) { result.waiting++; return; }
    const before = expected ? await local.read(remote.id) : undefined;
    const { item, project } = await receive(remote, before?.project);
    // Show the previous picture until the new one is rendered, as after an edit made here.
    item.picture ??= before?.item.picture;
    if (!await local.isOpen(remote.id) && await local.replace(item, project, expected)) result.changed = true;
    else result.waiting++;
  };
  /** Both sides changed. The account's version becomes a separate mockup, then this one takes its place. */
  const keepBoth = async (remote: RemoteMockup) => {
    const id = `${remote.id.slice(0, 80)}-${remote.revision.slice(0, 8)}`;
    if (!remotes.some(r => r.id === id) && !items.some(item => item.id === id)) {
      const copy = await receive(remote);
      const name = uniqueName(remote.item.name, names(remote));
      const scene = copy.project.scenes.find(s => s.id === copy.project.activeSceneId) ?? copy.project.scenes[0];
      scene.name = name;
      // The id repeats if this is interrupted, so trying again cannot add a second copy.
      Object.assign(copy.item, { id, name, synced: undefined });
      if (await send(copy.item, copy.project, null)) copy.item.synced = copy.item.revision;
      await local.replace(copy.item, copy.project, undefined);
      result.changed = true;
      result.conflicts++;
    }
    await upload(remote.id, remote.revision);
  };

  const jobs: (() => Promise<void>)[] = [];
  const mine = new Map(items.map(item => [item.id, item]));
  const theirs = new Map(remotes.map(remote => [remote.id, remote]));
  for (const id of new Set([...mine.keys(), ...theirs.keys()])) {
    const item = mine.get(id);
    const remote = theirs.get(id);
    if (!item) {
      if (remote && !remote.deleted) jobs.push(() => download(remote, undefined));
      continue;
    }
    if (item.erased) {
      jobs.push(async () => {
        if (remote && !remote.deleted) {
          // Edited elsewhere since: the edit wins over the delete.
          if (remote.revision !== item.synced) return download(remote, item.revision);
          if (!await cloud.commit({ ...remote, deleted: true }, remote.revision)) { result.waiting++; return; }
        }
        await local.remove(id, item.revision);
      });
      continue;
    }
    if (item.deletedAt) continue; // Undo is still available.
    if (!remote) {
      // Also covers an emptied account: this copy is sent again, never deleted.
      if (!untouchedSample(item)) jobs.push(() => upload(id, null));
      continue;
    }
    const same = item.revision === remote.revision;
    const clean = same || item.revision === item.synced || untouchedSample(item);
    if (remote.deleted) {
      if (!clean) jobs.push(() => upload(id, remote.revision));
      else jobs.push(async () => {
        if (await local.isOpen(id)) { result.waiting++; return; }
        await local.remove(id, item.revision);
        result.changed = true;
      });
    } else if (same) {
      if (item.synced !== item.revision) jobs.push(() => local.markSynced(id, item.revision));
      const { picture } = remote;
      if (picture?.revision === remote.revision && item.picture?.revision !== item.revision) {
        jobs.push(async () => { await local.savePicture(id, await receivePicture(picture)); result.changed = true; });
      } else if (picture?.revision !== remote.revision && item.picture?.revision === item.revision) {
        jobs.push(() => upload(id, remote.revision));
      }
    } else if (clean) jobs.push(() => download(remote, item.revision));
    else if (item.synced === remote.revision) jobs.push(() => upload(id, remote.revision));
    else jobs.push(() => keepBoth(remote));
  }

  let done = 0;
  for (const job of jobs) {
    onProgress(done, jobs.length);
    try {
      await job();
    } catch (error) {
      if (error instanceof SyncStopped) throw error;
      if (error instanceof DOMException && error.name === 'QuotaExceededError') throw error;
      result.failed++; // One damaged mockup must not hold back the others.
    }
    done++;
  }
  return result;
}
