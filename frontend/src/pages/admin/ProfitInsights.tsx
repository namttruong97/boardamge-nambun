import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { customerDisplayName, MoneyInput } from '../../components/AdminInputs';
import {
  Donut,
  GroupedColumns,
  HBars,
  Legend,
  PRICE_BANDS,
  monthlyTotals,
  priceBandOf,
  shortMoney,
  type BarRow,
  type DonutSlice,
} from './InsightCharts';
import {
  formatCurrency,
  formatDate,
  formatDay,
  ORDER_PERIOD_LABELS,
  orderPeriodRange,
  PREVIOUS_PERIOD_LABEL,
  previousPeriodRange,
  type Customer,
  type GameCondition,
  type OrderItem,
  type OrderPeriod,
} from './shared';
import type { PriceChange } from './stockAdvice';

// Profit, net profit and cash flow of the shop: where the money comes from, what is left after
// operating costs, how money moves in (sales) and out (stock purchases + running costs).

export const DEFAULT_MONTHLY_COST = 1_000_000;

interface ProfitImport {
  game_id: number;
  quantity: number;
  unit_cost: number;
  created_at?: string;
}

interface ProfitGame {
  id: number;
  name: string;
  condition?: GameCondition;
  created_at?: string;
}

interface Props {
  orders: OrderItem[];
  customers: Customer[];
  games: ProfitGame[];
  imports: ProfitImport[];
  priceChanges: PriceChange[];
  /** Estimated running costs per month (shipping, packaging, ...). */
  monthlyCost: number;
  /** Revenue goal for a month; 0 = none. */
  revenueTarget: number;
  onSaveSetting: (key: 'monthly_operating_cost' | 'monthly_revenue_target', value: number) => Promise<void>;
  period: OrderPeriod;
  onPeriodChange: (p: OrderPeriod) => void;
  onClose: () => void;
}

interface OrderSum {
  code: string;
  buyer: string;
  createdAt: string;
  revenue: number;
  profit: number;
  games: string;
}

const DAY = 86_400_000;
const MONTHLY_FINANCE_SERIES = [
  { label: 'Doanh thu', color: 'var(--viz-1)' },
  { label: 'Tiền chi', color: 'var(--viz-3)' },
  { label: 'Lãi ròng', color: 'var(--viz-2)' },
];
const margin = (profit: number, revenue: number) => (revenue > 0 ? Math.round((profit / revenue) * 100) : 0);
const lineRevenue = (l: OrderItem) => Number(l.sale_price) * Number(l.quantity);
const inRange = (iso: string | undefined, [from, to]: [number, number]) => {
  const t = iso ? Date.parse(iso) : NaN;
  return !Number.isNaN(t) && t >= from && t < to;
};

/**
 * Running costs for [from, to): the monthly amount spread over each calendar month, counted only
 * from the day the shop started using the system and never past today.
 */
function operatingCost(monthly: number, from: number, to: number, shopStart: number, now: number): number {
  const start = Math.max(from, shopStart);
  const end = Math.min(to, now);
  if (!(end > start) || monthly <= 0) return 0;
  let total = 0;
  const cursor = new Date(start);
  let monthStart = new Date(cursor.getFullYear(), cursor.getMonth(), 1).getTime();
  while (monthStart < end) {
    const d = new Date(monthStart);
    const monthEnd = new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime();
    const overlap = Math.min(end, monthEnd) - Math.max(start, monthStart);
    if (overlap > 0) total += (monthly * overlap) / (monthEnd - monthStart);
    monthStart = monthEnd;
  }
  return total;
}

/** "▲ 12%" / "▼ 8%" against the previous period (green = better). */
function Delta({ now, prev, invert = false }: { now: number; prev: number | null; invert?: boolean }) {
  if (prev === null) return null;
  if (prev === 0) return now === 0 ? null : <span className="text-[11px] font-semibold text-stone-500">mới</span>;
  const pct = Math.round(((now - prev) / Math.abs(prev)) * 100);
  if (pct === 0) return <span className="text-[11px] font-semibold text-stone-500">= 0%</span>;
  const good = invert ? pct < 0 : pct > 0;
  return (
    <span className={`text-[11px] font-bold ${good ? 'text-emerald-700' : 'text-rose-600'}`}>
      {pct > 0 ? '▲' : '▼'} {Math.abs(pct)}%
    </span>
  );
}

