import { memo } from 'react';
import { designTokens } from '../../design/tokens';
import { thumbUrl, useRecentArtworks } from '../../store/useRecentArtworks';

const { control, space } = designTokens;

/** Squares beside the frame. One click swaps the artwork. Memoized, so dragging artwork never renders it. */
export const RecentArtworks = memo(function RecentArtworks({ currentId, color, height, right, onUse }: {
  currentId: string | undefined;
  color: string;
  /** Space beside the frame. Squares that do not fit are left out. */
  height: number;
  right: number;
  onUse: (id: string) => void;
}) {
  const items = useRecentArtworks(s => s.items);
  const count = Math.max(0, Math.floor((height + space[2]) / (control.icon + space[2])));
  if (!items.length || !count) return null;
  return (
    <div role="group" aria-label="Recent artworks" className="recent-artworks" style={{ right, color }}
      onPointerDown={e => e.stopPropagation()}>
      {items.slice(0, count).map((item, i) => (
        <button key={item.id} type="button" onClick={() => onUse(item.id)} title="Use this artwork"
          aria-label={`Use recent artwork ${i + 1}`} aria-pressed={item.id === currentId} className="btn-tactile">
          <img src={thumbUrl(item)} alt="" draggable={false} />
        </button>
      ))}
    </div>
  );
});
