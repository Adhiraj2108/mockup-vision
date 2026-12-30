/**
 * Google login by redirect. Only an ID token is requested, so the app never holds a token that can
 * read Gmail or anything else in the Google account.
 * The page's isolation headers block popups, and no Google script runs on this origin.
 */
const KEY = 'mockup_vision_login';
const MAX_AGE = 10 * 60_000;

type Attempt = { state: string; nonce: string; at: number };
export type LoginReturn = { token: string } | { error: 'cancelled' | 'failed' };

export function loginUrl(clientId: string, redirect: string, now = Date.now()) {
  const attempt: Attempt = { state: crypto.randomUUID(), nonce: crypto.randomUUID(), at: now };
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId, redirect_uri: redirect, response_type: 'id_token', scope: 'openid email profile',
    state: attempt.state, nonce: attempt.nonce, prompt: 'select_account',
  }).toString();
  return { url: url.href, attempt };
}

export function checkReturn(hash: string, attempt: Attempt | null, clientId: string, now = Date.now()): LoginReturn | null {
  const fields = new URLSearchParams(hash.replace(/^#/, ''));
  if (!fields.has('state') || !(fields.has('id_token') || fields.has('error'))) return null;
  // A link made by someone else has no matching attempt in this tab.
  if (!attempt || fields.get('state') !== attempt.state || now - attempt.at > MAX_AGE) return { error: 'failed' };
  if (fields.has('error')) return { error: fields.get('error') === 'access_denied' ? 'cancelled' : 'failed' };
  const token = fields.get('id_token')!;
  try {
    const body = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(body), c => c.charCodeAt(0))));
    // Firebase verifies the signature. This ties the token to the login started here.
    return claims.nonce === attempt.nonce && claims.aud === clientId ? { token } : { error: 'failed' };
  } catch {
    return { error: 'failed' };
  }
}

export function goToGoogle(clientId: string) {
  const { url, attempt } = loginUrl(clientId, `${location.origin}/`);
  sessionStorage.setItem(KEY, JSON.stringify(attempt));
  location.assign(url);
}

/** Runs before anything else on the page, so the token leaves the address bar and tab history at once. */
export function takeReturn(clientId: string | undefined): LoginReturn | null {
  if (!/[#&](?:id_token|error)=/.test(location.hash)) return null;
  const { hash } = location;
  history.replaceState(null, '', location.pathname + location.search);
  if (!clientId) return null;
  let attempt: Attempt | null = null;
  try {
    attempt = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    sessionStorage.removeItem(KEY);
  } catch { /* Treated as a login that did not start here */ }
  return checkReturn(hash, attempt, clientId);
}
