/**
 * Writes native Affinity documents (container version 12, Affinity 3).
 * A document is a set of files behind one table: the object tree, one file per
 * 256 px tile and channel, and a complete nested document for each editable design.
 */
import defaults from './afDefaults.json';
import { ByteWriter, encodeTree, type AfClasses, type AfField, type AfObject } from './afTree';

export type AfPoint = [x: number, y: number];
export type AfBlend = 'normal' | 'multiply' | 'screen';
export type AfCanvas = HTMLCanvasElement | OffscreenCanvas;
export interface AfSize { w: number; h: number }
export interface AfLayerOptions {
  name: string;
  x?: number;
  y?: number;
  scale?: number;
  blend?: AfBlend;
  opacity?: number;
  hidden?: boolean;
  /** Locked layers let a double-click through to the artwork beneath them. */
  locked?: boolean;
  /** Affinity repeats the outer pixels of a layer. A clear border stops that inside the page. */
  cropped?: boolean;
}
/** Four corners (TL, TR, BR, BL) for a flat surface, or a grid of (3n + 1)² points for a curved one. */
export type AfShape = { corners: AfPoint[] } | { grid: AfPoint[]; cells: number };

const TILE = 256;
const BLEND = { normal: 0, multiply: 2, screen: 5 };
const UNSET = 0x3fffffff;
const NO_RECT = [-2147483647, -2147483647, -2147483647, -2147483647];
const ZERO4 = [0, 0, 0, 0];
const IDENTITY = [1, 0, 0, 0, 1, 0];

