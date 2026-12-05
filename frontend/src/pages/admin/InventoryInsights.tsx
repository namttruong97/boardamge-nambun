import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { confirmDialog } from '../../components/ConfirmDialog';
import {
  Donut,
  HBars,
  Legend,
  GroupedColumns,
  PRICE_BANDS,
  priceBandOf,
  shortMoney,
  type BarRow,
  type DonutSlice,
  type ColumnPoint,
} from './InsightCharts';
import {
  apiRequest,
  formatCurrency,
  formatDay,
  ORDER_PERIOD_LABELS,
  orderPeriodRange,
  type OrderItem,
  type OrderPeriod,
} from './shared';
import {
  avoidCandidates,
  discountAdvice,
  FIRST_DISCOUNT_DAY,
  restockCandidates,
  type AdviceGame,
  type PriceChange,
  type Scored,
  type Tag,
} from './stockAdvice';

// Sales figures per game, for deciding what to restock. Everything is computed in the browser
// from data the admin page already loads (games, order lines, stock imports).

/** The fields of a game these stats need. */
export interface StatsGame {
  id: number;
  name: string;
  stock: number;
  price: number;
  import_price: number;
  incoming?: boolean;
  incoming_eta?: string;
  created_at?: string;
  category?: string | null;
  image_url?: string | null;
  member_price?: number | null;
}

export interface StockImport {
  game_id: number;
  quantity?: number;
  unit_cost?: number;
  created_at?: string;
}

export interface StockAdjustment {
  id: number;
  game_id: number;
  game_name?: string;
  previous_stock: number;
  counted_stock: number;
  difference: number;
  unit_cost: number;
  reason: string;
  note: string;
  created_at: string;
}

export const ADJUSTMENT_REASON_LABELS: Record<string, string> = {
  lost: 'Mất',
  damaged: 'Hư hỏng',
  gift: 'Tặng / khuyến mãi',
  demo: 'Hàng chơi thử',
  miscount: 'Đếm sai trước đó',
  other: 'Khác',
};

/**
 * Month of an "Đang về" ETA typed as free text ("tháng 12", "T1", "12/2026", "cuối tháng 1/27").
 * A month without a year is taken as the nearest one: up to 3 months back counts as this year
 * (so it can be overdue), further back means next year. null when no month is recognisable.
 */
export function etaMonth(eta: string | undefined, now = new Date()): { year: number; month: number } | null {
  if (!eta) return null;
  const m = eta.toLowerCase().match(/(?:tháng|thang|t)\s*(\d{1,2})(?:\s*[/.-]\s*(\d{2,4}))?/) ?? eta.match(/^\s*(\d{1,2})\s*[/.-]\s*(\d{2,4})/);
  if (!m) return null;
  const month = Number(m[1]);
  if (month < 1 || month > 12) return null;
  if (m[2]) {
    const y = Number(m[2]);
    return { year: y < 100 ? 2000 + y : y, month };
  }
  const cur = now.getMonth() + 1;
  const back = (cur - month + 12) % 12;
  return { year: back <= 3 ? now.getFullYear() - (month > cur ? 1 : 0) : now.getFullYear() + (month < cur ? 1 : 0), month };
}

export interface GameStats {
  /** Units sold in the selected period. */
  sold: number;
  revenue: number;
  profit: number;
  /** Units sold ever (to tell "never sold" from "not sold lately"). */
  soldAllTime: number;
  /** Units sold in the last 30 days (regardless of the selected period). */
  sold30: number;
  /** Recent demand: every unit sold counts 1, halving every 30 days of age. */
  recentDemand: number;
  /** Profit / revenue over all time (null when never sold). */
  marginAllTime: number | null;
  lastSoldAt: string | null;
  /** Latest stock arrival (newest import, or when the game was added if it has no import yet). */
  lastStockedAt: string | null;
  /** Days since the later of: last sale, last restock. Only for games in stock. */
  idleDays: number | null;
  /** Share of the available units that sold in the period: sold / (sold + stock). */
  sellThrough: number | null;
}

const DAY = 86_400_000;

