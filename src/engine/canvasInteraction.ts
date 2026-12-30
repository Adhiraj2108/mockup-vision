import type { CanvasElement } from '../types/mockup';

export type ElementHandle = 'move' | 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'rotate';
export interface SnapGuides { vCenter: boolean; hCenter: boolean; vEdge?: number; hEdge?: number }
export interface CanvasPoint { x: number; y: number }

/** Distance in artboard pixels at which artwork sticks to the frame. */
const SNAP = 7;

/** Pick the topmost visible element in artboard UV, including its rotation. */
export function artworkAt(elements: CanvasElement[], aspect: number, u: number, v: number) {
  for (let i = elements.length - 1; i >= 0; i--) {
    const el = elements[i];
    if (el.opacity <= 0) continue;
    const rad = el.rotation * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
    const dx = (u - el.x) * aspect, dy = v - el.y;
    if (Math.abs(dx * cos + dy * sin) <= el.width * aspect / 2 &&
        Math.abs(-dx * sin + dy * cos) <= el.height / 2) return el;
  }
}

/** All editors transform in artboard pixels after mapping the pointer onto the face. */
export function transformCanvasElement(element: CanvasElement, handle: ElementHandle, size: CanvasPoint, start: CanvasPoint, pointer: CanvasPoint, modifiers: { shiftKey: boolean; altKey: boolean }) {
  const w = size.x, h = size.y, dx = pointer.x - start.x, dy = pointer.y - start.y;
  const cx = element.x * w, cy = element.y * h, ow = element.width * w, oh = element.height * h;
  const angle = element.rotation * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
  const guides: SnapGuides = { vCenter: false, hCenter: false };
  if (handle === 'move') {
    let mx = dx, my = dy;
    if (modifiers.shiftKey) { if (Math.abs(mx) > Math.abs(my)) my = 0; else mx = 0; }
    let x = (cx + mx) / w, y = (cy + my) / h;
    if (!modifiers.altKey) {
      if (Math.abs(x - .5) < SNAP / w) { x = .5; guides.vCenter = true; }
      else if (Math.abs(x - element.width / 2) < SNAP / w) { x = element.width / 2; guides.vEdge = 0; }
      else if (Math.abs(x + element.width / 2 - 1) < SNAP / w) { x = 1 - element.width / 2; guides.vEdge = 1; }
      if (Math.abs(y - .5) < SNAP / h) { y = .5; guides.hCenter = true; }
      else if (Math.abs(y - element.height / 2) < SNAP / h) { y = element.height / 2; guides.hEdge = 0; }
      else if (Math.abs(y + element.height / 2 - 1) < SNAP / h) { y = 1 - element.height / 2; guides.hEdge = 1; }
    }
    return { patch: { x, y } as Partial<CanvasElement>, guides, angle: null as number | null };
  }
  if (handle === 'rotate') {
    let rotation = element.rotation + (Math.atan2(pointer.y - cy, pointer.x - cx) - Math.atan2(start.y - cy, start.x - cx)) * 180 / Math.PI;
    if (modifiers.shiftKey) rotation = Math.round(rotation / 15) * 15;
    else { const cardinal = Math.round(rotation / 90) * 90; if (Math.abs(rotation - cardinal) < 3) rotation = cardinal; }
    return { patch: { rotation }, guides, angle: Math.round((rotation + 180) % 360 - 180) };
  }
  const localX = dx * cos + dy * sin, localY = -dx * sin + dy * cos;
  const sx = handle.includes('e') ? 1 : handle.includes('w') ? -1 : 0;
  const sy = handle.includes('s') ? 1 : handle.includes('n') ? -1 : 0;
  const multiple = modifiers.altKey ? 2 : 1;
  let nw = sx ? Math.max(22, ow + sx * localX * multiple) : ow;
  let nh = sy ? Math.max(22, oh + sy * localY * multiple) : oh;
  if (sx && sy && !modifiers.shiftKey) {
    const scaleW = nw / Math.max(1, ow), scaleH = nh / Math.max(1, oh);
    const scale = Math.abs(scaleW - 1) >= Math.abs(scaleH - 1) ? scaleW : scaleH;
    nw = Math.max(22, ow * scale); nh = Math.max(22, nw / (ow / Math.max(1, oh)));
  }
  // Only a side parallel to the frame can line up with it. Quarter turns swap the axes.
  if (Math.abs(sin * cos) < 1e-6) {
    const snapSide = (side: number, dirX: number, dirY: number, from: number, to: number) => {
      if (!side) return;
      const vertical = Math.abs(dirX) > .5, sign = side * Math.round(vertical ? dirX : dirY);
      const span = vertical ? w : h, center = vertical ? cx : cy;
      // The opposite side stays put, or the center does while Alt is held.
      const sizes = [0, span].map(edge => {
        const reach = sign * (edge - center);
        return { size: modifiers.altKey ? 2 * reach : reach + from / 2, edge: edge / span, vertical };
      });
      return sizes.find(({ size }) => size >= 22 && Math.abs(size - to) < SNAP * multiple);
    };
    let snapX = snapSide(sx, cos, sin, ow, nw), snapY = snapSide(sy, -sin, cos, oh, nh);
    if (sx && sy && !modifiers.shiftKey) {
      // A corner keeps its proportions, so the nearer side decides and the other follows.
      const ratio = ow / Math.max(1, oh);
      if (snapX && snapY && Math.abs(snapX.size - snapY.size * ratio) > .5) {
        if (Math.abs(snapX.size - nw) <= Math.abs(snapY.size - nh)) snapY = undefined;
        else snapX = undefined;
      }
      if (snapX) { nw = snapX.size; nh = nw / ratio; }
      else if (snapY) { nh = snapY.size; nw = nh * ratio; }
    } else {
      nw = snapX?.size ?? nw;
      nh = snapY?.size ?? nh;
    }
    for (const snap of [snapX, snapY]) if (snap) guides[snap.vertical ? 'vEdge' : 'hEdge'] = snap.edge;
  }
  const shiftX = modifiers.altKey ? 0 : sx * (nw - ow) / 2;
  const shiftY = modifiers.altKey ? 0 : sy * (nh - oh) / 2;
  return { patch: { x: (cx + shiftX * cos - shiftY * sin) / w, y: (cy + shiftX * sin + shiftY * cos) / h, width: nw / w, height: nh / h }, guides, angle: null };
}

/** Corners in artboard UV, with rotation performed in the same pixel/aspect space as 2D. */
export function canvasElementCorners(element: CanvasElement, aspect: number): CanvasPoint[] {
  const angle = element.rotation * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
    const x = sx * element.width * aspect / 2, y = sy * element.height / 2;
    return { x: element.x + (x * cos - y * sin) / aspect, y: element.y + x * sin + y * cos };
  });
}
