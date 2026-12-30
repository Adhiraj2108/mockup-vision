import { cleanSession } from '../engine/privacy';
import type { MockupProject } from '../types/mockup';

/**
 * A project as JSON plus files named by their content. Editing a mockup changes the JSON, so its photos are
 * uploaded once. Objects sit in one table to keep artwork shared between photos.
 */
type Value = string | number | boolean | null | { r: number } | { x: string };
type Node = { a: Value[] } | { o: Record<string, Value> } | { b: string; t: string } | { f: string };
interface Manifest { version: 1; nodes: Node[] }

export interface Packed { project: string; files: Map<string, Blob> }

export async function contentName(blob: Blob) {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function packProject(project: MockupProject): Promise<Packed> {
  const files = new Map<string, Blob>();
  const nodes: Node[] = [];
  const seen = new Map<object, number>();
  const add = async (blob: Blob) => {
    const name = await contentName(blob);
    files.set(name, blob);
    return name;
  };
  async function pack(value: unknown): Promise<Value | undefined> {
    if (value === null || typeof value === 'boolean') return value;
    // Object URLs belong to one page and are rebuilt when a project opens.
    if (typeof value === 'string') return value.startsWith('blob:') ? undefined : value;
    if (typeof value === 'number') return Number.isFinite(value) ? value : { x: String(value) };
    if (typeof value !== 'object') return undefined;
    const known = seen.get(value);
    if (known !== undefined) return { r: known };
    const index = nodes.length;
    seen.set(value, index);
    nodes.push({ a: [] });
    if (value instanceof Blob) nodes[index] = { b: await add(value), t: value.type };
    else if (value instanceof Float32Array) nodes[index] = { f: await add(new Blob([value.slice()])) };
    else if (Array.isArray(value)) {
      const a: Value[] = [];
      for (const item of value) a.push(await pack(item) ?? null);
      nodes[index] = { a };
    } else if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
      throw new Error('Unsupported project data.');
    } else {
      const o: Record<string, Value> = {};
      for (const [key, item] of Object.entries(value)) {
        const packed = await pack(item);
        if (packed !== undefined) o[key] = packed;
      }
      nodes[index] = { o };
    }
    return { r: index };
  }
  // The same filter as local saves and exports: prompts and keys never leave the browser.
  await pack(cleanSession(project));
  const manifest: Manifest = { version: 1, nodes };
  return { project: await add(new Blob([JSON.stringify(manifest)])), files };
}

export async function unpackProject(manifest: Blob, load: (name: string) => Promise<Blob>): Promise<MockupProject> {
  const { version, nodes } = JSON.parse(await manifest.text()) as Manifest;
  if (version !== 1 || !Array.isArray(nodes)) throw new Error('This mockup was saved by a newer version. Reload the page.');
  const blobs = new Map<string, Blob>();
  const made: unknown[] = [];
  for (const node of nodes) {
    if ('a' in node) made.push([]);
    else if ('o' in node) made.push({});
    else if ('f' in node) made.push(new Float32Array(await (await load(node.f)).arrayBuffer()));
    else {
      // Equal files become one Blob, so they share one object URL.
      const key = `${node.b} ${node.t}`;
      const blob = blobs.get(key) ?? new Blob([await load(node.b)], { type: node.t });
      blobs.set(key, blob);
      made.push(blob);
    }
  }
  const unpack = (value: Value) => value === null || typeof value !== 'object' ? value : 'r' in value ? made[value.r] : Number(value.x);
  nodes.forEach((node, index) => {
    if ('a' in node) for (const value of node.a) (made[index] as unknown[]).push(unpack(value));
    else if ('o' in node) for (const [key, value] of Object.entries(node.o)) {
      if (key !== '__proto__') (made[index] as Record<string, unknown>)[key] = unpack(value);
    }
  });
  const project = cleanSession(made[0]) as MockupProject;
  if (!project?.scenes?.length) throw new Error('Invalid project data.');
  return project;
}
