/**
 * Serializes the tagged object tree in an Affinity document (`doc.dat`).
 * A field is [type, tag, value]. An object has a class and fields, and is written
 * once: every later use of the same object becomes a reference to the first.
 */
export type AfField = [type: number, tag: string, value: any];
export interface AfObject { c: string; f: AfField[] }
/** Class name → [version, parent class, static fields]. */
export type AfClasses = Record<string, [number, string | null, AfField[]]>;

const encoder = new TextEncoder();

export class ByteWriter {
  private bytes = new Uint8Array(1 << 16);
  private view = new DataView(this.bytes.buffer);
  length = 0;

  /** Reserve `size` bytes and return their offset. */
  private take(size: number) {
    const at = this.length;
    this.length += size;
    if (this.length > this.bytes.length) {
      const grown = new Uint8Array(Math.max(this.bytes.length * 2, this.length));
      grown.set(this.bytes);
      this.bytes = grown;
      this.view = new DataView(grown.buffer);
    }
    return at;
  }
  u8(v: number) { const at = this.take(1); this.view.setUint8(at, v); }
  u16(v: number) { const at = this.take(2); this.view.setUint16(at, v, true); }
  u32(v: number) { const at = this.take(4); this.view.setUint32(at, v, true); }
  u64(v: number | string) { const at = this.take(8); this.view.setBigUint64(at, BigInt(v), true); }
  f32(v: number) { const at = this.take(4); this.view.setFloat32(at, v, true); }
  f64(v: number) { const at = this.take(8); this.view.setFloat64(at, v, true); }
  raw(v: ArrayLike<number>) { const at = this.take(v.length); this.bytes.set(v, at); }
  text(v: string) { this.raw(encoder.encode(v)); }
  /** Four-letter codes are stored back to front. */
  tag(v: string) { for (let i = 3; i >= 0; i--) this.u8(v.charCodeAt(i)); }
  done() { return this.bytes.slice(0, this.length); }
}

type Scalar = 'u8' | 'u16' | 'u32' | 'u64' | 'f32' | 'f64';
/** Field type → [number format, count]. Adding 0x80 to a type makes it a list. */
const SCALARS: Record<number, [Scalar, number]> = {
  0x01: ['u8', 1], 0x02: ['u16', 1], 0x03: ['u32', 1], 0x04: ['u64', 1], 0x07: ['u32', 1], 0x08: ['u64', 1],
  0x09: ['f32', 1], 0x0a: ['f64', 1], 0x15: ['u32', 2], 0x17: ['u32', 4],
  0x24: ['f64', 2], 0x26: ['f64', 4], 0x28: ['f64', 6], 0x29: ['u8', 1], 0x2a: ['u32', 1],
  0x2f: ['u32', 1], 0x34: ['u32', 1], 0x38: ['u32', 1], 0x44: ['f32', 4], 0x48: ['f32', 5],
};
const LIST = 0x80;
const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], byte => parseInt(byte, 16));

export function encodeTree(root: AfField[], classes: AfClasses): Uint8Array {
  const out = new ByteWriter();
  const ids = new Map<AfObject, number>();
  const known = new Set<string>();

  function classRef(name: string | null) {
    if (!name) return out.u8(2);
    if (known.has(name)) {
      out.u8(1);
      return out.tag(name);
    }
    const definition = classes[name];
    if (!definition) throw new Error('Unknown Affinity class ' + name);
    const [version, parent, statics] = definition;
    out.u8(0);
    out.tag(name);
    out.u16(version);
    writeFields(statics);
    known.add(name);
    classRef(parent);
  }
  function object(value: AfObject | null) {
    if (!value) return out.u8(0);
    const id = ids.get(value);
    if (id !== undefined) {
      out.u8(2);
      return out.u32(id);
    }
    out.u8(1);
    out.u32(ids.size);
    ids.set(value, ids.size);
    classRef(value.c);
    writeFields(value.f);
  }
  function scalar(type: number, value: any) {
    if (value?.hex !== undefined) return out.raw(fromHex(value.hex));
    const [format, count] = SCALARS[type];
    for (const n of count > 1 ? value : [value]) out[format](type === 0x29 ? (n ? 1 : 0) : n);
  }
  function write(type: number, tag: string, value: any) {
    if (SCALARS[type]) return scalar(type, value);
    switch (type) {
      case 0x2b: { // text
        const bytes = encoder.encode(value);
        out.u32(bytes.length);
        return out.raw(bytes);
      }
      case 0x2c: { // bytes
        const bytes = fromHex(value.hex);
        out.u16(bytes.length);
        return out.raw(bytes);
      }
      case 0x31: return object(value);
      case 0xb1:
        out.u32(value.length);
        return value.forEach(object);
      case 0xab: { // text list
        const items = value.map((item: string) => encoder.encode(item));
        out.u32(items.reduce((sum: number, item: Uint8Array) => sum + item.length + 4, 0));
        out.u32(items.length);
        return items.forEach((item: Uint8Array) => { out.u32(item.length); out.raw(item); });
      }
      case 0x30: // curve handles
        if (!value) return out.u8(0);
        out.raw([1, 0, 0xac]);
        out.u32(value.length);
        out.u16(18);
        for (const [x, y, a, b] of value) { out.f64(x); out.f64(y); out.u8(a); out.u8(b); }
        return out.u8(0);
      case 0x32: // structure
        if (!value) return out.u8(0);
        out.u8(1);
        out.tag(value.c);
        out.u16(value.v);
        return writeFields(value.f);
      case 0xb2: // structure list
        out.u32(value.e.length);
        out.tag(value.c);
        out.u16(value.v);
        return value.e.forEach((fields: AfField[] | null) => {
          out.u8(fields ? 1 : 0);
          if (fields) writeFields(fields);
        });
      case 0x33: // file inside the container
        out.tag(value[0]);
        out.u32(value[1].length);
        return out.text(value[1]);
    }
    if (!SCALARS[type - LIST]) throw new Error(`Unknown Affinity field ${tag} (${type})`);
    out.u32(value.length);
    for (const item of value) scalar(type - LIST, item);
  }
  function writeFields(fields: AfField[]) {
    for (const [type, tag, value] of fields) {
      out.u8(type);
      out.tag(tag);
      write(type, tag, value);
    }
    out.u8(0);
  }

  out.raw([0, 0xff, 0x4b, 0x53, 2, 0]);
  out.tag('Pers');
  out.u16(1);
  out.u32(32);
  writeFields(root);
  return out.done();
}
