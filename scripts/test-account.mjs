// Exercise login checks, packing and sync with in-memory computers. No network, no account.
import assert from 'node:assert/strict';
import { createServer } from 'vite';

const vite = await createServer({
  configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
});
try {
  const load = name => vite.ssrLoadModule('/src/account/' + name + '.ts');
  const { readConfig, accountConfig } = await load('config');
  assert.equal(accountConfig, null, 'accounts are off by default');
  assert.equal(readConfig('{"apiKey":"a"}'), null);

  const { loginUrl, checkReturn } = await load('login');
  const { url, attempt } = await loginUrl('client', 'https://site.example/', 1000);
  const asked = new URL(url).searchParams;
  assert.equal(asked.get('response_type'), 'id_token', 'never ask for an access token');
  assert.equal(asked.get('scope'), 'openid email profile');
  const { createHash } = await import('node:crypto');
  const sent = createHash('sha256').update(attempt.nonce).digest('hex');
  assert.equal(asked.get('nonce'), sent, 'Firebase compares the hash of the nonce it gets');
  const jwt = claims => `h.${Buffer.from(JSON.stringify({ nonce: sent, aud: 'client', name: 'Zoë', ...claims })).toString('base64url')}.s`;
  const back = (fields, tried = attempt, now = 2000) => checkReturn('#' + new URLSearchParams({ state: attempt.state, ...fields }), tried, 'client', now);
  assert.deepEqual(await back({ id_token: jwt() }), { token: jwt(), nonce: attempt.nonce });
  for (const [why, value] of Object.entries({
    'no login started here': back({ id_token: jwt() }, null),
    'wrong state': back({ id_token: jwt(), state: 'x' }),
    'old attempt': back({ id_token: jwt() }, attempt, 1e9),
    'nonce not hashed': back({ id_token: jwt({ nonce: attempt.nonce }) }),
    'replayed token': back({ id_token: jwt({ nonce: 'x' }) }),
    'token for another app': back({ id_token: jwt({ aud: 'x' }) }),
    'not a token': back({ id_token: 'x' }),
  })) assert.deepEqual(await value, { error: 'failed' }, why);
  assert.deepEqual(await back({ error: 'access_denied' }), { error: 'cancelled' });
  assert.equal(await checkReturn('#terms', attempt, 'client'), null);

  const { packProject, unpackProject } = await load('pack');
  const { syncHistory, SyncStopped } = await load('sync');
  const project = (name = 'One') => {
    const media = { kind: 'image', name: 'art.png', objectUrl: 'blob:x', blob: new Blob(['art'], { type: 'image/png' }) };
    const elements = [{ id: 'art', media }];
    const scene = id => ({ id, name, prompt: 'SECRET', surfaces: [{ id: 1, elements, media }],
      layers: { masterBlob: new Blob(['photo ' + id], { type: 'image/webp' }), masterUrl: 'blob:y', uvField: { width: 1, height: 1, data: new Float32Array([.5, 2]) } } });
    return { scenes: [scene('a'), scene('b')], activeSceneId: 'a', layout: 'carousel', apiKey: 'SECRET' };
  };
  const packed = await packProject(project());
  assert.equal(packed.files.size, 5, 'two photos, one shared artwork, one field, the project');
  for (const blob of packed.files.values()) assert.ok(!/SECRET|blob:/.test(await blob.text()), 'private data stays here');
  const restored = await unpackProject(packed.files.get(packed.project), async name => packed.files.get(name));
  const [a, b] = restored.scenes;
  assert.equal(a.surfaces[0].elements, b.surfaces[0].elements, 'shared artwork stays shared');
  assert.equal(a.surfaces[0].media.blob.type, 'image/png');
  assert.deepEqual([...a.layers.uvField.data], [.5, 2]);

  const long = project();
  long.scenes[0].mesh = Array.from({ length: 200_000 }, (_, i) => i);
  const longPacked = await packProject(long);
  const longBack = await unpackProject(longPacked.files.get(longPacked.project), async name => longPacked.files.get(name));
  assert.equal(longBack.scenes[0].mesh.at(-1), 199_999, 'long lists survive');

  function makeCloud() {
    const docs = new Map(), files = new Map();
    const cloud = { docs, files, puts: 0, async list() { return structuredClone([...docs.values()]); },
      async commit(doc, expected) {
        if ((docs.get(doc.id)?.revision ?? null) !== expected) return false;
        docs.set(doc.id, structuredClone(doc));
        return true;
      },
      async put(name, blob) { cloud.puts++; files.set(name, blob); },
      async get(name) { if (!files.has(name)) throw new Error('missing'); return files.get(name); } };
    return cloud;
  }
  function makeLocal() {
    const entries = new Map();
    const local = { entries, open: null,
      async list() { return [...entries.values()].map(e => ({ ...e.item })); },
      async read(id) { const e = entries.get(id); return e?.project && { item: { ...e.item }, project: e.project }; },
      async replace(item, project, expected) {
        if (entries.get(item.id)?.item.revision !== expected) return false;
        entries.set(item.id, { item, project });
        return true;
      },
      async remove(id, revision) { if (entries.get(id)?.item.revision === revision) entries.delete(id); },
      async markSynced(id, synced) { entries.get(id).item.synced = synced; },
      async savePicture(id, picture) { entries.get(id).item.picture = picture; },
      async isOpen(id) { return local.open === id; },
      save(id, name, extra) {
        const before = entries.get(id)?.item;
        entries.set(id, { project: project(name), item: { id, name, createdAt: '2026-01-01', sceneIds: ['a'], palette: {}, transparent: false,
          revision: crypto.randomUUID(), synced: before?.synced, edited: !!before, ...extra } });
      },
      erase(id) { const { item } = entries.get(id); entries.set(id, { item: { ...item, deletedAt: 1, erased: true } }); },
      names: () => [...entries.values()].filter(e => !e.item.deletedAt).map(e => e.item.name).sort() };
    return local;
  }

  const cloud = makeCloud(), one = makeLocal(), two = makeLocal();
  const sync = computer => syncHistory(cloud, computer);
  one.save('m', 'First');
  one.save('sample-alder', 'Sample');
  await sync(one); await sync(two);
  assert.deepEqual(two.names(), ['First'], 'untouched samples stay on their computer');
  const uploads = cloud.puts;
  await sync(one); await sync(two);
  assert.equal(cloud.puts, uploads, 'nothing to do, nothing sent');
  two.save('m', 'Second');
  const picture = { revision: 'old', width: 1, height: 1, full: new Blob(['f']), thumb: new Blob(['t']) };
  one.entries.get('m').item.picture = picture;
  await sync(two); await sync(one);
  assert.equal(one.entries.get('m').item.picture, picture, 'the previous picture stays until the new one is ready');
  assert.deepEqual(one.names(), ['Sample', 'Second']);
  assert.equal(cloud.puts, uploads + 1, 'an edit does not upload the photos again');

  // The same mockup edited on both.
  one.save('m', 'Mine'); two.save('m', 'Theirs');
  await sync(one);
  assert.equal((await sync(two)).conflicts, 1);
  await sync(one);
  assert.deepEqual(one.names(), ['Mine', 'Sample', 'Theirs']);
  assert.deepEqual(two.names(), ['Mine', 'Theirs']);
  one.save('m', 'Same'); two.save('m', 'Same');
  await sync(one); await sync(two); await sync(one);
  assert.ok(two.names().includes('Same') && two.names().includes('Same 2'), 'equal names are told apart');

  // An open mockup never changes underneath the person editing it.
  one.save('m', 'Newer');
  await sync(one);
  two.open = 'm';
  assert.equal((await sync(two)).waiting, 1);
  assert.ok(two.names().includes('Same'));
  two.open = null;
  await sync(two);
  assert.ok(two.names().includes('Newer'));

  // Edited while the upload was running: the newer edit stays unsent rather than being marked as synced.
  one.save('m', 'Before');
  const put = cloud.put;
  cloud.put = async (...args) => { cloud.put = put; await put(...args); one.save('m', 'During'); };
  await sync(one);
  assert.notEqual(one.entries.get('m').item.synced, one.entries.get('m').item.revision);
  await sync(one);
  assert.equal(cloud.docs.get('m').item.name, 'During');
  await sync(two);

  // Deletes travel, and lose against an edit.
  one.erase('m');
  two.save('m', 'Edited meanwhile');
  await sync(two); await sync(one);
  assert.ok(one.names().includes('Edited meanwhile'));
  two.erase('m');
  await sync(two); await sync(one);
  assert.ok(!one.entries.has('m') && !two.entries.has('m') && cloud.docs.get('m').deleted);

  // A damaged file fails alone and never replaces a good copy.
  one.save('good', 'Good'); one.save('bad', 'Bad');
  await sync(one);
  cloud.files.set(cloud.docs.get('bad').project, new Blob(['damaged']));
  const partial = await sync(two);
  assert.equal(partial.failed, 1);
  assert.ok(two.names().includes('Good') && !two.names().includes('Bad'));

  // Losing the connection or access stops at once, and an emptied account erases nothing.
  await assert.rejects(syncHistory({ ...cloud, async list() { throw new SyncStopped('denied'); } }, one), { reason: 'denied' });
  const kept = one.names();
  await syncHistory(makeCloud(), one);
  assert.deepEqual(one.names(), kept);

  // An edited sample joins the account and replaces untouched ones.
  two.save('sample-alder', 'Sample');
  one.save('sample-alder', 'My sample');
  await sync(one); await sync(two);
  assert.ok(two.names().includes('My sample') && !two.names().includes('Sample'));
  console.log('Login checks, private packing, two-computer sync, conflicts, deletes and failures passed.');
} finally {
  await vite.close();
}
