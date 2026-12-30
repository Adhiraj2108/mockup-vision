import type { AmbientPalette, MockupProject } from '../types/mockup';
import { hasCutout } from './gpu/exportPlan';

/** What the history list needs. The project itself is stored separately and read only when opened. */
export interface HistoryItem {
  id: string;
  name: string;
  /** ISO dates sort as text. */
  createdAt: string;
  /** Changes with every save. A picture belongs to one revision of the project. */
  revision: string;
  sceneIds: string[];
  palette: AmbientPalette;
  transparent: boolean;
  picture?: HistoryPicture;
  /** Hidden while Undo is available, then erased. */
  deletedAt?: number;
  /** The account's revision this copy came from. Missing while the mockup exists only in this browser. */
  synced?: string;
  /** Erased here, but the account does not know yet. Only this record is left. */
  erased?: boolean;
  /** Saved more than once. Sample mockups join the account only after an edit. */
  edited?: boolean;
}

export interface HistoryPicture {
  revision: string;
  width: number;
  height: number;
  full: Blob;
  thumb: Blob;
}

const DAY = 86_400_000;

export function describeProject(id: string, project: MockupProject, previous?: HistoryItem): HistoryItem {
  const scene = project.scenes.find(s => s.id === project.activeSceneId) ?? project.scenes[0];
  const created = new Date(previous?.createdAt ?? project.scenes[0].createdAt);
  return {
    id, name: scene.name, palette: scene.palette, transparent: hasCutout(scene),
    createdAt: (Number.isNaN(created.getTime()) ? new Date() : created).toISOString(),
    revision: crypto.randomUUID(),
    sceneIds: project.scenes.map(s => s.id),
    picture: previous?.picture,
    synced: previous?.synced,
    edited: !!previous,
  };
}

function groupLabel(date: Date, now: Date) {
  const midnight = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  const age = (midnight(now) - midnight(date)) / DAY;
  if (age <= 30) return 'Last 30 days';
  if (age <= 91) return 'Last 3 months';
  return date.getFullYear() === now.getFullYear() ? 'Earlier this year' : String(date.getFullYear());
}

/** Newest first. Wide periods suit occasional branding projects better than days and weeks. */
export function groupHistory(items: HistoryItem[], now = new Date()) {
  const groups: { label: string; items: HistoryItem[] }[] = [];
  for (const item of newestFirst(items)) {
    const label = groupLabel(new Date(item.createdAt), now);
    if (groups.at(-1)?.label !== label) groups.push({ label, items: [] });
    groups.at(-1)!.items.push(item);
  }
  return groups;
}

export function newestFirst(items: HistoryItem[]) {
  return [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** "Notebook on leather chair", then "Notebook on leather chair 2". */
export function uniqueName(name: string, taken: Iterable<string>) {
  const used = new Set([...taken].map(n => n.toLowerCase()));
  if (!used.has(name.toLowerCase())) return name;
  let n = 2;
  while (used.has(`${name} ${n}`.toLowerCase())) n++;
  return `${name} ${n}`;
}