export default function ProfitInsights({
  orders,
  customers,
  games,
  imports,
  priceChanges,
  monthlyCost,
  revenueTarget,
  onSaveSetting,
  period,
  onPeriodChange,
  onClose,
}: Props) {
  const [now] = useState(() => new Date()); // one fixed "now" for every figure in the dialog
  const [editing, setEditing] = useState<null | 'cost' | 'target'>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  const nowMs = now.getTime();
  // The shop "starts" when its first data appears (games, imports or orders).
  const shopStart = useMemo(() => {
    const times = [
      ...games.map((g) => Date.parse(g.created_at ?? '')),
      ...imports.map((i) => Date.parse(i.created_at ?? '')),
      ...orders.map((o) => Date.parse(o.created_at)),
    ].filter((t) => !Number.isNaN(t));
    return times.length ? Math.min(...times) : nowMs;
  }, [games, imports, orders, nowMs]);

  const range = orderPeriodRange(period, now);
  const prevRange = previousPeriodRange(period, now);

  // --- Totals for a time range ---------------------------------------------------------------
  const totals = (r: [number, number]) => {
    const lines = orders.filter((l) => inRange(l.created_at, r));
    const revenue = lines.reduce((n, l) => n + lineRevenue(l), 0);
    const gross = lines.reduce((n, l) => n + Number(l.profit), 0);
    const orderCount = new Set(lines.map((l) => l.order_code || `#${l.id}`)).size;
    const cost = operatingCost(monthlyCost, r[0], r[1], shopStart, nowMs);
    const purchases = imports.filter((i) => inRange(i.created_at, r)).reduce((n, i) => n + Number(i.quantity) * Number(i.unit_cost || 0), 0);
    return {
      lines,
      revenue,
      gross,
      orderCount,
      units: lines.reduce((n, l) => n + Number(l.quantity), 0),
      cost,
      net: gross - cost,
      purchases,
      cashNet: revenue - purchases - cost,
    };
  };
  const cur = totals(range);
  const prev = prevRange ? totals(prevRange) : null;
  const prevLabel = PREVIOUS_PERIOD_LABEL[period];
  const periodLabel = ORDER_PERIOD_LABELS[period].toLowerCase();

  // --- Breakdown of the selected period ------------------------------------------------------
  const data = useMemo(() => {
    const memberIds = new Set(customers.filter((c) => c.is_member).map((c) => c.id));
    const gameConditions = new Map(games.map((g) => [g.id, g.condition]));
    const ordersByCode = new Map<string, OrderSum>();
    const byBand = new Map<string, { revenue: number; profit: number; units: number }>();
    const byCustomer = new Map<string, { label: string; revenue: number; profit: number; orders: Set<string> }>();
    const byGame = new Map<number, { name: string; revenue: number; profit: number; units: number }>();
    const byCondition = {
      new: { revenue: 0, profit: 0, units: 0 },
      used: { revenue: 0, profit: 0, units: 0 },
      unknown: { revenue: 0, profit: 0, units: 0 },
    };
    const byKind = {
      member: { revenue: 0, profit: 0, orders: new Set<string>() },
      regular: { revenue: 0, profit: 0, orders: new Set<string>() },
    };
    for (const l of cur.lines) {
      const r = lineRevenue(l);
      const p = Number(l.profit);
      const code = l.order_code || `#${l.id}`;
      const phone = l.customer_phone || '';
      const buyer = phone ? customerDisplayName(l.buyer_name, phone) : l.buyer_name;
      const o = ordersByCode.get(code) ?? { code, buyer, createdAt: l.created_at, revenue: 0, profit: 0, games: '' };
      o.revenue += r;
      o.profit += p;
      o.games = o.games ? `${o.games}, ${l.game_name}` : l.game_name;
      ordersByCode.set(code, o);

      const band = priceBandOf(Number(l.sale_price)).key;
      const b = byBand.get(band) ?? { revenue: 0, profit: 0, units: 0 };
      b.revenue += r;
      b.profit += p;
      b.units += Number(l.quantity);
      byBand.set(band, b);

      const custKey = l.customer_id ? `c${l.customer_id}` : `n${l.buyer_name}`;
      const cu = byCustomer.get(custKey) ?? { label: buyer, revenue: 0, profit: 0, orders: new Set<string>() };
      cu.revenue += r;
      cu.profit += p;
      cu.orders.add(code);
      byCustomer.set(custKey, cu);

      const g = byGame.get(l.game_id) ?? { name: l.game_name, revenue: 0, profit: 0, units: 0 };
      g.revenue += r;
      g.profit += p;
      g.units += Number(l.quantity);
      byGame.set(l.game_id, g);

      const condition = l.game_condition ?? gameConditions.get(l.game_id);
      const group = byCondition[condition ?? 'unknown'];
      group.revenue += r;
      group.profit += p;
      group.units += Number(l.quantity);

      const kind = l.customer_id && memberIds.has(l.customer_id) ? byKind.member : byKind.regular;
      kind.revenue += r;
      kind.profit += p;
      kind.orders.add(code);
    }
    return { ordersByCode, byBand, byCustomer, byGame, byKind, byCondition };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orders, customers, games, period]);

  // --- Monthly charts ---------------------------------------------------------------------------
  const months = useMemo(() => monthlyTotals(orders, now), [orders, now]);
  const financeMonths = useMemo(
    () =>
      months.map((m, i) => {
        const d = new Date(now.getFullYear(), now.getMonth() - (11 - i), 1);
        const r: [number, number] = [d.getTime(), new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime()];
        const purchases = imports
          .filter((imp) => inRange(imp.created_at, r))
          .reduce((n, imp) => n + Number(imp.quantity) * Number(imp.unit_cost || 0), 0);
        const cost = operatingCost(monthlyCost, r[0], r[1], shopStart, nowMs);
        return { ...m, purchases, cost, net: m.profit - cost, cashNet: m.revenue - purchases - cost };
      }),
    [months, imports, monthlyCost, shopStart, now, nowMs],
  );
  // --- Monthly revenue target (always this calendar month) ---------------------------------------
  const monthRange: [number, number] = [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), new Date(now.getFullYear(), now.getMonth() + 1, 1).getTime()];
  const monthRevenue = orders.filter((l) => inRange(l.created_at, monthRange)).reduce((n, l) => n + lineRevenue(l), 0);
  const daysLeft = Math.max(1, Math.ceil((monthRange[1] - nowMs) / DAY));
  const targetPct = revenueTarget > 0 ? Math.min(100, Math.round((monthRevenue / revenueTarget) * 100)) : 0;

  // --- Breakdowns ---------------------------------------------------------------------------------
  const bandBars: BarRow[] = PRICE_BANDS.map((band) => {
    const b = data.byBand.get(band.key) ?? { revenue: 0, profit: 0, units: 0 };
    return {
      key: band.key,
      label: band.label,
      value: Math.max(0, b.profit),
      valueLabel: `${shortMoney(b.profit)} · ${margin(b.profit, b.revenue)}%`,
      detail: `${b.units} bộ · doanh thu ${formatCurrency(b.revenue)} · lãi ${formatCurrency(b.profit)}`,
    };
  });
  const kindSlices: DonutSlice[] = (
    [
      ['member', '★ Hội viên', 'var(--viz-3)'],
      ['regular', 'Khách thường', 'var(--viz-1)'],
    ] as const
  ).map(([key, label, color]) => {
    const v = data.byKind[key];
    return {
      key,
      label,
      color,
      value: Math.max(0, v.profit),
      valueLabel: shortMoney(v.profit),
      detail: `biên ${margin(v.profit, v.revenue)}% · ${v.orders.size} đơn`,
    };
  });
  const conditionSlices: DonutSlice[] = (
    [
      ['new', 'Game mới', 'var(--viz-2)'],
      ['used', 'Game cũ', 'var(--viz-1)'],
      ['unknown', 'Chưa rõ', 'var(--viz-3)'],
    ] as const
  )
    .filter(([key]) => key !== 'unknown' || data.byCondition[key].units > 0)
    .map(([key, label, color]) => {
      const { revenue, profit, units } = data.byCondition[key];
      return {
        key,
        label,
        color,
        value: Math.max(0, profit),
        valueLabel: formatCurrency(profit),
        detail: `${units} bộ bán${revenue > 0 ? ` · biên lãi ${margin(profit, revenue)}%` : ''}`,
      };
    });
  const hasConditionLoss = Object.values(data.byCondition).some(({ profit }) => profit < 0);
  const customerBars: BarRow[] = [...data.byCustomer.entries()]
    .sort((a, b) => b[1].profit - a[1].profit)
    .slice(0, 5)
    .map(([key, c]) => ({
      key,
      label: c.label,
      value: Math.max(0, c.profit),
      valueLabel: shortMoney(c.profit),
      detail: `${c.orders.size} đơn · doanh thu ${formatCurrency(c.revenue)}`,
    }));
  const gameBars: BarRow[] = [...data.byGame.entries()]
    .sort((a, b) => b[1].profit - a[1].profit)
    .slice(0, 5)
    .map(([id, g]) => ({
      key: id,
      label: g.name,
      value: Math.max(0, g.profit),
      valueLabel: `${shortMoney(g.profit)} · ${margin(g.profit, g.revenue)}%`,
      detail: `${g.units} bộ · lãi TB ${formatCurrency(g.units ? g.profit / g.units : 0)}/bộ`,
    }));
  const weakest = [...data.ordersByCode.values()]
    .sort((a, b) => a.profit / Math.max(a.revenue, 1) - b.profit / Math.max(b.revenue, 1))
    .slice(0, 5);

  // --- Returning customers (all time: a period is usually too short to see people come back) ------
  const loyalty = useMemo(() => {
    const byCustomer = new Map<string, { dates: number[]; revenue: number }>();
    const seen = new Set<string>();
    for (const l of orders) {
      const key = l.customer_id ? `c${l.customer_id}` : `n${l.buyer_name}`;
      const c = byCustomer.get(key) ?? { dates: [], revenue: 0 };
      const code = l.order_code || `#${l.id}`;
      if (!seen.has(code)) {
        seen.add(code);
        c.dates.push(Date.parse(l.created_at));
      }
      c.revenue += lineRevenue(l);
      byCustomer.set(key, c);
    }
    const all = [...byCustomer.values()];
    const repeaters = all.filter((c) => c.dates.length >= 2);
    const gaps = repeaters.flatMap((c) => {
      const ds = [...c.dates].sort((a, b) => a - b);
      return ds.slice(1).map((d, i) => (d - ds[i]) / DAY);
    });
    const totalRevenue = all.reduce((n, c) => n + c.revenue, 0);
    return {
      buyers: all.length,
      repeaters: repeaters.length,
      ordersPerCustomer: all.length ? all.reduce((n, c) => n + c.dates.length, 0) / all.length : 0,
      avgGap: gaps.length ? Math.round(gaps.reduce((n, g) => n + g, 0) / gaps.length) : null,
      repeatRevenueShare: totalRevenue ? repeaters.reduce((n, c) => n + c.revenue, 0) / totalRevenue : 0,
    };
  }, [orders]);

  // --- Did discounts work? ------------------------------------------------------------------------
  const discounts = priceChanges
    .filter((p) => p.new_price < p.old_price)
    .map((p) => {
      const since = Date.parse(p.created_at);
      const after = orders.filter((l) => l.game_id === p.game_id && Date.parse(l.created_at) >= since);
      const first = after.length ? Math.min(...after.map((l) => Date.parse(l.created_at))) : null;
      return {
        change: p,
        name: games.find((g) => g.id === p.game_id)?.name ?? `#${p.game_id}`,
        units: after.reduce((n, l) => n + Number(l.quantity), 0),
        daysToSale: first === null ? null : Math.max(0, Math.round((first - since) / DAY)),
        waiting: Math.floor((nowMs - since) / DAY),
      };
    })
    .sort((a, b) => Date.parse(b.change.created_at) - Date.parse(a.change.created_at))
    .slice(0, 6);
  const discountSold = discounts.filter((d) => d.units > 0).length;

  // --- Settings editing -----------------------------------------------------------------------------
  const startEdit = (what: 'cost' | 'target') => {
    setEditing(what);
    setDraft(String(what === 'cost' ? monthlyCost : revenueTarget || ''));
  };
  const saveEdit = async () => {
    if (!editing) return;
    setSaving(true);
    try {
      await onSaveSetting(editing === 'cost' ? 'monthly_operating_cost' : 'monthly_revenue_target', Number(draft) || 0);
      setEditing(null);
    } finally {
      setSaving(false);
    }
  };
  const editor = (
    <div className="mt-1 flex items-center gap-1.5">
      <MoneyInput
        value={draft}
        onValueChange={setDraft}
        autoFocus
        className="w-32 px-2 py-1 rounded-xl border border-stone-300 bg-white text-sm"
      />
      <button type="button" disabled={saving} onClick={saveEdit} className="px-2.5 py-1 rounded-xl bg-amber-600 text-white text-xs font-semibold">
        Lưu
      </button>
      <button type="button" onClick={() => setEditing(null)} className="text-xs text-stone-500 hover:underline">
        Huỷ
      </button>
    </div>
  );

  // --- CSV export ------------------------------------------------------------------------------------
  const exportCsv = () => {
    const cell = (v: unknown) => {
      const t = String(v ?? '');
      return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
    };
    const rows: unknown[][] = [
      [`Báo cáo lợi nhuận · ${ORDER_PERIOD_LABELS[period]}`, `xuất ngày ${formatDay(now.toISOString())}`],
      [],
      ['Chỉ số', 'Giá trị'],
      ['Số đơn', cur.orderCount],
      ['Số bộ bán', cur.units],
      ['Doanh thu', Math.round(cur.revenue)],
      ['Lãi gộp', Math.round(cur.gross)],
      ['Chi phí vận hành (ước tính)', Math.round(cur.cost)],
      ['Lãi ròng', Math.round(cur.net)],
      ['Tiền nhập hàng', Math.round(cur.purchases)],
      ['Dòng tiền ròng', Math.round(cur.cashNet)],
      [],
      ['Tháng', 'Doanh thu', 'Lãi gộp', 'Chi phí', 'Lãi ròng', 'Nhập hàng', 'Dòng tiền ròng', 'Số bộ bán'],
      ...financeMonths.map((m) => [
        m.title, Math.round(m.revenue), Math.round(m.profit), Math.round(m.cost),
        Math.round(m.net), Math.round(m.purchases), Math.round(m.cashNet), m.units,
      ]),
      [],
      ['Top game theo lãi', 'Số bộ', 'Doanh thu', 'Lãi'],
      ...[...data.byGame.values()].sort((a, b) => b.profit - a.profit).slice(0, 20).map((g) => [g.name, g.units, Math.round(g.revenue), Math.round(g.profit)]),
    ];
    const blob = new Blob([`﻿${rows.map((r) => r.map(cell).join(',')).join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bao-cao-loi-nhuan-${period}-${now.toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- Building blocks -----------------------------------------------------------------------------
  const card = (label: string, value: ReactNode, hint?: ReactNode, tone = 'text-stone-900', delta?: ReactNode) => (
    <div className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
      <p className="text-xs font-semibold text-stone-500">{label}</p>
      <p className={`mt-1 flex items-baseline gap-2 text-lg font-bold ${tone}`}>
        {value}
        {delta}
      </p>
      {hint && <div className="text-xs text-stone-500 mt-0.5">{hint}</div>}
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
  const stat = (label: string, value: string) => (
    <div className="flex items-baseline justify-between py-1 text-sm">
      <span className="text-stone-600">{label}</span>
      <b className="text-stone-900">{value}</b>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="nb-profit-title"
        className="nb-viz bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-[1400px] h-[94vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-5 py-4">
          <div>
            <h2 id="nb-profit-title" className="text-lg font-bold text-stone-900">
              💹 Lợi nhuận &amp; dòng tiền
            </h2>
            <p className="text-xs text-stone-500">
              Lãi gộp = giá bán − giá nhập. Lãi ròng = lãi gộp − chi phí vận hành ước tính.
              {prevLabel && ` ▲▼ so với ${prevLabel}.`}
            </p>
          </div>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={exportCsv}
              className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-sm font-semibold text-stone-800"
            >
              ⬇ Xuất CSV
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
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
            {card('Doanh thu', shortMoney(cur.revenue), `${cur.orderCount} đơn · ${cur.units} bộ`, undefined, <Delta now={cur.revenue} prev={prev?.revenue ?? null} />)}
            {card(
              'Chi phí vận hành',
              shortMoney(cur.cost),
              editing === 'cost' ? (
                editor
              ) : (
                <button type="button" onClick={() => startEdit('cost')} className="hover:underline" title="Sửa chi phí ước tính mỗi tháng">
                  ước tính {shortMoney(monthlyCost)}/tháng ✎
                </button>
              ),
              'text-rose-600',
            )}
            {card(
              'Lãi ròng',
              shortMoney(cur.net),
              `biên ròng ${margin(cur.net, cur.revenue)}%`,
              cur.net >= 0 ? 'text-emerald-700' : 'text-rose-600',
              <Delta now={cur.net} prev={prev?.net ?? null} />,
            )}
            {card(
              'Tiền nhập hàng',
              shortMoney(cur.purchases),
              'theo lịch sử nhập kho',
              'text-stone-900',
              <Delta now={cur.purchases} prev={prev?.purchases ?? null} invert />,
            )}
            {card(
              'Dòng tiền ròng',
              `${cur.cashNet >= 0 ? '+' : ''}${shortMoney(cur.cashNet)}`,
              'thu bán hàng − nhập hàng − chi phí',
              cur.cashNet >= 0 ? 'text-emerald-700' : 'text-rose-600',
            )}
          </div>

          <div className="bg-white rounded-2xl border border-stone-200 shadow-sm p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-stone-900">
                🎯 Mục tiêu doanh thu tháng {now.getMonth() + 1}/{now.getFullYear()}
              </h3>
              {editing === 'target' ? (
                editor
              ) : (
                <button type="button" onClick={() => startEdit('target')} className="text-xs font-semibold text-amber-700 hover:underline">
                  {revenueTarget > 0 ? `${formatCurrency(revenueTarget)} ✎` : 'Đặt mục tiêu ✎'}
                </button>
              )}
            </div>
            {revenueTarget > 0 ? (
              <>
                <div className="mt-2 h-3 bg-stone-200">
                  <div className="h-3" style={{ width: `${targetPct}%`, background: targetPct >= 100 ? 'var(--viz-2)' : 'var(--viz-1)' }} />
                </div>
                <p className="mt-1 text-xs text-stone-600">
                  <b className="text-stone-900">{formatCurrency(monthRevenue)}</b> / {formatCurrency(revenueTarget)} ({targetPct}%)
                  {monthRevenue < revenueTarget
                    ? ` · còn ${daysLeft} ngày, cần khoảng ${formatCurrency((revenueTarget - monthRevenue) / daysLeft)}/ngày`
                    : ' · 🎉 đã đạt mục tiêu!'}
                </p>
              </>
            ) : (
              <p className="mt-1 text-xs text-stone-500">Chưa đặt mục tiêu. Đặt một con số để theo dõi tiến độ mỗi tháng.</p>
            )}
          </div>

          {panel(
            'Doanh thu, tiền chi và lãi ròng theo tháng',
            '12 tháng gần nhất · tiền chi gồm tiền nhập hàng và chi phí vận hành',
            <GroupedColumns
              ariaLabel="Doanh thu, tiền chi và lãi ròng theo tháng"
              data={financeMonths.map((m) => ({
                label: m.label,
                title: m.title,
                values: [m.revenue, m.purchases + m.cost, m.net],
                notes: [
                  `${m.units} bộ đã bán`,
                  `Nhập hàng ${formatCurrency(m.purchases)} · chi phí ${formatCurrency(m.cost)}`,
                  `Dòng tiền ròng ${m.cashNet >= 0 ? '+' : ''}${formatCurrency(m.cashNet)}`,
                ],
              }))}
              series={MONTHLY_FINANCE_SERIES}
              format={formatCurrency}
              tick={shortMoney}
            />,
            <Legend items={MONTHLY_FINANCE_SERIES} />,
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {panel(
              'Lãi game mới và game cũ',
              `Lãi gộp · ${periodLabel}${hasConditionLoss ? ' · tỉ trọng tính theo các nhóm có lãi' : ''}`,
              <Donut slices={conditionSlices} centerValue={shortMoney(cur.gross)} centerLabel="tổng lãi gộp" />,
            )}
            {panel(
              '% lãi: hội viên vs khách thường',
              `Phần lãi gộp mỗi nhóm mang lại · ${periodLabel}`,
              <Donut slices={kindSlices} centerValue={shortMoney(cur.gross)} centerLabel="lãi gộp" />,
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            {panel(
              'Lãi theo mức giá bán',
              `Lãi gộp · biên % · ${periodLabel}`,
              <HBars rows={bandBars} color="var(--viz-2)" empty="Chưa có đơn hàng." />,
            )}
            {panel('💰 Top 5 game lãi nhiều nhất', `Lãi gộp · biên % · ${periodLabel}`, <HBars rows={gameBars} color="var(--viz-2)" empty="Chưa có đơn hàng." />)}
            {panel('👑 Top 5 khách mang lại lãi', `Lãi gộp · ${periodLabel}`, <HBars rows={customerBars} color="var(--viz-2)" empty="Chưa có đơn hàng." />)}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {panel(
              '🔁 Khách quay lại',
              'Tính trên toàn bộ lịch sử đơn hàng',
              <div className="divide-y divide-stone-100">
                {stat('Khách đã mua', `${loyalty.buyers}`)}
                {stat(
                  'Mua từ 2 lần trở lên',
                  loyalty.buyers ? `${loyalty.repeaters} (${Math.round((loyalty.repeaters / loyalty.buyers) * 100)}%)` : '—',
                )}
                {stat('Số đơn trung bình / khách', loyalty.ordersPerCustomer ? loyalty.ordersPerCustomer.toFixed(1) : '—')}
                {stat('Khoảng cách giữa 2 lần mua', loyalty.avgGap === null ? 'chưa có khách quay lại' : `~${loyalty.avgGap} ngày`)}
                {stat('Doanh thu từ khách quay lại', `${Math.round(loyalty.repeatRevenueShare * 100)}%`)}
              </div>,
            )}
            {panel(
              '🏷️ Hiệu quả giảm giá',
              discounts.length ? `${discountSold}/${discounts.length} lần giảm giá đã bán được hàng sau đó` : 'Các lần giảm giá gần nhất',
              discounts.length === 0 ? (
                <p className="py-4 text-center text-xs text-stone-400">Chưa giảm giá game nào.</p>
              ) : (
                <ul className="space-y-1.5">
                  {discounts.map((d) => (
                    <li key={d.change.id} className="flex flex-wrap items-center gap-x-2 text-sm">
                      <span className="min-w-0 flex-1 truncate font-medium text-stone-900">{d.name}</span>
                      <span className="text-xs text-stone-500">
                        {formatDay(d.change.created_at)} · {shortMoney(d.change.old_price)} → {shortMoney(d.change.new_price)}
                      </span>
                      {d.units > 0 ? (
                        <span className="rounded-full bg-emerald-100 px-1.5 py-0.5 text-[11px] font-semibold text-emerald-800">
                          ✔ bán {d.units} bộ · sau {d.daysToSale} ngày
                        </span>
                      ) : (
                        <span className="rounded-full bg-stone-100 px-1.5 py-0.5 text-[11px] font-semibold text-stone-600">
                          ⏳ chưa bán · {d.waiting} ngày
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              ),
            )}
          </div>

          {panel(
            '⚠️ Đơn lãi mỏng nhất',
            `5 đơn có biên lãi gộp thấp nhất · ${periodLabel} · kiểm tra lại giá bán / giá nhập`,
            weakest.length === 0 ? (
              <p className="text-xs text-stone-400 py-3">Chưa có đơn hàng.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="min-w-full text-sm">
                  <thead className="text-stone-600">
                    <tr>
                      <th className="px-3 py-2 text-left">Đơn</th>
                      <th className="px-3 py-2 text-left">Khách</th>
                      <th className="px-3 py-2 text-left">Game</th>
                      <th className="px-3 py-2 text-right whitespace-nowrap">Tiền thu</th>
                      <th className="px-3 py-2 text-right whitespace-nowrap">Lãi gộp</th>
                      <th className="px-3 py-2 text-right whitespace-nowrap">Biên</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {weakest.map((o) => {
                      const m = margin(o.profit, o.revenue);
                      return (
                        <tr key={o.code}>
                          <td className="px-3 py-2 text-xs text-stone-500 whitespace-nowrap">
                            <div>{formatDate(o.createdAt)}</div>
                            {!o.code.startsWith('#') && <div className="text-[11px]">{o.code}</div>}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">{o.buyer}</td>
                          <td className="px-3 py-2 text-stone-700">{o.games}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">{formatCurrency(o.revenue)}</td>
                          <td className={`px-3 py-2 text-right whitespace-nowrap font-semibold ${o.profit < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                            {formatCurrency(o.profit)}
                          </td>
                          <td className={`px-3 py-2 text-right whitespace-nowrap font-bold ${m < 0 ? 'text-rose-600' : m < 10 ? 'text-amber-700' : 'text-stone-900'}`}>
                            {m < 0 ? `▼ ${m}%` : `${m}%`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ),
          )}
        </div>
      </div>
    </div>
  );
}
