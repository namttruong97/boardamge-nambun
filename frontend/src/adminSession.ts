import { useSyncExternalStore } from 'react';

// Whether the admin is logged in, shared with the whole site (e.g. the header hides the
// member login button for the admin). The token itself lives in sessionStorage, as before.

export const ADMIN_TOKEN_KEY = 'nambun_admin_token';

function read(): string | null {
  try {
    return window.sessionStorage.getItem(ADMIN_TOKEN_KEY);
  } catch {
    return null;
  }
}

let loggedIn = typeof window !== 'undefined' && Boolean(read());
const listeners = new Set<() => void>();

function emit(next: boolean) {
  if (next === loggedIn) return;
  loggedIn = next;
  listeners.forEach((l) => l());
}

/** Store (or clear, with null) the admin session token and tell every listener. */
export function setAdminToken(token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(ADMIN_TOKEN_KEY, token);
    else window.sessionStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {
    // storage blocked: the session just won't survive a reload
  }
  emit(Boolean(token));
}

export function useIsAdmin(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => loggedIn,
  );
}

/** On page load, drop a stored token the server no longer accepts (expired / logged out). */
async function verifyStoredToken() {
  const token = read();
  if (!token) return;
  try {
    const res = await fetch('/api/admin/session', { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) setAdminToken(null);
  } catch {
    // offline: keep it
  }
}
if (typeof window !== 'undefined') void verifyStoredToken();
