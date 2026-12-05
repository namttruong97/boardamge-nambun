import { useState } from 'react';
import type { OrderItem } from './shared';

// Small dependency-free charts for the inventory insights modal.
// Colors come from CSS variables on .nb-viz (pixel.css): --viz-1 blue (revenue / units),
// --viz-2 green (profit), --viz-3 orange (capital tied up). Validated for the cream (day) and
// navy (night) admin surfaces; orange is below 3:1 on cream, so its bars always print their value.

/** 1.250.000 -> "1,3tr", 850.000 -> "850k" (axis ticks only; tooltips show exact amounts). */
export function shortMoney(v: number): string {
  const a = Math.abs(v);
  if (a >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1).replace('.', ',')}tỷ`;
  if (a >= 1_000_000) return `${(v / 1_000_000).toFixed(a >= 10_000_000 ? 0 : 1).replace('.', ',')}tr`;
  if (a >= 1_000) return `${Math.round(v / 1_000)}k`;
  return String(Math.round(v));
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const pow = 10 ** Math.floor(Math.log10(v));
  const n = v / pow;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * pow;
}

/** Column with a rounded top (4px), square at the baseline. */
function columnPath(x: number, y: number, w: number, h: number): string {
  if (h <= 0) return '';
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h} V${y + r} Q${x},${y} ${x + r},${y} H${x + w - r} Q${x + w},${y} ${x + w},${y + r} V${y + h} Z`;
}

export interface MonthPoint {
  label: string; // "T12/26"
  title: string; // "Tháng 12/2026"
  revenue: number;
  profit: number;
  units: number;
}

export interface ColumnPoint {
  label: string; // axis label, e.g. "T12/26"
  title: string; // tooltip title, e.g. "Tháng 12/2026"
  values: number[];
  /** Extra tooltip lines under the plotted values. */
  notes?: string[];
}

export interface ColumnSeries {
  label: string;
  color: string;
}

