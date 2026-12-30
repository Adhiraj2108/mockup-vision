import type { ArtworkMedia, MockupProject } from '../types/mockup';
import type { HistoryPicture } from './history';
import { exportDocument } from './gpu/documentExport';
import { decodeArtworkImage, encodeBitmap } from './imageUtils';

const FULL = 1440;
const THUMB = 480;

async function firstFrame(blob: Blob): Promise<ImageBitmap> {
  const video = document.createElement('video');
  const url = URL.createObjectURL(blob);
  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Video timed out.')), 8000);
      video.onloadeddata = () => { window.clearTimeout(timer); resolve(); };
      video.onerror = () => { window.clearTimeout(timer); reject(new Error('Video unavailable.')); };
      video.src = url;
      video.load();
    });
    return await createImageBitmap(video);
  } finally {
    video.removeAttribute('src');
    video.load();
    URL.revokeObjectURL(url);
  }
}

async function decode(media: ArtworkMedia) {
  if (media.kind === 'video') return firstFrame(media.blob);
  const { fullBitmap, previewBitmap } = await decodeArtworkImage(media.blob, { createPreviewUrl: false, fullMaxDim: 2048 });
  if (previewBitmap !== fullBitmap) previewBitmap.close();
  return fullBitmap;
}

/** The finished mockup at two sizes, rendered by the export worker away from the interface. */
export async function renderHistoryPicture(project: MockupProject, revision: string): Promise<HistoryPicture> {
  const scene = project.scenes.find(s => s.id === project.activeSceneId) ?? project.scenes[0];
  const artwork = new Map<string, ImageBitmap>();
  try {
    for (const surface of scene.surfaces) for (const { id, media } of surface.elements) {
      // A missing artwork should not cost the mockup its picture.
      const bitmap = await decode(media).catch(() => null);
      if (bitmap) artwork.set(id, bitmap);
    }
    const png = await exportDocument({ kind: 'preview', scene, mediaByElementId: artwork, maxDimension: FULL });
    const bitmap = await createImageBitmap(png);
    try {
      return {
        revision, width: bitmap.width, height: bitmap.height,
        full: await encodeBitmap(bitmap, FULL, { type: 'image/webp', quality: .88 }),
        thumb: await encodeBitmap(bitmap, THUMB, { type: 'image/webp', quality: .85 }),
      };
    } finally {
      bitmap.close();
    }
  } finally {
    for (const bitmap of artwork.values()) bitmap.close();
  }
}
