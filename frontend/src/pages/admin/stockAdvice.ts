// Restock / discount advice for the inventory analysis. Pure functions (no React), so the rules
// live in one place and are easy to tune.

import { shortMoney } from './InsightCharts';
import type { GameStats, StatsGame } from './InventoryInsights';

export interface PriceChange {
  id: number;
  game_id: number;
  old_price: number;
  new_price: number;
  old_member_price: number | null;
  new_member_price: number | null;
  reason: 'manual' | 'slow_stock' | string;
  created_at: string;
}

export interface AdviceGame extends StatsGame {
  member_price?: number | null;
}

/** Days without a sale -> suggested discount. Below the first step nothing is suggested yet. */
export const DISCOUNT_STEPS = [
  { minDays: 90, pct: 20 },
  { minDays: 60, pct: 15 },
  { minDays: 30, pct: 10 },
];
export const FIRST_DISCOUNT_DAY = DISCOUNT_STEPS[DISCOUNT_STEPS.length - 1].minDays;
/** The suggested price never goes below cost + this margin. */
export const MIN_MARGIN = 0.08;
/** Members keep a lower price than everyone else, down to cost + this (smaller) margin. */
export const MEMBER_MIN_MARGIN = 0.04;

const roundDown10k = (v: number) => Math.floor(v / 10_000) * 10_000;
const roundUp10k = (v: number) => Math.ceil(v / 10_000) * 10_000;

export type DiscountAdvice =
  | { kind: 'suggest'; pct: number; newPrice: number; newMemberPrice: number | null }
  /** Already discounted (any price cut): no more suggestions, show the history instead. */
  | { kind: 'discounted'; times: number; from: number; to: number }
  | { kind: 'wait'; daysLeft: number }
  /** Already at cost + minimum margin. */
  | { kind: 'floor' };

export function discountAdvice(game: AdviceGame, stats: GameStats, history: PriceChange[]): DiscountAdvice {
  // Only cuts made since the latest restock count: a fresh batch can be discounted again later.
  const since = stats.lastStockedAt ? Date.parse(stats.lastStockedAt) : -Infinity;
  const cuts = history.filter(
    (h) => h.game_id === game.id && h.new_price < h.old_price && Date.parse(h.created_at) >= since,
  );
  if (cuts.length) return { kind: 'discounted', times: cuts.length, from: cuts[0].old_price, to: Number(game.price) };

  const idle = stats.idleDays ?? 0;
  const step = DISCOUNT_STEPS.find((s) => idle >= s.minDays);
  if (!step) return { kind: 'wait', daysLeft: FIRST_DISCOUNT_DAY - idle };

  const price = Number(game.price);
  const cost = Number(game.import_price || 0);
  const floor = roundUp10k(cost * (1 + MIN_MARGIN));
  const newPrice = Math.max(roundDown10k(price * (1 - step.pct / 100)), floor);
  if (newPrice >= price) return { kind: 'floor' };

  // Members keep the same gap below the normal price, down to their own (lower) floor, so a
  // member never ends up paying the same as everyone else.
  let newMemberPrice: number | null = null;
  if (game.member_price != null) {
    const gap = Math.max(0, price - Number(game.member_price));
    const memberFloor = roundUp10k(cost * (1 + MEMBER_MIN_MARGIN));
    newMemberPrice = Math.min(newPrice, Math.max(memberFloor, roundDown10k(newPrice - gap)));
  }
  return { kind: 'suggest', pct: Math.round(((price - newPrice) / price) * 100), newPrice, newMemberPrice };
}

export type Tag = { icon: string; label: string; tone: 'good' | 'warn' | 'bad' | 'info' };

export interface Scored {
  game: AdviceGame;
  stats: GameStats;
  score: number; // 0..100
  tags: Tag[];
}

const unitProfit = (s: GameStats) => (s.soldAllTime > 0 && s.marginAllTime !== null ? s.marginAllTime : 0);

