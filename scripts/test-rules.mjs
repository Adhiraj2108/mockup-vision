// Proves the access rules against local Firebase emulators. No account or network needed. See firebase/README.md.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const PROJECT = 'demo-mockup';
const OWNER = 'owner@example.com';
const BUCKET = PROJECT + '.appspot.com';
const DOCS = `http://127.0.0.1:8080/v1/projects/${PROJECT}/databases/(default)/documents`;
const FILES = `http://127.0.0.1:9199/v0/b/${BUCKET}/o`;
const NAME = 'a'.repeat(64);

for (const file of ['firestore.rules', 'storage.rules']) {
  assert.ok(!/[\w.]+@[\w.]+/.test(readFileSync('firebase/' + file, 'utf8')), 'Keep real addresses out of the repository');
}

const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(uid, claims = {}, provider = 'google.com') {
  const now = Math.floor(Date.now() / 1000);
  return `${encode({ alg: 'none' })}.${encode({
    iss: 'https://securetoken.google.com/' + PROJECT, aud: PROJECT, sub: uid, user_id: uid, iat: now, exp: now + 3600, auth_time: now,
    email: OWNER, email_verified: true, firebase: { sign_in_provider: provider, identities: {} }, ...claims,
  })}.`;
}
const people = {
  'nobody': null,
  'another Google account': token('stranger', { email: 'stranger@example.com' }),
  'an unverified copy of the address': token('fake', { email_verified: false }),
  'the address through another provider': token('fake', {}, 'password'),
  'the owner address with a suffix': token('fake', { email: OWNER + '.evil.com' }),
  'an account without an address': token('fake', { email: undefined }),
};
const owner = token('owner');
const auth = who => who ? { Authorization: 'Bearer ' + who } : {};
const mockup = deletedAt => ({ fields: { revision: { stringValue: 'one' }, deletedAt } });
const none = { nullValue: null };
const docs = (path, who, method = 'GET', body) => fetch(DOCS + path, {
  method, headers: { 'Content-Type': 'application/json', ...auth(who) }, body: body && JSON.stringify(body),
}).then(r => r.status);
const write = (path, who, body) => docs(path, who, 'PATCH', body);
const file = (path, who, method = 'GET', query = '') => fetch(`${FILES}/${encodeURIComponent(path)}${query}`, { method, headers: auth(who) }).then(r => r.status);
async function put(path, who, type = 'application/octet-stream') {
  const body = `--x\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name: path, contentType: type })}\r\n--x\r\nContent-Type: ${type}\r\n\r\nbytes\r\n--x--`;
  return fetch(`${FILES}?name=${encodeURIComponent(path)}`, {
    method: 'POST', headers: { ...auth(who), 'Content-Type': 'multipart/related; boundary=x', 'X-Goog-Upload-Protocol': 'multipart' }, body,
  }).then(r => r.status);
}
const refused = async (status, message) => assert.ok([401, 403].includes(await status), `${message}: ${await status}`);
const allowed = async (status, message) => assert.equal(await status, 200, message);

// The owner's data exists, so a refusal below cannot be mistaken for "not found".
await allowed(write('/accounts/owner/mockups/one', owner, mockup(none)), 'owner creates');
await allowed(docs('/accounts/owner/mockups', owner), 'owner lists');
await allowed(put(`accounts/owner/files/${NAME}`, owner), 'owner uploads');
await allowed(file(`accounts/owner/files/${NAME}`, owner, 'GET', '?alt=media'), 'owner downloads');

for (const [name, who] of Object.entries(people)) {
  for (const uid of ['owner', 'fake', 'stranger']) {
    await refused(docs(`/accounts/${uid}/mockups/one`, who), name + ' reads a mockup');
    await refused(docs(`/accounts/${uid}/mockups`, who), name + ' lists mockups');
    await refused(write(`/accounts/${uid}/mockups/two`, who, mockup(none)), name + ' creates a mockup');
    await refused(write(`/accounts/${uid}/mockups/one`, who, mockup(none)), name + ' changes a mockup');
    await refused(docs(`/accounts/${uid}/mockups/one`, who, 'DELETE'), name + ' deletes a mockup');
    await refused(write(`/accounts/${uid}/state/unused`, who, mockup(none)), name + ' writes state');
    await refused(file(`accounts/${uid}/files/${NAME}`, who), name + ' reads file details');
    await refused(file(`accounts/${uid}/files/${NAME}`, who, 'GET', '?alt=media'), name + ' downloads a file');
    await refused(put(`accounts/${uid}/files/${'b'.repeat(64)}`, who), name + ' uploads a file');
    await refused(file(`accounts/${uid}/files/${NAME}`, who, 'DELETE'), name + ' deletes a file');
    await refused(fetch(`${FILES}?prefix=accounts/${uid}/files/&delimiter=/`, { headers: auth(who) }).then(r => r.status), name + ' lists files');
  }
  await refused(docs('/anything/else', who), name + ' reads elsewhere');
}

// Even the owner's login is kept to its own paths, file types and the 30-day delay.
await refused(docs('/accounts/stranger/mockups', owner), 'owner in another account');
await refused(write('/anything/else', owner, mockup(none)), 'owner writes elsewhere');
await refused(put(`accounts/owner/files/${'b'.repeat(64)}`, owner, 'text/html'), 'a web page as a file');
await refused(put('accounts/owner/files/readme', owner), 'a file with another name');
await refused(put('elsewhere', owner), 'a file elsewhere');
await refused(file(`accounts/owner/files/${NAME}`, owner, 'DELETE'), 'erasing a new file');
await refused(docs('/accounts/owner/mockups/one', owner, 'DELETE'), 'erasing a live mockup');
const old = { timestampValue: '2020-01-01T00:00:00Z' };
await refused(write('/accounts/owner/mockups/one', owner, mockup(old)), 'backdating a delete');
await refused(write('/accounts/owner/mockups/new', owner, mockup(old)), 'creating a backdated delete');
await allowed(fetch(DOCS + ':commit', { method: 'POST', headers: { 'Content-Type': 'application/json', ...auth(owner) }, body: JSON.stringify({ writes: [{
  update: { name: `projects/${PROJECT}/databases/(default)/documents/accounts/owner/mockups/one`, fields: { revision: { stringValue: 'one' } } },
  updateTransforms: [{ fieldPath: 'deletedAt', setToServerValue: 'REQUEST_TIME' }],
}] }) }).then(r => r.status), 'owner deletes with Undo time');
await refused(docs('/accounts/owner/mockups/one', owner, 'DELETE'), 'erasing before 30 days');
console.log('Access rules passed: only the owner, only their own files, nothing erased early.');
