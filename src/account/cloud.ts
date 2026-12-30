import { initializeApp } from 'firebase/app';
import {
  indexedDBLocalPersistence, initializeAuth, OAuthProvider, onAuthStateChanged, signInWithCredential, signOut, type User,
} from 'firebase/auth';
import {
  collection, deleteDoc, deleteField, doc, getDoc, getDocs, getFirestore, runTransaction, serverTimestamp, setDoc, setLogLevel, Timestamp,
} from 'firebase/firestore/lite';
import { deleteObject, getBlob, getStorage, list, ref, uploadBytes, uploadBytesResumable } from 'firebase/storage';
import type { AccountConfig } from './config';
import { SyncStopped, type Cloud } from './sync';

export interface AccountUser { id: string; name: string; email: string; photo: string }

const MONTH = 30 * 86_400_000;

function describe(user: User): AccountUser {
  // The Google entry is renewed at every login. The copy on the user can stay as it was at the first one.
  const url = user.providerData[0]?.photoURL ?? user.photoURL ?? '';
  const photo = /^https:\/\/lh3\.googleusercontent\.com\//.test(url) ? url : '';
  return { id: user.uid, name: user.displayName ?? '', email: user.email ?? '', photo };
}

/** Firebase, loaded only for someone who logs in. Popups and Google scripts are left out on purpose. */
export function connect(config: AccountConfig) {
  const app = initializeApp({ apiKey: config.apiKey, appId: config.appId, projectId: config.projectId, storageBucket: config.storageBucket });
  const auth = initializeAuth(app, { persistence: indexedDBLocalPersistence });
  setLogLevel('silent'); // Its messages contain the account id.
  const db = getFirestore(app);
  const storage = getStorage(app);

  function cloudFor(uid: string): Cloud & { tidy(): Promise<void> } {
    const mockups = collection(db, 'accounts', uid, 'mockups');
    const unused = doc(db, 'accounts', uid, 'state', 'unused');
    const files = ref(storage, `accounts/${uid}/files`);

    /** Tells a lost connection or lost access apart from one mockup failing. */
    async function run<T>(work: () => Promise<T>): Promise<T> {
      if (auth.currentUser?.uid !== uid) throw new SyncStopped('out');
      try {
        return await work();
      } catch (error) {
        if (auth.currentUser?.uid !== uid) throw new SyncStopped('out');
        const code = (error as { code?: string }).code ?? '';
        if (code === 'permission-denied' || code === 'unauthenticated') throw new SyncStopped('denied');
        if (!navigator.onLine || /unavailable|network|retry-limit|deadline/.test(code)
          || /failed to fetch|load failed|networkerror/i.test(String(error))) throw new SyncStopped('offline');
        throw error;
      }
    }

    const read = async () => {
      const found = await run(() => getDocs(mockups));
      return found.docs.map(entry => {
        const { revision, item, project, files, picture, deletedAt } = entry.data();
        return { id: entry.id, revision, item: JSON.parse(item), project, files, picture, deletedAt: deletedAt as Timestamp | null };
      });
    };

    return {
      list: async () => (await read()).map(({ deletedAt, ...mockup }) => ({ ...mockup, deleted: !!deletedAt })),
      commit: ({ id, deleted, item, ...mockup }, expected) => run(() => runTransaction(db, async tx => {
        const target = doc(mockups, id);
        const current = await tx.get(target);
        if ((current.exists() ? current.data().revision : null) !== expected) return false;
        tx.set(target, { ...mockup, item: JSON.stringify(item), savedAt: serverTimestamp(), deletedAt: deleted ? serverTimestamp() : null });
        return true;
      })),
      put: (name, blob) => run(async () => {
        const target = ref(files, name);
        const metadata = { contentType: 'application/octet-stream', cacheControl: 'private, max-age=0' };
        await (blob.size > 4 << 20 ? uploadBytesResumable(target, blob, metadata) : uploadBytes(target, blob, metadata));
      }),
      // Read through the access rules. Download links are never created or stored: anyone holding one could open it.
      get: name => run(() => getBlob(ref(files, name))),

      /** Erases what was deleted 30 days ago. A file must also have been unused that long, so a slow computer
       * that still refers to it can finish. The access rules enforce the same delay. */
      async tidy() {
        const before = Date.now() - MONTH;
        for (const { id, deletedAt } of await read()) {
          if (deletedAt && deletedAt.toMillis() < before) await run(() => deleteDoc(doc(mockups, id)));
        }
        const marks: Record<string, Timestamp> = (await run(() => getDoc(unused))).data() ?? {};
        const names: string[] = [];
        let pageToken: string | undefined;
        do {
          const page = await run(() => list(files, { maxResults: 1000, pageToken }));
          names.push(...page.items.map(item => item.name));
          pageToken = page.nextPageToken;
        } while (pageToken);
        // Read the list again: only files nothing refers to right now may be touched.
        const used = new Set((await read()).flatMap(({ project, files, picture }) => [project, ...files, ...picture ? [picture.full, picture.thumb] : []]));
        const change: Record<string, unknown> = {};
        const present = new Set(names);
        for (const name of Object.keys(marks)) if (used.has(name) || !present.has(name)) change[name] = deleteField();
        for (const name of names) {
          if (used.has(name)) continue;
          if (!marks[name]) change[name] = serverTimestamp();
          else if (marks[name].toMillis() < before) {
            try {
              await run(() => deleteObject(ref(files, name)));
              change[name] = deleteField();
            } catch (error) {
              if (error instanceof SyncStopped) throw error; // Otherwise the next day tries this file again.
            }
          }
        }
        if (Object.keys(change).length) await run(() => setDoc(unused, change, { merge: true }));
      },
    };
  }

  return {
    cloudFor,
    onUser: (listen: (user: AccountUser | null) => void) => onAuthStateChanged(auth, user => listen(user && describe(user))),
    logIn: async (idToken: string, rawNonce: string) => describe((await signInWithCredential(auth,
      new OAuthProvider('google.com').credential({ idToken, rawNonce }))).user),
    logOut: () => signOut(auth),
  };
}