/** "Lợi nhuận ổn": at least this margin over all sales. */
export const MIN_RESTOCK_MARGIN = 0.1;

/**
 * Worth restocking: sold RECENTLY (each unit counts less as it gets older, halving every 30 days)
 * with a healthy margin. A little extra for games almost out of stock; games that still hold
 * plenty of stock for their pace are left out.
 */
export function restockCandidates(items: { game: AdviceGame; stats: GameStats }[], limit = 6): Scored[] {
  const selling = items.filter(
    (r) =>
      !r.game.incoming &&
      r.stats.recentDemand >= 0.25 && // roughly: sold within the last ~2 months
      (r.stats.marginAllTime ?? 0) >= MIN_RESTOCK_MARGIN &&
      // enough left for the next month of sales at the recent pace -> no need to buy more yet
      !(r.game.stock >= 2 && r.game.stock > Math.max(1, r.stats.sold30) * 2),
  );
  const maxDemand = Math.max(0.01, ...selling.map((r) => r.stats.recentDemand));
  const maxMargin = Math.max(0.01, ...selling.map((r) => unitProfit(r.stats)));
  return selling
    .map(({ game, stats }) => {
      const demand = stats.recentDemand / maxDemand;
      const money = unitProfit(stats) / maxMargin;
      const urgency = game.stock <= 0 ? 1 : game.stock === 1 ? 0.6 : game.stock === 2 ? 0.3 : 0;
      const score = Math.round(100 * (0.55 * demand + 0.3 * money + 0.15 * urgency));
      const tags: Tag[] = [
        stats.sold30 > 0
          ? { icon: '🔥', label: `${stats.sold30} bộ / 30 ngày`, tone: 'good' }
          : { icon: '🕒', label: `Bán ${shortDay(stats.lastSoldAt)}`, tone: 'info' },
        { icon: '💰', label: `Lãi ${Math.round((stats.marginAllTime ?? 0) * 100)}%`, tone: 'good' },
        game.stock <= 0
          ? { icon: '⛔', label: 'Hết hàng', tone: 'bad' }
          : { icon: '📦', label: `Còn ${game.stock}`, tone: game.stock <= 1 ? 'warn' : 'info' },
      ];
      return { game, stats, score, tags };
    })
    .sort((a, b) => b.score - a.score || a.game.name.localeCompare(b.game.name))
    .slice(0, limit);
}

/**
 * Think twice before buying more: in stock, NOBODY has ever bought it, and it has sat there for a
 * while since the last batch arrived. The longer it sits and the more money it ties up, the higher.
 */
export function avoidCandidates(items: { game: AdviceGame; stats: GameStats }[], limit = 6): Scored[] {
  const stuck = items.filter(
    (r) => r.game.stock > 0 && r.stats.soldAllTime === 0 && (r.stats.idleDays ?? 0) >= FIRST_DISCOUNT_DAY,
  );
  const capitalOf = (g: AdviceGame) => g.stock * Number(g.import_price || 0);
  const maxCapital = Math.max(1, ...stuck.map((r) => capitalOf(r.game)));
  return stuck
    .map(({ game, stats }) => {
      const idle = stats.idleDays ?? 0;
      const age = Math.min(1, idle / 180);
      const score = Math.round(100 * (0.6 * age + 0.4 * (capitalOf(game) / maxCapital)));
      const tags: Tag[] = [
        { icon: '🐢', label: `${idle} ngày chưa ai mua`, tone: 'bad' },
        { icon: '💸', label: `Vốn ${shortMoney(capitalOf(game))}`, tone: 'warn' },
        { icon: '📦', label: `Tồn ${game.stock}`, tone: 'info' },
      ];
      return { game, stats, score, tags };
    })
    .sort((a, b) => b.score - a.score || a.game.name.localeCompare(b.game.name))
    .slice(0, limit);
}

const shortDay = (iso: string | null) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
};
