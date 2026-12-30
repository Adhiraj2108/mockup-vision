import { create } from 'zustand';
import { accountConfig } from '../account/config';
import type { AccountUser } from '../account/cloud';
import { goToGoogle, type LoginReturn } from '../account/login';
import type { Local } from '../account/sync';
import {
  eraseDeleted, forgetSynced, listHistory, markSynced, readEntry, removeEntry, removeSynced, replaceEntry, saveHistoryPicture,
} from '../engine/storage';
import { ACTION_NOTICE_MS, notify } from './useNotificationStore';
import { flushHistory, useAppStore } from './useAppStore';

export type SyncState = { kind: 'done' | 'offline' | 'failed' } | { kind: 'busy'; done: number; total: number };
interface AccountState {
  open: boolean;
  /** `starting` covers the moment before a saved login is confirmed. */
  status: 'out' | 'starting' | 'in' | 'denied';
  user: AccountUser | null;
  sync: SyncState;
  leaving: boolean;
  working: boolean;
}

export const accountsAvailable = !!accountConfig;
export const useAccount = create<AccountState>(() => ({
  open: false, status: 'out', user: null, sync: { kind: 'busy', done: 0, total: 0 }, leaving: false, working: false,
}));

// Only an id, so visitors who never log in never load Firebase. Cleared first on logout, which stops other tabs.
const KEY = 'mockup_vision_account';
const LAST = 'mockup_vision_account_last';
const TIDY = 'mockup_vision_account_tidy';
const read = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
export const signedIn = () => !!accountConfig && !!read(KEY);

const load = async () => {
  const [{ connect }, sync] = await Promise.all([import('../account/cloud'), import('../account/sync')]);
  return { ...connect(accountConfig!), ...sync };
};
let loading: ReturnType<typeof load> | undefined;
const service = () => loading ??= load().catch(error => { loading = undefined; throw error; });

const lock = <T>(work: () => Promise<T>) => navigator.locks.request('mockup-vision-sync', work) as Promise<T>;
const openLock = (id: string) => `mockup-vision-open-${id}`;

const editing = (id: string) => {
  const app = useAppStore.getState();
  return app.projectId === id && !!app.scene && (app.stage === 'studio' || app.exportOpen || !!app.unsavedExitTarget);
};

const local: Local = {
  list: listHistory,
  read: readEntry,
  async replace(item, project, expected) {
    if (editing(item.id) || !signedIn()) return false;
    const replaced = await replaceEntry(item, project, expected);
    // The copy still in memory is older now. Opening the mockup again must read the new one.
    if (replaced && useAppStore.getState().projectId === item.id) useAppStore.setState({ projectId: crypto.randomUUID() });
    return replaced;
  },
  remove: removeEntry,
  markSynced,
  savePicture: saveHistoryPicture,
  async isOpen(id) {
    const { useHistory } = await import('./useHistory');
    const { held } = await navigator.locks.query();
    return !!held?.some(({ name }) => name === openLock(id)) || editing(id) || useHistory.getState().openingId === id;
  },
};

let release: (() => void) | undefined;
let holding = '';
/** Other tabs leave a mockup alone while it is open in this one. */
function holdOpenProject() {
  const { projectId } = useAppStore.getState();
  const next = signedIn() && editing(projectId) ? projectId : '';
  if (next === holding) return;
  release?.();
  release = undefined;
  holding = next;
  if (next) void navigator.locks.request(openLock(next), { mode: 'shared' }, () => holding === next
    ? new Promise<void>(resolve => { release = resolve; }) : undefined);
}

let timer = 0;
let running: Promise<void> | undefined;
let again = false;

/** Soon, not now: several changes in a row become one pass. */
export function requestSync(delay = 1500) {
  if (!signedIn()) return;
  window.clearTimeout(timer);
  timer = window.setTimeout(() => void syncNow(), delay);
}

export function syncNow(): Promise<void> {
  if (running) { again = true; return running; }
  running = pass().finally(() => {
    running = undefined;
    if (again) { again = false; requestSync(); }
  });
  return running;
}

