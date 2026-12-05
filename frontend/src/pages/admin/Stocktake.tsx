import { useEffect, useMemo, useState } from 'react';
import { normalizeSearch } from '../../components/AdminInputs';
import { confirmDialog } from '../../components/ConfirmDialog';
import { ADJUSTMENT_REASON_LABELS, type StockAdjustment } from './InventoryInsights';
import { apiRequest, formatCurrency, formatDate } from './shared';

interface StocktakeGame {
  id: number;
  name: string;
  stock: number;
  import_price: number;
  incoming?: boolean;
}

interface Draft {
  counted: string;
  reason: string;
  note: string;
}

interface Props {
  games: StocktakeGame[];
  adjustments: StockAdjustment[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  showToast: (type: 'success' | 'error', text: string) => void;
}

/**
 * Stock count: type what is really on the shelf; only games whose count differs are saved, each
 * with a reason. The system stock becomes the counted number and the difference is logged.
 */
export default function Stocktake({ games, adjustments, onClose, onSaved, showToast }: Props) {
  const [view, setView] = useState<'count' | 'history'>('count');
  const [search, setSearch] = useState('');
  const [onlyInStock, setOnlyInStock] = useState(true);
  const [drafts, setDrafts] = useState<Record<number, Draft>>({});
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

  const list = useMemo(() => {
    const q = normalizeSearch(search);
    return games
      .filter((g) => (!onlyInStock || g.stock > 0 || drafts[g.id]) && (!q || normalizeSearch(g.name).includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [games, search, onlyInStock, drafts]);

  const diffOf = (g: StocktakeGame) => {
    const d = drafts[g.id];
    if (!d || d.counted === '') return 0;
    return Number(d.counted) - g.stock;
  };
  const changed = games.filter((g) => diffOf(g) !== 0);
  const missingUnits = changed.reduce((n, g) => n + Math.max(0, -diffOf(g)), 0);
  const extraUnits = changed.reduce((n, g) => n + Math.max(0, diffOf(g)), 0);
  const missingValue = changed.reduce((n, g) => n + Math.max(0, -diffOf(g)) * Number(g.import_price || 0), 0);

  const setDraft = (id: number, patch: Partial<Draft>) =>
    setDrafts((d) => {
      const base: Draft = d[id] ?? { counted: '', reason: 'other', note: '' };
      return { ...d, [id]: { ...base, ...patch } };
    });

  const save = async () => {
    if (changed.length === 0) return;
    const ok = await confirmDialog({
      title: `Lưu kiểm kê ${changed.length} game?`,
      message: `Tồn kho trên hệ thống sẽ đổi thành số đếm thực tế: thiếu ${missingUnits} bộ (giá vốn ${formatCurrency(missingValue)})${
        extraUnits ? `, dư ${extraUnits} bộ` : ''
      }. Chênh lệch được lưu vào lịch sử kiểm kê.`,
      confirmLabel: 'Lưu kiểm kê',
    });
    if (!ok) return;
    setSaving(true);
    try {
      await apiRequest('/api/inventory/stocktake', {
        method: 'POST',
        body: JSON.stringify({
          items: changed.map((g) => ({
            game_id: g.id,
            counted: Number(drafts[g.id].counted),
            reason: drafts[g.id].reason,
            note: drafts[g.id].note,
          })),
        }),
      });
      showToast('success', `Đã lưu kiểm kê: ${changed.length} game được điều chỉnh tồn kho.`);
      setDrafts({});
      await onSaved();
      setView('history');
    } catch (err) {
      showToast('error', (err as Error).message || 'Không lưu được kiểm kê');
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    'w-full px-2.5 py-1.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-2 sm:p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="nb-stocktake-title"
        className="bg-white rounded-2xl border border-stone-200 shadow-xl w-full max-w-5xl h-[92vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-stone-200 px-5 py-4">
          <div>
            <h2 id="nb-stocktake-title" className="text-lg font-bold text-stone-900">
              📋 Kiểm kê kho
            </h2>
            <p className="text-xs text-stone-500">
              Nhập số bộ đếm được trên kệ. Để trống = khớp hệ thống. Chỉ game lệch số mới được lưu.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {(
              [
                ['count', 'Kiểm kê'],
                ['history', `Lịch sử (${adjustments.length})`],
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setView(id)}
                className={`px-3 py-1.5 rounded-xl text-sm font-semibold border ${
                  view === id ? 'bg-amber-600 text-white border-amber-600' : 'bg-white text-stone-700 border-stone-300'
                }`}
              >
                {label}
              </button>
            ))}
            <button type="button" onClick={onClose} aria-label="Đóng" className="text-stone-400 hover:text-stone-700 text-2xl leading-none px-2">
              ×
            </button>
          </div>
        </div>

        {view === 'count' ? (
          <>
            <div className="flex flex-wrap items-center gap-3 px-5 py-3 border-b border-stone-200">
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Tìm tên game..."
                className="w-64 px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-sm"
              />
              <label className="flex items-center gap-2 text-sm text-stone-700">
                <input type="checkbox" checked={onlyInStock} onChange={(e) => setOnlyInStock(e.target.checked)} />
                Chỉ game còn hàng
              </label>
            </div>
            <div className="nb-table-scroll flex-1 overflow-auto">
              <table className="min-w-full text-sm">
                <thead className="bg-stone-50 text-stone-600">
                  <tr>
                    <th className="px-4 py-2 text-left">Game</th>
                    <th className="px-3 py-2 text-center whitespace-nowrap w-px">Hệ thống</th>
                    <th className="px-3 py-2 text-center whitespace-nowrap w-28">Thực tế</th>
                    <th className="px-3 py-2 text-center whitespace-nowrap w-px">Lệch</th>
                    <th className="px-3 py-2 text-left whitespace-nowrap w-44">Lý do</th>
                    <th className="px-3 py-2 text-left">Ghi chú</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {list.map((g) => {
                    const d = drafts[g.id];
                    const diff = diffOf(g);
                    return (
                      <tr key={g.id} className={diff ? 'bg-amber-50' : ''}>
                        <td className="px-4 py-1.5 font-medium text-stone-900">{g.name}</td>
                        <td className="px-3 py-1.5 text-center">{g.stock}</td>
                        <td className="px-3 py-1.5">
                          <input
                            type="number"
                            min={0}
                            value={d?.counted ?? ''}
                            placeholder={String(g.stock)}
                            onChange={(e) => setDraft(g.id, { counted: e.target.value })}
                            className={`${inputCls} text-center`}
                          />
                        </td>
                        <td
                          className={`px-3 py-1.5 text-center font-bold whitespace-nowrap ${
                            diff < 0 ? 'text-rose-600' : diff > 0 ? 'text-emerald-700' : 'text-stone-300'
                          }`}
                        >
                          {diff > 0 ? `+${diff}` : diff || '·'}
                        </td>
                        <td className="px-3 py-1.5">
                          <select
                            value={d?.reason ?? 'other'}
                            disabled={!diff}
                            onChange={(e) => setDraft(g.id, { reason: e.target.value })}
                            className={inputCls}
                          >
                            {Object.entries(ADJUSTMENT_REASON_LABELS).map(([value, label]) => (
                              <option key={value} value={value}>
                                {label}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="px-3 py-1.5">
                          <input
                            type="text"
                            value={d?.note ?? ''}
                            disabled={!diff}
                            onChange={(e) => setDraft(g.id, { note: e.target.value })}
                            placeholder={diff ? 'VD: hộp móp, khách mượn…' : ''}
                            className={inputCls}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-stone-200 px-5 py-3">
              <span className="text-sm text-stone-700">
                {changed.length === 0 ? (
                  'Chưa có game nào lệch số.'
                ) : (
                  <>
                    <b>{changed.length}</b> game lệch · thiếu <b className="text-rose-600">{missingUnits}</b> bộ (
                    {formatCurrency(missingValue)}){extraUnits ? (
                      <>
                        {' '}
                        · dư <b className="text-emerald-700">{extraUnits}</b> bộ
                      </>
                    ) : null}
                  </>
                )}
              </span>
              <div className="flex gap-2">
                {changed.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setDrafts({})}
                    className="px-3.5 py-2 rounded-xl border border-stone-300 bg-white text-sm font-semibold text-stone-700"
                  >
                    Xoá số đã nhập
                  </button>
                )}
                <button
                  type="button"
                  onClick={save}
                  disabled={saving || changed.length === 0}
                  className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
                >
                  {saving ? 'Đang lưu...' : `Lưu kiểm kê (${changed.length})`}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className="nb-table-scroll flex-1 overflow-auto">
            {adjustments.length === 0 ? (
              <p className="p-8 text-center text-sm text-stone-500">Chưa có lần kiểm kê nào lệch số.</p>
            ) : (
              <table className="min-w-full text-sm">
                <thead className="bg-stone-50 text-stone-600">
                  <tr>
                    <th className="px-4 py-2 text-left whitespace-nowrap">Thời gian</th>
                    <th className="px-3 py-2 text-left">Game</th>
                    <th className="px-3 py-2 text-center whitespace-nowrap">Hệ thống → thực tế</th>
                    <th className="px-3 py-2 text-right whitespace-nowrap">Giá vốn lệch</th>
                    <th className="px-3 py-2 text-left whitespace-nowrap">Lý do</th>
                    <th className="px-3 py-2 text-left">Ghi chú</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {adjustments.map((a) => (
                    <tr key={a.id}>
                      <td className="px-4 py-2 text-xs text-stone-500 whitespace-nowrap">{formatDate(a.created_at)}</td>
                      <td className="px-3 py-2 font-medium text-stone-900">{a.game_name}</td>
                      <td className="px-3 py-2 text-center whitespace-nowrap">
                        {a.previous_stock} → {a.counted_stock}{' '}
                        <b className={a.difference < 0 ? 'text-rose-600' : 'text-emerald-700'}>
                          ({a.difference > 0 ? `+${a.difference}` : a.difference})
                        </b>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        {formatCurrency(Math.abs(a.difference) * Number(a.unit_cost || 0))}
                      </td>
                      <td className="px-3 py-2 whitespace-nowrap">{ADJUSTMENT_REASON_LABELS[a.reason] ?? a.reason}</td>
                      <td className="px-3 py-2 text-stone-600">{a.note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