export function computeGameStats(
  games: StatsGame[],
  orders: OrderItem[],
  imports: StockImport[],
  period: OrderPeriod,
  now = new Date(),
): Map<number, GameStats> {
  const [from, to] = orderPeriodRange(period, now);
  // Each new batch restarts the clock: the newest import wins; games without any import fall
  // back to the day they were added.
  const lastStocked = new Map<number, number>();
  for (const imp of imports) {
    const t = imp.created_at ? Date.parse(imp.created_at) : NaN;
    if (Number.isNaN(t)) continue;
    const prev = lastStocked.get(imp.game_id);
    if (prev === undefined || t > prev) lastStocked.set(imp.game_id, t);
  }
  for (const g of games) {
    const t = g.created_at ? Date.parse(g.created_at) : NaN;
    if (!lastStocked.has(g.id) && !Number.isNaN(t)) lastStocked.set(g.id, t);
  }

  const stats = new Map<number, GameStats>();
  for (const g of games) {
    const stocked = lastStocked.get(g.id);
    stats.set(g.id, {
      sold: 0,
      revenue: 0,
      profit: 0,
      soldAllTime: 0,
      sold30: 0,
      recentDemand: 0,
      marginAllTime: null,
      lastSoldAt: null,
      lastStockedAt: stocked === undefined ? null : new Date(stocked).toISOString(),
      idleDays: null,
      sellThrough: null,
    });
  }
  const revenueAll = new Map<number, number>();
  const profitAll = new Map<number, number>();
  for (const line of orders) {
    const s = stats.get(line.game_id);
    if (!s) continue;
    const qty = Number(line.quantity);
    s.soldAllTime += qty;
    revenueAll.set(line.game_id, (revenueAll.get(line.game_id) ?? 0) + Number(line.sale_price) * qty);
    profitAll.set(line.game_id, (profitAll.get(line.game_id) ?? 0) + Number(line.profit));
    const ageDays = (now.getTime() - Date.parse(line.created_at)) / DAY;
    if (!Number.isNaN(ageDays)) {
      if (ageDays <= 30) s.sold30 += qty;
      s.recentDemand += qty * 0.5 ** (Math.max(0, ageDays) / 30);
    }
    if (!s.lastSoldAt || line.created_at > s.lastSoldAt) s.lastSoldAt = line.created_at;
    const t = Date.parse(line.created_at);
    if (Number.isNaN(t) || t < from || t >= to) continue;
    s.sold += qty;
    s.revenue += Number(line.sale_price) * qty;
    s.profit += Number(line.profit);
  }
  for (const g of games) {
    const s = stats.get(g.id)!;
    const rev = revenueAll.get(g.id) ?? 0;
    s.marginAllTime = rev > 0 ? (profitAll.get(g.id) ?? 0) / rev : null;
    if (g.stock > 0) {
      const sold = s.lastSoldAt ? Date.parse(s.lastSoldAt) : NaN;
      const stocked = lastStocked.get(g.id) ?? NaN;
      const since = Math.max(Number.isNaN(sold) ? -Infinity : sold, Number.isNaN(stocked) ? -Infinity : stocked);
      s.idleDays = Number.isFinite(since) ? Math.max(0, Math.floor((now.getTime() - since) / DAY)) : null;
    }
    const available = s.sold + Math.max(g.stock, 0);
    s.sellThrough = available > 0 ? s.sold / available : null;
  }
  return stats;
}

interface Props {
  games: StatsGame[];
  orders: OrderItem[];
  imports: StockImport[];
  adjustments: StockAdjustment[];
  stats: Map<number, GameStats>;
  period: OrderPeriod;
  onPeriodChange: (p: OrderPeriod) => void;
  /** Show this game in the inventory table (fills the search box and closes the modal). */
  onPickGame: (name: string) => void;
  onClose: () => void;
  /** Open the stock-count screen. */
  onOpenStocktake: () => void;
  priceChanges: PriceChange[];
  /** Reload games / price history after a discount was applied. */
  onChanged: () => Promise<void>;
  showToast: (type: 'success' | 'error', text: string) => void;
}

