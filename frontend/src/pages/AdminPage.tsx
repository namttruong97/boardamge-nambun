import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  GameCombobox,
  MoneyInput,
  SuggestInput,
  customerDisplayName,
  normalizePhone,
  normalizeSearch,
} from '../components/AdminInputs';
import {
  TOKEN_STORAGE_KEY,
  apiRequest,
  formatCurrency,
  formatDate,
  formatDay,
  type Customer,
  type GameCondition,
  type OrderItem,
  ORDER_PERIOD_LABELS,
  orderPeriodRange,
  type OrderPeriod,
  GAME_LANGUAGE_LABELS,
  type GameLanguage,
} from './admin/shared';
import CustomersTab from './admin/CustomersTab';
import InventoryInsights, { computeGameStats, type StockAdjustment } from './admin/InventoryInsights';
import Stocktake from './admin/Stocktake';
import ProfitInsights, { DEFAULT_MONTHLY_COST } from './admin/ProfitInsights';
import type { PriceChange } from './admin/stockAdvice';
import { setAdminToken } from '../adminSession';
import { confirmDialog } from '../components/ConfirmDialog';


async function sha256Hex(message: string): Promise<string> {
  if (typeof window !== 'undefined' && window.crypto?.subtle) {
    const data = new TextEncoder().encode(message);
    const hashBuffer = await window.crypto.subtle.digest('SHA-256', data);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  // Pure-JS SHA-256 fallback for non-HTTPS LAN origins where crypto.subtle is unavailable
  const bytes = new TextEncoder().encode(message);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (n: number, x: number) => (x >>> n) | (x << (32 - n));

  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(i + j * 4, false);
    for (let j = 16; j < 64; j++) {
      const s0 = rotr(7, w[j - 15]) ^ rotr(18, w[j - 15]) ^ (w[j - 15] >>> 3);
      const s1 = rotr(17, w[j - 2]) ^ rotr(19, w[j - 2]) ^ (w[j - 2] >>> 10);
      w[j] = (w[j - 16] + s0 + w[j - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(6, e) ^ rotr(11, e) ^ rotr(25, e);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[j] + w[j]) >>> 0;
      const S0 = rotr(2, a) ^ rotr(13, a) ^ rotr(22, a);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((x) => x.toString(16).padStart(8, '0'))
    .join('');
}

// --- Types matching backend API contract ---

interface AdminStats {
  total_games: number;
  total_stock: number;
  out_of_stock_count: number;
  incoming_count?: number;
  total_orders: number;
  total_revenue: number;
  total_cost: number;
  estimated_profit: number;
  pending_rules_count: number;
}


interface Game {
  id: number;
  name: string;
  slug: string;
  condition: GameCondition;
  category: string;
  players: string;
  playtime: string;
  price: number;
  import_price: number;
  stock: number;
  image_url: string;
  description: string;
  bgg_url: string;
  bgg_rating: number | null;
  bgg_weight: number | null;
  incoming?: boolean;
  incoming_eta?: string;
  member_price?: number | null;
  language?: GameLanguage;
}

interface GameFormState {
  name: string;
  slug: string;
  condition: GameCondition;
  category: string;
  players: string;
  playtime: string;
  price: string;
  import_price: string;
  stock: string;
  image_url: string;
  description: string;
  bgg_url: string;
  bgg_rating: string;
  bgg_weight: string;
  incoming: boolean;
  incoming_eta: string;
  member_price: string;
  /** Arrival date of the opening stock (new games only). */
  import_date: string;
  language: GameLanguage;
}

interface InventoryImportItem {
  id: number;
  game_id: number;
  game_name?: string;
  quantity: number;
  unit_cost: number;
  note?: string;
  created_at?: string;
}

/** Order lines bought together (same order_code); legacy single-game rows are their own group. */
interface OrderGroup {
  code: string;
  buyer_name: string;
  buyer_contact: string;
  phone: string;
  facebook_url: string;
  address: string;
  note: string;
  created_at: string;
  lines: OrderItem[];
  units: number;
  revenue: number;
  profit: number;
}

interface OrderLineDraft {
  key: number;
  gameId: string;
  quantity: string;
  salePrice: string;
}

type InventorySortKey =
  | 'name'
  | 'condition'
  | 'import_price'
  | 'price'
  | 'stock'
  | 'sold'
  | 'profit'
  | 'idle'
  | 'rating';

/** First click on a column: biggest first for numbers, A→Z for text. */
const INVENTORY_SORT_DESC_FIRST: Record<InventorySortKey, boolean> = {
  name: false,
  condition: false,
  import_price: true,
  price: true,
  stock: true,
  sold: true,
  profit: true,
  idle: true,
  rating: true,
};

/** Today as YYYY-MM-DD on the admin's own clock (default for "Ngày nhập"). */
const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

let orderLineSeq = 0;
const newOrderLine = (): OrderLineDraft => ({
  key: ++orderLineSeq,
  gameId: '',
  quantity: '1',
  salePrice: '',
});

type RuleStatusFilter = 'pending' | 'approved' | 'all';

interface RuleItem {
  id: number;
  slug: string;
  game_name: string;
  original_filename?: string;
  filename?: string;
  status: 'pending' | 'approved' | 'rejected' | string;
  created_at?: string;
}

interface ShopSettings {
  shop_name: string;
  shop_tagline: string;
  facebook_page_url: string;
  messenger_username: string;
  translation_provider: string;
  translation_api_key: string;
  translation_model: string;
  translation_api_key_configured?: string;
  bgg_api_token: string;
  bgg_api_token_configured?: string;
  showcase_game_ids?: string;
  /** Admin-only: estimated running costs per month and the monthly revenue goal (VND). */
  monthly_operating_cost?: string;
  monthly_revenue_target?: string;
}

interface BggSearchItem {
  id: number;
  name: string;
  year_published: number | null;
}

interface BggThingDetail {
  bgg_id: number;
  name: string;
  year_published: number | null;
  category: string;
  players: string;
  playtime: string;
  image_url: string;
  description: string;
  bgg_url: string;
  bgg_rating: number | null;
  bgg_weight: number | null;
}

type AdminTab = 'inventory' | 'orders' | 'customers' | 'rules' | 'settings' | 'showcase';

const SHOWCASE_MAX = 4;

// --- Helpers ---

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

const EMPTY_GAME_FORM: GameFormState = {
  name: '',
  slug: '',
  condition: 'new',
  category: '',
  players: '',
  playtime: '',
  price: '',
  import_price: '',
  stock: '1',
  image_url: '',
  description: '',
  bgg_url: '',
  bgg_rating: '',
  bgg_weight: '',
  incoming: false,
  incoming_eta: '',
  member_price: '',
  import_date: '',
  language: 'en',
};

// --- Component ---

export default function AdminPage() {
  const [passcodeInput, setPasscodeInput] = useState('');
  const [captchaInput, setCaptchaInput] = useState('');
  const [challengeNonce, setChallengeNonce] = useState('');
  const [captchaImage, setCaptchaImage] = useState('');
  const [isLoadingCaptcha, setIsLoadingCaptcha] = useState(false);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<AdminTab>('inventory');
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Data state
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [games, setGames] = useState<Game[]>([]);
  const [imports, setImports] = useState<InventoryImportItem[]>([]);
  const [orders, setOrders] = useState<OrderItem[]>([]);
  const [rules, setRules] = useState<RuleItem[]>([]);
  const [ruleFilter, setRuleFilter] = useState<RuleStatusFilter>('pending');
  const [showcaseIds, setShowcaseIds] = useState<number[]>([]);
  const [savedShowcaseIds, setSavedShowcaseIds] = useState<number[]>([]);
  const [showcaseSearch, setShowcaseSearch] = useState('');
  const [ruleNameDrafts, setRuleNameDrafts] = useState<Record<number, string>>({});
  const [settings, setSettings] = useState<ShopSettings>({
    shop_name: '',
    shop_tagline: '',
    facebook_page_url: '',
    messenger_username: '',
    translation_provider: 'gemini',
    translation_api_key: '',
    translation_model: '',
    translation_api_key_configured: 'false',
    bgg_api_token: '',
    bgg_api_token_configured: 'false',
  });

  const [isLoadingData, setIsLoadingData] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Tab 1: Game Add/Edit Modal & BGG Auto-Fill
  const [isGameModalOpen, setIsGameModalOpen] = useState(false);
  const [bggQuery, setBggQuery] = useState('');
  const [bggResults, setBggResults] = useState<BggSearchItem[]>([]);
  const [isBggLoading, setIsBggLoading] = useState(false);
  const [editingGame, setEditingGame] = useState<Game | null>(null);
  const [gameForm, setGameForm] = useState<GameFormState>(EMPTY_GAME_FORM);
  const [inventorySearch, setInventorySearch] = useState('');
  const [inventoryPeriod, setInventoryPeriod] = useState<OrderPeriod>('all');
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [profitOpen, setProfitOpen] = useState(false);
  const [profitPeriod, setProfitPeriod] = useState<OrderPeriod>('all');
  const closeProfit = useCallback(() => setProfitOpen(false), []);
  const closeInsights = useCallback(() => setInsightsOpen(false), []);
  const [inventorySort, setInventorySort] = useState<{ key: InventorySortKey; desc: boolean } | null>(null);

  // Tab 1: Import Stock Modal
  const [importTargetGame, setImportTargetGame] = useState<Game | null>(null);
  const [importQuantity, setImportQuantity] = useState('1');
  const [importUnitCost, setImportUnitCost] = useState('');
  const [importNote, setImportNote] = useState('');
  const [importDate, setImportDate] = useState('');

  // Tab 2: New Order Form
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [priceChanges, setPriceChanges] = useState<PriceChange[]>([]);
  const [adjustments, setAdjustments] = useState<StockAdjustment[]>([]);
  const [stocktakeOpen, setStocktakeOpen] = useState(false);
  const closeStocktake = useCallback(() => setStocktakeOpen(false), []);
  const [buyerName, setBuyerName] = useState('');
  const [buyerPhone, setBuyerPhone] = useState('');
  const [buyerFacebook, setBuyerFacebook] = useState('');
  const [buyerAddress, setBuyerAddress] = useState('');
  const [orderLines, setOrderLines] = useState<OrderLineDraft[]>(() => [newOrderLine()]);
  const [editingOrder, setEditingOrder] = useState<{
    ref: string;
    code: string;
    label: string;
    heldQty: Map<string, number>;
  } | null>(null);
  const orderFormRef = useRef<HTMLDivElement>(null);
  const [orderNote, setOrderNote] = useState('');

  // Tab 2: Order history filters
  const [orderMonthFilter, setOrderMonthFilter] = useState<OrderPeriod>('all');
  const [orderSearch, setOrderSearch] = useState('');
  const [orderConditionFilter, setOrderConditionFilter] = useState<'all' | GameCondition>('all');
  const [orderSort, setOrderSort] = useState<'newest' | 'oldest' | 'revenue' | 'profit'>('newest');

  const showToast = useCallback((type: 'success' | 'error', text: string) => {
    setToast({ type, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const handleLogout = useCallback(() => {
    const token = sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (token) {
      fetch('/api/admin/logout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      }).catch(() => {});
    }
    setAdminToken(null);
    setIsAuthenticated(false);
    setPasscodeInput('');
    setStats(null);
  }, []);

  const loadAllData = useCallback(
    async (currentRuleFilter: RuleStatusFilter) => {
      setIsLoadingData(true);
      try {
        const [statsRes, gamesRes, importsRes, ordersRes, rulesRes, settingsRes, customersRes, priceRes, adjRes] =
          await Promise.all([
            apiRequest<AdminStats>('/api/admin/stats'),
            apiRequest<Game[] | { items: Game[] }>('/api/games'),
            apiRequest<{ items: InventoryImportItem[] }>('/api/inventory/imports'),
            apiRequest<{ items: OrderItem[] }>('/api/orders'),
            apiRequest<{ items: RuleItem[] }>(`/api/admin/rules?status=${currentRuleFilter}`),
            apiRequest<ShopSettings>('/api/settings'),
            apiRequest<{ items: Customer[] }>('/api/customers'),
            apiRequest<{ items: PriceChange[] }>('/api/games/price-changes'),
            apiRequest<{ items: StockAdjustment[] }>('/api/inventory/adjustments'),
          ]);

        setStats(statsRes);

        const gamesList = Array.isArray(gamesRes) ? gamesRes : gamesRes.items ?? [];
        setGames(gamesList);

        setImports(importsRes.items ?? []);
        setOrders(ordersRes.items ?? []);
        setCustomers(customersRes.items ?? []);
        setPriceChanges(priceRes.items ?? []);
        setAdjustments(adjRes.items ?? []);

        const rulesList = rulesRes.items ?? [];
        setRules(rulesList);
        setRuleNameDrafts((prev) => {
          const next = { ...prev };
          for (const r of rulesList) {
            if (next[r.id] === undefined) {
              next[r.id] = r.game_name ?? '';
            }
          }
          return next;
        });

        const pickedIds = (settingsRes.showcase_game_ids ?? '')
          .split(',')
          .map((part) => Number(part.trim()))
          .filter((id) => Number.isInteger(id) && id > 0);
        setShowcaseIds(pickedIds);
        setSavedShowcaseIds(pickedIds);

        setSettings({
          shop_name: settingsRes.shop_name ?? '',
          shop_tagline: settingsRes.shop_tagline ?? '',
          facebook_page_url: settingsRes.facebook_page_url ?? '',
          messenger_username: settingsRes.messenger_username ?? '',
          translation_provider: ['gemini', 'claude', 'openai'].includes(settingsRes.translation_provider)
            ? settingsRes.translation_provider
            : 'gemini',
          translation_api_key: '',
          translation_model: settingsRes.translation_model ?? '',
          translation_api_key_configured: settingsRes.translation_api_key_configured ?? 'false',
          bgg_api_token: '',
          bgg_api_token_configured: settingsRes.bgg_api_token_configured ?? 'false',
        });
      } catch (err) {
        const e = err as Error & { status?: number };
        if (e.status === 401 || e.status === 403) {
          handleLogout();
          setAuthError('Phiên đăng nhập hết hạn hoặc mật khẩu không đúng.');
        } else {
          showToast('error', e.message || 'Không thể tải dữ liệu quản trị');
        }
      } finally {
        setIsLoadingData(false);
      }
    },
    [handleLogout, showToast]
  );

  const loadRulesOnly = useCallback(
    async (filter: RuleStatusFilter) => {
      try {
        const res = await apiRequest<{ items: RuleItem[] }>(`/api/admin/rules?status=${filter}`);
        const rulesList = res.items ?? [];
        setRules(rulesList);
        setRuleNameDrafts((prev) => {
          const next = { ...prev };
          for (const r of rulesList) {
            next[r.id] = r.game_name ?? '';
          }
          return next;
        });
      } catch (err) {
        showToast('error', (err as Error).message || 'Không thể tải danh sách luật chơi');
      }
    },
    [showToast]
  );

  const loadChallenge = useCallback(async () => {
    setIsLoadingCaptcha(true);
    try {
      const res = await apiRequest<{ nonce: string; captcha_image: string }>(
        '/api/admin/challenge',
        { method: 'GET' }
      );
      setChallengeNonce(res.nonce);
      setCaptchaImage(res.captcha_image);
    } catch {
      // ignore initial load error, user can retry
    } finally {
      setIsLoadingCaptcha(false);
    }
  }, []);

  // Verify existing session token in sessionStorage on mount
  useEffect(() => {
    const savedToken = sessionStorage.getItem(TOKEN_STORAGE_KEY);
    if (!savedToken) {
      setIsCheckingAuth(false);
      loadChallenge();
      return;
    }

    apiRequest<{ ok: boolean }>('/api/admin/session', { method: 'GET' }, savedToken)
      .then((res) => {
        if (res.ok) {
          setIsAuthenticated(true);
          return loadAllData('pending');
        }
        setAdminToken(null);
        loadChallenge();
      })
      .catch(() => {
        setAdminToken(null);
        loadChallenge();
      })
      .finally(() => {
        setIsCheckingAuth(false);
      });
  }, [loadAllData, loadChallenge]);

  const handleVerifyPasscode = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = passcodeInput.trim();
    const captchaTrimmed = captchaInput.trim();
    if (!trimmed) {
      setAuthError('Vui lòng nhập mật khẩu.');
      return;
    }
    if (!captchaTrimmed) {
      setAuthError('Vui lòng nhập mã xác nhận CAPTCHA.');
      return;
    }

    setAuthError(null);
    setIsSubmitting(true);
    try {
      let activeNonce = challengeNonce;
      if (!activeNonce) {
        const fresh = await apiRequest<{ nonce: string; captcha_image: string }>(
          '/api/admin/challenge',
          { method: 'GET' }
        );
        activeNonce = fresh.nonce;
        setChallengeNonce(fresh.nonce);
        setCaptchaImage(fresh.captcha_image);
      }
      const proof = await sha256Hex(`${activeNonce}:${trimmed}`);
      const res = await apiRequest<{ ok: boolean; token?: string }>('/api/admin/verify', {
        method: 'POST',
        body: JSON.stringify({
          nonce: activeNonce,
          proof,
          captcha: captchaTrimmed,
        }),
      });
      if (!res.ok || !res.token) {
        setAuthError('Mật khẩu không chính xác.');
        setCaptchaInput('');
        await loadChallenge();
        return;
      }
      setAdminToken(res.token);
      setPasscodeInput('');
      setCaptchaInput('');
      setIsAuthenticated(true);
      await loadAllData(ruleFilter);
    } catch (err) {
      setAuthError((err as Error).message || 'Mật khẩu không đúng hoặc lỗi kết nối.');
      setCaptchaInput('');
      await loadChallenge();
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Tab 1 Handlers: Games & Inventory ---

  const filteredGames = useMemo(() => {
    const normalize = (s: string) =>
      s.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/đ/g, 'd');
    const q = normalize(inventorySearch);
    if (!q) return games;

    const words = (s: string) => normalize(s).split(/[^a-z0-9]+/).filter(Boolean);
    const matches = games.filter((g) => {
      const name = normalize(g.name);
      if (q.length <= 2) {
        return words(g.name).some((w) => w === q || w.startsWith(q));
      }
      return name.includes(q);
    });

    return matches.sort((a, b) => {
      const na = normalize(a.name);
      const nb = normalize(b.name);
      const score = (n: string, raw: string) =>
        n === q ? 0 : n.startsWith(q) ? 1 : words(raw).some((w) => w === q) ? 2 : 3;
      return score(na, a.name) - score(nb, b.name);
    });
  }, [games, inventorySearch]);

  const gameStats = useMemo(
    () => computeGameStats(games, orders, imports, inventoryPeriod),
    [games, orders, imports, inventoryPeriod],
  );

  const sortedGames = useMemo(() => {
    if (!inventorySort) return filteredGames; // search relevance / newest first
    const { key, desc } = inventorySort;
    const value = (g: Game): number | string | null => {
      const st = gameStats.get(g.id);
      switch (key) {
        case 'name':
          return g.name.toLowerCase();
        case 'condition':
          return g.condition;
        case 'import_price':
          return Number(g.import_price ?? 0);
        case 'price':
          return Number(g.price ?? 0);
        case 'stock':
          return g.stock;
        case 'sold':
          return st?.sold ?? 0;
        case 'profit':
          return st?.profit ?? 0;
        case 'idle':
          return st?.idleDays ?? null; // out of stock: no "days unsold"
        case 'rating':
          return g.bgg_rating ?? null;
      }
    };
    return [...filteredGames].sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      if (va === null && vb === null) return a.name.localeCompare(b.name);
      if (va === null) return 1; // empty values always last
      if (vb === null) return -1;
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string, 'vi') : va - (vb as number);
      return (desc ? -cmp : cmp) || a.name.localeCompare(b.name);
    });
  }, [filteredGames, inventorySort, gameStats]);

  const toggleInventorySort = (key: InventorySortKey) =>
    setInventorySort((cur) =>
      cur?.key === key ? { key, desc: !cur.desc } : { key, desc: INVENTORY_SORT_DESC_FIRST[key] },
    );

  const inventoryTh = (key: InventorySortKey, label: string, className: string) => (
    <th className={className}>
      <button
        type="button"
        onClick={() => toggleInventorySort(key)}
        className="inline-flex items-center gap-1 uppercase hover:underline"
        title="Bấm để sắp xếp"
      >
        {label}
        <span className="text-[10px]">
          {inventorySort?.key === key ? (inventorySort.desc ? '▼' : '▲') : '↕'}
        </span>
      </button>
    </th>
  );

  const openCreateGameModal = () => {
    setEditingGame(null);
    setGameForm({ ...EMPTY_GAME_FORM, import_date: todayLocal() });
    setBggQuery('');
    setBggResults([]);
    setIsGameModalOpen(true);
  };

  const openEditGameModal = (game: Game) => {
    setEditingGame(game);
    setBggQuery('');
    setBggResults([]);
    setGameForm({
      import_date: '', // editing never records a new import
      name: game.name ?? '',
      slug: game.slug ?? '',
      condition: game.condition ?? 'new',
      language: game.language ?? 'en',
      category: game.category ?? '',
      players: game.players ?? '',
      playtime: game.playtime ?? '',
      price: String(Math.round(Number(game.price ?? 0))),
      import_price: String(Math.round(Number(game.import_price ?? 0))),
      member_price:
        game.member_price === null || game.member_price === undefined
          ? ''
          : String(Math.round(Number(game.member_price))),
      stock: String(game.stock ?? 0),
      image_url: game.image_url ?? '',
      description: game.description ?? '',
      bgg_url: game.bgg_url ?? '',
      bgg_rating: game.bgg_rating != null ? String(game.bgg_rating) : '',
      bgg_weight: game.bgg_weight != null ? String(game.bgg_weight) : '',
      incoming: Boolean(game.incoming),
      incoming_eta: game.incoming_eta ?? '',
    });
    setIsGameModalOpen(true);
  };

  const handleSelectBggGame = async (bggId: number) => {
    setIsBggLoading(true);
    try {
      const detail = await apiRequest<BggThingDetail>(`/api/admin/bgg/thing/${bggId}`);
      setGameForm((f) => ({
        ...f,
        name: detail.name || f.name,
        slug: detail.name ? slugify(detail.name) : f.slug,
        category: detail.category || f.category,
        players: detail.players || f.players,
        playtime: detail.playtime || f.playtime,
        image_url: detail.image_url || f.image_url,
        description: detail.description || f.description,
        bgg_url: detail.bgg_url || f.bgg_url,
        bgg_rating: detail.bgg_rating != null ? String(detail.bgg_rating) : f.bgg_rating,
        bgg_weight: detail.bgg_weight != null ? String(detail.bgg_weight) : f.bgg_weight,
      }));
      setBggResults([]);
      showToast('success', `Đã điền thông tin từ BoardGameGeek cho "${detail.name}"`);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể lấy thông tin từ BoardGameGeek');
    } finally {
      setIsBggLoading(false);
    }
  };

  const handleSearchBgg = async () => {
    const q = bggQuery.trim() || gameForm.name.trim();
    if (!q) {
      showToast('error', 'Nhập tên game hoặc link/ID BoardGameGeek để tìm.');
      return;
    }

    // Support direct BGG URL (e.g. https://boardgamegeek.com/boardgame/13/catan) or numeric ID
    const urlMatch = q.match(/boardgamegeek\.com\/boardgame\/(\d+)/i);
    const idMatch = urlMatch?.[1] || (/^\d+$/.test(q) ? q : null);
    if (idMatch) {
      await handleSelectBggGame(Number(idMatch));
      return;
    }

    setIsBggLoading(true);
    setBggResults([]);
    try {
      const res = await apiRequest<{ items: BggSearchItem[] }>(
        `/api/admin/bgg/search?q=${encodeURIComponent(q)}`
      );
      if (!res.items.length) {
        showToast('error', `Không tìm thấy "${q}" trên BoardGameGeek.`);
      } else if (res.items.length === 1) {
        await handleSelectBggGame(res.items[0].id);
      } else {
        setBggResults(res.items);
      }
    } catch (err) {
      showToast('error', (err as Error).message || 'Lỗi khi tìm trên BoardGameGeek');
    } finally {
      setIsBggLoading(false);
    }
  };

  const handleSaveGame = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gameForm.name.trim()) {
      showToast('error', 'Vui lòng nhập tên boardgame.');
      return;
    }

    const payload = {
      name: gameForm.name.trim(),
      slug: gameForm.slug.trim() || slugify(gameForm.name),
      condition: gameForm.condition,
      category: gameForm.category.trim(),
      players: gameForm.players.trim(),
      playtime: gameForm.playtime.trim(),
      price: Number(gameForm.price || 0),
      import_price: Number(gameForm.import_price || 0),
      stock: Number(gameForm.stock || 0),
      image_url: gameForm.image_url.trim(),
      description: gameForm.description.trim(),
      bgg_url: gameForm.bgg_url.trim(),
      bgg_rating: gameForm.bgg_rating.trim() ? Number(gameForm.bgg_rating) : null,
      bgg_weight: gameForm.bgg_weight.trim() ? Number(gameForm.bgg_weight) : null,
      incoming: gameForm.incoming,
      incoming_eta: gameForm.incoming ? gameForm.incoming_eta.trim() : '',
      member_price: gameForm.member_price === '' ? null : Number(gameForm.member_price),
      language: gameForm.language,
      // Only a new game records its opening stock as an import (with this date).
      ...(editingGame ? {} : { import_date: gameForm.import_date || todayLocal() }),
    };

    setIsSubmitting(true);
    try {
      if (editingGame) {
        await apiRequest(`/api/games/${editingGame.id}`, {
          method: 'PUT',
          body: JSON.stringify(payload),
        });
        showToast('success', `Đã cập nhật "${payload.name}"`);
      } else {
        await apiRequest('/api/games', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        showToast('success', `Đã thêm boardgame "${payload.name}"`);
      }
      setIsGameModalOpen(false);
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể lưu boardgame');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteGame = async (game: Game) => {
    const ok = await confirmDialog({
      title: `Xoá "${game.name}" khỏi kho?`,
      message: 'Game sẽ biến mất khỏi cửa hàng, kèm lịch sử nhập kho và các đơn hàng của game này. Không hoàn tác được.',
      confirmLabel: 'Xoá game',
      danger: true,
    });
    if (!ok) return;
    setIsSubmitting(true);
    try {
      await apiRequest(`/api/games/${game.id}`, { method: 'DELETE' });
      showToast('success', `Đã xóa "${game.name}"`);
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể xóa boardgame');
    } finally {
      setIsSubmitting(false);
    }
  };

  const openImportModal = (game: Game) => {
    setImportTargetGame(game);
    setImportQuantity('1');
    setImportUnitCost(String(Math.round(Number(game.import_price ?? 0))));
    setImportNote('');
    setImportDate(todayLocal());
  };

  const handleImportSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!importTargetGame) return;
    const qty = Number(importQuantity);
    const cost = Number(importUnitCost);
    if (!qty || qty <= 0) {
      showToast('error', 'Số lượng nhập phải lớn hơn 0.');
      return;
    }

    setIsSubmitting(true);
    try {
      await apiRequest('/api/inventory/import', {
        method: 'POST',
        body: JSON.stringify({
          game_id: importTargetGame.id,
          quantity: qty,
          unit_cost: Number.isNaN(cost) ? 0 : cost,
          note: importNote.trim(),
          import_date: importDate || todayLocal(),
        }),
      });
      showToast('success', `Đã nhập thêm ${qty} bộ "${importTargetGame.name}"`);
      setImportTargetGame(null);
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể ghi nhận nhập hàng');
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Tab 2 Handlers: Orders ---



  const orderGroups = useMemo<OrderGroup[]>(() => {
    const map = new Map<string, OrderGroup>();
    for (const o of orders) {
      const code = o.order_code || `#${o.id}`;
      let g = map.get(code);
      if (!g) {
        g = {
          code,
          buyer_name: o.buyer_name,
          buyer_contact: o.buyer_contact,
          phone: o.customer_phone || normalizePhone(o.buyer_contact || ''),
          facebook_url: o.customer_facebook_url || '',
          address: o.customer_address || '',
          note: o.note,
          created_at: o.created_at,
          lines: [],
          units: 0,
          revenue: 0,
          profit: 0,
        };
        map.set(code, g);
      }
      g.lines.push(o);
      g.units += Number(o.quantity);
      g.revenue += Number(o.sale_price) * Number(o.quantity);
      g.profit += Number(o.profit);
    }
    for (const g of map.values()) g.lines.sort((x, y) => x.id - y.id);
    return Array.from(map.values());
  }, [orders]);

  const filteredOrders = useMemo(() => {
    const q = normalizeSearch(orderSearch);
    const [from, to] = orderPeriodRange(orderMonthFilter);
    const list = orderGroups.filter((g) => {
      const t = new Date(g.created_at).getTime();
      if (orderMonthFilter !== 'all' && (Number.isNaN(t) || t < from || t >= to)) return false;
      if (
        orderConditionFilter !== 'all' &&
        !g.lines.some((l) => l.game_condition === orderConditionFilter)
      ) {
        return false;
      }
      if (q) {
        const hay = normalizeSearch(
          [
            g.buyer_name,
            g.buyer_contact,
            g.phone,
            g.address,
            g.note,
            g.code,
            ...g.lines.map((l) => l.game_name),
          ]
            .filter(Boolean)
            .join(' '),
        );
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const timeOf = (g: OrderGroup) => new Date(g.created_at).getTime() || 0;
    return list.sort((x, y) => {
      if (orderSort === 'oldest') return timeOf(x) - timeOf(y);
      if (orderSort === 'revenue') return y.revenue - x.revenue;
      if (orderSort === 'profit') return y.profit - x.profit;
      return timeOf(y) - timeOf(x);
    });
  }, [orderGroups, orderMonthFilter, orderConditionFilter, orderSearch, orderSort]);

  const orderSummary = useMemo(
    () =>
      filteredOrders.reduce(
        (acc, g) => ({
          count: acc.count + 1,
          units: acc.units + g.units,
          revenue: acc.revenue + g.revenue,
          profit: acc.profit + g.profit,
        }),
        { count: 0, units: 0, revenue: 0, profit: 0 },
      ),
    [filteredOrders],
  );

  const hasOrderFilter =
    orderMonthFilter !== 'all' || orderConditionFilter !== 'all' || orderSearch.trim() !== '';

  // --- New order draft (one buyer, many games) ---

  const gameById = useMemo(() => new Map(games.map((g) => [String(g.id), g])), [games]);

  const updateOrderLine = (key: number, patch: Partial<OrderLineDraft>) =>
    setOrderLines((lines) => lines.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const handleSelectLineGame = (key: number, idStr: string) => {
    updateOrderLine(key, { gameId: idStr, salePrice: priceFor(gameById.get(idStr)) });
  };

  const addOrderLine = () => setOrderLines((lines) => [...lines, newOrderLine()]);

  const removeOrderLine = (key: number) =>
    setOrderLines((lines) =>
      lines.length > 1 ? lines.filter((l) => l.key !== key) : [newOrderLine()],
    );

  const orderDraft = useMemo(() => {
    const filled = orderLines.filter((l) => l.gameId);
    return {
      filled,
      units: filled.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0),
      total: filled.reduce(
        (sum, l) => sum + (Number(l.salePrice) || 0) * (Number(l.quantity) || 0),
        0,
      ),
    };
  }, [orderLines]);

  // --- Customer picker ---

  const buyerPhoneDigits = normalizePhone(buyerPhone);
  const buyerPhoneValid = buyerPhoneDigits.length >= 9 && buyerPhoneDigits.length <= 11;
  const matchedCustomer = useMemo(
    () => (buyerPhoneValid ? customers.find((c) => c.phone === buyerPhoneDigits) ?? null : null),
    [customers, buyerPhoneDigits, buyerPhoneValid],
  );

  // Members pay the game's member price when one is set; everyone else pays the normal price.
  const isMemberOrder = Boolean(matchedCustomer?.is_member);
  const priceFor = (g?: Game) =>
    g
      ? String(
          Math.round(Number(isMemberOrder && g.member_price != null ? g.member_price : (g.price ?? 0))),
        )
      : '';
  const linesWithoutMemberPrice = isMemberOrder
    ? orderLines.filter((l) => {
        const g = gameById.get(l.gameId);
        return g && g.member_price != null && l.salePrice !== priceFor(g);
      }).length
    : 0;
  const applyMemberPrices = () =>
    setOrderLines((lines) =>
      lines.map((l) => {
        const g = gameById.get(l.gameId);
        return g && g.member_price != null ? { ...l, salePrice: priceFor(g) } : l;
      }),
    );

  const customerOption = (c: Customer) => ({
    id: c.id,
    label: c.is_member ? `★ ${c.display_name}` : c.display_name,
    hint:
      c.order_count > 0
        ? `${c.phone} · ${c.order_count} đơn · ${c.games_bought} game · ${formatCurrency(c.total_spent)} · lần cuối ${formatDay(c.last_order_at ?? undefined)}`
        : `${c.phone} · chưa có đơn`,
  });

  const nameSuggestions = useMemo(() => {
    const q = normalizeSearch(buyerName);
    if (!q) return [];
    return customers
      .filter((c) => normalizeSearch(c.display_name).includes(q))
      .slice(0, 8)
      .map(customerOption);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customers, buyerName]);

  const phoneSuggestions = useMemo(() => {
    const digits = buyerPhone.replace(/\D/g, '');
    if (digits.length < 3) return [];
    const norm = normalizePhone(buyerPhone);
    return customers
      .filter((c) => c.phone.includes(digits) || c.phone.includes(norm))
      .slice(0, 8)
      .map(customerOption);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customers, buyerPhone]);

  const pickCustomer = (id: number) => {
    const c = customers.find((x) => x.id === id);
    if (!c) return;
    setBuyerName(c.name);
    setBuyerPhone(c.phone);
    setBuyerFacebook(c.facebook_url);
    setBuyerAddress(c.address);
  };

  // --- Editing an existing order ---
  // While editing, the units this order already holds count as available again (they are given
  // back when the edit is saved), so games it sold out stay selectable.
  const availableStock = (gameId: string) =>
    (gameById.get(gameId)?.stock ?? 0) + (editingOrder?.heldQty.get(gameId) ?? 0);

  const orderableGames = useMemo(
    () =>
      games.filter(
        (g) => g.stock > 0 || (editingOrder?.heldQty.get(String(g.id)) ?? 0) > 0,
      ),
    [games, editingOrder],
  );

  const resetOrderForm = () => {
    setBuyerName('');
    setBuyerPhone('');
    setBuyerFacebook('');
    setBuyerAddress('');
    setOrderNote('');
    setOrderLines([newOrderLine()]);
    setEditingOrder(null);
  };

  const startEditOrder = (group: OrderGroup) => {
    const heldQty = new Map<string, number>();
    for (const l of group.lines) {
      heldQty.set(String(l.game_id), (heldQty.get(String(l.game_id)) ?? 0) + Number(l.quantity));
    }
    setEditingOrder({
      ref: group.code.startsWith('#') ? group.code.slice(1) : group.code,
      code: group.code,
      label: group.phone ? customerDisplayName(group.buyer_name, group.phone) : group.buyer_name,
      heldQty,
    });
    setBuyerName(group.buyer_name);
    setBuyerPhone(group.phone || group.buyer_contact || '');
    setBuyerFacebook(group.facebook_url);
    setBuyerAddress(group.address);
    setOrderNote(group.note || '');
    setOrderLines(
      group.lines.map((l) => ({
        key: ++orderLineSeq,
        gameId: String(l.game_id),
        quantity: String(l.quantity),
        salePrice: String(Math.round(Number(l.sale_price))),
      })),
    );
    orderFormRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // Cancel a whole order (entered by mistake): server deletes its lines and puts the stock back.
  const handleCancelOrder = async (group: OrderGroup) => {
    const ref = group.code.startsWith('#') ? group.code.slice(1) : group.code;
    const items = group.lines.map((l) => `${l.game_name} +${l.quantity}`).join(', ');
    const ok = await confirmDialog({
      title: `Huỷ đơn của ${group.phone ? customerDisplayName(group.buyer_name, group.phone) : group.buyer_name}?`,
      message: `Đơn bị xoá khỏi lịch sử (${formatCurrency(group.revenue)}) và tồn kho được cộng lại: ${items}. Thông tin khách hàng vẫn giữ nguyên. Không hoàn tác được.`,
      confirmLabel: 'Huỷ đơn & hoàn kho',
      cancelLabel: 'Giữ đơn',
      danger: true,
    });
    if (!ok) return;
    setIsSubmitting(true);
    try {
      const res = await apiRequest<{ restored: { name: string; quantity: number; stock: number }[] }>(
        `/api/orders/${encodeURIComponent(ref)}`,
        { method: 'DELETE' },
      );
      const back = res.restored.map((r) => `${r.name} +${r.quantity} (còn ${r.stock})`).join(', ');
      showToast('success', `Đã huỷ đơn và hoàn kho: ${back}`);
      if (editingOrder?.code === group.code) resetOrderForm();
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không huỷ được đơn hàng');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    const { filled } = orderDraft;

    if (!buyerName.trim()) {
      showToast('error', 'Vui lòng nhập tên khách hàng.');
      return;
    }
    if (!buyerPhoneValid) {
      showToast('error', 'Số điện thoại không hợp lệ (cần 9–11 chữ số).');
      return;
    }
    if (filled.length === 0) {
      showToast('error', 'Vui lòng chọn ít nhất 1 boardgame.');
      return;
    }
    const wanted = new Map<string, number>();
    for (const line of filled) {
      const qty = Number(line.quantity);
      if (!qty || qty <= 0) {
        showToast('error', `Số lượng của ${gameById.get(line.gameId)?.name ?? 'game'} phải lớn hơn 0.`);
        return;
      }
      wanted.set(line.gameId, (wanted.get(line.gameId) ?? 0) + qty);
    }
    for (const [gameId, qty] of wanted) {
      const game = gameById.get(gameId);
      if (game && qty > availableStock(gameId)) {
        showToast('error', `Không đủ tồn kho ${game.name} (còn ${availableStock(gameId)}, cần ${qty}).`);
        return;
      }
    }

    setIsSubmitting(true);
    try {
      const editing = editingOrder;
      const res = await apiRequest<{ order_code: string }>(
        editing ? `/api/orders/${encodeURIComponent(editing.ref)}` : '/api/orders',
        {
        method: editing ? 'PUT' : 'POST',
        body: JSON.stringify({
          customer: {
            name: buyerName.trim(),
            phone: buyerPhoneDigits,
            facebook_url: buyerFacebook.trim(),
            address: buyerAddress.trim(),
          },
          note: orderNote.trim(),
          items: filled.map((l) => ({
            game_id: Number(l.gameId),
            quantity: Number(l.quantity),
            sale_price: Number(l.salePrice) || 0,
          })),
        }),
        },
      );
      showToast(
        'success',
        editing
          ? `Đã lưu đơn ${res.order_code} (${filled.length} game), tồn kho đã điều chỉnh theo đơn mới.`
          : `Đã tạo đơn ${res.order_code} (${filled.length} game) và trừ tồn kho!`,
      );
      resetOrderForm();
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || (editingOrder ? 'Không lưu được đơn hàng' : 'Không thể tạo đơn hàng'));
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Rules Moderation ---

  // Unreviewed rulebooks are admin-only, so fetch the PDF with the admin session and open a blob URL
  // (a plain link would not send the Authorization header).
  const openRulePdf = async (slug: string) => {
    const win = window.open('', '_blank'); // open synchronously so popup blockers allow it
    try {
      const res = await fetch(`/api/rules/${encodeURIComponent(slug)}/preview`, {
        headers: { Authorization: `Bearer ${sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? ''}` },
      });
      if (!res.ok) throw new Error(res.status === 404 ? 'Không tìm thấy file PDF.' : `Lỗi ${res.status}`);
      const url = URL.createObjectURL(await res.blob());
      if (win) win.location.href = url;
      else window.open(url, '_blank');
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      win?.close();
      showToast(
        'error',
        err instanceof TypeError
          ? 'Không kết nối được máy chủ — server đang tắt hoặc mất mạng.'
          : (err as Error).message || 'Không mở được PDF',
      );
    }
  };

  const handleChangeRuleFilter = async (filter: RuleStatusFilter) => {
    setRuleFilter(filter);
    await loadRulesOnly(filter);
  };

  const handleApproveRule = async (rule: RuleItem) => {
    const updatedName = (ruleNameDrafts[rule.id] ?? rule.game_name ?? '').trim();
    if (!updatedName) {
      showToast('error', 'Tên game không được để trống.');
      return;
    }
    setIsSubmitting(true);
    try {
      await apiRequest(`/api/admin/rules/${rule.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          game_name: updatedName,
          status: 'approved',
        }),
      });
      showToast('success', `Đã duyệt luật chơi "${updatedName}"`);
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể duyệt luật chơi');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleUpdateRuleName = async (rule: RuleItem) => {
    const updatedName = (ruleNameDrafts[rule.id] ?? rule.game_name ?? '').trim();
    if (!updatedName) {
      showToast('error', 'Tên game không được để trống.');
      return;
    }
    setIsSubmitting(true);
    try {
      await apiRequest(`/api/admin/rules/${rule.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          game_name: updatedName,
        }),
      });
      showToast('success', `Đã lưu tên game "${updatedName}"`);
      await loadRulesOnly(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể cập nhật tên game');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteRule = async (rule: RuleItem) => {
    const ok = await confirmDialog({
      title: `Xoá bản dịch "${rule.game_name}"?`,
      message: 'File PDF bản dịch cũng bị xoá khỏi máy chủ. Không hoàn tác được.',
      confirmLabel: 'Xoá bản dịch',
      danger: true,
    });
    if (!ok) return;
    setIsSubmitting(true);
    try {
      await apiRequest(`/api/admin/rules/${rule.id}`, {
        method: 'DELETE',
      });
      showToast('success', `Đã xóa luật chơi "${rule.game_name}"`);
      await loadAllData(ruleFilter);
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể xóa luật chơi');
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Tab 4 Handlers: Settings ---

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    try {
      const updated = await apiRequest<ShopSettings>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify(settings),
      });
      setSettings((prev) => ({
        ...prev,
        translation_api_key: '',
        translation_api_key_configured:
          updated.translation_api_key_configured ?? prev.translation_api_key_configured,
        bgg_api_token: '',
        bgg_api_token_configured:
          updated.bgg_api_token_configured ?? prev.bgg_api_token_configured,
      }));
      showToast('success', 'Đã lưu cài đặt tiệm!');
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể lưu cài đặt');
    } finally {
      setIsSubmitting(false);
    }
  };

  const toggleShowcaseGame = (gameId: number) => {
    setShowcaseIds((prev) => {
      if (prev.includes(gameId)) return prev.filter((id) => id !== gameId);
      if (prev.length >= SHOWCASE_MAX) return prev;
      return [...prev, gameId];
    });
  };

  const handleSaveShowcase = async () => {
    setIsSubmitting(true);
    try {
      const updated = await apiRequest<ShopSettings>('/api/settings', {
        method: 'PUT',
        body: JSON.stringify({ showcase_game_ids: showcaseIds.join(',') }),
      });
      const saved = (updated.showcase_game_ids ?? '')
        .split(',')
        .map((part) => Number(part.trim()))
        .filter((id) => Number.isInteger(id) && id > 0);
      setShowcaseIds(saved);
      setSavedShowcaseIds(saved);
      showToast('success', saved.length ? 'Đã cập nhật kệ trưng bày!' : 'Đã bỏ chọn — kệ sẽ hiện 4 game mẫu.');
    } catch (err) {
      showToast('error', (err as Error).message || 'Không thể lưu kệ trưng bày');
    } finally {
      setIsSubmitting(false);
    }
  };

  // --- Render: Loading / Passcode Gate ---

  if (isCheckingAuth) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center">
        <div className="text-stone-500 text-sm animate-pulse">
          Đang kiểm tra phiên đăng nhập quản trị...
        </div>
      </div>
    );
  }

  if (!isAuthenticated) {
    return (
      <div className="min-h-[75vh] flex items-center justify-center px-4 py-12">
        <div className="w-full max-w-md bg-white rounded-2xl shadow-lg border border-stone-200 p-8">
          <div className="text-center mb-6">
            <div className="inline-flex items-center justify-center w-12 h-12 rounded-xl bg-amber-100 text-amber-700 mb-3">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M12 15v2m-6 4h12a2 2 0 002-2v-6a2 2 0 00-2-2H6a2 2 0 00-2 2v6a2 2 0 002 2zm10-10V7a4 4 0 00-8 0v4h8z"
                />
              </svg>
            </div>
            <p className="font-pixel text-[10px] text-nb-amber">PLAYER 1 ▸ LOGIN</p>
            <h1 className="mt-2 text-2xl font-bold text-stone-900">Quản trị Boardgame Nam Bún</h1>
            <p className="text-sm text-stone-500 mt-1">
              Vui lòng nhập mật khẩu để tiếp tục.
            </p>
          </div>

          <form onSubmit={handleVerifyPasscode} className="space-y-4">
            <div>
              <label
                htmlFor="admin-passcode"
                className="block text-sm font-medium text-stone-700 mb-1.5"
              >
                Mật khẩu
              </label>
              <input
                id="admin-passcode"
                type="password"
                autoComplete="current-password"
                value={passcodeInput}
                onChange={(e) => {
                  setPasscodeInput(e.target.value);
                  if (authError) setAuthError(null);
                }}
                placeholder="Nhập mật khẩu..."
                autoFocus
                className="w-full px-4 py-2.5 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 text-stone-900"
              />
            </div>

            <div>
              <label
                htmlFor="admin-captcha"
                className="block text-sm font-medium text-stone-700 mb-1.5"
              >
                Mã xác nhận
              </label>
              <div className="flex items-center gap-2.5 mb-2">
                {captchaImage ? (
                  <img
                    src={captchaImage}
                    alt="Mã xác nhận CAPTCHA"
                    className="h-12 w-[156px] rounded-lg border border-stone-200 bg-stone-100 select-none"
                  />
                ) : (
                  <div className="h-12 w-[156px] rounded-lg border border-stone-200 bg-stone-100 flex items-center justify-center text-xs text-stone-400">
                    Đang tải mã...
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setCaptchaInput('');
                    loadChallenge();
                  }}
                  disabled={isLoadingCaptcha}
                  className="px-3 py-2 rounded-xl border border-stone-300 bg-stone-50 hover:bg-stone-100 text-xs font-semibold text-stone-700 transition-colors"
                >
                  {isLoadingCaptcha ? 'Đang tạo...' : '↻ Đổi mã'}
                </button>
              </div>
              <input
                id="admin-captcha"
                type="text"
                autoComplete="off"
                value={captchaInput}
                onChange={(e) => {
                  setCaptchaInput(e.target.value.toUpperCase());
                  if (authError) setAuthError(null);
                }}
                placeholder="Nhập 5 ký tự trong ảnh..."
                maxLength={8}
                className="w-full px-4 py-2.5 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500 focus:border-amber-500 text-stone-900 uppercase tracking-widest font-mono"
              />
            </div>

            {authError && (
              <div className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-3.5 py-2.5">
                {authError}
              </div>
            )}

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-semibold transition-colors shadow-sm"
            >
              {isSubmitting ? 'Đang xác thực...' : 'Đăng Nhập'}
            </button>
          </form>
        </div>
      </div>
    );
  }

  // --- Render: Authenticated Dashboard ---

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      {/* Toast notification */}
      {toast && (
        <div
          role="status"
          className={`nb-ppanel nb-pop-in fixed bottom-6 right-6 z-50 flex items-center gap-2 px-4 py-2 font-vt text-2xl ${
            toast.type === 'success' ? 'text-nb-moss' : 'text-nb-berry'
          }`}
        >
          <span className={toast.type === 'success' ? 'text-nb-amber' : 'text-nb-berry'}>{toast.type === 'success' ? '★' : '!'}</span>
          <span className="text-nb-ink">{toast.text}</span>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <p className="font-pixel text-[10px] text-nb-amber">STAGE 9-9 ▸ ADMIN PANEL</p>
          <h1 className="mt-2 font-vt text-5xl leading-none text-nb-ink sm:text-6xl">
            Bảng điều khiển Quản trị
          </h1>
          <p className="text-sm text-stone-500 mt-1">
            Quản lý kho boardgame, đơn hàng, duyệt luật chơi và cài đặt tiệm
          </p>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => loadAllData(ruleFilter)}
            disabled={isLoadingData}
            className="whitespace-nowrap px-3.5 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-sm font-medium transition-colors disabled:opacity-50"
          >
            {isLoadingData ? 'Đang tải...' : 'Làm mới'}
          </button>
          <button
            type="button"
            onClick={handleLogout}
            className="whitespace-nowrap px-3.5 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-sm font-medium transition-colors"
          >
            Đăng xuất
          </button>
        </div>
      </div>

      {/* Stats Cards */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-4">
        <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
          <p className="text-xs font-medium text-stone-500 uppercase tracking-wide">Tổng đầu game</p>
          <p className="text-2xl font-bold text-stone-900 mt-1">{stats?.total_games ?? 0}</p>
        </div>

        <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
          <p className="text-xs font-medium text-stone-500 uppercase tracking-wide">Tổng bộ tồn kho</p>
          <p className="text-2xl font-bold text-stone-900 mt-1">{stats?.total_stock ?? 0}</p>
        </div>

        <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
          <p className="text-xs font-medium text-stone-500 uppercase tracking-wide">Game hết hàng</p>
          <p
            className={`text-2xl font-bold mt-1 ${
              (stats?.out_of_stock_count ?? 0) > 0 ? 'text-rose-600' : 'text-stone-900'
            }`}
          >
            {stats?.out_of_stock_count ?? 0}
            {(stats?.incoming_count ?? 0) > 0 && (
              <span className="ml-2 text-sm font-semibold text-emerald-700">+ {stats?.incoming_count} đang về</span>
            )}
          </p>
        </div>

        <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
          <p className="text-xs font-medium text-stone-500 uppercase tracking-wide">Doanh thu</p>
          <p className="text-xl font-bold text-sky-700 mt-1 truncate">
            {formatCurrency(stats?.total_revenue)}
          </p>
        </div>

        <div className="bg-emerald-50 rounded-2xl border border-emerald-200 p-4 shadow-sm">
          <p className="text-xs font-semibold text-emerald-700 uppercase tracking-wide">
            Lợi nhuận ước tính
          </p>
          <p className="text-xl font-bold text-emerald-800 mt-1 truncate">
            {formatCurrency(stats?.estimated_profit)}
          </p>
        </div>

        <div className="bg-amber-50 rounded-2xl border border-amber-200 p-4 shadow-sm">
          <p className="text-xs font-semibold text-amber-700 uppercase tracking-wide">
            Rule chờ duyệt
          </p>
          <p className="text-2xl font-bold text-amber-800 mt-1">
            {stats?.pending_rules_count ?? 0}
          </p>
        </div>
      </div>

      {/* Tabs Navigation */}
      <div className="pt-2">
        <nav className="nb-no-scrollbar -mx-4 flex gap-4 overflow-x-auto px-5 py-1 sm:mx-0 sm:px-1 md:flex-wrap md:overflow-visible" role="tablist" aria-label="Tabs">
          {(
            [
              { id: 'inventory', label: '1. Kho' },
              { id: 'orders', label: '2. Đơn hàng' },
              {
                id: 'customers',
                label: `3. Khách hàng & Hội viên (${customers.filter((c) => c.is_member).length}★)`,
              },
              {
                id: 'rules',
                label: `4. Duyệt Luật Chơi${
                  (stats?.pending_rules_count ?? 0) > 0 ? ` (${stats?.pending_rules_count})` : ''
                }`,
              },
              { id: 'settings', label: '5. Cài đặt tiệm' },
              { id: 'showcase', label: `6. Kệ trưng bày (${showcaseIds.length}/${SHOWCASE_MAX})` },
            ] as { id: AdminTab; label: string }[]
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                role="tab"
                aria-selected={active}
                className="nb-admin-tab"
              >
                {tab.label}
              </button>
            );
          })}
        </nav>
      </div>

      {/* TAB 1: KHO & HÀNG HÓA */}
      {activeTab === 'inventory' && (
        <div className="space-y-8">
          {stocktakeOpen && (
            <Stocktake
              games={games}
              adjustments={adjustments}
              onClose={closeStocktake}
              onSaved={() => loadAllData(ruleFilter)}
              showToast={showToast}
            />
          )}

          {insightsOpen && (
            <InventoryInsights
              games={games}
              orders={orders}
              stats={gameStats}
              period={inventoryPeriod}
              onPeriodChange={setInventoryPeriod}
              onPickGame={(name) => setInventorySearch(name)}
              onClose={closeInsights}
              imports={imports}
              adjustments={adjustments}
              onOpenStocktake={() => setStocktakeOpen(true)}
              priceChanges={priceChanges}
              onChanged={() => loadAllData(ruleFilter)}
              showToast={showToast}
            />
          )}

          {/* Toolbar */}
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <input
              type="text"
              value={inventorySearch}
              onChange={(e) => setInventorySearch(e.target.value)}
              placeholder="Tìm theo tên game, thể loại..."
              className="w-full sm:w-80 px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
            <div className="flex flex-wrap items-center gap-3">
              {inventorySort && (
                <button
                  type="button"
                  onClick={() => setInventorySort(null)}
                  className="px-3 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-xs font-semibold"
                >
                  Bỏ sắp xếp
                </button>
              )}
              {inventoryPeriod !== 'all' && (
                <span className="text-xs text-stone-500">
                  Cột Đã bán / Lợi nhuận: <b>{ORDER_PERIOD_LABELS[inventoryPeriod]}</b>
                </span>
              )}
              <button
                type="button"
                onClick={() => setStocktakeOpen(true)}
                className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-sm font-semibold"
              >
                📋 Kiểm kê
              </button>
              <button
                type="button"
                onClick={() => setInsightsOpen(true)}
                className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-sm font-semibold"
              >
                📊 Phân tích kho
              </button>
              <button
                type="button"
                onClick={openCreateGameModal}
                className="inline-flex items-center justify-center px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold shadow-sm transition-colors"
              >
                + Thêm boardgame mới
              </button>
            </div>
          </div>

          {/* Games Table */}
          <div className="bg-white rounded-2xl border border-stone-200 shadow-sm overflow-hidden">
            <div className="nb-table-scroll max-h-[70vh] overflow-auto">
              <table className="min-w-full divide-y divide-stone-200 text-sm">
                <thead className="bg-stone-50 text-stone-600 font-semibold">
                  <tr>
                    {inventoryTh('name', 'Boardgame', 'px-4 py-3 text-left w-full min-w-[14rem]')}
                    {inventoryTh('condition', 'Tình trạng', 'px-3 py-3 text-left whitespace-nowrap w-px')}
                    {inventoryTh('import_price', 'Giá nhập', 'px-3 py-3 text-right whitespace-nowrap w-px')}
                    {inventoryTh('price', 'Giá bán', 'px-3 py-3 text-right whitespace-nowrap w-px')}
                    {inventoryTh('stock', 'Tồn kho', 'px-2.5 py-3 text-center whitespace-nowrap w-px')}
                    {inventoryTh('sold', 'Đã bán', 'px-3 py-3 text-center whitespace-nowrap w-px')}
                    {inventoryTh('profit', 'Lợi nhuận', 'px-3 py-3 text-right whitespace-nowrap w-px')}
                    {inventoryTh('idle', 'Chưa bán', 'px-3 py-3 text-center whitespace-nowrap w-px')}
                    {inventoryTh('rating', 'Rating', 'px-3 py-3 text-center whitespace-nowrap w-px')}
                    <th className="px-3 py-3 text-center whitespace-nowrap w-px">Thao tác</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {sortedGames.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-8 text-center text-stone-500">
                        Chưa có boardgame nào khớp tìm kiếm.
                      </td>
                    </tr>
                  ) : (
                    sortedGames.map((game) => {
                      const st = gameStats.get(game.id);
                      return (
                      <tr key={game.id} className="hover:bg-stone-50/70">
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-3">
                            {game.image_url ? (
                              <img
                                src={game.image_url}
                                alt={game.name}
                                className="w-10 h-10 rounded-lg object-cover border border-stone-200 flex-shrink-0"
                              />
                            ) : (
                              <div className="w-10 h-10 rounded-lg bg-stone-100 border border-stone-200 flex items-center justify-center text-stone-400 text-xs flex-shrink-0">
                                BG
                              </div>
                            )}
                            <div className="min-w-0">
                              <div className="font-semibold text-stone-900 line-clamp-1" title={game.name}>
                                {game.name}
                              </div>
                              {(() => {
                                const sub = [game.category, game.players, game.playtime].filter(Boolean).join(' • ') || game.slug;
                                return (
                                  <div className="text-xs text-stone-500 line-clamp-1" title={sub}>
                                    {sub}
                                  </div>
                                );
                              })()}
                            </div>
                          </div>
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <span
                            className={`inline-flex whitespace-nowrap px-2.5 py-0.5 rounded-full text-xs font-medium ${
                              game.condition === 'new'
                                ? 'bg-emerald-100 text-emerald-800'
                                : 'bg-amber-100 text-amber-800'
                            }`}
                          >
                            {game.condition === 'new' ? 'Mới' : 'Cũ (2nd)'}
                          </span>
                          {game.language && game.language !== 'en' && (
                            <div className="mt-1 text-[11px] font-semibold text-sky-700">
                              {GAME_LANGUAGE_LABELS[game.language] ?? game.language}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right text-stone-600 whitespace-nowrap">
                          {formatCurrency(game.import_price)}
                        </td>
                        <td className="px-4 py-3 text-right font-semibold text-stone-900 whitespace-nowrap">
                          {formatCurrency(game.price)}
                          {game.member_price != null && (
                            <div className="text-xs font-medium text-amber-700">
                              ★ HV {formatCurrency(game.member_price)}
                            </div>
                          )}
                        </td>
                        <td className="px-2.5 py-3 text-center whitespace-nowrap">
                          {game.incoming && (
                            <span
                              className="mb-1 block whitespace-nowrap px-2 py-0.5 text-xs font-semibold bg-emerald-500 text-white"
                              title={game.incoming_eta ? `Dự kiến về: ${game.incoming_eta}` : undefined}
                            >
                              Đang về
                            </span>
                          )}
                          <span
                            className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                              game.stock <= 0
                                ? 'bg-rose-100 text-rose-700'
                                : game.stock <= 2
                                  ? 'bg-amber-100 text-amber-800'
                                  : 'bg-stone-100 text-stone-800'
                            }`}
                          >
                            {game.stock}
                          </span>
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {st && st.sold > 0 ? (
                            <span className="font-semibold text-stone-900">{st.sold}</span>
                          ) : (
                            <span className="text-stone-400">0</span>
                          )}
                          {st && st.sellThrough !== null && st.sold > 0 && (
                            <div className="text-[11px] text-stone-500" title="Tỉ lệ bán: đã bán / (đã bán + tồn)">
                              {Math.round(st.sellThrough * 100)}%
                            </div>
                          )}
                        </td>
                        <td
                          className={`px-3 py-3 text-right whitespace-nowrap font-semibold ${
                            (st?.profit ?? 0) > 0 ? 'text-emerald-700' : (st?.profit ?? 0) < 0 ? 'text-rose-600' : 'text-stone-400'
                          }`}
                        >
                          {st && st.profit !== 0 ? formatCurrency(st.profit) : '—'}
                        </td>
                        <td className="px-3 py-3 text-center whitespace-nowrap">
                          {st?.idleDays != null ? (
                            <span
                              className={`text-xs font-semibold ${
                                st.idleDays >= 60 ? 'text-rose-600' : st.idleDays >= 30 ? 'text-amber-700' : 'text-stone-600'
                              }`}
                              title={`Nhập gần nhất: ${formatDay(st.lastStockedAt)} · ${
                                st.lastSoldAt ? `bán gần nhất: ${formatDay(st.lastSoldAt)}` : 'chưa bán bộ nào'
                              }`}
                            >
                              {st.idleDays} ngày
                            </span>
                          ) : (
                            <span className="text-stone-400" title="Hết hàng">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-center text-stone-700">
                          {game.bgg_rating != null ? (
                            <span className="font-medium text-amber-700">
                              ★ {Number(game.bgg_rating).toFixed(1)}
                            </span>
                          ) : (
                            <span className="text-stone-400">—</span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {/* Icon buttons in one row keep each game on a short row; names are in the tooltips. */}
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => openEditGameModal(game)}
                              title="Sửa thông tin game"
                              aria-label={`Sửa ${game.name}`}
                              className="grid h-8 w-8 place-items-center rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700"
                            >
                              <i className="fa-solid fa-pen text-[12px]" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => openImportModal(game)}
                              title="Nhập thêm hàng"
                              aria-label={`Nhập thêm ${game.name}`}
                              className="grid h-8 w-8 place-items-center rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700"
                            >
                              <i className="fa-solid fa-plus text-[13px]" aria-hidden="true" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteGame(game)}
                              title="Xoá game"
                              aria-label={`Xoá ${game.name}`}
                              className="grid h-8 w-8 place-items-center rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700"
                            >
                              <i className="fa-solid fa-trash-can text-[12px]" aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                          );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Import History */}
          <div className="bg-white rounded-2xl border border-stone-200 shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-stone-200 bg-stone-50/70">
              <h2 className="text-base font-bold text-stone-900">Lịch sử nhập hàng về kho</h2>
            </div>
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y divide-stone-200 text-sm">
                <thead className="bg-stone-50 text-stone-600 font-semibold">
                  <tr>
                    <th className="px-4 py-3 text-left">Thời gian</th>
                    <th className="px-4 py-3 text-left">Boardgame</th>
                    <th className="px-4 py-3 text-center">Số lượng</th>
                    <th className="px-4 py-3 text-right">Giá nhập / bộ</th>
                    <th className="px-4 py-3 text-left">Ghi chú</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {imports.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-4 py-6 text-center text-stone-500">
                        Chưa có lịch sử nhập hàng.
                      </td>
                    </tr>
                  ) : (
                    imports.map((item) => (
                      <tr key={item.id} className="hover:bg-stone-50/70">
                        <td className="px-4 py-3 text-stone-500 whitespace-nowrap">
                          {formatDate(item.created_at)}
                        </td>
                        <td className="px-4 py-3 font-medium text-stone-900">
                          {item.game_name || `Game #${item.game_id}`}
                        </td>
                        <td className="px-4 py-3 text-center font-semibold text-emerald-700">
                          +{item.quantity}
                        </td>
                        <td className="px-4 py-3 text-right text-stone-700">
                          {formatCurrency(item.unit_cost)}
                        </td>
                        <td className="px-4 py-3 text-stone-600">{item.note || '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 2: ĐƠN HÀNG (AI MUA) */}
      {activeTab === 'orders' && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[20rem_minmax(0,1fr)] xl:grid-cols-[22rem_minmax(0,1fr)]">
          {/* New Order Form */}
          <div className="min-w-0">
            <div
              ref={orderFormRef}
              className={`bg-white rounded-2xl border shadow-sm p-5 scroll-mt-24 ${
                editingOrder ? 'border-amber-400 ring-2 ring-amber-300' : 'border-stone-200'
              }`}
            >
              <h2 className="text-lg font-bold text-stone-900 mb-4">
                {editingOrder ? 'Sửa đơn hàng' : 'Ghi nhận khách mua'}
              </h2>
              {editingOrder && (
                <div className="mb-4 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-stone-800">
                  <div>
                    Đang sửa đơn <b>{editingOrder.code.startsWith('#') ? 'cũ' : editingOrder.code}</b> của{' '}
                    <b>{editingOrder.label}</b>.
                  </div>
                  <div className="mt-0.5 text-stone-600">
                    Khi lưu, kho được hoàn lại theo đơn cũ rồi trừ theo đơn mới. Ngày tạo và mã đơn giữ nguyên.
                  </div>
                  <button
                    type="button"
                    onClick={resetOrderForm}
                    className="mt-1.5 font-semibold text-rose-600 hover:underline"
                  >
                    ✕ Huỷ sửa, quay lại tạo đơn mới
                  </button>
                </div>
              )}
              <form onSubmit={handleCreateOrder} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      Tên khách hàng *
                    </label>
                    <SuggestInput
                      value={buyerName}
                      onValueChange={setBuyerName}
                      suggestions={nameSuggestions}
                      onPick={pickCustomer}
                      suggestionsTitle="Khách đã từng mua"
                      placeholder="Gõ tên để tìm khách cũ..."
                      required
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      Số điện thoại *
                    </label>
                    <SuggestInput
                      value={buyerPhone}
                      onValueChange={setBuyerPhone}
                      suggestions={matchedCustomer ? [] : phoneSuggestions}
                      onPick={pickCustomer}
                      suggestionsTitle="Khách có SĐT giống"
                      type="tel"
                      inputMode="tel"
                      placeholder="VD: 0901234567"
                      required
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                </div>

                {buyerName.trim() && buyerPhoneValid && (
                  <div
                    className={`rounded-xl border px-3 py-2 text-xs ${
                      matchedCustomer
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                        : 'border-sky-300 bg-sky-50 text-sky-900'
                    }`}
                  >
                    {matchedCustomer ? (
                      <>
                        <div>
                          <b>
                            {matchedCustomer.is_member ? '★ Hội viên' : 'Khách cũ'}:{' '}
                            {matchedCustomer.display_name}
                          </b>
                          {matchedCustomer.order_count > 0
                            ? ` — ${matchedCustomer.order_count} đơn, ${matchedCustomer.games_bought} game, ${formatCurrency(matchedCustomer.total_spent)}`
                            : ' — chưa có đơn nào'}
                        </div>
                        {matchedCustomer.first_order_at && (
                          <div>
                            Mua từ {formatDay(matchedCustomer.first_order_at)} đến{' '}
                            {formatDay(matchedCustomer.last_order_at ?? undefined)}
                          </div>
                        )}
                        {matchedCustomer.name !== buyerName.trim().replace(/\s+/g, ' ') && (
                          <div className="mt-0.5">
                            Tên sẽ được cập nhật thành <b>{customerDisplayName(buyerName, buyerPhoneDigits)}</b>
                          </div>
                        )}
                      </>
                    ) : (
                      <div>
                        <b>Khách mới</b> — sẽ lưu với mã{' '}
                        <b>{customerDisplayName(buyerName, buyerPhoneDigits)}</b>
                      </div>
                    )}
                  </div>
                )}

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Link Facebook
                  </label>
                  <input
                    type="url"
                    value={buyerFacebook}
                    onChange={(e) => setBuyerFacebook(e.target.value)}
                    placeholder="https://facebook.com/..."
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Địa chỉ</label>
                  <input
                    type="text"
                    value={buyerAddress}
                    onChange={(e) => setBuyerAddress(e.target.value)}
                    placeholder="Số nhà, đường, quận/huyện, tỉnh/thành"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <div className="flex items-baseline justify-between mb-1">
                    <label className="block text-xs font-semibold text-stone-700">
                      Game trong đơn *
                    </label>
                    <span className="text-xs text-stone-500">
                      {orderDraft.filled.length} game · {orderDraft.units} bộ
                    </span>
                  </div>
                  <div className="space-y-3">
                    {orderLines.map((line, idx) => {
                      const game = gameById.get(line.gameId);
                      const takenElsewhere = new Set(
                        orderLines.filter((l) => l.key !== line.key && l.gameId).map((l) => l.gameId),
                      );
                      const lineTotal = (Number(line.salePrice) || 0) * (Number(line.quantity) || 0);
                      return (
                        <div
                          key={line.key}
                          className="rounded-xl border border-stone-300 bg-stone-50 p-3 space-y-2"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-semibold text-stone-600">Game {idx + 1}</span>
                            {(orderLines.length > 1 || line.gameId) && (
                              <button
                                type="button"
                                onClick={() => removeOrderLine(line.key)}
                                className="text-xs font-semibold text-rose-600 hover:underline"
                              >
                                ✕ Bỏ game này
                              </button>
                            )}
                          </div>
                          <GameCombobox
                            value={line.gameId}
                            onChange={(id) => handleSelectLineGame(line.key, id)}
                            placeholder="Gõ tên game để tìm..."
                            emptyText="Không có game còn hàng khớp tên này."
                            options={orderableGames
                              .filter((g) => !takenElsewhere.has(String(g.id)))
                              .map((g) => ({
                                id: g.id,
                                label: g.name,
                                hint: `${g.condition === 'new' ? 'Mới' : 'Cũ'} · Còn ${availableStock(String(g.id))} · ${formatCurrency(g.price)}`,
                              }))}
                          />
                          <div className="grid grid-cols-[5rem_1fr] gap-2">
                            <div>
                              <label className="block text-[11px] font-semibold text-stone-600 mb-0.5">
                                SL
                              </label>
                              <input
                                type="number"
                                min={1}
                                max={game ? availableStock(line.gameId) : undefined}
                                value={line.quantity}
                                onChange={(e) => updateOrderLine(line.key, { quantity: e.target.value })}
                                className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                              />
                            </div>
                            <div>
                              <label className="block text-[11px] font-semibold text-stone-600 mb-0.5">
                                Giá bán / bộ (₫)
                              </label>
                              <MoneyInput
                                value={line.salePrice}
                                onValueChange={(v) => updateOrderLine(line.key, { salePrice: v })}
                                className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                              />
                            </div>
                          </div>
                          {game && (
                            <div className="flex flex-wrap justify-between gap-x-3 text-xs text-stone-500">
                              <span>
                                Còn {availableStock(line.gameId)} trong kho
                                {editingOrder?.heldQty.get(line.gameId)
                                  ? ` (gồm ${editingOrder.heldQty.get(line.gameId)} của đơn này)`
                                  : ''}
                              </span>
                              <span>
                                Thành tiền:{' '}
                                <b className="text-stone-800">{formatCurrency(lineTotal)}</b>
                              </span>
                            </div>
                          )}
                          {game && (game.member_price != null || isMemberOrder) && (
                            <div className="text-xs text-amber-700">
                              {game.member_price != null
                                ? `★ Giá hội viên ${formatCurrency(game.member_price)} · giá thường ${formatCurrency(game.price)}`
                                : '★ Game này chưa có giá hội viên — đang tính giá thường'}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                  {linesWithoutMemberPrice > 0 && (
                    <button
                      type="button"
                      onClick={applyMemberPrices}
                      className="mt-3 w-full py-2 rounded-xl border border-amber-400 bg-amber-50 hover:bg-amber-100 text-sm font-semibold text-stone-800"
                    >
                      ★ Áp giá hội viên cho {linesWithoutMemberPrice} game
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={addOrderLine}
                    className="mt-3 w-full py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-sm font-semibold text-stone-700"
                  >
                    + Thêm game
                  </button>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Ghi chú</label>
                  <textarea
                    rows={2}
                    value={orderNote}
                    onChange={(e) => setOrderNote(e.target.value)}
                    placeholder="Ship COD, giao trực tiếp..."
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div className="flex items-baseline justify-between border-t border-stone-200 pt-3">
                  <span className="text-sm font-semibold text-stone-700">
                    Tổng đơn ({orderDraft.units} bộ)
                  </span>
                  <span className="text-lg font-bold text-stone-900">
                    {formatCurrency(orderDraft.total)}
                  </span>
                </div>

                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="w-full py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-semibold shadow-sm transition-colors"
                >
                  {isSubmitting ? 'Đang lưu...' : editingOrder ? 'Lưu thay đổi đơn' : 'Tạo đơn & Trừ tồn kho'}
                </button>
              </form>
            </div>
          </div>

          {/* Orders History Table */}
          <div className="min-w-0">
            <div className="bg-white rounded-2xl border border-stone-200 shadow-sm overflow-hidden">
              <div className="px-5 py-4 border-b border-stone-200 bg-stone-50/70 flex items-center justify-between">
                <h2 className="text-base font-bold text-stone-900">Lịch sử đơn hàng</h2>
                <span className="ml-auto mr-3">
                  <button
                    type="button"
                    onClick={() => {
                      setProfitPeriod(orderMonthFilter); // start from the period the table is filtered on
                      setProfitOpen(true);
                    }}
                    className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-800 text-xs font-semibold"
                  >
                    💹 Phân tích lợi nhuận
                  </button>
                </span>
                <span className="text-xs font-medium text-stone-500">
                  {hasOrderFilter
                    ? `Hiển thị ${filteredOrders.length} / ${orderGroups.length} đơn`
                    : `Tổng: ${orderGroups.length} đơn`}
                </span>
              </div>
              <div className="px-5 py-4 border-b border-stone-200 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">Thời gian</label>
                    <select
                      value={orderMonthFilter}
                      onChange={(e) => setOrderMonthFilter(e.target.value as OrderPeriod)}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    >
                      {(Object.keys(ORDER_PERIOD_LABELS) as OrderPeriod[]).map((p) => (
                        <option key={p} value={p}>
                          {ORDER_PERIOD_LABELS[p]}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">Tình trạng</label>
                    <select
                      value={orderConditionFilter}
                      onChange={(e) => setOrderConditionFilter(e.target.value as 'all' | GameCondition)}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    >
                      <option value="all">Tất cả</option>
                      <option value="new">Mới</option>
                      <option value="used">Cũ</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">Sắp xếp</label>
                    <select
                      value={orderSort}
                      onChange={(e) => setOrderSort(e.target.value as typeof orderSort)}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    >
                      <option value="newest">Mới nhất trước</option>
                      <option value="oldest">Cũ nhất trước</option>
                      <option value="revenue">Tiền thu cao nhất</option>
                      <option value="profit">Lợi nhuận cao nhất</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">Tìm kiếm</label>
                    <input
                      type="text"
                      value={orderSearch}
                      onChange={(e) => setOrderSearch(e.target.value)}
                      placeholder="Khách, SĐT, địa chỉ, tên game..."
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
                  <span className="text-stone-600">
                    Đơn: <b className="text-stone-900">{orderSummary.count}</b>
                  </span>
                  <span className="text-stone-600">
                    Số bộ: <b className="text-stone-900">{orderSummary.units}</b>
                  </span>
                  <span className="text-stone-600">
                    Doanh thu: <b className="text-stone-900">{formatCurrency(orderSummary.revenue)}</b>
                  </span>
                  <span className="text-stone-600">
                    Lợi nhuận:{' '}
                    <b className={orderSummary.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'}>
                      {formatCurrency(orderSummary.profit)}
                    </b>
                  </span>
                  {hasOrderFilter && (
                    <button
                      type="button"
                      onClick={() => {
                        setOrderMonthFilter('all');
                        setOrderConditionFilter('all');
                        setOrderSearch('');
                      }}
                      className="ml-auto px-3 py-1 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-xs font-semibold"
                    >
                      Xoá bộ lọc
                    </button>
                  )}
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="min-w-full divide-y divide-stone-200 text-sm">
                  <thead className="bg-stone-50 text-stone-600 font-semibold">
                    <tr>
                      <th className="px-4 py-3 text-left w-[55%] min-w-[17rem]">Khách hàng</th>
                      <th className="px-4 py-3 text-left min-w-[10rem]">Boardgame</th>
                      <th className="px-4 py-3 text-center w-px whitespace-nowrap">SL</th>
                      <th className="px-4 py-3 text-right w-px whitespace-nowrap">Tiền thu</th>
                      <th className="px-4 py-3 text-right w-px whitespace-nowrap">Lợi nhuận</th>
                      <th className="px-4 py-3 text-left w-px whitespace-nowrap">Ngày tạo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {filteredOrders.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-stone-500">
                          {orders.length === 0
                            ? 'Chưa có đơn hàng nào được ghi nhận.'
                            : 'Không có đơn hàng nào khớp bộ lọc.'}
                        </td>
                      </tr>
                    ) : (
                      filteredOrders.map((group) => (
                        <tr
                          key={group.code}
                          className={`align-top ${
                            editingOrder?.code === group.code ? 'bg-amber-50' : 'hover:bg-stone-50/70'
                          }`}
                        >
                          <td className="px-4 py-3">
                            <div className="font-semibold text-stone-900">
                              {group.phone
                                ? customerDisplayName(group.buyer_name, group.phone)
                                : group.buyer_name}
                            </div>
                            <div className="text-xs text-stone-500">
                              {group.phone || group.buyer_contact || '—'}
                              {group.facebook_url && (
                                <>
                                  {' · '}
                                  <a
                                    href={group.facebook_url}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="underline hover:text-stone-800"
                                  >
                                    Facebook
                                  </a>
                                </>
                              )}
                            </div>
                            {group.address && (
                              <div className="text-xs text-stone-500">{group.address}</div>
                            )}
                            {group.note && (
                              <div className="text-xs text-stone-400 italic mt-0.5">{group.note}</div>
                            )}
                          </td>
                          <td className="px-4 py-3">
                            <ul className="space-y-1">
                              {group.lines.map((line) => (
                                <li key={line.id}>
                                  <span className="font-medium text-stone-800">{line.game_name}</span>
                                  <span className="text-xs text-stone-500">
                                    {' '}
                                    ×{line.quantity}
                                    {line.game_condition &&
                                      ` · ${line.game_condition === 'new' ? 'Mới' : 'Cũ'}`}
                                    {' · '}
                                    {formatCurrency(line.sale_price)}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </td>
                          <td className="px-4 py-3 text-center font-medium">{group.units}</td>
                          <td className="px-4 py-3 text-right font-semibold text-stone-900 whitespace-nowrap">
                            {formatCurrency(group.revenue)}
                          </td>
                          <td
                            className={`px-4 py-3 text-right font-semibold whitespace-nowrap ${
                              group.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                            }`}
                          >
                            {formatCurrency(group.profit)}
                          </td>
                          <td className="px-4 py-3 text-xs text-stone-500 whitespace-nowrap">
                            <div>{formatDate(group.created_at)}</div>
                            {!group.code.startsWith('#') && (
                              <div className="text-[11px] tracking-normal text-stone-400">{group.code}</div>
                            )}
                            <div className="mt-1.5 flex gap-3">
                              <button
                                type="button"
                                disabled={isSubmitting}
                                onClick={() => startEditOrder(group)}
                                className="text-xs font-semibold text-amber-700 hover:underline disabled:opacity-50"
                                title="Mở đơn trong form bên trái để sửa"
                              >
                                ✎ Sửa
                              </button>
                              <button
                                type="button"
                                disabled={isSubmitting}
                                onClick={() => handleCancelOrder(group)}
                                className="text-xs font-semibold text-rose-600 hover:underline disabled:opacity-50"
                                title="Huỷ đơn nhập sai — tồn kho được cộng lại"
                              >
                                ✕ Huỷ đơn
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>
      )}

      {profitOpen && (
        <ProfitInsights
          orders={orders}
          customers={customers}
          games={games}
          imports={imports}
          priceChanges={priceChanges}
          monthlyCost={
            settings.monthly_operating_cost !== undefined && settings.monthly_operating_cost !== ''
              ? Number(settings.monthly_operating_cost)
              : DEFAULT_MONTHLY_COST
          }
          revenueTarget={Number(settings.monthly_revenue_target || 0)}
          onSaveSetting={async (key, value) => {
            try {
              const res = await apiRequest<ShopSettings>('/api/settings', {
                method: 'PUT',
                body: JSON.stringify({ [key]: String(Math.round(value)) }),
              });
              setSettings((s) => ({ ...s, ...res }));
              showToast('success', 'Đã lưu.');
            } catch (err) {
              showToast('error', (err as Error).message || 'Không lưu được');
              throw err;
            }
          }}
          period={profitPeriod}
          onPeriodChange={setProfitPeriod}
          onClose={closeProfit}
        />
      )}

      {/* TAB 3: KHÁCH HÀNG & HỘI VIÊN */}
      {activeTab === 'customers' && (
        <CustomersTab
          customers={customers}
          orders={orders}
          games={games}
          onChanged={() => loadAllData(ruleFilter)}
          showToast={showToast}
        />
      )}

      {/* TAB 4: DUYỆT LUẬT CHƠI (/rules) */}
      {activeTab === 'rules' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { id: 'pending', label: 'Chờ duyệt' },
                { id: 'approved', label: 'Đã duyệt' },
                { id: 'all', label: 'Tất cả' },
              ] as { id: RuleStatusFilter; label: string }[]
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => handleChangeRuleFilter(f.id)}
                className={`px-3.5 py-1.5 rounded-xl text-sm font-medium border transition-colors ${
                  ruleFilter === f.id
                    ? 'bg-amber-600 text-white border-amber-600'
                    : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-50'
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="bg-white rounded-2xl border border-stone-200 shadow-sm divide-y divide-stone-100">
            {rules.length === 0 ? (
              <div className="px-6 py-10 text-center text-stone-500 text-sm">
                Không có bản dịch luật chơi nào trong mục này.
              </div>
            ) : (
              rules.map((rule) => {
                const draftName = ruleNameDrafts[rule.id] ?? rule.game_name ?? '';
                const pdfName = rule.original_filename || rule.filename || `rule-${rule.id}.pdf`;
                return (
                  <div
                    key={rule.id}
                    className="p-4 sm:p-5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4"
                  >
                    <div className="space-y-2 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`inline-flex px-2.5 py-0.5 rounded-full text-xs font-semibold ${
                            rule.status === 'approved'
                              ? 'bg-emerald-100 text-emerald-800'
                              : rule.status === 'rejected'
                                ? 'bg-rose-100 text-rose-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {rule.status === 'approved'
                            ? 'Đã duyệt'
                            : rule.status === 'rejected'
                              ? 'Từ chối'
                              : 'Chờ duyệt'}
                        </span>
                        <span className="text-xs text-stone-500">
                          File gốc: <strong className="text-stone-700">{pdfName}</strong>
                        </span>
                        {rule.created_at && (
                          <span className="text-xs text-stone-400">
                            • {formatDate(rule.created_at)}
                          </span>
                        )}
                      </div>

                      <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                        <label className="text-xs font-medium text-stone-600 whitespace-nowrap">
                          Tên game:
                        </label>
                        <input
                          type="text"
                          value={draftName}
                          onChange={(e) =>
                            setRuleNameDrafts((prev) => ({ ...prev, [rule.id]: e.target.value }))
                          }
                          placeholder="Chuẩn hóa tên boardgame..."
                          className="w-full sm:max-w-md px-3 py-1.5 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                        />
                        {draftName !== rule.game_name && (
                          <button
                            type="button"
                            onClick={() => handleUpdateRuleName(rule)}
                            disabled={isSubmitting}
                            className="px-3 py-1.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-700 text-xs font-medium whitespace-nowrap"
                          >
                            Lưu tên
                          </button>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openRulePdf(rule.slug)}
                        className="px-3.5 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-xs font-semibold transition-colors"
                      >
                        Xem PDF
                      </button>

                      {rule.status !== 'approved' && (
                        <button
                          type="button"
                          onClick={() => handleApproveRule(rule)}
                          disabled={isSubmitting}
                          className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold transition-colors disabled:opacity-50"
                        >
                          Duyệt (Approved)
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => handleDeleteRule(rule)}
                        disabled={isSubmitting}
                        className="px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold transition-colors disabled:opacity-50"
                      >
                        Xóa
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* TAB 5: KỆ TRƯNG BÀY */}
      {activeTab === 'showcase' && (() => {
        const gameById = new Map(games.map((g) => [g.id, g]));
        const picked = showcaseIds.map((id) => gameById.get(id)).filter((g): g is Game => Boolean(g));
        const query = showcaseSearch.trim().toLowerCase();
        const visibleGames = games.filter(
          (g) => !query || g.name.toLowerCase().includes(query) || (g.category ?? '').toLowerCase().includes(query)
        );
        const isFull = showcaseIds.length >= SHOWCASE_MAX;
        const isDirty = showcaseIds.join(',') !== savedShowcaseIds.join(',');
        return (
          <div className="space-y-6">
            <div className="bg-white rounded-2xl border border-stone-200 shadow-sm p-6">
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <h2 className="text-lg font-bold text-stone-900">Kệ trưng bày trang chủ</h2>
                  <p className="text-sm text-stone-500 mt-1">
                    Chọn tối đa {SHOWCASE_MAX} boardgame để đặt lên “Góc trưng bày hôm nay”. Thứ tự chọn là thứ tự
                    trên kệ (vị trí 2 là hộp lớn nhất). Ảnh bìa sẽ tự chuyển sang phong cách pixel. Nếu không chọn game
                    nào, kệ hiện 4 game mẫu (Wingspan, Everdell, Catan, Root).
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => setShowcaseIds([])}
                    disabled={showcaseIds.length === 0 || isSubmitting}
                    className="px-4 py-2 rounded-xl border border-stone-300 text-sm font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                  >
                    Bỏ chọn hết
                  </button>
                  <button
                    type="button"
                    onClick={handleSaveShowcase}
                    disabled={!isDirty || isSubmitting}
                    className="px-4 py-2 rounded-xl bg-amber-600 text-sm font-semibold text-white hover:bg-amber-700 disabled:opacity-40"
                  >
                    {isSubmitting ? 'Đang lưu…' : 'Lưu kệ trưng bày'}
                  </button>
                </div>
              </div>

              {/* Current shelf order */}
              <div className="mt-5 grid grid-cols-2 sm:grid-cols-4 gap-3">
                {Array.from({ length: SHOWCASE_MAX }, (_, i) => {
                  const g = picked[i];
                  return (
                    <div
                      key={i}
                      className={`rounded-xl border p-2 flex items-center gap-2 min-h-[64px] ${
                        g ? 'border-amber-300 bg-amber-50' : 'border-dashed border-stone-300 bg-stone-50'
                      }`}
                    >
                      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-stone-900 text-xs font-bold text-white">
                        {i + 1}
                      </span>
                      {g ? (
                        <>
                          {g.image_url ? (
                            <img src={g.image_url} alt="" className="h-11 w-11 shrink-0 rounded-md object-cover" />
                          ) : (
                            <span className="h-11 w-11 shrink-0 rounded-md bg-stone-200" />
                          )}
                          <span className="min-w-0 flex-1 truncate text-sm font-medium text-stone-800">{g.name}</span>
                        </>
                      ) : (
                        <span className="text-xs text-stone-400">Trống</span>
                      )}
                    </div>
                  );
                })}
              </div>
              {isDirty && <p className="mt-3 text-xs font-medium text-amber-700">Có thay đổi chưa lưu.</p>}
            </div>

            <div className="bg-white rounded-2xl border border-stone-200 shadow-sm">
              <div className="flex flex-col gap-3 border-b border-stone-200 p-4 sm:flex-row sm:items-center sm:justify-between">
                <p className="text-sm font-semibold text-stone-700">
                  Boardgame trong kho ({games.length}) · Đã chọn {showcaseIds.length}/{SHOWCASE_MAX}
                </p>
                <input
                  type="text"
                  value={showcaseSearch}
                  onChange={(e) => setShowcaseSearch(e.target.value)}
                  placeholder="Tìm theo tên game, thể loại..."
                  className="w-full sm:w-72 px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>
              {games.length === 0 ? (
                <p className="p-8 text-center text-sm text-stone-500">
                  Kho chưa có boardgame nào. Thêm game ở tab “1. Kho &amp; Hàng hóa” trước nhé.
                </p>
              ) : visibleGames.length === 0 ? (
                <p className="p-8 text-center text-sm text-stone-500">Không tìm thấy game phù hợp.</p>
              ) : (
                <ul className="max-h-[70vh] overflow-y-auto divide-y divide-stone-100">
                  {visibleGames.map((g) => {
                    const order = showcaseIds.indexOf(g.id);
                    const checked = order >= 0;
                    const disabled = !checked && isFull;
                    return (
                      <li key={g.id}>
                        <label
                          className={`flex items-center gap-3 px-4 py-3 ${
                            disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer hover:bg-amber-50/50'
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggleShowcaseGame(g.id)}
                            className="h-4 w-4 accent-amber-600"
                          />
                          {g.image_url ? (
                            <img src={g.image_url} alt="" className="h-12 w-12 shrink-0 rounded-lg object-cover border border-stone-200" />
                          ) : (
                            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-lg bg-stone-100 text-[10px] text-stone-400">
                              No img
                            </span>
                          )}
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-semibold text-stone-900">{g.name}</span>
                            <span className="block text-xs text-stone-500">
                              {g.condition === 'new' ? 'Mới' : 'Used'}
                              {g.category ? ` · ${g.category}` : ''} · {g.stock > 0 ? `Còn ${g.stock}` : g.incoming ? `Đang về${g.incoming_eta ? ` (${g.incoming_eta})` : ''}` : 'Hết hàng'}
                              {!g.image_url ? ' · Chưa có ảnh bìa' : ''}
                            </span>
                          </span>
                          {checked && (
                            <span className="shrink-0 rounded-full bg-amber-600 px-2.5 py-0.5 text-xs font-bold text-white">
                              Vị trí {order + 1}
                            </span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        );
      })()}

      {/* TAB 4: CÀI ĐẶT TIỆM */}
      {activeTab === 'settings' && (
        <div className="max-w-2xl bg-white rounded-2xl border border-stone-200 shadow-sm p-6">
          <h2 className="text-lg font-bold text-stone-900 mb-4">Cài đặt thông tin tiệm</h2>
          <form onSubmit={handleSaveSettings} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-stone-700 mb-1">Tên tiệm</label>
              <input
                type="text"
                value={settings.shop_name}
                onChange={(e) => setSettings((s) => ({ ...s, shop_name: e.target.value }))}
                placeholder="Boardgame Nam Bún"
                className="w-full px-3.5 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-stone-700 mb-1">
                Tagline / Mô tả ngắn
              </label>
              <input
                type="text"
                value={settings.shop_tagline}
                onChange={(e) => setSettings((s) => ({ ...s, shop_tagline: e.target.value }))}
                placeholder="Boardgame chính hãng & 2nd hand giá tốt"
                className="w-full px-3.5 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-stone-700 mb-1">
                Facebook Page URL
              </label>
              <input
                type="url"
                value={settings.facebook_page_url}
                onChange={(e) => setSettings((s) => ({ ...s, facebook_page_url: e.target.value }))}
                placeholder="https://www.facebook.com/..."
                className="w-full px-3.5 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-stone-700 mb-1">
                Messenger Username (m.me/username)
              </label>
              <input
                type="text"
                value={settings.messenger_username}
                onChange={(e) => setSettings((s) => ({ ...s, messenger_username: e.target.value }))}
                placeholder="NamBunBoardgame"
                className="w-full px-3.5 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div className="pt-4 mt-4 border-t border-stone-200 space-y-4">
              <div>
                <h3 className="text-base font-bold text-stone-900">
                  Cấu hình AI dịch luật chơi (PDF)
                </h3>
                <p className="text-xs text-stone-500 mt-0.5">
                  Khách hàng chỉ cần tải lên file PDF; hệ thống sẽ tự động dùng AI và API key bạn cấu hình ở đây.
                </p>
              </div>

              <div>
                <label className="block text-sm font-medium text-stone-700 mb-1">
                  Công cụ dịch mặc định
                </label>
                <select
                  value={settings.translation_provider}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, translation_provider: e.target.value }))
                  }
                  className="w-full px-3.5 py-2 rounded-xl border border-stone-300 text-sm bg-white focus:outline-none focus:ring-2 focus:ring-amber-500"
                >
                  <option value="gemini">Google Gemini (Khuyên dùng - gemini-4-hydrogen)</option>
                  <option value="claude">Anthropic Claude (claude-sonnet-5-5)</option>
                  <option value="openai">OpenAI (gpt-6.2-sol)</option>
                </select>
                <p className="text-xs text-stone-500 mt-1">
                  Mọi công cụ dịch đều áp dụng Từ điển thuật ngữ Boardgame (100 thuật ngữ đã duyệt). Khách
                  không được chọn công cụ — mọi bản dịch đều dùng cấu hình này.
                </p>
              </div>

              {(

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 rounded-xl bg-amber-50/60 border border-amber-200 p-4">
                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="block text-sm font-medium text-stone-700">
                        API Key (
                        {settings.translation_provider === 'gemini'
                          ? 'Gemini'
                          : settings.translation_provider === 'claude'
                            ? 'Anthropic Claude'
                            : 'OpenAI'}
                        )
                      </label>
                      {settings.translation_api_key_configured === 'true' && (
                        <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                          Đã lưu key
                        </span>
                      )}
                    </div>
                    <input
                      type="password"
                      value={settings.translation_api_key}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, translation_api_key: e.target.value }))
                      }
                      placeholder={
                        settings.translation_api_key_configured === 'true'
                          ? 'Để trống nếu giữ key hiện tại...'
                          : 'Nhập API key của tiệm...'
                      }
                      autoComplete="off"
                      className="w-full px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>

                  <div>
                    <label className="block text-sm font-medium text-stone-700 mb-1">
                      Model (tùy chọn)
                    </label>
                    <input
                      type="text"
                      value={settings.translation_model}
                      onChange={(e) =>
                        setSettings((s) => ({ ...s, translation_model: e.target.value }))
                      }
                      placeholder={
                        settings.translation_provider === 'gemini'
                          ? 'gemini-4-hydrogen'
                          : settings.translation_provider === 'claude'
                            ? 'claude-sonnet-5-5'
                            : 'gpt-6.2-sol'
                      }
                      className="w-full px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="pt-4 border-t border-stone-200 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-bold text-stone-800">
                  Tích hợp BoardGameGeek (Tự điền thông tin game)
                </h3>
                {settings.bgg_api_token_configured === 'true' && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-700">
                    Đã lưu BGG Token
                  </span>
                )}
              </div>
              <p className="text-xs text-stone-500">
                BoardGameGeek yêu cầu Bearer Token miễn phí để gọi XML API2. Đăng ký tại{' '}
                <a
                  href="https://boardgamegeek.com/applications"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-amber-700 font-semibold underline"
                >
                  boardgamegeek.com/applications
                </a>
                .
              </p>
              <input
                type="password"
                value={settings.bgg_api_token}
                onChange={(e) =>
                  setSettings((s) => ({ ...s, bgg_api_token: e.target.value }))
                }
                placeholder={
                  settings.bgg_api_token_configured === 'true'
                    ? 'Để trống nếu giữ BGG token hiện tại...'
                    : 'Dán BoardGameGeek Bearer Token vào đây...'
                }
                autoComplete="off"
                className="w-full px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
              />
            </div>

            <div className="pt-2">
              <button
                type="submit"
                disabled={isSubmitting}
                className="px-5 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-semibold shadow-sm transition-colors"
              >
                {isSubmitting ? 'Đang lưu...' : 'Lưu cài đặt'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* MODAL: ADD / EDIT GAME */}
      {isGameModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto">
          <div className="bg-white rounded-2xl shadow-xl border border-stone-200 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-stone-900">
                {editingGame ? `Chỉnh sửa: ${editingGame.name}` : 'Thêm boardgame mới'}
              </h2>
              <button
                type="button"
                onClick={() => setIsGameModalOpen(false)}
                className="text-stone-400 hover:text-stone-700 text-xl leading-none px-2"
              >
                ×
              </button>
            </div>

            <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-amber-900">
                  🎲 Tự động lấy thông tin từ BoardGameGeek
                </span>
                {settings.bgg_api_token_configured !== 'true' && (
                  <span className="text-[11px] text-amber-700">
                    (Cần nhập BGG Token ở Tab Cài đặt)
                  </span>
                )}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={bggQuery}
                  onChange={(e) => setBggQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSearchBgg();
                    }
                  }}
                  placeholder="Nhập tên game (VD: Catan) hoặc dán link/ID BGG..."
                  className="flex-1 px-3 py-2 rounded-xl border border-amber-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
                <button
                  type="button"
                  onClick={handleSearchBgg}
                  disabled={isBggLoading}
                  className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-xs font-bold whitespace-nowrap transition-colors"
                >
                  {isBggLoading ? 'Đang lấy...' : 'Lấy từ BGG'}
                </button>
              </div>
              {bggResults.length > 0 && (
                <div className="max-h-44 overflow-y-auto rounded-xl border border-amber-200 bg-white divide-y divide-stone-100">
                  {bggResults.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => handleSelectBggGame(item.id)}
                      className="w-full px-3 py-2 text-left text-xs hover:bg-amber-50 flex items-center justify-between gap-2"
                    >
                      <span className="font-semibold text-stone-800">{item.name}</span>
                      <span className="text-stone-400 shrink-0">
                        {item.year_published ? `(${item.year_published})` : `#${item.id}`}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <form onSubmit={handleSaveGame} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Tên boardgame *
                  </label>
                  <input
                    type="text"
                    value={gameForm.name}
                    onChange={(e) => setGameForm((f) => ({ ...f, name: e.target.value }))}
                    required
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Slug (tự tạo nếu để trống)
                  </label>
                  <input
                    type="text"
                    value={gameForm.slug}
                    onChange={(e) => setGameForm((f) => ({ ...f, slug: e.target.value }))}
                    placeholder="catan-base-game"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Tình trạng *
                  </label>
                  <select
                    value={gameForm.condition}
                    onChange={(e) =>
                      setGameForm((f) => ({
                        ...f,
                        condition: e.target.value as GameCondition,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  >
                    <option value="new">Mới (New)</option>
                    <option value="used">Cũ (Used / 2nd)</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Ngôn ngữ</label>
                  <select
                    value={gameForm.language}
                    onChange={(e) => setGameForm((f) => ({ ...f, language: e.target.value as GameLanguage }))}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  >
                    {(Object.keys(GAME_LANGUAGE_LABELS) as GameLanguage[]).map((lang) => (
                      <option key={lang} value={lang}>
                        {GAME_LANGUAGE_LABELS[lang]}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">Thể loại</label>
                  <input
                    type="text"
                    value={gameForm.category}
                    onChange={(e) => setGameForm((f) => ({ ...f, category: e.target.value }))}
                    placeholder="Strategy, Party, Family..."
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Giá nhập (₫)
                  </label>
                  <MoneyInput
                    value={gameForm.import_price}
                    onValueChange={(v) => setGameForm((f) => ({ ...f, import_price: v }))}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Giá bán (₫) *
                  </label>
                  <MoneyInput
                    value={gameForm.price}
                    onValueChange={(v) => setGameForm((f) => ({ ...f, price: v }))}
                    required
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Giá hội viên (₫)
                  </label>
                  <MoneyInput
                    value={gameForm.member_price}
                    onValueChange={(v) => setGameForm((f) => ({ ...f, member_price: v }))}
                    placeholder="Để trống = không bán cho hội viên"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Tồn kho (Stock)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={gameForm.stock}
                    onChange={(e) => setGameForm((f) => ({ ...f, stock: e.target.value }))}
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                {!editingGame && (
                  <div>
                    <label className="block text-xs font-semibold text-stone-700 mb-1">Ngày nhập</label>
                    <input
                      type="date"
                      value={gameForm.import_date}
                      max={todayLocal()}
                      onChange={(e) => setGameForm((f) => ({ ...f, import_date: e.target.value }))}
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                    <p className="mt-0.5 text-[11px] text-stone-500">Ghi vào lịch sử nhập kho khi tồn kho &gt; 0.</p>
                  </div>
                )}

                <div className="sm:col-span-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3">
                  <label className="flex items-center gap-2 text-sm font-semibold text-emerald-800">
                    <input
                      type="checkbox"
                      checked={gameForm.incoming}
                      onChange={(e) => setGameForm((f) => ({ ...f, incoming: e.target.checked }))}
                    />
                    Hàng đang về (khách được đặt trước)
                  </label>
                  {gameForm.incoming && (
                    <input
                      type="text"
                      value={gameForm.incoming_eta}
                      onChange={(e) => setGameForm((f) => ({ ...f, incoming_eta: e.target.value }))}
                      placeholder="Dự kiến về, ví dụ: tháng 12, cuối tháng 1/2027…"
                      className="mt-2 w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  )}
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Số người chơi
                  </label>
                  <input
                    type="text"
                    value={gameForm.players}
                    onChange={(e) => setGameForm((f) => ({ ...f, players: e.target.value }))}
                    placeholder="2-4 người"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Thời gian chơi
                  </label>
                  <input
                    type="text"
                    value={gameForm.playtime}
                    onChange={(e) => setGameForm((f) => ({ ...f, playtime: e.target.value }))}
                    placeholder="45-90 phút"
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-stone-700 mb-1">
                    Link ảnh (image_url)
                  </label>
                  <input
                    type="url"
                    value={gameForm.image_url}
                    onChange={(e) => setGameForm((f) => ({ ...f, image_url: e.target.value }))}
                    placeholder="https://..."
                    className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                  />
                </div>
              </div>

              {/* BoardGameGeek section */}
              <div className="pt-2 border-t border-stone-200">
                <p className="text-xs font-bold text-stone-700 uppercase tracking-wide mb-2">
                  Thông tin BoardGameGeek (BGG)
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-1">
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      BGG Rating
                    </label>
                    <input
                      type="number"
                      step="any"
                      min={0}
                      max={10}
                      value={gameForm.bgg_rating}
                      onChange={(e) => setGameForm((f) => ({ ...f, bgg_rating: e.target.value }))}
                      placeholder="7.8"
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                  <div className="sm:col-span-1">
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      BGG Weight (độ nặng)
                    </label>
                    <input
                      type="number"
                      step="any"
                      min={1}
                      max={5}
                      value={gameForm.bgg_weight}
                      onChange={(e) => setGameForm((f) => ({ ...f, bgg_weight: e.target.value }))}
                      placeholder="2.4"
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                  <div className="sm:col-span-1">
                    <label className="block text-xs font-semibold text-stone-700 mb-1">
                      BGG URL
                    </label>
                    <input
                      type="url"
                      value={gameForm.bgg_url}
                      onChange={(e) => setGameForm((f) => ({ ...f, bgg_url: e.target.value }))}
                      placeholder="https://boardgamegeek.com/..."
                      className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                    />
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">Mô tả</label>
                <textarea
                  rows={3}
                  value={gameForm.description}
                  onChange={(e) => setGameForm((f) => ({ ...f, description: e.target.value }))}
                  placeholder="Mô tả ngắn về gameplay, tình trạng hộp/linh kiện..."
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsGameModalOpen(false)}
                  className="px-4 py-2 rounded-xl border border-stone-300 text-stone-700 text-sm font-medium hover:bg-stone-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
                >
                  {isSubmitting ? 'Đang lưu...' : editingGame ? 'Cập nhật' : 'Thêm boardgame'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* MODAL: IMPORT STOCK */}
      {importTargetGame && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
          <div className="bg-white rounded-2xl shadow-xl border border-stone-200 w-full max-w-md p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-bold text-stone-900">
                Nhập hàng về: {importTargetGame.name}
              </h2>
              <button
                type="button"
                onClick={() => setImportTargetGame(null)}
                className="text-stone-400 hover:text-stone-700 text-xl leading-none px-2"
              >
                ×
              </button>
            </div>

            <form onSubmit={handleImportSubmit} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">
                  Số lượng nhập thêm *
                </label>
                <input
                  type="number"
                  min={1}
                  value={importQuantity}
                  onChange={(e) => setImportQuantity(e.target.value)}
                  required
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">
                  Giá nhập mới / bộ (₫) *
                </label>
                <MoneyInput
                  value={importUnitCost}
                  onValueChange={setImportUnitCost}
                  required
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">Ngày nhập</label>
                <input
                  type="date"
                  value={importDate}
                  max={todayLocal()}
                  onChange={(e) => setImportDate(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
                <p className="mt-0.5 text-[11px] text-stone-500">
                  Đợt nhập mới tính lại &quot;số ngày chưa bán&quot; từ ngày này.
                </p>
              </div>

              <div>
                <label className="block text-xs font-semibold text-stone-700 mb-1">Ghi chú</label>
                <input
                  type="text"
                  value={importNote}
                  onChange={(e) => setImportNote(e.target.value)}
                  placeholder="Lô hàng tháng 11, nhà cung cấp..."
                  className="w-full px-3 py-2 rounded-xl border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setImportTargetGame(null)}
                  className="px-4 py-2 rounded-xl border border-stone-300 text-stone-700 text-sm font-medium hover:bg-stone-50"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-sm font-semibold disabled:opacity-50"
                >
                  {isSubmitting ? 'Đang nhập...' : 'Xác nhận nhập kho'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
