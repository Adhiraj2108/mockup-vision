import { MockupGpuRenderer } from './MockupRenderer';

// Starting the renderer blocks the page, so one is kept for every visit to Studio.
let canvas: HTMLCanvasElement | undefined;
let renderer: MockupGpuRenderer | undefined;

export function studioCanvas() {
  // The browser may drop the graphics context while Studio is closed. The canvas can't get another.
  if (renderer?.lost) discardStudioRenderer();
  if (!canvas) {
    canvas = document.createElement('canvas');
    canvas.className = 'absolute inset-0 w-full h-full block';
  }
  return canvas;
}

export function studioRenderer() {
  return renderer ??= new MockupGpuRenderer(studioCanvas(), { preview: true });
}

export function discardStudioRenderer() {
  renderer?.dispose();
  renderer = canvas = undefined;
}
