import type { Layer } from 'ag-psd';
import { artworkProjection, photoView } from '../mockupProjection';
import { getActiveSceneViewRect } from '../cutoutUtils';
import type { MockupScene } from '../../types/mockup';
import { AfDocument, type AfBlend, type AfDesign, type AfPoint, type AfShape } from './afDocument';
import type { AfObject } from './afTree';
import { documentSize, imageExportSize } from './exportPlan';
import { yieldExport } from './exporter';
import {
  buildSceneLayers, makeCanvas, type PlacedDesign, type PsdExportOptions, type SceneDocument, type SharedSmartObject,
} from './psdExporter';

/** Cells of the live Mesh Warp along each side. The error on a tight curve stays below half a pixel. */
const MESH_CELLS = 8;

const pixels = (canvas: HTMLCanvasElement) => canvas.getContext('2d', { willReadFrequently: true })!;

async function pngBytes(canvas: HTMLCanvasElement, maxSide: number) {
  const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
  const small = new OffscreenCanvas(Math.max(1, Math.round(canvas.width * scale)), Math.max(1, Math.round(canvas.height * scale)));
  const ctx = small.getContext('2d')!;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(canvas, 0, 0, small.width, small.height);
  return new Uint8Array(await (await small.convertToBlob({ type: 'image/png' })).arrayBuffer());
}

/**
 * The renderer continues a design slightly past its edge to fill a rounded or curved mask.
 * Measure how far this mask needs, up to the renderer's own limit.
 */
function measureBleed(mask: ImageData, left: number, top: number, limit: number, toUV: (x: number, y: number) => { x: number; y: number }) {
  let u = 0, v = 0;
  for (let y = 0; y < mask.height; y += 2) for (let x = 0; x < mask.width; x += 2) {
    if (!mask.data[4 * (y * mask.width + x)]) continue;
    const p = toUV(left + x + .5, top + y + .5);
    const du = Math.max(-p.x, p.x - 1), dv = Math.max(-p.y, p.y - 1);
    if (du > limit || dv > limit) continue;
    u = Math.max(u, du);
    v = Math.max(v, dv);
  }
  // Whole percentages let repeated surfaces share one design.
  const round = (n: number) => n < .0005 ? 0 : Math.min(limit, Math.ceil(n * 100 + .25) / 100);
  return { u: round(u), v: round(v) };
}

