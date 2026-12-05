/** Helpers and types shared by the admin page and its tabs. */

import { ADMIN_TOKEN_KEY } from '../../adminSession';

export const TOKEN_STORAGE_KEY = ADMIN_TOKEN_KEY;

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

type ErrorBody = { detail?: unknown; message?: string; error?: string };

/** Readable Vietnamese message for a failed API response. */
async function describeError(res: Response): Promise<string> {
  let body: ErrorBody | null = null;
  try {
    body = (await res.json()) as ErrorBody;
  } catch {
    // not JSON (e.g. a proxy error page)
  }
  const detail = body?.detail;
  if (typeof detail === 'string' && detail) return detail;
  if (Array.isArray(detail) && detail.length) {
    // FastAPI validation errors: [{loc: [...], msg: "..."}]
    const parts = detail.map((d: { loc?: unknown[]; msg?: string }) => {
      const field = Array.isArray(d.loc) ? d.loc.filter((x) => x !== 'body').join(' › ') : '';
      return field ? `${field}: ${d.msg ?? ''}` : (d.msg ?? '');
    });
    return `Dữ liệu không hợp lệ (${parts.join('; ')})`;
  }
  if (body?.message || body?.error) return (body.message || body.error) as string;
  switch (res.status) {
    case 401:
      return 'Phiên đăng nhập đã hết hạn — hãy đăng nhập lại.';
    case 413:
      return 'Dữ liệu gửi lên quá lớn.';
    case 429:
      return 'Thao tác quá nhanh, hãy đợi một chút rồi thử lại.';
    case 502:
    case 503:
    case 504:
      return `Máy chủ đang khởi động lại hoặc không phản hồi (lỗi ${res.status}). Hãy thử lại sau vài giây.`;
    default:
      return res.status >= 500
        ? `Máy chủ gặp lỗi (lỗi ${res.status}). Thao tác chưa được lưu.`
        : `Lỗi ${res.status}`;
  }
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

  const method = (options.method ?? 'GET').toUpperCase();
  let res: Response;
  try {
    res = await fetch(url, { ...options, headers });
  } catch {
    // fetch() only throws when no answer came back at all (server down, offline, blocked).
    throw new Error(
      method === 'GET'
        ? 'Không kết nối được máy chủ — server đang tắt hoặc mất mạng. Hãy thử lại sau.'
        : 'Không kết nối được máy chủ — server đang tắt hoặc mất mạng. Thao tác CHƯA được lưu, hãy thử lại.',
    );
  }

  if (!res.ok) {
    const err = new Error(await describeError(res)) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }

  if (res.status === 204) {
    return {} as T;
  }
  return (await res.json()) as T;
}

// --- Reporting periods (orders history, inventory insights) ---

export type OrderPeriod = 'all' | 'this_month' | 'last_month' | '3m' | '6m' | 'this_year' | 'last_year';

export const ORDER_PERIOD_LABELS: Record<OrderPeriod, string> = {
  all: 'Tất cả thời gian',
  this_month: 'Tháng này',
  last_month: 'Tháng trước',
  '3m': '3 tháng gần nhất',
  '6m': '6 tháng gần nhất',
  this_year: 'Năm nay',
  last_year: 'Năm trước',
};

/** [from, to) in ms for a period, on the admin's own clock. "3 / 6 tháng gần nhất" include this month. */
export function orderPeriodRange(period: OrderPeriod, now = new Date()): [number, number] {
  const y = now.getFullYear();
  const m = now.getMonth();
  const at = (year: number, month: number) => new Date(year, month, 1).getTime();
  switch (period) {
    case 'this_month':
      return [at(y, m), at(y, m + 1)];
    case 'last_month':
      return [at(y, m - 1), at(y, m)];
    case '3m':
      return [at(y, m - 2), at(y, m + 1)];
    case '6m':
      return [at(y, m - 5), at(y, m + 1)];
    case 'this_year':
      return [at(y, 0), at(y + 1, 0)];
    case 'last_year':
      return [at(y - 1, 0), at(y, 0)];
    default:
      return [-Infinity, Infinity];
  }
}

/**
 * The period just before `period`, for "▲12% vs previous". Periods still running (this month,
 * last 3 / 6 months, this year) are compared with the SAME elapsed stretch of the previous one
 * (5 days into this month vs the first 5 days of last month), so a young period is not judged
 * against a full one. null for "all".
 */
export function previousPeriodRange(period: OrderPeriod, now = new Date()): [number, number] | null {
  const y = now.getFullYear();
  const m = now.getMonth();
  const at = (year: number, month: number) => new Date(year, month, 1).getTime();
  const running = (curStart: number, prevStart: number, prevEnd: number): [number, number] => [
    prevStart,
    Math.min(prevEnd, prevStart + (now.getTime() - curStart)),
  ];
  switch (period) {
    case 'this_month':
      return running(at(y, m), at(y, m - 1), at(y, m));
    case 'last_month':
      return [at(y, m - 2), at(y, m - 1)];
    case '3m':
      return running(at(y, m - 2), at(y, m - 5), at(y, m - 2));
    case '6m':
      return running(at(y, m - 5), at(y, m - 11), at(y, m - 5));
    case 'this_year':
      return running(at(y, 0), at(y - 1, 0), at(y, 0));
    case 'last_year':
      return [at(y - 2, 0), at(y - 1, 0)];
    default:
      return null;
  }
}

export const PREVIOUS_PERIOD_LABEL: Record<OrderPeriod, string> = {
  all: '',
  this_month: 'cùng kỳ tháng trước',
  last_month: 'tháng trước đó',
  '3m': 'cùng kỳ 3 tháng trước',
  '6m': 'cùng kỳ 6 tháng trước',
  this_year: 'cùng kỳ năm trước',
  last_year: 'năm trước đó',
};

/** Language of a game's edition (games.language). English is the default. */
export type GameLanguage = 'en' | 'zh' | 'fr' | 'de' | 'it';
export const GAME_LANGUAGE_LABELS: Record<GameLanguage, string> = {
  en: 'Tiếng Anh',
  zh: 'Tiếng Trung',
  fr: 'Tiếng Pháp',
  de: 'Tiếng Đức',
  it: 'Tiếng Ý',
};
