import { useSyncExternalStore } from 'react';

// Member session shared by every page: the header login button and the shop's member prices.
// The token lives in localStorage (members stay logged in for 30 days, server-side TTL) and is
// sent as `X-Member-Token`, separate from the admin's Authorization header.

const STORAGE_KEY = 'nambun_member_token';
export const MEMBER_TOKEN_HEADER = 'X-Member-Token';

export interface MemberProfile {
  id: number;
  name: string;
  display_name: string;
  member_since: string | null;
}

interface MemberState {
  token: string | null;
  profile: MemberProfile | null;
  checking: boolean;
}

function readToken(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

function writeToken(token: string | null) {
  try {
    if (token) window.localStorage.setItem(STORAGE_KEY, token);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage blocked: the session just won't survive a reload
  }
}

let state: MemberState = { token: readToken(), profile: null, checking: Boolean(readToken()) };
const listeners = new Set<() => void>();

function setState(next: Partial<MemberState>) {
  state = { ...state, ...next };
  listeners.forEach((l) => l());
}

export function useMember(): MemberState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

export function memberHeaders(): Record<string, string> {
  return state.token ? { [MEMBER_TOKEN_HEADER]: state.token } : {};
}

async function errorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { detail?: string };
    return data.detail || `Lỗi ${res.status}`;
  } catch {
    return `Lỗi ${res.status}`;
  }
}

/** Check a stored token once on page load (expired / revoked tokens are dropped). */
async function restoreSession() {
  const token = state.token;
  if (!token) return;
  try {
    const res = await fetch('/api/member/me', { headers: { [MEMBER_TOKEN_HEADER]: token } });
    if (res.ok) {
      const data = (await res.json()) as { member: MemberProfile };
      setState({ profile: data.member, checking: false });
    } else {
      writeToken(null);
      setState({ token: null, profile: null, checking: false });
    }
  } catch {
    setState({ checking: false }); // offline: keep the token, try again next load
  }
}
if (typeof window !== 'undefined') void restoreSession();

export async function fetchMemberChallenge(): Promise<{ nonce: string; captcha_image: string }> {
  const res = await fetch('/api/member/challenge');
  if (!res.ok) throw new Error(await errorMessage(res));
  return res.json();
}

export async function memberLogin(code: string, nonce: string, captcha: string): Promise<MemberProfile> {
  const res = await fetch('/api/member/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, nonce, captcha }),
  });
  if (!res.ok) throw new Error(await errorMessage(res));
  const data = (await res.json()) as { token: string; member: MemberProfile };
  writeToken(data.token);
  setState({ token: data.token, profile: data.member, checking: false });
  return data.member;
}

export async function memberLogout() {
  const token = state.token;
  writeToken(null);
  setState({ token: null, profile: null, checking: false });
  if (token) {
    await fetch('/api/member/logout', { method: 'POST', headers: { [MEMBER_TOKEN_HEADER]: token } }).catch(
      () => undefined,
    );
  }
}
