import { useSyncExternalStore } from 'react';

// Day / night theme shared by every page.
//
// - Automatic: night from 18:00 to 04:59 on the visitor's own device clock.
// - Manual: the header toggle picks the other theme until the next automatic switch
//   (05:00 or 18:00), then the clock takes over again. Remembered across reloads.
// - `?theme=night` / `?theme=day` in the URL forces a theme for that page load (previews).
//
// The active theme is mirrored on <html> as `class="nb-night"` + `data-theme`, which the
// stylesheets use for the night palette.

const STORAGE_KEY = 'nambun_theme_override';
const NIGHT_START_HOUR = 18;
const NIGHT_END_HOUR = 5;

interface Override {
  night: boolean;
  until: number; // epoch ms
}

export const isNightHour = (date = new Date()) => {
  const h = date.getHours();
  return h >= NIGHT_START_HOUR || h < NIGHT_END_HOUR;
};

/** Next 05:00 or 18:00 after `from`. */
function nextSwitch(from = new Date()): number {
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(0);
  const h = from.getHours();
  if (h < NIGHT_END_HOUR) d.setHours(NIGHT_END_HOUR);
  else if (h < NIGHT_START_HOUR) d.setHours(NIGHT_START_HOUR);
  else {
    d.setDate(d.getDate() + 1);
    d.setHours(NIGHT_END_HOUR);
  }
  return d.getTime();
}

function urlOverride(): boolean | null {
  try {
    const v = new URLSearchParams(window.location.search).get('theme');
    if (v === 'night') return true;
    if (v === 'day') return false;
  } catch {
    // ignore
  }
  return null;
}

function readOverride(): Override | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const o = JSON.parse(raw) as Override;
    if (typeof o.night !== 'boolean' || typeof o.until !== 'number' || o.until <= Date.now()) {
      localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return o;
  } catch {
    return null;
  }
}

function writeOverride(o: Override | null) {
  try {
    if (o) localStorage.setItem(STORAGE_KEY, JSON.stringify(o));
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // storage unavailable: the choice just won't survive a reload
  }
}

const forced = typeof window === 'undefined' ? null : urlOverride();
let sessionOverride: Override | null = null; // fallback when localStorage is blocked

function compute(): boolean {
  if (forced !== null) return forced;
  const o = readOverride() ?? (sessionOverride && sessionOverride.until > Date.now() ? sessionOverride : null);
  return o ? o.night : isNightHour();
}

let current = typeof window === 'undefined' ? false : compute();
const listeners = new Set<() => void>();

function apply() {
  const root = document.documentElement;
  root.classList.toggle('nb-night', current);
  root.dataset.theme = current ? 'night' : 'day';
}

let fadeTimer = 0;

function refresh() {
  const next = compute();
  if (next !== current) {
    current = next;
    // let page colours ease over while the banner plays its sunset / sunrise
    const root = document.documentElement;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (!reduce) {
      root.classList.add('nb-theme-fade');
      window.clearTimeout(fadeTimer);
      fadeTimer = window.setTimeout(() => root.classList.remove('nb-theme-fade'), 2800);
    }
    apply();
    listeners.forEach((l) => l());
  }
}

if (typeof window !== 'undefined') {
  apply();
  window.setInterval(refresh, 30_000); // flips an open tab at 18:00 / 05:00
  window.addEventListener('storage', (e) => e.key === STORAGE_KEY && refresh()); // other tabs
}

/** Switch to the other theme until the next automatic switch. */
export function toggleNightMode() {
  const o: Override = { night: !current, until: nextSwitch() };
  sessionOverride = o;
  writeOverride(o.night === isNightHour() ? null : o); // picking what the clock says = back to automatic
  if (forced !== null) {
    // a ?theme= preview URL: drop the param so the toggle takes effect
    const url = new URL(window.location.href);
    url.searchParams.delete('theme');
    window.history.replaceState(window.history.state, '', url);
    window.location.reload();
    return;
  }
  refresh();
}

export function useNightMode(): boolean {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
    () => false,
  );
}
