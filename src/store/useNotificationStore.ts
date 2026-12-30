import { create } from 'zustand';

export type NotificationTone = 'error' | 'success' | 'info';
interface NoticeAction { label: string; run: () => void }
interface Notice { id: number; title: string; detail?: string; tone: NotificationTone; action?: NoticeAction }
export const ACTION_NOTICE_MS = 6000;
let nextId = 0;
export const useNotificationStore = create<{ host: HTMLElement | null; notices: Notice[]; dismiss: (id: number) => void }>((set) => ({
  host: null, notices: [], dismiss: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) })),
}));

export function notify(message: string, tone: NotificationTone = 'info', action?: NoticeAction) {
  if (!message) return;
  let title = message;
  let detail: string | undefined;
  if (/rate.limit|spending.cap|quota|resource.exhausted|429/i.test(message)) {
    title = 'Google API limit reached';
    detail = 'Check your Google project quota or try again later.';
  } else if (/failed to fetch|network|conexão/i.test(message)) {
    title = 'Connection interrupted'; detail = 'Check your connection and try again.';
  } else if (message.length > 140) {
    title = tone === 'error' ? 'Something went wrong' : message.slice(0, 100);
    detail = message;
  }
  const st = useNotificationStore.getState();
  if (!action && st.notices.some((n) => n.title === title && n.detail === detail)) return;
  const id = ++nextId;
  useNotificationStore.setState({ notices: [...st.notices.slice(-2), { id, title, detail, tone, action }] });
  const dismiss = () => useNotificationStore.getState().dismiss(id);
  window.setTimeout(dismiss, action ? ACTION_NOTICE_MS : tone === 'error' ? 6000 : 4500);
  return dismiss;
}
