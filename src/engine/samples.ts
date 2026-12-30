import type { ArtworkMedia } from '../types/mockup';
import { importMockupProject } from './mockupArchive';
import { releaseSceneUrls } from './project';
import { listHistory, saveProject } from './storage';

export const SAMPLES = ['alder', 'sunday', 'harbour'];
const SEEN_KEY = 'mockup_vision_samples';

async function load(name: string) {
  const response = await fetch(`/examples/${name}`, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error('Sample unavailable.');
  return response.blob();
}

let adding: Promise<void> | undefined;
/** Three mockups for someone who has none yet. Offered once, so deleting them is final. */
export const addSamples = () => adding ??= add().finally(() => { adding = undefined; });

async function add() {
  try {
    if (localStorage.getItem(SEEN_KEY)) return;
    if (!(await listHistory()).length) {
      const [template, ...artwork] = await Promise.all(
        [load('notebook.mckp'), ...SAMPLES.map(name => load(`art-${name}.webp`))]);
      for (const [i, blob] of artwork.entries()) {
        const project = await importMockupProject(template);
        const [scene] = project.scenes;
        releaseSceneUrls(scene, []);
        const media: ArtworkMedia = {
          kind: 'image', name: `${SAMPLES[i]}.webp`, objectUrl: '', width: 1200, height: 1600, mimeType: 'image/webp', blob,
        };
        // The artwork covers the page, which is slightly narrower than 3:4.
        scene.surfaces[0].elements = [
          { id: crypto.randomUUID(), media, x: .5, y: .5, width: 75 / 73, height: 1, rotation: 0, opacity: 1 },
        ];
        scene.createdAt = new Date(Date.now() - i).toISOString();
        // Fixed ids keep one entry each if two tabs start at once.
        await saveProject(`sample-${SAMPLES[i]}`, project, { latest: false });
      }
    }
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    // Samples are optional. The next visit tries again.
  }
}