const AGE_BANDS: { label: string; max: number }[] = [
  { label: '0–30 ngày', max: 30 },
  { label: '31–60 ngày', max: 60 },
  { label: '61–90 ngày', max: 90 },
  { label: '91–180 ngày', max: 180 },
  { label: 'Trên 180 ngày', max: Infinity },
];

/** Units in (stock imports) and out (sold) for the 12 months up to this one. */
function monthlyFlow(orders: OrderItem[], imports: StockImport[], now = new Date()): ColumnPoint[] {
  const points: ColumnPoint[] = [];
  const index = new Map<string, ColumnPoint>();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const p = { label: `T${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`, title: `Tháng ${d.getMonth() + 1}/${d.getFullYear()}`, values: [0, 0] };
    points.push(p);
    index.set(`${d.getFullYear()}-${d.getMonth()}`, p);
  }
  const key = (iso?: string) => {
    const d = iso ? new Date(iso) : null;
    return d && !Number.isNaN(d.getTime()) ? `${d.getFullYear()}-${d.getMonth()}` : '';
  };
  for (const imp of imports) {
    const p = index.get(key(imp.created_at));
    if (p) p.values[0] += Number(imp.quantity ?? 0);
  }
  for (const line of orders) {
    const p = index.get(key(line.created_at));
    if (p) p.values[1] += Number(line.quantity);
  }
  for (const p of points) {
    const net = p.values[0] - p.values[1];
    p.notes = [net === 0 ? 'Kho không đổi' : net > 0 ? `Kho tăng ${net} bộ` : `Kho giảm ${-net} bộ`];
  }
  return points;
}