async function pass() {
  const { user } = useAccount.getState();
  if (!user || !signedIn()) return;
  try {
    await flushHistory();
    const { syncHistory, cloudFor, SyncStopped } = await service();
    await lock(async () => {
      if (read(KEY) !== user.id) throw new SyncStopped('out');
      // A different account must not inherit what this browser knows about the previous one.
      if (read(LAST) !== user.id) {
        await forgetSynced();
        localStorage.setItem(LAST, user.id);
      }
      await eraseDeleted(Date.now() - 2 * ACTION_NOTICE_MS, true);
      const cloud = cloudFor(user.id);
      const result = await syncHistory(cloud, local, (done, total) => useAccount.setState({ sync: { kind: 'busy', done, total } }));
      if (result.changed) await (await import('./useHistory')).reloadHistory();
      if (result.conflicts) notify('A mockup was edited on two computers. Both versions are in History.');
      useAccount.setState({ sync: { kind: result.failed ? 'failed' : 'done' } });
      if (result.waiting || result.failed) requestSync(60_000);
      if (!result.failed && Date.now() - Number(read(TIDY) ?? 0) > 86_400_000) {
        // Housekeeping only. The next day tries again.
        await cloud.tidy().then(() => localStorage.setItem(TIDY, String(Date.now()))).catch(() => {});
      }
    });
  } catch (error) {
    const reason = (error as { reason?: string }).reason;
    if (reason === 'denied') await refuse();
    else if (reason === 'out') await forget();
    else {
      useAccount.setState({ sync: { kind: reason === 'offline' || !navigator.onLine ? 'offline' : 'failed' } });
      if (error instanceof DOMException && error.name === 'QuotaExceededError') {
        notify('This browser is out of space, so not every mockup from your account is here.', 'error');
      }
    }
  }
}

async function forget() {
  if (useAccount.getState().status === 'denied') return;
  useAccount.setState({ status: 'out', user: null, leaving: false, working: false });
  holdOpenProject();
}

async function refuse() {
  localStorage.removeItem(KEY);
  useAccount.setState({ status: 'denied', user: null, open: true, leaving: false, working: false });
  await (await service()).logOut().catch(() => {});
}

export async function logIn() {
  if (!accountConfig) return;
  useAccount.setState({ working: true });
  // The page is about to be replaced. Edits still waiting go to History first.
  await flushHistory();
  await goToGoogle(accountConfig.clientId);
}
// Back from Google restores the page as it was.
if (typeof window !== 'undefined') window.addEventListener?.('pageshow', event => { if (event.persisted) useAccount.setState({ working: false }); });

/** With `remove`, this browser's copies go only once the account has all of them. */
export async function logOut(remove: boolean) {
  useAccount.setState({ working: true });
  try {
    if (remove) {
      // Deletes still waiting for Undo become final, so the account hears about them too.
      await eraseDeleted(Date.now() + 1, true);
      await syncNow();
      if (useAccount.getState().status !== 'in') return;
      if (useAccount.getState().sync.kind !== 'done') return stay();
    }
    const { logOut } = await service();
    const leave = async () => {
      localStorage.removeItem(KEY);
      await logOut();
    };
    // Removing waits for other tabs to finish. Otherwise leaving stops a running pass at its next step.
    const kept = remove && await lock(async () => {
      if (await removeSynced()) return true;
      await leave();
      return false;
    });
    if (!remove) await leave();
    if (kept) return stay();
    // A fresh page, so nothing removed stays in memory or behind Back.
    if (remove) return location.replace('/');
    useAccount.setState({ open: false });
    await forget();
  } catch {
    useAccount.setState({ working: false });
    notify('Could not log out. Try again.', 'error');
  }
}

function stay() {
  useAccount.setState({ working: false, leaving: false });
  notify('Some mockups are only on this computer. Try again when History is synced.', 'error');
}

export async function startAccount(login: LoginReturn | null) {
  if (!accountConfig) return;
  if (login && 'error' in login && login.error === 'failed') notify('Login did not finish. Try again.', 'error');
  const back = login && 'token' in login ? login : null;
  if (!back && !signedIn()) return;
  useAccount.setState({ status: 'starting' });
  try {
    const { logIn, logOut, onUser } = await service();
    if (back) localStorage.setItem(KEY, (await logIn(back.token, back.nonce)).id);
    onUser(user => {
      if (!user || read(KEY) !== user.id) {
        if (!user) localStorage.removeItem(KEY);
        else void logOut().catch(() => {});
        void forget();
        return;
      }
      if (useAccount.getState().status === 'in') return;
      useAccount.setState({ status: 'in', user });
      holdOpenProject();
      void syncNow();
    });
    listen();
  } catch (error) {
    useAccount.setState({ status: 'out' });
    // Only the short code. Firebase's full message can hold account details.
    const code = (error as { code?: string }).code;
    notify(back ? `Login did not finish${code ? ` (${code})` : ''}. Try again.` : 'Could not reach your account. Reload the page to try again.', 'error');
  }
}

function listen() {
  const wake = () => { if (document.visibilityState === 'visible') requestSync(300); };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('focus', wake);
  window.addEventListener('online', wake);
  window.setInterval(wake, 5 * 60_000);
  // Logged out in another tab.
  window.addEventListener('storage', event => { if (event.key === KEY && !event.newValue) void forget(); });
  useAppStore.subscribe((state, before) => {
    holdOpenProject();
    // Uploads wait for a pause in editing, and for the mockup to be left.
    if (state.historySaved && state.scenes !== before.scenes) requestSync(15_000);
    if (state.stage !== before.stage && before.stage === 'studio') requestSync();
    if (state.historySaved && !before.historySaved) requestSync(5000);
  });
}
