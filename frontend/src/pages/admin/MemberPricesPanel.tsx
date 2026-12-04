import { useMemo, useState } from 'react';
import { MoneyInput, normalizeSearch } from '../../components/AdminInputs';
import { apiRequest, formatCurrency } from './shared';

/** The fields of a game this panel needs. */
export interface MemberPriceGame {
  id: number;
  name: string;
  condition: 'new' | 'used';
  price: number;
  import_price: number;
  stock: number;
  incoming?: boolean;
  member_price?: number | null;
}

type Scope = 'selling' | 'all';
type PriceFilter = 'all' | 'set' | 'unset' | 'changed';

interface Props {
  games: MemberPriceGame[];
  onChanged: () => Promise<void>;
  showToast: (type: 'success' | 'error', text: string) => void;
}

const asDraft = (value: number | null | undefined) =>
  value === null || value === undefined ? '' : String(Math.round(Number(value)));

/**
 * Member price list: the admin sets a member price per game by hand.
 * A game with no member price is not offered to members.
 */
export default function MemberPricesPanel({ games, onChanged, showToast }: Props) {
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState<Scope>('selling');
  const [priceFilter, setPriceFilter] = useState<PriceFilter>('all');
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [saving, setSaving] = useState(false);

  const draftOf = (g: MemberPriceGame) => drafts[g.id] ?? asDraft(g.member_price);
  const isDirty = (g: MemberPriceGame) =>
    drafts[g.id] !== undefined && drafts[g.id] !== asDraft(g.member_price);

  const dirtyGames = games.filter(isDirty);
  const memberListCount = games.filter((g) => {
    const d = draftOf(g);
    return d !== '' && (g.stock > 0 || g.incoming);
  }).length;

  const rows = useMemo(() => {
    const q = normalizeSearch(search);
    return games
      .filter((g) => {
        if (scope === 'selling' && !(g.stock > 0 || g.incoming)) return false;
        const d = drafts[g.id] ?? asDraft(g.member_price);
        if (priceFilter === 'set' && d === '') return false;
        if (priceFilter === 'unset' && d !== '') return false;
        if (priceFilter === 'changed' && !(drafts[g.id] !== undefined && drafts[g.id] !== asDraft(g.member_price)))
          return false;
        return !q || normalizeSearch(g.name).includes(q);
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [games, search, scope, priceFilter, drafts]);

  const setDraft = (id: number, value: string) => setDrafts((d) => ({ ...d, [id]: value }));

  const save = async () => {
    if (dirtyGames.length === 0) return;
    setSaving(true);
    try {
      await apiRequest('/api/games/member-prices', {
        method: 'PUT',
        body: JSON.stringify({
          items: dirtyGames.map((g) => ({
            game_id: g.id,
            member_price: drafts[g.id] === '' ? null : Number(drafts[g.id]),
          })),
        }),
      });
      showToast('success', `Đã lưu giá hội viên cho ${dirtyGames.length} game.`);
      setDrafts({});
      await onChanged();
    } catch (err) {
      showToast('error', (err as Error).message || 'Không lưu được giá hội viên');
    } finally {
      setSaving(false);
    }
  };

  const inputCls =
    'w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';

  return (
    <div className="space-y-4">
      <div className="bg-white rounded-2xl border border-stone-200 shadow-sm p-5 space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-stone-900">Bảng giá hội viên</h2>
            <p className="text-xs text-stone-500 mt-0.5">
              Nhập giá hội viên cho từng game. Để trống = game đó <b>không</b> hiện trong danh sách của
              hội viên. Hiện có <b>{memberListCount}</b> game đang bán có giá hội viên.
            </p>
          </div>
          <div className="flex gap-2">
            {dirtyGames.length > 0 && (
              <button
                type="button"
                onClick={() => setDrafts({})}
                disabled={saving}
                className="px-3.5 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-sm font-semibold"
              >
                Huỷ thay đổi
              </button>
            )}
            <button
              type="button"
              onClick={save}
              disabled={saving || dirtyGames.length === 0}
              className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
            >
              {saving ? 'Đang lưu...' : `Lưu thay đổi (${dirtyGames.length})`}
            </button>
          </div>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Tìm tên game..."
            className={inputCls}
          />
          <select value={scope} onChange={(e) => setScope(e.target.value as Scope)} className={inputCls}>
            <option value="selling">Game đang bán (còn hàng / đang về)</option>
            <option value="all">Tất cả game trong kho</option>
          </select>
          <select
            value={priceFilter}
            onChange={(e) => setPriceFilter(e.target.value as PriceFilter)}
            className={inputCls}
          >
            <option value="all">Tất cả</option>
            <option value="set">Đã có giá hội viên</option>
            <option value="unset">Chưa có giá hội viên</option>
            <option value="changed">Đang sửa (chưa lưu)</option>
          </select>
        </div>
      </div>

      <div className="bg-white rounded-2xl border border-stone-200 shadow-sm overflow-hidden">
        <div className="nb-table-scroll max-h-[70vh] overflow-auto">
          <table className="min-w-full divide-y divide-stone-200 text-sm">
            <thead className="bg-stone-50 text-stone-600 font-semibold">
              <tr>
                <th className="px-4 py-3 text-left">Game</th>
                <th className="px-4 py-3 text-right whitespace-nowrap">Giá nhập</th>
                <th className="px-4 py-3 text-right whitespace-nowrap">Giá bán</th>
                <th className="px-4 py-3 text-left whitespace-nowrap w-56">Giá hội viên</th>
                <th className="px-4 py-3 text-right whitespace-nowrap">Giảm</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-stone-500">
                    Không có game nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                rows.map((g) => {
                  const draft = draftOf(g);
                  const member = draft === '' ? null : Number(draft);
                  const off = member !== null && g.price > 0 ? g.price - member : null;
                  const warn =
                    member === null
                      ? ''
                      : member > g.price
                        ? 'Cao hơn giá bán'
                        : g.import_price > 0 && member < g.import_price
                          ? 'Thấp hơn giá nhập (lỗ)'
                          : '';
                  return (
                    <tr key={g.id} className={isDirty(g) ? 'bg-amber-50' : ''}>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-stone-900">{g.name}</div>
                        <div className="text-xs text-stone-500">
                          {g.condition === 'new' ? 'Mới' : 'Cũ'} ·{' '}
                          {g.stock > 0 ? `Còn ${g.stock}` : g.incoming ? 'Đang về' : 'Hết hàng'}
                          {isDirty(g) && <b className="text-amber-700"> · chưa lưu</b>}
                        </div>
                      </td>
                      <td className="px-4 py-2.5 text-right text-stone-500 whitespace-nowrap">
                        {g.import_price ? formatCurrency(g.import_price) : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right font-semibold whitespace-nowrap">
                        {formatCurrency(g.price)}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <MoneyInput
                            value={draft}
                            onValueChange={(v) => setDraft(g.id, v)}
                            placeholder="Không bán HV"
                            className="w-full px-2.5 py-1.5 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
                          />
                          {draft !== '' && (
                            <button
                              type="button"
                              onClick={() => setDraft(g.id, '')}
                              title="Bỏ khỏi danh sách hội viên"
                              className="text-stone-400 hover:text-rose-600 px-1"
                            >
                              ✕
                            </button>
                          )}
                        </div>
                        {warn && <div className="text-xs font-semibold text-rose-600 mt-0.5">{warn}</div>}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {off !== null && off > 0 ? (
                          <span className="text-emerald-700 font-semibold">
                            -{formatCurrency(off)}{' '}
                            <span className="text-xs">({Math.round((off / g.price) * 100)}%)</span>
                          </span>
                        ) : (
                          <span className="text-stone-400">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
