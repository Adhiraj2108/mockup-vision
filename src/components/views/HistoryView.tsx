import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { motion } from 'motion/react';
import { designTokens } from '../../design/tokens';
import { groupHistory, type HistoryItem } from '../../engine/history';
import { buildSceneMiniPalette } from '../../engine/paletteUtils';
import { useIsMobile } from '../../hooks/useIsMobile';
import { useAppStore } from '../../store/useAppStore';
import {
  deleteHistoryItem, openHistoryItem, pictureImage, selectHistoryItem, setHistoryView, useHistory,
} from '../../store/useHistory';
import { Icon } from '../Icons';
import { MATCH_CUT_IN, useMatchCut } from '../motionConfig';
import { ExportPopover } from '../studio/ExportPopover';
import { accountsAvailable } from '../../store/useAccount';
import { Backdrop } from '../ui/Backdrop';
import { IconButton, PillButton } from '../ui/Controls';
import { LoadingView } from '../ui/DeferredView';

/** The export menu can rename a mockup. Show it in the list while typing. */
function useName(item: HistoryItem) {
  const editing = useAppStore(s => s.projectId === item.id && s.exportOpen ? s.scene?.name : undefined);
  return (editing ?? item.name).trim() || 'Untitled mockup';
}

function Item({ item, selected }: { item: HistoryItem; selected: boolean }) {
  const name = useName(item);
  const { picture } = item;
  const open = () => {
    // Touch has no hover, so the first tap previews and the second opens.
    if (!selected && window.matchMedia('(hover: none)').matches) selectHistoryItem(item.id);
    else void openHistoryItem(item.id);
  };
  return <li className="history-item" data-selected={selected || undefined}
    onPointerEnter={e => { if (e.pointerType !== 'touch' && !useAppStore.getState().exportOpen) selectHistoryItem(item.id); }}
    onFocus={e => { if (e.target.matches(':focus-visible')) selectHistoryItem(item.id); }}>
    <div className="history-photo" data-transparent={item.transparent || undefined} onClick={open}>
      {picture && <img src={pictureImage(picture.thumb).src} alt="" draggable={false} decoding="sync" />}
    </div>
    <button type="button" className="history-name" title={name} aria-label={`Open ${name}`} onClick={open}>
      <span>{name}</span>
    </button>
    <IconButton className="history-delete" aria-label={`Delete ${name}`} title="Delete" onClick={() => void deleteHistoryItem(item.id)}>
      <Icon name="delete" size="compact" />
    </IconButton>
    <IconButton className="history-save" aria-label={`Save ${name}`} title="Save" onClick={() => void openHistoryItem(item.id, true)}>
      <Icon name="saveProject" size="compact" />
    </IconButton>
  </li>;
}

// The Home title shrinks into this page's heading. Show the list once it has cleared the space.
const after = (delay: number) => ({ ...MATCH_CUT_IN, delay, opacity: { delay, duration: .01 } });
const AFTER_TITLE = after(.08);
const EMPTY_LINE = after(1.08);