/** Grouped columns on a shared axis. Hover or focus a month for exact values. */
export function GroupedColumns({
  data,
  series,
  format,
  tick = format,
  ariaLabel,
}: {
  data: ColumnPoint[];
  series: ColumnSeries[];
  format: (v: number) => string;
  tick?: (v: number) => string;
  ariaLabel: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 720;
  const H = 240;
  const pad = { l: 48, r: 8, t: 12, b: 28 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const values = data.flatMap((d) => d.values);
  const max = niceMax(Math.max(1, ...values));
  const lowest = Math.min(0, ...values);
  const tickStep = Math.max(max, niceMax(-lowest)) / 4;
  const stepsBelow = Math.ceil(-lowest / tickStep);
  const min = -stepsBelow * tickStep;
  const top = Math.ceil(max / tickStep) * tickStep;
  const ticks = Array.from({ length: stepsBelow + Math.round(top / tickStep) + 1 }, (_, i) => (i - stepsBelow) * tickStep);
  const slot = plotW / data.length;
  const gap = 2;
  const barW = Math.min(18, (slot - 8 - gap * (series.length - 1)) / series.length);
  const y = (v: number) => pad.t + ((top - v) / (top - min)) * plotH;
  const baseline = y(0);
  const hovered = hover !== null ? data[hover] : null;

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img" aria-label={ariaLabel}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} stroke="var(--viz-grid)" strokeWidth={1} />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--viz-muted)">
              {tick(t)}
            </text>
          </g>
        ))}
        {data.map((d, i) => {
          const cx = pad.l + slot * i + slot / 2;
          return (
            <g key={d.label}>
              {hover === i && (
                <rect x={pad.l + slot * i + 1} y={pad.t} width={slot - 2} height={plotH} fill="var(--viz-hover)" />
              )}
              {series.map(({ label, color }, j) => {
                const x = cx + (j - (series.length - 1) / 2) * (barW + gap) - barW / 2;
                const value = d.values[j];
                const height = Math.abs(baseline - y(value));
                return value < 0 ? (
                  <rect key={label} x={x} y={baseline} width={barW} height={height} fill={color} />
                ) : (
                  <path key={label} d={columnPath(x, y(value), barW, height)} fill={color} />
                );
              })}
              <text x={cx} y={H - 9} textAnchor="middle" fontSize={11} fill="var(--viz-muted)">
                {d.label}
              </text>
              {/* hit target: the whole month column, bigger than the bars */}
              <rect
                x={pad.l + slot * i}
                y={pad.t}
                width={slot}
                height={plotH + pad.b}
                fill="transparent"
                tabIndex={0}
                onMouseEnter={() => setHover(i)}
                onMouseLeave={() => setHover(null)}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onClick={() => setHover(i)}
              >
                <title>{[d.title, ...series.map((s, j) => `${s.label} ${format(d.values[j])}`), ...(d.notes ?? [])].join(' · ')}</title>
              </rect>
            </g>
          );
        })}
        <line x1={pad.l} x2={W - pad.r} y1={baseline} y2={baseline} stroke="var(--viz-axis)" strokeWidth={1} />
      </svg>
      {hovered && hover !== null && (
        <div
          className="pointer-events-none absolute top-2 z-10 min-w-[13rem] whitespace-nowrap rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs shadow-lg"
          style={{
            left: `${((pad.l + slot * hover + slot / 2) / W) * 100}%`,
            transform: hover > data.length / 2 ? 'translateX(calc(-100% - 12px))' : 'translateX(12px)',
          }}
        >
          <div className="font-semibold text-stone-900">{hovered.title}</div>
          {series.map(({ label, color }, j) => (
            <div key={label} className="mt-1 flex items-center gap-2 text-stone-700">
              <span className="inline-block h-2.5 w-2.5" style={{ background: color }} />
              {label}
              <b className="ml-auto pl-3 text-stone-900">{format(hovered.values[j])}</b>
            </div>
          ))}
          {hovered.notes?.map((n) => (
            <div key={n} className="text-stone-500">
              {n}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-stone-600">
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5" style={{ background: it.color }} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

export interface BarRow {
  key: string | number;
  label: string;
  value: number;
  /** Printed at the end of the bar. */
  valueLabel: string;
  /** Extra line in the hover tooltip. */
  detail?: string;
  onClick?: () => void;
}

/** Horizontal bars, one hue, on a shared baseline (ranked, or in natural order such as age bands). */
export function HBars({ rows, color, empty }: { rows: BarRow[]; color: string; empty: string }) {
  const [hover, setHover] = useState<string | number | null>(null);
  if (rows.length === 0) return <p className="py-6 text-center text-xs text-stone-400">{empty}</p>;
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ul className="space-y-1">
      {rows.map((r) => {
        // Longest bar takes 78% of the row, leaving room for its value label.
        const pct = Math.max(r.value > 0 ? 1.5 : 0, (r.value / max) * 78);
        const Tag = r.onClick ? 'button' : 'div';
        return (
          <li key={r.key} className="relative">
            <Tag
              {...(r.onClick ? { type: 'button' as const, onClick: r.onClick } : {})}
              onMouseEnter={() => setHover(r.key)}
              onMouseLeave={() => setHover(null)}
              className={`grid w-full grid-cols-[minmax(0,9rem)_minmax(0,1fr)] items-center gap-2 px-1 py-1 text-left ${
                hover === r.key ? 'bg-[var(--viz-hover)]' : ''
              }`}
              title={r.detail ? `${r.label}: ${r.valueLabel} · ${r.detail}` : `${r.label}: ${r.valueLabel}`}
            >
              <span className="truncate text-xs text-stone-800">{r.label}</span>
              <span className="flex items-center gap-2">
                <span className="h-2.5 rounded-r-[4px]" style={{ width: `${pct}%`, background: color }} />
                <span className="shrink-0 text-xs font-semibold text-stone-900">{r.valueLabel}</span>
              </span>
            </Tag>
            {hover === r.key && r.detail && (
              <div className="pointer-events-none absolute right-0 top-full z-10 mt-0.5 rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-700 shadow-lg">
                {r.detail}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export interface DonutSlice {
  key: string;
  label: string;
  value: number;
  color: string;
  /** Extra text in the legend row (e.g. "12 bộ · vốn 9,6tr"). */
  detail?: string;
  /** How the value is printed in the legend (default: the raw number). */
  valueLabel?: string;
}

/** Arc of a ring between angles a0..a1 (radians, 0 = 12 o'clock, clockwise). */
function ringArc(cx: number, cy: number, r0: number, r1: number, a0: number, a1: number): string {
  const p = (r: number, a: number) => `${cx + r * Math.sin(a)},${cy - r * Math.cos(a)}`;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M${p(r1, a0)} A${r1},${r1} 0 ${large} 1 ${p(r1, a1)} L${p(r0, a1)} A${r0},${r0} 0 ${large} 0 ${p(r0, a0)} Z`;
}

/**
 * Ring chart for a small, ordered split (<= 5 parts). The total sits in the hole; every slice is
 * named with its share in the legend beside it, so identity never depends on colour alone.
 */
export function Donut({ slices, centerValue, centerLabel }: { slices: DonutSlice[]; centerValue: string; centerLabel: string }) {
  const [hover, setHover] = useState<string | null>(null);
  const total = slices.reduce((n, s) => n + s.value, 0);
  const size = 200;
  const c = size / 2;
  const gap = slices.filter((s) => s.value > 0).length > 1 ? 0.025 : 0; // 2px-ish surface gap between slices
  const sweeps = slices.map((s) => (total > 0 ? (s.value / total) * Math.PI * 2 : 0));
  const starts = sweeps.map((_, i) => sweeps.slice(0, i).reduce((n, v) => n + v, 0));
  const arcs = slices.map((s, i) => {
    const a0 = starts[i] + gap / 2;
    const a1 = starts[i] + sweeps[i] - gap / 2;
    const outer = hover === s.key ? 96 : 92;
    return { s, path: sweeps[i] > gap ? ringArc(c, c, 58, outer, a0, Math.min(a1, a0 + Math.PI * 2 - 0.0001)) : '' };
  });
  const pct = (v: number) => (total > 0 ? `${Math.round((v / total) * 100)}%` : '0%');

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
      <svg viewBox={`0 0 ${size} ${size}`} className="w-44 shrink-0" role="img" aria-label={`${centerLabel}: ${centerValue}`}>
        {total === 0 && <circle cx={c} cy={c} r={75} fill="none" stroke="var(--viz-grid)" strokeWidth={34} />}
        {arcs.map(({ s, path }) =>
          path ? (
            <path
              key={s.key}
              d={path}
              fill={s.color}
              onMouseEnter={() => setHover(s.key)}
              onMouseLeave={() => setHover(null)}
            >
              <title>{`${s.label}: ${s.valueLabel ?? s.value} (${pct(s.value)})${s.detail ? ` · ${s.detail}` : ''}`}</title>
            </path>
          ) : null,
        )}
        <text x={c} y={c - 2} textAnchor="middle" fontSize={26} fontWeight={700} fill="currentColor">
          {centerValue}
        </text>
        <text x={c} y={c + 18} textAnchor="middle" fontSize={11} fill="var(--viz-muted)">
          {centerLabel}
        </text>
      </svg>
      <ul className="w-full min-w-0 space-y-1.5">
        {slices.map((s) => (
          <li
            key={s.key}
            onMouseEnter={() => setHover(s.key)}
            onMouseLeave={() => setHover(null)}
            className={`flex items-start gap-2 px-1 py-0.5 text-xs ${hover === s.key ? 'bg-[var(--viz-hover)]' : ''}`}
          >
            <span className="mt-0.5 inline-block h-3 w-3 shrink-0" style={{ background: s.color }} />
            <span className="min-w-0 flex-1">
              <span className="flex justify-between gap-2">
                <span className="text-stone-800">{s.label}</span>
                <b className="text-stone-900">
                  {pct(s.value)} <span className="font-normal text-stone-500">({s.valueLabel ?? s.value})</span>
                </b>
              </span>
              {s.detail && <span className="block text-stone-500">{s.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Sale-price bands used by the inventory split and the profit analysis (upper bound inclusive). */
export const PRICE_BANDS: { key: string; label: string; max: number; color: string }[] = [
  { key: 'up-to-500', label: '≤ 500k', max: 500_000, color: 'var(--viz-seq-1)' },
  { key: '500-1000', label: '> 500k – 1000k', max: 1_000_000, color: 'var(--viz-seq-2)' },
  { key: '1000-1500', label: '> 1000k – 1500k', max: 1_500_000, color: 'var(--viz-seq-3)' },
  { key: 'over-1500', label: '> 1500k', max: Infinity, color: 'var(--viz-seq-4)' },
];

export const priceBandOf = (price: number) => PRICE_BANDS.find((b) => price <= b.max) ?? PRICE_BANDS[PRICE_BANDS.length - 1];

/** Revenue / profit / units for the 12 months up to this one (independent of the period filter). */
export function monthlyTotals(orders: OrderItem[], now = new Date()): MonthPoint[] {
  const months: MonthPoint[] = [];
  const index = new Map<string, MonthPoint>();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    const point = {
      label: `T${d.getMonth() + 1}/${String(d.getFullYear()).slice(2)}`,
      title: `Tháng ${d.getMonth() + 1}/${d.getFullYear()}`,
      revenue: 0,
      profit: 0,
      units: 0,
    };
    months.push(point);
    index.set(key, point);
  }
  for (const line of orders) {
    const d = new Date(line.created_at);
    const point = index.get(`${d.getFullYear()}-${d.getMonth()}`);
    if (!point) continue;
    point.revenue += Number(line.sale_price) * Number(line.quantity);
    point.profit += Number(line.profit);
    point.units += Number(line.quantity);
  }
  return months;
}