/** Repeat (or mirror) the edge of a design into its bleed. */
function withBleed(source: HTMLCanvasElement, x: number, y: number, mirror: boolean) {
  if (!x && !y) return source;
  const { width: w, height: h } = source;
  const canvas = makeCanvas(w + 2 * x, h + 2 * y), ctx = pixels(canvas);
  ctx.imageSmoothingEnabled = false;
  // [source start, source size, target start, target size, flipped]
  const spans = (size: number, bleed: number) => {
    const depth = mirror ? bleed : 1;
    return [[0, size, bleed, size, false], [0, depth, 0, bleed, mirror], [size - depth, depth, bleed + size, bleed, mirror]] as const;
  };
  for (const [sy, sh, dy, dh, flipY] of spans(h, y)) for (const [sx, sw, dx, dw, flipX] of spans(w, x)) {
    if (!dw || !dh) continue;
    ctx.setTransform(flipX ? -1 : 1, 0, 0, flipY ? -1 : 1, flipX ? 2 * dx + dw : 0, flipY ? 2 * dy + dh : 0);
    ctx.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return canvas;
}

/** Apply the scene's artwork contrast and saturation with the renderer's own formula. */
function adjustColor(canvas: HTMLCanvasElement, contrast: number, saturation: number) {
  const ctx = pixels(canvas);
  for (let y = 0; y < canvas.height; y += 128) {
    const rows = ctx.getImageData(0, y, canvas.width, Math.min(128, canvas.height - y)), { data } = rows;
    for (let k = 0; k < data.length; k += 4) {
      if (!data[k + 3]) continue;
      const [r, g, b] = [0, 1, 2].map(c => Math.max(0, Math.min(255, (data[k + c] - 127.5) * contrast + 127.5)));
      const luma = .2126 * r + .7152 * g + .0722 * b;
      data[k] = luma + (r - luma) * saturation;
      data[k + 1] = luma + (g - luma) * saturation;
      data[k + 2] = luma + (b - luma) * saturation;
    }
    ctx.putImageData(rows, 0, y);
  }
}

async function embedDesign(design: SharedSmartObject, bleedX: number, bleedY: number, scene: MockupScene): Promise<AfDesign> {
  const { artworkContrast, artworkSaturation, maskOffset } = scene.compositing;
  const adjusted = artworkContrast !== 1 || artworkSaturation !== 1;
  const mirror = scene.geometryMode === 'multi_face_3d' && (maskOffset ?? 0) > 0;
  const doc = new AfDocument({ w: design.width + 2 * bleedX, h: design.height + 2 * bleedY });
  const layers: AfObject[] = [];
  for (const layer of design.layers) {
    let canvas = withBleed(layer.canvas!, bleedX, bleedY, mirror);
    if (adjusted) {
      if (canvas === layer.canvas) {
        canvas = makeCanvas(design.width, design.height);
        pixels(canvas).drawImage(layer.canvas!, 0, 0);
      }
      adjustColor(canvas, artworkContrast, artworkSaturation);
    }
    layers.push(await doc.layer(canvas, { name: layer.name!, opacity: layer.opacity, hidden: layer.hidden }));
    if (canvas !== layer.canvas) canvas.width = 1;
  }
  return doc.finish(layers, 'Artwork');
}

/** Solve x at 1/3 and 2/3 for the control points of the cubic that passes through them. */
function throughThirds(points: AfPoint[], at: (i: number) => number) {
  for (let start = 0; start < 3 * MESH_CELLS; start += 3) for (const axis of [0, 1]) {
    const [a, b, c, d] = [0, 1, 2, 3].map(i => points[at(start + i)][axis]);
    const s = 27 * b - 8 * a - d, t = 27 * c - a - 8 * d;
    points[at(start + 1)][axis] = (2 * s - t) / 18;
    points[at(start + 2)][axis] = (2 * t - s) / 18;
  }
}

function artworkShape(project: (u: number, v: number) => AfPoint, flat: boolean, bleedU: number, bleedV: number): AfShape {
  const at = (s: number, t: number) => project(s * (1 + 2 * bleedU) - bleedU, t * (1 + 2 * bleedV) - bleedV);
  if (flat) return { corners: [at(0, 0), at(1, 0), at(1, 1), at(0, 1)] };
  const count = 3 * MESH_CELLS, side = count + 1;
  const grid = Array.from({ length: side * side }, (_, i) => at((i % side) / count, Math.floor(i / side) / count));
  for (let line = 0; line < side; line++) throughThirds(grid, i => line * side + i);
  for (let line = 0; line < side; line++) throughThirds(grid, i => i * side + line);
  return { grid, cells: MESH_CELLS };
}

/** Convert the shared layer stack. Everything except the designs is locked. */
async function convertScene(
  doc: AfDocument, scene: MockupScene, { psd, placed, width, height }: SceneDocument,
  dx: number, dy: number, designs: Map<string, AfDesign>, onProgress: (share: number) => void
) {
  const rect = getActiveSceneViewRect(scene, { forExport: true });
  // Film distortion stays in the captured finish layers, as in the PSD.
  const view = photoView(width, height, rect, 0);
  let done = 0;

  async function artwork(layer: Layer, { design, surface, placement }: PlacedDesign, mask: ImageData) {
    const projection = artworkProjection(scene, surface, view, placement);
    const limit = surface.placements ? .12 : .02;
    const bleed = measureBleed(mask, layer.left!, layer.top!, limit, (x, y) => projection.toUV(view.toMaster(x, y)));
    const x = Math.round(bleed.u * design.width), y = Math.round(bleed.v * design.height);
    const key = `${design.id}/${x}/${y}/${scene.compositing.artworkContrast}/${scene.compositing.artworkSaturation}`;
    const embedded = designs.get(key) ?? await embedDesign(design, x, y, scene);
    designs.set(key, embedded);
    const shape = artworkShape((u, v) => {
      const p = projection.project(u, v);
      return [p.x + dx, p.y + dy];
    }, projection.shape === 'plane', x / design.width, y / design.height);
    return doc.artwork(layer.name!.replace('Smart Object', 'artwork'), embedded, shape);
  }

  async function convert(layer: Layer): Promise<AfObject[]> {
    const { name = '', hidden, opacity, mask, children } = layer;
    if (children) {
      const [art, ...effects] = children;
      const source = placed.get(art);
      const nodes: AfObject[] = [];
      if (source) {
        const placing = { x: art.left! + dx, y: art.top! + dy, locked: true, cropped: true };
        nodes.push(
          await doc.layer(source.bare!, { ...placing, name: 'Bare surface' }),
          await artwork(art, source, mask!.imageData as ImageData),
        );
        for (const effect of effects) {
          nodes.push(await doc.layer(effect.canvas!, {
            ...placing, name: effect.name!, blend: effect.blendMode as AfBlend, opacity: effect.opacity,
          }));
        }
        onProgress(++done / placed.size);
        await yieldExport();
      } else {
        for (const child of children) nodes.push(...await convert(child));
        // A pass-through folder only groups its layers. Keep them directly in the stack.
        if (layer.blendMode === 'pass through') return nodes;
      }
      let coverage = mask?.canvas;
      if (mask?.imageData) {
        coverage = makeCanvas(mask.imageData.width, mask.imageData.height);
        pixels(coverage).putImageData(mask.imageData as ImageData, 0, 0);
      }
      return [doc.group(name, nodes, { hidden, mask: coverage && await doc.mask(coverage, (mask!.left ?? 0) + dx, (mask!.top ?? 0) + dy) })];
    }
    const { canvas, placedLayer } = layer;
    // The full source photo extends past the page and keeps its own resolution.
    const [x, y, right] = placedLayer?.transform ?? [layer.left ?? 0, layer.top ?? 0, (layer.left ?? 0) + canvas!.width];
    return [await doc.layer(canvas!, {
      name, hidden, opacity, x: x + dx, y: y + dy, scale: (right - x) / canvas!.width,
      blend: layer.blendMode as AfBlend, locked: true,
    })];
  }

  const nodes: AfObject[] = [];
  for (const layer of psd.children!) nodes.push(...await convert(layer));
  return nodes;
}

/** Export the layered mockup as a native `.af` document with editable, live-warped artwork. */
export async function exportLayeredMockupAf(opts: PsdExportOptions & { scenes?: MockupScene[] }) {
  const scenes = opts.scenes?.length ? opts.scenes : [opts.scene];
  const sizes = scenes.map(scene => imageExportSize(scene, opts.maxDimension ?? 4096));
  const activeIndex = Math.max(0, scenes.findIndex(scene => scene.id === opts.scene.id));
  const { width, height } = documentSize(sizes);
  const doc = new AfDocument({ w: width, h: height });
  const shared = new Map<string, SharedSmartObject>(), designs = new Map<string, AfDesign>();
  const images: AfObject[] = [];
  let preview: Uint8Array | undefined;
  for (const [i, scene] of scenes.entries()) {
    const report = (share: number) => opts.onProgress?.(Math.round((i + share) / scenes.length * 96));
    const document = await buildSceneLayers({ ...opts, scene, onProgress: p => report(p / 200) }, sizes[i], shared, false);
    const layers = await convertScene(
      doc, scene, document, Math.floor((width - document.width) / 2), Math.floor((height - document.height) / 2),
      designs, share => report(.5 + share / 2),
    );
    if (i === activeIndex) preview = await pngBytes(document.psd.canvas!, 512);
    images.push(...scenes.length === 1 ? layers : [doc.group(`Image ${i + 1}`, layers, { hidden: i !== activeIndex })]);
    await yieldExport();
  }
  const { parts } = await doc.finish(images, opts.scene.name, { preview });
  opts.onProgress?.(100);
  return { blob: new Blob(parts as BlobPart[], { type: 'application/octet-stream' }), width, height, surfaceCount: shared.size };
}