export default function InventoryInsights({
  games,
  orders,
  imports,
  adjustments,
  stats,
  period,
  onPeriodChange,
  onPickGame,
  onClose,
  onOpenStocktake,
  priceChanges,
  onChanged,
  showToast,
}: Props) {
  const [applying, setApplying] = useState<number | null>(null);
  // "Now" is fixed when the dialog opens, so every figure in it is computed against the same moment.
  const [now] = useState(() => new Date());

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden'; // the page behind should not scroll
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  const pick = (name: string) => {
    onPickGame(name);
    onClose();
  };
  const k = (v: number) => shortMoney(v);
  const periodLabel = ORDER_PERIOD_LABELS[period].toLowerCase();
  const capitalOf = (g: StatsGame) => Math.max(0, g.stock) * Number(g.import_price || 0);

  const rows = games.map((g) => ({ g, s: stats.get(g.id)! })).filter((r) => r.s);
  const inStock = rows.filter((r) => r.g.stock > 0);
  const outOfStock = rows.filter((r) => r.g.stock <= 0 && !r.g.incoming);
  const incoming = rows.filter((r) => r.g.incoming);

  // --- Overview ---------------------------------------------------------------------------
  const units = inStock.reduce((n, r) => n + r.g.stock, 0);
  const stockCost = inStock.reduce((n, r) => n + capitalOf(r.g), 0);
  const stockValue = inStock.reduce((n, r) => n + r.g.stock * Number(r.g.price || 0), 0);
  const potential = stockValue - stockCost;
  const avgAge = units
    ? Math.round(inStock.reduce((n, r) => n + (r.s.idleDays ?? 0) * r.g.stock, 0) / units)
    : 0;
  const idle30 = inStock.filter((r) => r.s.sold30 === 0);
  const sold90 = useMemo(() => {
    const since = now.getTime() - 90 * 86_400_000;
    return orders.filter((l) => Date.parse(l.created_at) >= since).reduce((n, l) => n + Number(l.quantity), 0);
  }, [orders, now]);
  const daysOfStock = sold90 > 0 ? Math.round(units / (sold90 / 90)) : null;

  // --- Charts -----------------------------------------------------------------------------
  const flow = useMemo(() => monthlyFlow(orders, imports, now), [orders, imports, now]);
  const flowIn = flow.reduce((n, p) => n + p.values[0], 0);
  const flowOut = flow.reduce((n, p) => n + p.values[1], 0);

  const ageBars: BarRow[] = AGE_BANDS.map((band, i) => {
    const min = i === 0 ? 0 : AGE_BANDS[i - 1].max + 1;
    const inBand = inStock.filter((r) => r.s.idleDays !== null && r.s.idleDays >= min && r.s.idleDays <= band.max);
    const capital = inBand.reduce((n, r) => n + capitalOf(r.g), 0);
    return {
      key: band.label,
      label: band.label,
      value: capital,
      valueLabel: `${k(capital)} · ${inBand.length} game`,
      detail: `${formatCurrency(capital)} vốn · ${inBand.reduce((n, r) => n + r.g.stock, 0)} bộ`,
    };
  });

  const priceSlices: DonutSlice[] = PRICE_BANDS.map((band) => {
    const inBand = inStock.filter((r) => priceBandOf(Number(r.g.price || 0)).key === band.key);
    return {
      key: band.key,
      label: band.label,
      value: inBand.length,
      color: band.color,
      detail: `${inBand.reduce((n, r) => n + r.g.stock, 0)} bộ · vốn ${k(inBand.reduce((n, r) => n + capitalOf(r.g), 0))}`,
    };
  });

  // Capital tied up per sale-price band (same bands as the ring chart), next to recent sales.
  const priceCapitalBars: BarRow[] = PRICE_BANDS.map((band) => {
    const inBand = rows.filter((r) => priceBandOf(Number(r.g.price || 0)).key === band.key);
    const stocked = inBand.filter((r) => r.g.stock > 0);
    const capital = stocked.reduce((n, r) => n + capitalOf(r.g), 0);
    const sold30 = inBand.reduce((n, r) => n + r.s.sold30, 0);
    return {
      key: band.key,
      label: band.label,
      value: capital,
      valueLabel: `${k(capital)} · bán ${sold30}/30n`,
      detail: `${stocked.length} game · ${stocked.reduce((n, r) => n + r.g.stock, 0)} bộ tồn · vốn ${formatCurrency(capital)} · bán ${sold30} bộ trong 30 ngày`,
    };
  });

  const top = (list: typeof rows, by: (r: (typeof rows)[number]) => number, n = 5) =>
    [...list].sort((a, b) => by(b) - by(a) || a.g.name.localeCompare(b.g.name)).slice(0, n);
  const bestSellerBars: BarRow[] = top(rows.filter((r) => r.s.sold > 0), (r) => r.s.sold).map(({ g, s }) => ({
    key: g.id,
    label: g.name,
    value: s.sold,
    valueLabel: `${s.sold} bộ`,
    detail: `còn ${g.stock} · bán gần nhất ${formatDay(s.lastSoldAt)}`,
    onClick: () => pick(g.name),
  }));

  // --- Alerts -----------------------------------------------------------------------------
  const runningOut = rows
    .filter((r) => r.s.sold30 > 0 && r.g.stock <= 2 && !r.g.incoming)
    .map((r) => ({ ...r, daysLeft: r.g.stock <= 0 ? 0 : Math.max(1, Math.round(r.g.stock / (r.s.sold30 / 30))) }))
    .sort((a, b) => a.daysLeft - b.daysLeft || b.s.sold30 - a.s.sold30)
    .slice(0, 6);
  const overdue = incoming
    .map((r) => ({ ...r, eta: etaMonth(r.g.incoming_eta, now) }))
    .filter((r) => r.eta && (r.eta.year < now.getFullYear() || (r.eta.year === now.getFullYear() && r.eta.month < now.getMonth() + 1)));
  const missing = {
    cost: rows.filter((r) => r.g.stock > 0 && !Number(r.g.import_price)),
    image: rows.filter((r) => !r.g.image_url),
    member: rows.filter((r) => (r.g.stock > 0 || r.g.incoming) && r.g.member_price == null),
  };

  // --- Slow stock / restock / avoid -----------------------------------------------------------
  const slowRows = top(
    inStock.filter((r) => r.s.idleDays !== null),
    (r) => (r.s.idleDays ?? 0) * 1e9 + capitalOf(r.g),
    8,
  ).map(({ g, s }) => ({ g, s, advice: discountAdvice(g as AdviceGame, s, priceChanges) }));
  const adviceItems = rows.map(({ g, s }) => ({ game: g as AdviceGame, stats: s }));
  const restock = restockCandidates(adviceItems);
  const avoid = avoidCandidates(adviceItems);

  // --- Shrinkage (stock counts) -------------------------------------------------------------
  const [from, to] = orderPeriodRange(period, now);
  const periodAdjustments = adjustments.filter((a) => {
    const t = Date.parse(a.created_at);
    return t >= from && t < to;
  });
  const lossBars: BarRow[] = Object.entries(ADJUSTMENT_REASON_LABELS)
    .map(([reason, label]) => {
      const list = periodAdjustments.filter((a) => a.reason === reason);
      const unitsLost = -list.reduce((n, a) => n + Math.min(0, a.difference), 0);
      const unitsFound = list.reduce((n, a) => n + Math.max(0, a.difference), 0);
      const value = list.reduce((n, a) => n + -Math.min(0, a.difference) * Number(a.unit_cost || 0), 0);
      return { reason, label, unitsLost, unitsFound, value };
    })
    .filter((r) => r.unitsLost > 0 || r.unitsFound > 0)
    .map((r) => ({
      key: r.reason,
      label: r.label,
      value: r.value,
      valueLabel: `−${r.unitsLost} bộ · ${k(r.value)}${r.unitsFound ? ` · +${r.unitsFound}` : ''}`,
      detail: `${r.unitsLost} bộ thiếu (giá vốn ${formatCurrency(r.value)})${r.unitsFound ? ` · ${r.unitsFound} bộ dư` : ''}`,
    }));
  const lossValue = lossBars.reduce((n, b) => n + b.value, 0);

  const applyDiscount = async (g: StatsGame, newPrice: number, newMemberPrice: number | null, pct: number) => {
    const ok = await confirmDialog({
      title: `Giảm giá "${g.name}"?`,
      message: `${formatCurrency(g.price)} → ${formatCurrency(newPrice)} (−${pct}%)${
        newMemberPrice != null ? ` · giá hội viên → ${formatCurrency(newMemberPrice)}` : ''
      }. Game sẽ không được đề xuất giảm thêm.`,
      confirmLabel: 'Áp dụng giá mới',
    });
    if (!ok) return;
    setApplying(g.id);
    try {
      await apiRequest(`/api/games/${g.id}/discount`, {
        method: 'POST',
        body: JSON.stringify({ price: newPrice, member_price: newMemberPrice }),
      });
      showToast('success', `Đã giảm giá ${g.name}: ${formatCurrency(newPrice)}`);
      await onChanged();
    } catch (err) {
      showToast('error', (err as Error).message || 'Không giảm giá được');
    } finally {
      setApplying(null);
    }
  };

  // --- Building blocks ----------------------------------------------------------------------
  const card = (label: string, value: string, hint?: string, tone = 'text-stone-900') => (
    <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
      <p className="text-xs font-semibold text-stone-500">{label}</p>
      <p className={`mt-1 text-lg font-bold ${tone}`}>{value}</p>
      {hint && <p className="text-xs text-stone-500 mt-0.5">{hint}</p>}
    </div>
  );
  const panel = (title: string, hint: string, body: ReactNode, extra?: ReactNode) => (
    <div className="bg-white rounded-2xl border border-stone-200 shadow-sm p-4 min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-stone-900">{title}</h3>
          <p className="text-xs text-stone-500">{hint}</p>
        </div>
        {extra}
      </div>
      <div className="mt-3">{body}</div>
    </div>
  );
  const TAG_TONE: Record<Tag['tone'], string> = {
    good: 'bg-emerald-100 text-emerald-800',
    warn: 'bg-amber-100 text-amber-800',
    bad: 'bg-rose-100 text-rose-700',
    info: 'bg-stone-100 text-stone-700',
  };
  const chip = (t: Tag, key?: string) => (
    <span key={key ?? t.label} className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[11px] font-semibold ${TAG_TONE[t.tone]}`}>
      <span aria-hidden="true">{t.icon}</span>
      {t.label}
    </span>
  );
  const gameName = (g: StatsGame) => (
    <button
      type="button"
      onClick={() => pick(g.name)}
      className="truncate text-left text-sm font-semibold text-stone-900 hover:underline"
      title="Xem trong bảng kho"
    >
      {g.name}
    </button>
  );
  const emptyNote = (text: string) => <p className="py-4 text-center text-xs text-stone-400">{text}</p>;

  const scoredList = (items: Scored[], color: string, empty: string) =>
    items.length === 0 ? (
      emptyNote(empty)
    ) : (
      <ul className="space-y-2">
        {items.map((r) => (
          <li key={r.game.id} className="min-w-0">
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">{gameName(r.game)}</div>
              <span className="w-16 shrink-0" title={`Điểm ${r.score}/100`}>
                <span className="block h-1.5 bg-stone-200">
                  <span className="block h-1.5" style={{ width: `${r.score}%`, background: color }} />
                </span>
              </span>
              <span className="w-7 shrink-0 text-right text-xs font-bold text-stone-700">{r.score}</span>
            </div>
            <div className="mt-0.5 flex flex-wrap gap-1">{r.tags.map((t) => chip(t))}</div>
          </li>
        ))}
      </ul>
    );

  const missingRow = (icon: string, label: string, list: typeof rows) => (
    <div className="py-1.5">
      <div className="flex items-center justify-between text-sm">
        <span>
          {icon} {label}
        </span>
        <b className={list.length ? 'text-amber-700' : 'text-emerald-700'}>{list.length ? `${list.length} game` : '✓'}</b>
      </div>
      {list.length > 0 && (
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-xs text-stone-500">
          {list.slice(0, 4).map((r) => (
            <button key={r.g.id} type="button" onClick={() => pick(r.g.name)} className="hover:underline">
              {r.g.name}
            </button>
          ))}
          {list.length > 4 && <span>+{list.length - 4}</span>}
        </div>
      )}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="nb-insights-title"
        className="nb-viz bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-[1400px] h-[94vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-5 py-4">
          <div>
            <h2 id="nb-insights-title" className="text-lg font-bold text-stone-900">
              📊 Phân tích kho &amp; hàng hoá
            </h2>
            <p className="text-xs text-stone-500">Kho có gì, vốn nằm ở đâu, hàng nào chạy, hàng nào kẹt. Bấm tên game để xem trong bảng kho.</p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={onOpenStocktake}
              className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-sm font-semibold text-stone-800"
            >
              📋 Kiểm kê
            </button>
            <label className="flex items-center gap-2">
              <span className="text-xs font-semibold text-stone-700">Thời gian</span>
              <select
                value={period}
                onChange={(e) => onPeriodChange(e.target.value as OrderPeriod)}
                className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-sm"
              >
                {(Object.keys(ORDER_PERIOD_LABELS) as OrderPeriod[]).map((p) => (
                  <option key={p} value={p}>
                    {ORDER_PERIOD_LABELS[p]}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" onClick={onClose} aria-label="Đóng" className="text-stone-400 hover:text-stone-700 text-2xl leading-none px-2">
              ×
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            {card('Đầu game còn hàng', String(inStock.length), `hết ${outOfStock.length} · đang về ${incoming.length}`)}
            {card('Tồn kho', `${units} bộ`, `vốn ${k(stockCost)} · giá bán ${k(stockValue)}`)}
            {card(
              'Lãi tiềm năng',
              k(potential),
              stockValue ? `nếu bán hết theo giá bán · biên ${Math.round((potential / stockValue) * 100)}%` : '—',
              'text-emerald-700',
            )}
            {card('Tuổi tồn trung bình', `${avgAge} ngày`, 'từ lần nhập / bán gần nhất, theo số bộ')}
            {card(
              'Đứng yên 30 ngày',
              inStock.length ? `${Math.round((idle30.length / inStock.length) * 100)}%` : '—',
              `${idle30.length}/${inStock.length} game còn hàng chưa bán bộ nào`,
              idle30.length / Math.max(1, inStock.length) > 0.5 ? 'text-amber-700' : 'text-stone-900',
            )}
            {card(
              'Bán hết kho sau',
              daysOfStock === null
                ? '—'
                : daysOfStock > 730
                  ? `~${Math.round(daysOfStock / 365)} năm`
                  : daysOfStock > 90
                    ? `~${Math.round(daysOfStock / 30)} tháng`
                    : `~${daysOfStock} ngày`,
              sold90 ? `theo tốc độ 90 ngày qua (${sold90} bộ)` : 'chưa đủ dữ liệu bán hàng',
            )}
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
            <div className="xl:col-span-2 min-w-0">
              {panel(
                'Nhập vào vs bán ra theo tháng',
                `Số bộ · 12 tháng gần nhất · nhập ${flowIn} / bán ${flowOut}`,
                <GroupedColumns
                  ariaLabel="Số bộ nhập vào và bán ra theo tháng"
                  data={flow}
                  series={[
                    { label: 'Nhập vào', color: 'var(--viz-1)' },
                    { label: 'Bán ra', color: 'var(--viz-2)' },
                  ]}
                  format={(v) => `${v} bộ`}
                  tick={(v) => (Number.isInteger(v) ? String(v) : '')}
                />,
                <Legend
                  items={[
                    { label: 'Nhập vào', color: 'var(--viz-1)' },
                    { label: 'Bán ra', color: 'var(--viz-2)' },
                  ]}
                />,
              )}
            </div>
            {panel(
              'Vốn kẹt theo thời gian tồn',
              'Vốn của game còn hàng, theo số ngày chưa bán được',
              <HBars rows={ageBars} color="var(--viz-3)" empty="Không có game nào còn hàng." />,
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-3 gap-4">
            {panel(
              'Kho theo mức giá bán',
              'Tỉ lệ đầu game còn hàng',
              <Donut slices={priceSlices} centerValue={String(inStock.length)} centerLabel="game còn hàng" />,
            )}
            {panel(
              'Vốn tồn theo giá trị game',
              'Nhóm theo giá bán mỗi bộ · vốn tính theo giá nhập · số bộ bán trong 30 ngày',
              <HBars rows={priceCapitalBars} color="var(--viz-1)" empty="" />,
            )}
            {panel(
              '🏆 Top 5 bán chạy',
              `Số bộ đã bán · ${periodLabel}`,
              <HBars rows={bestSellerBars} color="var(--viz-2)" empty="Chưa có đơn hàng trong khoảng này." />,
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {panel(
              '⏰ Sắp hết hàng',
              'Đang bán được, còn ≤ 2 bộ · ước tính ngày hết theo tốc độ 30 ngày',
              runningOut.length === 0 ? (
                emptyNote('Không có game bán chạy nào sắp hết.')
              ) : (
                <ul className="space-y-2">
                  {runningOut.map((r) => (
                    <li key={r.g.id} className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">{gameName(r.g)}</div>
                      {chip({ icon: '🔥', label: `${r.s.sold30}/30n`, tone: 'good' })}
                      {r.g.stock <= 0
                        ? chip({ icon: '⛔', label: 'Hết', tone: 'bad' })
                        : chip({ icon: '⏳', label: `~${r.daysLeft} ngày`, tone: r.daysLeft <= 7 ? 'bad' : 'warn' })}
                    </li>
                  ))}
                </ul>
              ),
            )}
            {panel(
              '🚚 Đang về quá hạn',
              'Game đặt trước đã qua tháng dự kiến về',
              overdue.length === 0 ? (
                emptyNote(incoming.length ? `${incoming.length} game đang về, chưa game nào quá hạn.` : 'Không có game nào đang về.')
              ) : (
                <ul className="space-y-2">
                  {overdue.map((r) => (
                    <li key={r.g.id} className="flex items-center gap-2">
                      <div className="min-w-0 flex-1">{gameName(r.g)}</div>
                      {chip({ icon: '📅', label: r.g.incoming_eta || '?', tone: 'bad' })}
                    </li>
                  ))}
                </ul>
              ),
            )}
            {panel(
              '🧩 Thiếu dữ liệu',
              'Thiếu những thứ này thì phân tích và trang bán hàng bị sai',
              <div className="divide-y divide-stone-100">
                {missingRow('💵', 'Chưa có giá nhập (còn hàng)', missing.cost)}
                {missingRow('🖼️', 'Chưa có ảnh bìa', missing.image)}
                {missingRow('★', 'Chưa có giá hội viên (đang bán)', missing.member)}
              </div>,
            )}
          </div>

          {panel(
            '🐢 Tồn lâu · gợi ý giảm giá',
            `Từ ${FIRST_DISCOUNT_DAY} ngày không bán: −10% · 60 ngày: −15% · 90 ngày: −20% · không dưới giá nhập +8%`,
            slowRows.length === 0 ? (
              emptyNote('Không có game nào còn hàng.')
            ) : (
              <ul className="divide-y divide-stone-100">
                {slowRows.map(({ g, s, advice }) => (
                  <li key={g.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                    <div className="min-w-[12rem] flex-1">
                      {gameName(g)}
                      <div className="mt-0.5 flex flex-wrap gap-1">
                        {chip({ icon: '🕒', label: `${s.idleDays} ngày`, tone: (s.idleDays ?? 0) >= FIRST_DISCOUNT_DAY ? 'bad' : 'info' })}
                        {chip({ icon: '📦', label: `Tồn ${g.stock}`, tone: 'info' })}
                        {chip({ icon: '💸', label: `Vốn ${k(capitalOf(g))}`, tone: 'info' })}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-sm">
                      {advice.kind === 'suggest' && (
                        <>
                          <span className="text-stone-500 line-through">{k(Number(g.price))}</span>
                          <span className="font-bold text-stone-900">→ {k(advice.newPrice)}</span>
                          {chip({ icon: '▼', label: `${advice.pct}%`, tone: 'warn' })}
                          <button
                            type="button"
                            disabled={applying !== null}
                            onClick={() => applyDiscount(g, advice.newPrice, advice.newMemberPrice, advice.pct)}
                            className="px-3 py-1 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-semibold disabled:opacity-50"
                          >
                            {applying === g.id ? '...' : 'Áp dụng'}
                          </button>
                        </>
                      )}
                      {advice.kind === 'discounted' &&
                        chip({ icon: '✔', label: `Đã giảm ${advice.times} lần · ${k(advice.from)} → ${k(advice.to)}`, tone: 'good' }, 'done')}
                      {advice.kind === 'wait' && (
                        <span className="text-xs text-stone-400" title={`Đề xuất giảm giá khi đủ ${FIRST_DISCOUNT_DAY} ngày không bán`}>
                          ⏳ còn {advice.daysLeft} ngày
                        </span>
                      )}
                      {advice.kind === 'floor' && <span className="text-xs text-stone-400">Sát giá nhập</span>}
                    </div>
                  </li>
                ))}
              </ul>
            ),
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {panel(
              '🔁 Nên nhập lại',
              'Ưu tiên bán gần đây + lãi ổn (≥10%) + sắp hết hàng',
              scoredList(restock, 'var(--viz-2)', 'Chưa có game nào bán gần đây (lãi ≥10%) cần nhập thêm.'),
            )}
            {panel(
              '⛔ Hạn chế nhập',
              `Chưa ai từng mua, nằm kho ≥ ${FIRST_DISCOUNT_DAY} ngày`,
              scoredList(avoid, 'var(--viz-3)', `Chưa có game nào nằm kho ≥ ${FIRST_DISCOUNT_DAY} ngày mà chưa ai mua.`),
            )}
            {panel(
              '📋 Hao hụt khi kiểm kê',
              `Theo lý do · ${periodLabel}${lossValue ? ` · tổng ${formatCurrency(lossValue)}` : ''}`,
              lossBars.length === 0 ? (
                <div className="py-3 text-center">
                  <p className="text-xs text-stone-400">Chưa có lần kiểm kê nào lệch số trong khoảng này.</p>
                  <button type="button" onClick={onOpenStocktake} className="mt-2 text-xs font-semibold text-amber-700 hover:underline">
                    📋 Kiểm kê ngay
                  </button>
                </div>
              ) : (
                <HBars rows={lossBars} color="var(--viz-3)" empty="" />
              ),
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