// ---------- container ----------

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
  return n;
});
function crc32(parts: Uint8Array[]) {
  let c = 0xffffffff;
  for (const part of parts) for (let i = 0; i < part.length; i++) c = CRC[(c ^ part[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}
const sizeOf = (parts: Uint8Array[]) => parts.reduce((sum, part) => sum + part.length, 0);

const STORED = 0, ZLIB = 1, DELTA = 0x40;
interface AfFile { name: string; parts: Uint8Array[]; method: number; size: number; crc: number }

async function deflate(bytes: Uint8Array) {
  const stream = new CompressionStream('deflate');
  const result = new Response(stream.readable).arrayBuffer();
  const writer = stream.writable.getWriter();
  await writer.write(bytes as Uint8Array<ArrayBuffer>);
  await writer.close();
  return new Uint8Array(await result);
}
/** The checksum always covers the original bytes, before the delta step. */
async function packFile(name: string, bytes: Uint8Array, delta = false): Promise<AfFile> {
  const file = { name, size: bytes.length, crc: crc32([bytes]) };
  if (typeof CompressionStream === 'undefined') return { ...file, parts: [bytes], method: STORED };
  let input = bytes;
  if (delta) {
    input = new Uint8Array(bytes.length);
    for (let i = 0, last = 0; i < bytes.length; last = bytes[i++]) input[i] = bytes[i] - last;
  }
  return { ...file, parts: [await deflate(input)], method: delta ? ZLIB | DELTA : ZLIB };
}

function container(files: AfFile[], created: number, title: string, preview?: Uint8Array) {
  const separator = new Uint8Array(4).fill(0xff);
  const body: Uint8Array[] = [];
  const fil = new TextEncoder().encode('#Fil');
  let end = 72, stored = 0;
  const table = new ByteWriter();
  const names = files.map(file => new TextEncoder().encode(file.name));
  const folders = new Map<string, number>();
  for (const { name } of files) {
    const slash = name.indexOf('/') + 1;
    if (slash) folders.set(name.slice(0, slash), (folders.get(name.slice(0, slash)) ?? 0) + 1);
  }
  const entries = new ByteWriter();
  files.forEach((file, i) => {
    const size = sizeOf(file.parts);
    body.push(fil, ...file.parts, separator);
    entries.u32(i + 1);
    entries.u8(0);
    entries.u64(end);
    entries.u64(file.size);
    entries.u64(size);
    entries.u32(file.crc);
    entries.u8(file.method);
    entries.u32(32);
    entries.u32(crc32(file.parts));
    entries.u16(names[i].length);
    entries.raw(names[i]);
    end += size + 8;
    stored += size;
  });
  const tableStart = end;
  for (const [name, count] of folders) {
    entries.u32(name.length);
    entries.u64(count);
    entries.text(name);
  }
  const list = entries.done();
  const tableEnd = tableStart + 59 + list.length;
  table.text('#FT4');
  table.u64(0);
  table.u32(created);
  table.u32(0);
  table.u64(tableEnd);
  table.u64(stored);
  table.u64(0);
  table.u64(files.length);
  table.u32(list.length);
  table.u16(folders.size);
  table.u8(0);
  table.raw(list);

  const header = new ByteWriter();
  header.raw([0, 0xff, 0x4b, 0x41, 12, 0, 0, 2]);
  header.text('nsrP#Inf');
  header.u64(tableStart);
  header.u64(tableEnd);
  header.u64(stored);
  header.u64(0);
  header.u32(created);
  header.u32(0);
  header.u32(2);
  header.u32(files.length + 1);
  header.text('Prot');
  header.u32(files.length + 3);

  const parts = [header.done(), ...body, table.done()];
  if (preview) {
    const info = {
      document: {
        artboardCount: 0, author: '', clientVersion: '3.2.3.4646', hasLinkedResources: false,
        isBeta: false, pageCount: 1, tags: [], title,
      },
    };
    for (const [tag, data] of [['Thmb', preview], ['Meta', new TextEncoder().encode(JSON.stringify(info))]] as const) {
      const extra = new ByteWriter();
      extra.raw(separator);
      extra.text(tag);
      for (const n of [1, data.length + 13, 29, 0, data.length]) extra.u32(n);
      extra.u8(1);
      extra.raw(data);
      parts.push(extra.done());
    }
  }
  return parts;
}

// ---------- pixels ----------

function readable(canvas: AfCanvas) {
  return canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D;
}
function newCanvas(w: number, h: number): AfCanvas {
  return typeof OffscreenCanvas === 'undefined'
    ? Object.assign(document.createElement('canvas'), { width: w, height: h })
    : new OffscreenCanvas(w, h);
}
/** Tile fields at full size, then at each smaller level. The plane number completes the tag. */
const tileTags = (level: number, channel: number) =>
  (level ? ['MW', 'MH', 'MI', 'MT'] : ['TWi', 'THi', 'Idx', 'Sta'])
    .map(name => name + (level ? String.fromCharCode(level) : '') + (channel + 1));

const bitmapFields = (w: number, h: number, gray: boolean): AfField[] => [
  [0x2a, 'Frmt', gray ? 6 : 0], [0x07, 'BmpW', w], [0x07, 'BmpH', h], [0x29, 'DelA', true], [0x2a, 'MipM', 4],
  [0x07, 'LInf', 0], [0x07, 'TInf', 0],
];
const EMPTY = 0, ZERO = 1, FULL = 2, PIXELS = 4;

/** An unallocated bitmap, as filters and selections carry. */
function blankBitmap(w: number, h: number, state: number, levels = 0): AfObject {
  const fields = bitmapFields(w, h, true);
  for (let level = 0; level <= levels; level++) {
    const [width, height, index, states] = tileTags(level, 0);
    const across = Math.ceil(Math.ceil(w / 2 ** level) / TILE), down = Math.ceil(Math.ceil(h / 2 ** level) / TILE);
    fields.push([0x07, width, across], [0x07, height, down], [0xb1, index, []], [0x81, states, Array(across * down).fill(state)]);
  }
  return { c: 'DyBm', f: fields };
}

// ---------- document ----------

const newId = () => crypto.randomUUID().toUpperCase();
const hexId = () => newId().replaceAll('-', '');
const guid = () => hexId().match(/.{8}/g)!.map(part => parseInt(part, 16));
const field = (fields: AfField[], name: string) => fields.find(f => f[1] === name)!;

/** Copy the default document and turn its {ref} markers back into shared objects. */
function defaultTree(): AfField[] {
  const objects = new Map<number, AfObject>();
  const visit = (value: any): any => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== 'object') return value;
    if ('ref' in value) return objects.get(value.ref);
    if (!('id' in value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
    const object: AfObject = { c: value.c, f: [] };
    objects.set(value.id, object);
    object.f = visit(value.f);
    return object;
  };
  return visit(defaults.root);
}

const node = (o: Partial<AfLayerOptions> & { matrix?: number[]; attached?: boolean; padding?: number[] } = {}): AfField[] => [
  [0x07, 'TrCn', 18], [0x2a, 'TrAn', 0], [0x24, 'TrFP', [0, 0]], [0x29, 'TrFV', false],
  ...(o.matrix ? [[0x28, 'Xfrm', o.matrix] as AfField] : []),
  [0x26, 'SrBx', ZERO4], [0x26, 'SrPB', ZERO4],
  ...(o.blend && o.blend !== 'normal' ? [[0x2a, 'Blnd', BLEND[o.blend]] as AfField] : []),
  [0x2b, 'Desc', o.name ?? ''], [0x31, 'TagC', null], [0x29, 'Visi', !o.hidden], [0x09, 'Opac', o.opacity ?? 1],
  [0x09, 'FOpc', 1], [0xb1, 'FiEf', []], [0x29, 'Edtb', !o.locked], [0x29, 'MEtb', true], [0x31, 'Data', null],
  [0x31, 'AncD', null], [0x17, 'GooP', guid()], [0x29, 'deco', false], [0xab, 'Frst', []], [0xab, 'Scnd', []],
  [0x2a, 'TWSt', 0], [0x26, 'TWBo', o.padding ?? ZERO4], [0x2a, 'CLiT', o.attached ? 1 : 0], [0x03, 'avin', UNSET],
];
const quad = (points: AfPoint[]) => ({
  c: 'Quad', v: 1,
  f: [0, 1].flatMap(axis => points.map((p, i) => [0x0a, `${'XY'[axis]}${i}  `, p[axis]] as AfField)),
});
const raster = (bitmap: AfObject, rect: number[], extend = true): AfField[] => [
  [0x31, 'Bitm', bitmap], [0x17, 'BitR', rect], [0x17, 'BitI', NO_RECT], [0x07, 'CMsk', 31], [0x2a, 'ProT', 0], [0x31, 'Unpr', null],
  [0x32, 'WRot', { c: 'Matx', v: 1, f: [[0x07, 'Rows', 3], [0x07, 'Cols', 3], [0x8a, 'Data', [1, 0, 0, 0, 1, 0, 0, 0, 1]]] }],
  [0x0a, 'Lati', 90], [0x0a, 'Long', 90], [0x0a, 'Roll', 0], [0x0a, 'FOV ', 75],
  [0x32, 'Psp*', { c: 'Per*', v: 1, f: [[0xb2, 'Pers', { c: 'Quad', v: 1, e: [quad([[0, 0], [1, 0], [1, 1], [0, 1]]).f] }], [0x07, 'Curr', 0]] }],
  [0x29, 'ExtE', extend],
];

// Every live filter carries the same list of unused slots.
const FILTER_SLOTS = ('Fir3 Fir4 Fir6 Fir7 Fir1 Fr10 Fr12 Fr11 Fir8 Fir9 Fir5 Fr14 Fr16 Fr25 Fr17 Fr18 Fr19 ' +
  'Fr13 Fr21 Fr22 Fr23 Fr24 Fr26 Fr27 Fr28 Fir2 Fr29 Fr15').split(' ');
const filterFields = (): AfField[] => [
  [0xb1, 'OlCm', []], [0x31, 'NwCm', null], [0x29, 'Live', true], [0x29, 'AbrP', false],
  [0x32, 'IRec', { c: 'SpRV', v: 1, f: [[0xb2, 'Rcts', { c: 'SpRe', v: 1, e: [] }]] }], [0xb1, 'RedT', []],
  [0x09, 'PMin', 0], [0x09, 'PMax', 1],
  ...FILTER_SLOTS.flatMap(slot => [
    [0xb1, slot, []], [0xb2, (slot.startsWith('Fir') ? 'Sec' : 'Sc') + slot.replace(/\D/g, ''), { c: 'PSRe', v: 1, e: [] }],
  ] as AfField[]),
  [0xb1, 'lnkd', []], [0xb1, 'ulkd', []], [0x31, 'Sele', null], [0x31, 'Layr', null], [0xb1, 'CCms', []], [0x2a, 'Dire', 0],
  [0x29, 'Prev', false], [0x29, 'ArtC', false], [0x29, 'AAtC', false], [0x29, 'CArC', false],
];
/** Affinity's row-major affine: x' = a·x + b·y + c, y' = d·x + e·y + f. */
const invert = ([a, b, c, d, e, f]: number[]) => {
  const k = a * e - b * d;
  return [e / k, -b / k, (b * f - c * e) / k, -d / k, a / k, (c * d - a * f) / k];
};
const apply = ([a, b, c, d, e, f]: number[], [x, y]: AfPoint): AfPoint => [a * x + b * y + c, d * x + e * y + f];
const extent = (points: AfPoint[]) => {
  const box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of points) {
    box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
    box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
  }
  return box;
};
const filterLayer = (filter: AfObject, content: number[], matrix: number[], { w, h }: AfSize, padding?: number[]): AfObject => ({
  c: 'FlRN',
  f: [
    [0x31, 'Filt', filter], [0x29, 'ProA', false], [0x28, 'CdXf', content],
    ...node({ matrix, attached: true, padding }), ...raster(blankBitmap(w, h, FULL), [0, 0, w, h], false),
  ],
});

function perspectiveFilter(place: number[], art: AfSize, corners: AfPoint[], page: AfSize) {
  const local = invert(place), w = art.w / 2, h = art.h / 2;
  const source: AfPoint[] = [[-w, -h], [w, -h], [w, h], [-w, h]];
  const target = corners.map(p => apply(local, p));
  const pageCorners = ([[0, 0], [page.w, 0], [page.w, page.h], [0, page.h]] as AfPoint[]).map(p => apply(local, p));
  const [left, top, right, bottom] = extent([...pageCorners, ...source, ...target]);
  const x = Math.ceil(Math.max(0, -left) / TILE) * TILE, y = Math.ceil(Math.max(0, -top) / TILE) * TILE;
  const filter: AfObject = {
    c: 'Pers',
    f: [
      [0x32, 'DSrA', quad(source)], [0x32, 'DSrB', quad(source)], [0x32, 'DDsA', quad(target)], [0x32, 'DDsB', quad(target)],
      [0x29, 'DMod', false], [0x32, 'Src ', quad(source)], [0x32, 'Dst ', quad(target)], [0x29, 'AClp', false], ...filterFields(),
    ],
  };
  return filterLayer(filter, [1, 0, x, 0, 1, y], [1, 0, -x, 0, 1, -y], { w: Math.ceil(right) + x, h: Math.ceil(bottom) + y });
}

/** Every third point is a mesh node. The two between them are its Bézier handles. */
function warpMesh(cells: number, at: (col: number, row: number) => AfPoint): AfObject {
  const curve = (points: AfPoint[]) => points.map(([x, y], i) => [x, y, 0, i + 1]);
  const nodes: AfField[][] = [];
  for (let row = 0; row <= 3 * cells; row += 3) for (let col = 0; col <= 3 * cells; col += 3) {
    nodes.push([
      [0x24, 'Posi', at(col, row)], [0x2a, 'Smth', 2],
      [0x30, 'RCrv', curve(col < 3 * cells ? [at(col + 1, row), at(col + 2, row)] : [])],
      [0x30, 'DCrv', curve(row < 3 * cells ? [at(col, row + 1), at(col, row + 2)] : [])],
      [0x8a, 'RPmF', []], [0x87, 'RPmS', []], [0x8a, 'DPmF', []], [0x87, 'DPmS', []],
    ]);
  }
  return {
    c: 'WMsh',
    f: [[0x07, 'Widt', cells], [0x07, 'High', cells], [0xb2, 'Nods', { c: 'MshN', v: 1, e: nodes }], [0x0a, 'STol', .01]],
  };
}
function meshFilter(place: number[], cells: number, grid: AfPoint[], page: AfSize) {
  const [left, top, right, bottom] = extent(grid), count = 3 * cells;
  const filter: AfObject = {
    c: 'RMeW',
    f: [
      [0x31, 'OldB', null], [0x31, 'NewB', null], [0x28, 'OldT', IDENTITY], [0x28, 'NewT', IDENTITY],
      [0x31, 'DstM', warpMesh(cells, (col, row) => grid[row * (count + 1) + col])],
      [0x31, 'SrcM', warpMesh(cells, (col, row) => [left + (right - left) * col / count, top + (bottom - top) * row / count])],
      [0x26, 'ObBx', [0, 0, page.w, page.h]], ...filterFields(),
    ],
  };
  return filterLayer(filter, IDENTITY, invert(place), page, [4, 4, 4, 4]);
}

/** A finished document that can be nested in another one. */
export interface AfDesign extends AfSize { parts: Uint8Array[]; pageId: string }

export class AfDocument {
  private files: AfFile[] = [];
  private tiles = 0;
  private designs = 0;
  private root = defaultTree();
  private doc: AfObject = field(this.root, 'DocR')[2];
  private spread: AfObject = field(this.doc.f, 'Chld')[2][0];

  constructor(readonly size: AfSize) {}

  private async block(pixels: Uint8Array, w: number, h: number): Promise<AfObject> {
    const name = 'd/' + [...(++this.tiles).toString(16)].reverse().join('');
    const at = this.files.push({ name, parts: [], method: STORED, size: 0, crc: 0 }) - 1;
    this.files[at] = await packFile(name, pixels, true);
    return { c: 'Blck', f: [[0x17, 'Rect', [0, 0, w, h]], [0x33, 'Data', ['DatI', name]]] };
  }

  /** Split a canvas into tiles, at full size and at each smaller size Affinity zooms through. */
  private async bitmap(source: AfCanvas, gray: boolean): Promise<AfObject> {
    const channels = gray ? [0] : [0, 1, 2, 3];
    const fields = bitmapFields(source.width, source.height, gray);
    const levels = Math.max(1, Math.round(Math.log2(Math.max(source.width, source.height) / 128)));
    let canvas = source;
    for (let level = 0; level <= levels; level++) {
      if (level) {
        const smaller = newCanvas(Math.ceil(canvas.width / 2), Math.ceil(canvas.height / 2));
        const ctx = readable(smaller);
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(canvas, 0, 0, smaller.width, smaller.height);
        if (canvas !== source) canvas.width = 1;
        canvas = smaller;
      }
      const { width, height } = canvas, ctx = readable(canvas);
      const across = Math.ceil(width / TILE), down = Math.ceil(height / TILE);
      const states = channels.map(() => new Array<number>(across * down).fill(EMPTY));
      const blocks: Promise<AfObject>[][] = channels.map(() => []);
      for (let row = 0; row < down; row++) {
        const rows = Math.min(TILE, height - row * TILE);
        const { data } = ctx.getImageData(0, row * TILE, width, rows);
        for (let col = 0; col < across; col++) {
          const columns = Math.min(TILE, width - col * TILE);
          const planes = channels.map(channel => {
            const plane = new Uint8Array(TILE * TILE);
            for (let y = 0; y < rows; y++) {
              let from = 4 * (y * width + col * TILE) + channel;
              for (let x = 0; x < columns; x++, from += 4) plane[y * TILE + x] = data[from];
            }
            return plane;
          });
          // Nothing visible: leave the tile out of every channel.
          if (planes.at(-1)!.every(v => v === 0)) continue;
          planes.forEach((plane, channel) => {
            const first = plane[0];
            const flat = rows === TILE && columns === TILE && (first === 0 || first === 255) && plane.every(v => v === first);
            states[channel][row * across + col] = !flat ? PIXELS : first ? FULL : ZERO;
            if (!flat) blocks[channel].push(this.block(plane, columns, rows));
          });
        }
        await Promise.all(blocks.flat());
      }
      for (const channel of channels) {
        const [width, height, index, state] = tileTags(level, channel);
        fields.push([0x07, width, across], [0x07, height, down], [0xb1, index, await Promise.all(blocks[channel])], [0x81, state, states[channel]]);
      }
    }
    if (canvas !== source) canvas.width = 1;
    return { c: 'DyBm', f: fields };
  }

  private async pixels(canvas: AfCanvas, gray: boolean, border: number): Promise<AfField[]> {
    let source = canvas;
    if (border) {
      source = newCanvas(canvas.width + 2 * border, canvas.height + 2 * border);
      const ctx = readable(source);
      if (gray) ctx.fillRect(0, 0, source.width, source.height);
      ctx.drawImage(canvas, border, border);
    }
    const fields = raster(await this.bitmap(source, gray), [0, 0, source.width, source.height]);
    if (source !== canvas) source.width = 1;
    return fields;
  }

  async layer(canvas: AfCanvas, options: AfLayerOptions): Promise<AfObject> {
    const { x = 0, y = 0, scale = 1, cropped } = options, border = cropped ? 2 : 0;
    const matrix = [scale, 0, x - border * scale, 0, scale, y - border * scale];
    return { c: 'Rstr', f: [...node({ ...options, matrix }), ...await this.pixels(canvas, false, border)] };
  }

  /** Reads coverage from a grayscale canvas. */
  async mask(canvas: AfCanvas, x: number, y: number): Promise<AfObject> {
    return {
      c: 'MRst',
      f: [[0x2a, 'ComO', 0], ...node({ matrix: [1, 0, x - 2, 0, 1, y - 2], attached: true }), ...await this.pixels(canvas, true, 2)],
    };
  }

  group(name: string, children: AfObject[], options: { mask?: AfObject; hidden?: boolean } = {}): AfObject {
    const [fill] = field(this.doc.f, 'LIFl')[2], [line] = field(this.doc.f, 'LILn')[2];
    const color = field(field(this.doc.f, 'BFFl')[2][0].f, 'FDeF')[2];
    return {
      c: 'Grup',
      f: [
        ...node({ name, hidden: options.hidden }), [0xb1, 'Chld', children], [0xb1, 'AdCh', options.mask ? [options.mask] : []],
        [0x03, 'BFCr', 0], [0xb1, 'BFFl', [{ c: 'FDsc', f: [[0x31, 'FDeF', color]] }]], [0x03, 'LICr', 0],
        [0xb1, 'LILn', [line]], [0xb1, 'LIFl', [fill]], [0x2a, 'ComO', 0],
      ],
    };
  }

  /** Embed an editable design under a live Perspective or Mesh Warp filter. */
  artwork(name: string, design: AfDesign, shape: AfShape): AfObject {
    const file = `edc/${++this.designs}`;
    const parts = [new Uint8Array([0x45, 0x6d, 0x44, 0x63, 0, 0, 0, 0]), ...design.parts];
    this.files.push({ name: file, parts, method: STORED, size: sizeOf(parts), crc: crc32(parts) });

    const { w, h } = design;
    let matrix: number[], filter: AfObject;
    if ('grid' in shape) {
      const [left, top, right, bottom] = extent(shape.grid);
      matrix = [(right - left) / w, 0, (left + right) / 2, 0, (bottom - top) / h, (top + bottom) / 2];
      filter = meshFilter(matrix, shape.cells, shape.grid, this.size);
    } else {
      const { corners } = shape, [left, top, right, bottom] = extent(corners);
      const area = Math.abs(corners.reduce((sum, [x, y], i) => {
        const [nextX, nextY] = corners[(i + 1) % 4];
        return sum + x * nextY - nextX * y;
      }, 0)) / 2;
      const scale = Math.sqrt(Math.max(1, area) / (w * h));
      matrix = [scale, 0, (left + right) / 2, 0, scale, (top + bottom) / 2];
      filter = perspectiveFilter(matrix, design, corners, this.size);
    }
    const page: AfObject = { c: 'EDCI', f: [[0xb2, 'ETxW', { c: 'PCvD', v: 1, e: [null] }], [0xab, 'PgId', [design.pageId]]] };
    const content: AfObject = {
      c: 'EmbC',
      f: [
        [0x2b, 'File', ''], [0x33, 'EmbC', ['EmDc', file]], [0x33, 'PDFD', ['\0\0\0\0', '']], [0x2a, 'PThT', 0],
        [0x07, 'OHDP', 0xffffffff], [0x07, 'ODPI', 72], [0x31, 'ChIN', page],
      ],
    };
    const embedded: AfObject = {
      c: 'EmbR',
      f: [
        [0x31, 'EmCn', content], [0x31, 'Lwgt', null], [0x31, 'ChIN', page], [0x07, 'back', 0], [0x2a, 'PBBx', 2],
        [0x29, 'EmAC', true], [0x29, 'PssT', false], [0x29, 'npas', false], [0x31, 'LdOp', null],
      ],
    };
    return {
      c: 'EmbN',
      f: [
        [0x31, 'IRDS', { c: '00DS', f: [] }], [0x2b, 'IRFN', ''], [0x04, 'Flsz', 0], [0x08, 'MfTm', 0], [0x2b, 'FTyN', ''],
        [0x32, 'RPth', { c: 'PthT', v: 1, f: [[0x2b, 'Path', '']] }], [0x31, 'Stat', null], [0x2a, 'FTyp', 12], [0x2a, 'IPlc', 1],
        [0x29, 'AlUp', false], [0xb2, 'XmpC', { c: 'MapV', v: 1, e: [] }], [0xab, 'AltL', []], [0xab, 'ExtL', []],
        [0x31, 'Bitm', embedded], ...node({ name, matrix }), [0xb1, 'AdCh', [filter]], [0x07, 'SIdx', 0], [0x29, 'IsMs', true],
        [0x07, 'AIdx', 0], [0x07, 'ODPI', 72], [0x07, 'OHDP', 0xffffffff], [0x31, 'FCac', null], [0x31, 'FPro', null], [0x0a, 'RDPI', 0],
      ],
    };
  }

  /** `selected` is the layer Affinity highlights when it opens the document. */
  async finish(layers: AfObject[], title: string, { selected = layers.at(-1)!, preview }: { selected?: AfObject; preview?: Uint8Array } = {}) {
    const { root, doc, spread, size: { w, h } } = this;
    const pageId = newId(), created = Math.floor(Date.now() / 1000);
    const set = (object: AfObject | AfField[], name: string, value: unknown) => {
      field(Array.isArray(object) ? object : object.f, name)[2] = value;
    };
    set(doc, 'GooP', guid());
    set(doc, 'DfSz', [w, h]);
    set(spread, 'GooP', guid());
    set(spread, 'MiID', pageId);
    set(spread, 'Chld', layers);
    for (const name of ['RasS', 'Ras2']) {
      const selection = raster(blankBitmap(w, h, EMPTY, 7), NO_RECT);
      set(selection, 'BitI', [0, 0, w, h]);
      set(spread, name, { c: 'SRst', f: [[0x2a, 'ComO', 0], ...node(), ...selection] });
    }
    set(field(spread.f, 'SlcP')[2], 'SRct', [0, 0, w, h]);
    set(field(field(spread.f, 'SpMd')[2].f, 'PagR')[2][0], 'rctp', [0, 0, w, h]);
    set(field(doc.f, 'DCMD')[2], 'CrDt', created);
    set(field(doc.f, 'DCMD')[2], 'FSiz', '18446744073709551615');
    set(field(root, 'CSel')[2], 'Itms', [{ c: 'SItm', f: [[0x31, 'Objt', selected], [0xb1, 'SubS', []]] }]);
    set(root, 'LPer', { hex: hexId() });
    set(root, 'psDu', guid());
    const tree = await packFile('doc.dat', encodeTree(root, defaults.classes as unknown as AfClasses));
    return { parts: container([tree, ...this.files], created, title, preview), pageId, w, h } satisfies AfDesign;
  }
}
