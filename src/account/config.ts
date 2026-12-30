/** Public identifiers, not secrets. Access is decided by the rules in /firebase. */
export interface AccountConfig {
  apiKey: string;
  appId: string;
  projectId: string;
  storageBucket: string;
  /** OAuth client for the Google login. */
  clientId: string;
}

export function readConfig(text: string | undefined): AccountConfig | null {
  try {
    const { apiKey, appId, projectId, storageBucket, clientId } = JSON.parse(text ?? '');
    const values = { apiKey, appId, projectId, storageBucket, clientId };
    return Object.values(values).every(value => value && typeof value === 'string') ? values : null;
  } catch {
    return null;
  }
}

/** Without this setting the app has no accounts and never contacts Firebase. */
export const accountConfig = readConfig(import.meta.env.VITE_ACCOUNT);
