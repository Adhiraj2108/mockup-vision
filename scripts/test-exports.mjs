// Local regression checks for the export panel, encoder selection and layered PSD.
import assert from 'node:assert/strict';
import { crc32, inflateSync } from 'node:zlib';
import { createServer } from 'vite';
import { readPsd, writePsdUint8Array } from 'ag-psd';

const vite = await createServer({
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true },
});

try {
  const {
    longestSide, getNativeExportDimensions, imageExportSize, resolutionOptions,
    hasCutout, hasVideo, documentSize, videoExportPlans,
  } = await vite.ssrLoadModule('/src/engine/gpu/exportPlan.ts');
  const { buildFilmPsdLayers, offsetLayer } = await vite.ssrLoadModule('/src/engine/gpu/psdExporter.ts');
  const photo = (masterWidth, masterHeight) => ({
    masterWidth, masterHeight,
    crop: { x: 0, y: 0, w: 1, h: 1 },
    layers: {},
  });
  const poster = photo(1152, 864);
  const still = { elements: [{ media: { kind: 'image' } }] };
  const video = { elements: [{ media: { kind: 'video' } }] };
  assert.equal(hasVideo({ surfaces: [{ elements: [] }, still] }), false);
  assert.equal(hasVideo({ surfaces: [still, video] }), true);
  assert.deepEqual(resolutionOptions(1152), [{ label: '1K', value: 1024 }, { label: 'Original', value: 1152 }]);
  assert.deepEqual(resolutionOptions(2048).map(o => o.label), ['1K', '2K']);
  assert.deepEqual(resolutionOptions(3000).map(o => o.value), [1024, 2048, 3000]);
  assert.deepEqual(resolutionOptions(8192).map(o => o.label), ['1K', '2K', '4K', '8K']);
  assert.deepEqual(resolutionOptions(610, [480, 720, 1024]).map(o => o.value), [480, 610]);
  assert.deepEqual(imageExportSize(poster, 8192), { width: 1152, height: 864, scale: 1 });
  assert.deepEqual(imageExportSize(photo(1153, 865), 4096), { width: 1153, height: 865, scale: 1 });
  const cutout = {
    ...photo(4096, 3072), transparentBg: true,
    layers: { objectMaskBlob: new Blob(), objectBbox: [.2, .05, .8, .95] },
  };
  assert.equal([poster, cutout].some(hasCutout), true);
  assert.equal(hasCutout({ ...poster, transparentBg: true }), false);
  const cropped = { ...photo(7865, 4321), crop: { x: .07, y: .02, w: .9, h: .83 } };
  for (const scene of [poster, cropped, cutout]) {
    for (const cap of [1024, 2048, 4096, 8192]) {
      const { width, height, scale } = imageExportSize(scene, cap);
      assert.equal(Math.max(width, height) <= cap, true);
      assert.deepEqual(getNativeExportDimensions(scene, scale), { width, height });
    }
  }

  // The 60 fps profile only works at 1080p. Probing the other profiles throws.
  globalThis.VideoFrame = class {};
  globalThis.VideoEncoder = {
    async isConfigSupported(config) {
      if (config.codec !== 'avc1.4D0034') throw new Error('Unsupported codec');
      return { supported: config.framerate === 30 || longestSide(config) <= 1920, config };
    },
  };
  const native = { width: 4096, height: 2304 };
  const full = await videoExportPlans(native, 30, 'mp4', 8192);
  const supported = [[1024, 576], [1920, 1080], [2048, 1152], [3840, 2160]];
  assert.deepEqual(full.map(p => [p.width, p.height]), supported);
  assert.deepEqual(full.map(p => [p.config.width, p.config.height]), supported);
  assert.deepEqual((await videoExportPlans(native, 60)).map(longestSide), [1024, 1920]);
  assert.deepEqual((await videoExportPlans(getNativeExportDimensions(poster), 30)).map(longestSide), [1024, 1152]);
  assert.deepEqual((await videoExportPlans({ width: 35, height: 25 }, 30)).map(longestSide), [34]);
  assert.deepEqual(await videoExportPlans({ width: 1, height: 12 }, 30), []);
  assert.deepEqual((await videoExportPlans({ width: 2304, height: 4096 }, 30)).map(p => p.width), [576, 1080, 1152, 2160]);
  delete globalThis.VideoEncoder;
  delete globalThis.VideoFrame;
  assert.deepEqual(await videoExportPlans(native, 30), []);
  globalThis.MediaRecorder = { isTypeSupported: type => type === 'video/mp4' };
  globalThis.HTMLCanvasElement = class { captureStream() {} };
  assert.equal((await videoExportPlans(native, 30)).at(-1).mime, 'video/mp4');

  // Exercise the real PSD writer and parser with tiny portrait and landscape layers.
  globalThis.ImageData = class {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      this.data = new Uint8ClampedArray(width * height * 4).fill(255);
    }
  };
  const photos = [{ width: 18, height: 32 }, { width: 32, height: 18 }];
  const size = documentSize(photos);
  assert.deepEqual(size, { width: 32, height: 32 });
  const children = photos.map(({ width, height }) => {
    const image = new ImageData(width, height);
    const canvas = { width, height, getContext: () => ({ getImageData: () => image }) };
    const film = buildFilmPsdLayers(canvas, canvas, .16);
    return offsetLayer(film, (size.width - width) / 2, (size.height - height) / 2);
  });
  const bytes = writePsdUint8Array({ ...size, children, imageData: new ImageData(size.width, size.height) });
  const reopened = readPsd(bytes, { skipCompositeImageData: true, skipLayerImageData: true, skipThumbnail: true });
  assert.equal(reopened.children.length, 2);
  for (const [i, group] of reopened.children.entries()) {
    assert.equal(group.children.length, 2);
    for (const { left, top, right, bottom } of group.children) {
      assert.deepEqual([left, top, right, bottom], i === 0 ? [7, 0, 25, 32] : [0, 7, 32, 25]);
    }
  }

  // Unpack a native Affinity document and compare its pixels, tables and nested design.
  const { AfDocument } = await vite.ssrLoadModule('/src/engine/gpu/afDocument.ts');
  const ramp = (width, height) => {
    const image = { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
    for (let i = 0; i < width * height; i++) image.data[4 * i] = i * 7;
    return image;
  };
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { Object.assign(this, { width, height }); }
    getContext() {
      return { drawImage() {}, fillRect() {}, getImageData: (x, y, width, height) => ramp(width, height) };
    }
  };
  const unpack = parts => {
    const file = Buffer.concat(parts);
    assert.equal(file.toString('latin1', 8, 16), 'nsrP#Inf');
    let at = Number(file.readBigUInt64LE(16));
    assert.equal(file.toString('latin1', at, at + 4), '#FT4');
    const count = Number(file.readBigUInt64LE(at + 44)), entries = new Map();
    at += 59;
    for (let i = 0; i < count; i++) {
      const [start, size, packed] = [5, 13, 21].map(offset => Number(file.readBigUInt64LE(at + offset)));
      const name = file.toString('latin1', at + 44, at + 44 + file.readUInt16LE(at + 42)), method = file[at + 33];
      assert.equal(file.toString('latin1', start, start + 4), '#Fil');
      const stored = file.subarray(start + 4, start + 4 + packed);
      assert.equal(crc32(stored), file.readUInt32LE(at + 38));
      const bytes = method & 1 ? inflateSync(stored) : Buffer.from(stored);
      if (method & 0x40) for (let k = 1; k < bytes.length; k++) bytes[k] += bytes[k - 1];
      assert.equal(bytes.length, size);
      assert.equal(crc32(bytes), file.readUInt32LE(at + 29));
      entries.set(name, bytes);
      at += 44 + name.length;
    }
    return entries;
  };
  const artwork = new AfDocument({ w: 40, h: 20 });
  const design = await artwork.finish([await artwork.layer(new OffscreenCanvas(40, 20), { name: 'Artwork 1' })], 'Artwork');
  const page = new AfDocument({ w: 300, h: 200 });
  const corners = [[10, 10], [210, 20], [200, 150], [20, 140]];
  const cells = 1, grid = Array.from({ length: 16 }, (_, i) => [i % 4 * 50, Math.floor(i / 4) * 40]);
  const stack = [
    await page.layer(new OffscreenCanvas(300, 200), { name: 'Base photo', locked: true }),
    page.group('Flat', [page.artwork('Edit', design, { corners })]),
    page.group('Curved', [page.artwork('Edit', design, { grid, cells })]),
  ];
  const { parts } = await page.finish(stack, 'Mockup', { preview: new Uint8Array(8) });
  const opened = unpack(parts);
  assert.equal(opened.keys().next().value, 'doc.dat');
  for (const text of ['Base photo', 'Flat', 'Curved']) assert.equal(opened.get('doc.dat').includes(text), true);
  const { data } = ramp(300, 200), tile = opened.get('d/1');
  for (const [x, y] of [[0, 0], [255, 0], [31, 199]]) assert.equal(tile[y * 256 + x], data[4 * (y * 300 + x)]);
  for (const name of ['edc/1', 'edc/2']) {
    const nested = opened.get(name);
    assert.equal(nested.toString('latin1', 0, 4), 'EmDc');
    assert.equal(unpack([nested.subarray(8)]).get('doc.dat').includes('Artwork 1'), true);
  }
  console.log('Export size, MP4 support, PSD film alignment and Affinity document checks passed.');
} finally {
  await vite.close();
}
