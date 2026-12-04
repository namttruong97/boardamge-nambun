/** Helpers and types shared by the admin page and its tabs. */

export const TOKEN_STORAGE_KEY = 'nambun_admin_token';

export type GameCondition = 'new' | 'used';

export interface OrderItem {
  id: number;
  game_id: number;
  game_name: string;
  game_condition?: GameCondition;
  buyer_name: string;
  buyer_contact: string;
  quantity: number;
  sale_price: number;
  cost_price: number;
  profit: number;
  note: string;
  created_at: string;
  order_code?: string;
  customer_id?: number | null;
  customer_phone?: string | null;
  customer_facebook_url?: string | null;
  customer_address?: string | null;
}

export interface Customer {
  id: number;
  name: string;
  phone: string;
  facebook_url: string;
  address: string;
  note: string;
  is_member: boolean;
  member_since: string | null;
  member_code: string | null;
  birthday: string | null;
  created_at: string;
  display_name: string;
  order_count: number;
  games_bought: number;
  total_spent: number;
  first_order_at: string | null;
  last_order_at: string | null;
}

export function formatCurrency(value: number | null | undefined): string {
  const num = Number(value ?? 0);
  if (Number.isNaN(num)) return '0 ₫';
  return `${Math.round(num).toLocaleString('vi-VN')} ₫`;
}

/** Date only, e.g. "02/12/2026" ('—' when empty or invalid). */
export function formatDay(value?: string | null): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export function formatDate(value?: string): string {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export async function apiRequest<T>(
  url: string,
  options: RequestInit = {},
  tokenOverride?: string
): Promise<T> {
  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body) {
    headers.set('Content-Type', 'application/json');
  }
  const activeToken = tokenOverride ?? sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  if (activeToken) {
    headers.set('Authorization', `Bearer ${activeToken}`);
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  if (!res.ok) {
    let message = `Lỗi ${res.status}`;
    try {
      const data = (await res.json()) as { detail?: string; message?: string; error?: string };
      message = data.detail || data.message || data.error || message;
    } catch {
      // ignore non-json error body
    }
    const err = new Error(message) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  if (res.status === 204) {
    return {} as T;
  }
  return (await res.json()) as T;
}
