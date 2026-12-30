import { create } from 'zustand';
import { listRecentArtworks, saveRecentArtwork, type RecentArtwork } from '../engine/storage';
import type { ArtworkMedia } from '../types/mockup';

/** A long video would take too much of the space that History needs. */
const MAX_BYTES = 50 * 1024 * 1024;
/** Sharp at 44 px on a 2x screen. */
const THUMB = 88;

/** Newest first. */
export const useRecentArtworks = create<{ items: RecentArtwork[] }>(() => ({ items: [] }));

// Object URLs and decoded bitmaps stay with the media. This only says which square it came from.
const ids = new WeakMap<ArtworkMedia, string>();
export const recentId = (media: ArtworkMedia | undefined) => media && ids.get(media);
export const linkRecent = (media: ArtworkMedia, id: string) => { ids.set(media, id); };

const urls = new Map<string, string>();
export function thumbUrl({ id, thumb }: RecentArtwork) {
  const url = urls.get(id) ?? URL.createObjectURL(thumb);
  urls.set(id, url);
  return url;
}

function show(items: RecentArtwork[]) {
  for (const [id, url] of urls) if (!items.some(item => item.id === id)) {
    URL.revokeObjectURL(url);
    urls.delete(id);
  }
  useRecentArtworks.setState({ items });
}

export async function loadRecentArtworks() {
  try { show(await listRecentArtworks()); } catch { /* Optional. Private mode has no storage. */ }
}

/** The same image always gets the same id. Reading a whole video for that would be slow. */
async function identify(blob: Blob) {
  if (blob.type.startsWith('video/')) return `video-${blob.size}`;
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}

function drawThumb(source: ImageBitmap | HTMLVideoElement) {
  const [w, h] = 'videoWidth' in source ? [source.videoWidth, source.videoHeight] : [source.width, source.height];
  const side = Math.min(w, h);
  const canvas = new OffscreenCanvas(THUMB, THUMB);
  const context = canvas.getContext('2d')!;
  context.imageSmoothingQuality = 'high';
  context.drawImage(source, (w - side) / 2, (h - side) / 2, side, side, 0, 0, THUMB, THUMB);
  return canvas.convertToBlob({ type: 'image/webp', quality: .85 });
}

/** Runs after the artwork is on the canvas. `source` is already decoded, so this only draws a small copy. */
export async function rememberArtwork(media: ArtworkMedia, source: ImageBitmap | HTMLVideoElement) {
  if (media.blob.size > MAX_BYTES) return;
  try {
    // Draw first, while the bitmap is certain to be open.
    const drawing = drawThumb(source);
    const [thumb, id] = await Promise.all([drawing, identify(media.blob)]);
    linkRecent(media, id);
    show(await saveRecentArtwork({ id, thumb }, media.blob));
  } catch {
    // Recent artworks are a convenience. The mockup itself is saved by History.
  }
}