export function HistoryList({ onResumeSelection }: { onResumeSelection: () => void }) {
  const fromHome = useAppStore(s => s.previousStage === 'home');
  const isMobile = useIsMobile();
  const cut = useMatchCut();
  const wait = fromHome && !isMobile && !cut.reduced;
  const { items, selectedId, view, pendingSelection } = useHistory();
  const groups = useMemo(() => groupHistory(items ?? []), [items]);
  const scroller = useRef<HTMLDivElement>(null);
  const loaded = items !== null;
  // Deleting the last mockup shows the line right away.
  const hadItems = useRef(false);
  if (items?.length) hadItems.current = true;
  // From Home the whole list already slides in.
  const settled = useRef(!wait);
  useEffect(() => { settled.current = true; }, []);
  const start = { y: designTokens.motion.panel.enterOffset, opacity: 0 };
  useLayoutEffect(() => {
    if (loaded) scroller.current!.scrollTop = useHistory.getState().scrollTop;
  }, [loaded]);

  return <div className="history font-ui ui-type-body" data-view={view}>
    <div className="history-switch" role="group" aria-label="View">
      <IconButton active={view === 'grid'} aria-pressed={view === 'grid'} aria-label="Card view" title="Card view" onClick={() => setHistoryView('grid')}>
        <Icon name="grid" />
      </IconButton>
      <IconButton active={view === 'list'} aria-pressed={view === 'list'} aria-label="List view" title="List view" onClick={() => setHistoryView('list')}>
        <Icon name="list" />
      </IconButton>
    </div>
    <motion.div ref={scroller} initial={wait && start} animate={{ y: 0, opacity: 1 }} transition={AFTER_TITLE}
      className="history-scroll" onScroll={e => useHistory.setState({ scrollTop: e.currentTarget.scrollTop })}>
      {pendingSelection && <PillButton size="compact" className="history-resume" onClick={onResumeSelection}>Resume last previews</PillButton>}
      <motion.div key={view} {...cut.label} initial={settled.current && cut.label.initial}>
        {groups.map(group => <section key={group.label}>
          <h3 className="font-display ui-type-choice">{group.label}</h3>
          <ul>{group.items.map(item => <Item key={item.id} item={item} selected={item.id === selectedId} />)}</ul>
        </section>)}
      </motion.div>
      {items?.length === 0 && <motion.div initial={wait && !hadItems.current && start} animate={{ y: 0, opacity: 1 }} transition={EMPTY_LINE}>
        <h3 className="history-empty font-display ui-type-title">No mockups yet</h3>
      </motion.div>}
    </motion.div>
  </div>;
}

export function HistoryPreview({ mediaReady, mediaByElementId, staticBitmapsByElementId }: {
  mediaReady: boolean;
  mediaByElementId: Map<string, TexImageSource>;
  staticBitmapsByElementId: Map<string, ImageBitmap>;
}) {
  const isMobile = useIsMobile();
  const item = useHistory(s => s.items?.find(entry => entry.id === s.selectedId));
  const opening = useHistory(s => s.openingId);
  const failed = useHistory(s => !!item && s.failed.includes(item.revision));
  const exporting = useAppStore(s => s.projectId === item?.id);
  const { goBack } = useAppStore.getState();
  const picture = item?.picture;
  const mini = item && buildSceneMiniPalette(item.palette);

  return <div className="history-preview">
    {picture && <>
      <Backdrop picture={pictureImage(picture.thumb)} />
      {/* The card has already decoded the small picture, so it shows at once while the sharp one loads over it. */}
      <div className="history-frame" data-transparent={item.transparent || undefined}
        style={{ '--ratio': picture.width / picture.height } as React.CSSProperties}
        onClick={() => void openHistoryItem(item.id)}>
        <img src={pictureImage(picture.thumb).src} alt="" draggable={false} decoding="sync" />
        <img key={picture.revision} src={pictureImage(picture.full).src} alt={item.name} draggable={false} />
      </div>
    </>}
    {(opening || (item && !picture && !failed)) && <LoadingView key={opening ?? item!.id} label={opening ? 'Opening mockup' : 'Preparing preview'} />}
    {failed && !picture && !opening && <p className="history-failed font-ui ui-type-body">No preview available. The mockup itself is saved.</p>}
    {isMobile && <div className="history-nav" style={{ '--ui-track': mini?.controlBg ?? 'var(--ui-surface)', '--ui-ink': mini?.accent } as React.CSSProperties}>
      <IconButton onClick={goBack} aria-label="Back"><Icon name="back" /></IconButton>
      <h1 className="font-display ui-type-choice">History</h1>
    </div>}
    {exporting && <ExportPopover ready={mediaReady} loading={!mediaReady} className={accountsAvailable ? 'right-[var(--ui-layout-controls-popover)]' : 'right-[var(--ui-layout-controls-inset)]'}
      mediaByElementId={mediaByElementId} staticBitmapsByElementId={staticBitmapsByElementId} />}
  </div>;
}
