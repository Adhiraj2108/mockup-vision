import { useEffect, useState } from 'react';
import type { AccountUser } from '../../account/cloud';
import type { SceneMiniPalette } from '../../engine/paletteUtils';
import { logIn, logOut, useAccount, type SyncState } from '../../store/useAccount';
import type { AppStage } from '../../types/mockup';
import { Icon } from '../Icons';
import { IconButton, PillButton } from '../ui/Controls';
import { ResponsivePanel } from '../ui/ResponsivePanel';

const GoogleLogo = () => <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
  <path fill="#EA4335" d="M24 9.500c3.540 0 6.710 1.220 9.210 3.600l6.850-6.850C35.900 2.380 30.470 0 24 0 14.620 0 6.510 5.380 2.560 13.220l7.980 6.190C12.430 13.720 17.740 9.500 24 9.500z" />
  <path fill="#4285F4" d="M46.980 24.550c0-1.570-.150-3.090-.380-4.550H24v9.020h12.940c-.580 2.960-2.260 5.480-4.780 7.180l7.730 6c4.510-4.180 7.090-10.360 7.090-17.650z" />
  <path fill="#FBBC05" d="M10.530 28.590c-.480-1.450-.760-2.990-.760-4.590s.270-3.140.760-4.590l-7.980-6.190C.920 16.460 0 20.120 0 24c0 3.880.920 7.540 2.560 10.780l7.970-6.190z" />
  <path fill="#34A853" d="M24 48c6.480 0 11.930-2.130 15.890-5.810l-7.730-6c-2.150 1.450-4.920 2.300-8.160 2.300-6.260 0-11.570-4.220-13.470-9.910l-7.980 6.190C6.510 42.620 14.620 48 24 48z" />
</svg>;

function syncLine(sync: SyncState) {
  if (sync.kind === 'busy') {
    return { icon: 'loading', text: sync.total ? `Syncing ${sync.done + 1} of ${sync.total} mockups` : 'Syncing' } as const;
  }
  if (sync.kind === 'done') return { icon: 'check', text: 'History is synced' } as const;
  return { icon: 'info', text: sync.kind === 'offline' ? 'Offline. Changes are saved here' : 'Some mockups could not sync. Trying again soon' } as const;
}

/** Without a photo Google shows the first letter of the name, so this does too. */
function Photo({ user }: { user: AccountUser }) {
  const [broken, setBroken] = useState('');
  const [letter] = (user.name || user.email).trim().toUpperCase();
  if (user.photo && broken !== user.photo) {
    return <img src={user.photo} alt="" referrerPolicy="no-referrer" onError={() => setBroken(user.photo)} />;
  }
  return letter ? <span className="account-letter font-display ui-type-choice" aria-hidden="true">{letter}</span> : <Icon name="account" />;
}

export function AccountMenu({ stage, palette }: { stage: AppStage; palette: SceneMiniPalette | null }) {
  const { open, status, user, sync, leaving, working } = useAccount();
  const set = useAccount.setState;
  const close = () => { if (!working) set({ open: false, leaving: false, ...(status === 'denied' && { status: 'out' }) }); };
  const line = syncLine(sync);
  const label = user ? 'Account' : 'Log in';
  const disc = palette
    ? { '--ui-track': palette.controlBg, '--ui-ink': palette.accent, '--ui-surface': palette.panelDark }
    : stage === 'history' ? { '--ui-track': 'rgb(255 255 255 / 10%)' } : undefined;
  // Moving to another page closes the panel, like the other menus. A refused login stays until it is read.
  useEffect(() => { if (useAccount.getState().status !== 'denied') set({ open: false, leaving: false }); }, [stage, set]);
  return <>
    <IconButton className="account-button" tone={palette || stage === 'history' ? undefined : 'light'} active={open && !user}
      style={disc as React.CSSProperties} aria-label={label} title={label} aria-busy={status === 'starting'}
      aria-haspopup="dialog" aria-expanded={open} disabled={status === 'starting'} onClick={() => open ? close() : set({ open: true })}>
      {user ? <Photo user={user} /> : <Icon name="account" />}
    </IconButton>
    <ResponsivePanel open={open && status !== 'starting'} onDismiss={close} busy={working} label="Account" palette={palette ?? undefined} trayClassName="account-panel"
      desktop={{ portal: true, backdrop: 'fixed inset-0 z-[75]',
        className: 'account-panel fixed z-[80] right-[var(--ui-layout-controls-inset)] top-[calc(var(--ui-layout-controls-inset)+var(--ui-control-icon)+var(--ui-space-3))] w-[var(--ui-panel-width)] font-ui' }}>
      {!user && <>
        {status === 'denied'
          ? <div role="alert"><h2 className="font-display ui-type-title">No access</h2>
            <p className="ui-type-body">This account doesn’t have access. Nothing was uploaded, and you can keep using the studio without logging in.</p></div>
          : <div><h2 className="font-display ui-type-title">Log in</h2>
            <p className="ui-type-body">Keep the same History on all your computers. Mockups on this one upload to your private account.</p></div>}
        <PillButton className="account-google" disabled={working} onClick={() => void logIn()}>
          <GoogleLogo />{status === 'denied' ? 'Use another account' : 'Continue with Google'}
        </PillButton>
      </>}
      {user && !leaving && <>
        <div className="account-who"><span className="account-photo"><Photo user={user} /></span>
          <div>{user.name && <h2 className="font-display ui-type-choice">{user.name}</h2>}<p className="ui-type-body">{user.email}</p></div></div>
        <div className="account-sync ui-type-body" role="status"><Icon name={line.icon} size="inline" />{line.text}</div>
        <PillButton onClick={() => set({ leaving: true })}>Log out</PillButton>
      </>}
      {user && leaving && <>
        <div><h2 className="font-display ui-type-title">Log out</h2>
          <p className="ui-type-body">Remove your mockups from this computer too? They stay safe in your account.</p></div>
        <div><PillButton primary disabled={working} onClick={() => void logOut(true)}>Remove and log out</PillButton>
          <PillButton disabled={working} onClick={() => void logOut(false)}>Keep them and log out</PillButton></div>
      </>}
    </ResponsivePanel>
  </>;
}
