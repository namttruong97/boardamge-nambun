import React, { useEffect, useMemo, useState } from 'react';
import {
  MoneyInput,
  customerDisplayName,
  normalizePhone,
  normalizeSearch,
} from '../../components/AdminInputs';
import {
  apiRequest,
  formatCurrency,
  formatDate,
  formatDay,
  type Customer,
  type OrderItem,
} from './shared';
import { confirmDialog } from '../../components/ConfirmDialog';
import MemberPricesPanel, { type MemberPriceGame } from './MemberPricesPanel';

// --- Types & helpers ---------------------------------------------------------

type Period = 'all' | 'this_month' | 'last_month' | '3m' | 'this_year' | 'custom';
type MemberFilter = 'all' | 'member' | 'regular';
type ActivityFilter = 'all' | 'bought' | 'none';
type SortKey = 'name' | 'orders' | 'games' | 'spent' | 'avg' | 'last' | 'joined';

interface CustomerOrder {
  code: string;
  created_at: string;
  lines: OrderItem[];
  units: number;
  revenue: number;
  profit: number;
  note: string;
}

interface CustomerRow {
  customer: Customer;
  orders: CustomerOrder[]; // within the selected period, newest first
  orderCount: number;
  games: number;
  spent: number;
  profit: number;
  avg: number;
  firstAt: string | null;
  lastAt: string | null;
}

interface CustomerForm {
  name: string;
  phone: string;
  facebook_url: string;
  address: string;
  note: string;
  is_member: boolean;
  birthday: string;
}

const EMPTY_FORM: CustomerForm = {
  name: '',
  phone: '',
  facebook_url: '',
  address: '',
  note: '',
  is_member: false,
  birthday: '',
};

/** Shop rule (same as the server): 2-digit day of birth + last 4 phone digits. */
const memberCodeFor = (phone: string, birthday: string) =>
  birthday.length >= 10 && phone.length >= 4 ? `${birthday.slice(8, 10)}${phone.slice(-4)}` : '';

const PERIOD_LABELS: Record<Period, string> = {
  all: 'Toàn bộ thời gian',
  this_month: 'Tháng này',
  last_month: 'Tháng trước',
  '3m': '3 tháng gần đây',
  this_year: 'Năm nay',
  custom: 'Tự chọn ngày...',
};

const SORT_DEFAULT_DESC: Record<SortKey, boolean> = {
  name: false,
  orders: true,
  games: true,
  spent: true,
  avg: true,
  last: true,
  joined: true,
};

function periodRange(period: Period, from: string, to: string): [number, number] {
  const now = new Date();
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  switch (period) {
    case 'this_month':
      return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), Infinity];
    case 'last_month':
      return [
        new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime(),
        new Date(now.getFullYear(), now.getMonth(), 1).getTime() - 1,
      ];
    case '3m':
      return [new Date(now.getFullYear(), now.getMonth() - 2, 1).getTime(), Infinity];
    case 'this_year':
      return [new Date(now.getFullYear(), 0, 1).getTime(), Infinity];
    case 'custom': {
      const start = from ? startOfDay(new Date(`${from}T00:00:00`)) : -Infinity;
      const end = to ? startOfDay(new Date(`${to}T00:00:00`)) + 86_400_000 - 1 : Infinity;
      return [start, end];
    }
    default:
      return [-Infinity, Infinity];
  }
}

const shortDate = formatDay;

function csvCell(value: unknown): string {
  const text = String(value ?? '');
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// --- Component ---------------------------------------------------------------

interface Props {
  customers: Customer[];
  orders: OrderItem[];
  games: MemberPriceGame[];
  onChanged: () => Promise<void>;
  showToast: (type: 'success' | 'error', text: string) => void;
}

export default function CustomersTab({ customers, orders, games, onChanged, showToast }: Props) {
  const [view, setView] = useState<'customers' | 'prices'>('customers');
  const [search, setSearch] = useState('');
  const [memberFilter, setMemberFilter] = useState<MemberFilter>('all');
  const [period, setPeriod] = useState<Period>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [activity, setActivity] = useState<ActivityFilter>('all');
  const [minOrders, setMinOrders] = useState('');
  const [minSpent, setMinSpent] = useState('');
  const [maxSpent, setMaxSpent] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('spent');
  const [sortDesc, setSortDesc] = useState(true);

  const [detailId, setDetailId] = useState<number | null>(null);
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null);
  const [form, setForm] = useState<CustomerForm>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);

  const modalOpen = detailId !== null || formMode === 'create';
  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDetailId(null);
        setFormMode(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [modalOpen]);

  // Orders of every customer, grouped into checkouts and limited to the selected period.
  const rows = useMemo<CustomerRow[]>(() => {
    const [start, end] = periodRange(period, dateFrom, dateTo);
    const byCustomer = new Map<number, Map<string, CustomerOrder>>();
    for (const line of orders) {
      if (!line.customer_id) continue;
      const t = new Date(line.created_at).getTime();
      if (Number.isNaN(t) || t < start || t > end) continue;
      const groups = byCustomer.get(line.customer_id) ?? new Map<string, CustomerOrder>();
      byCustomer.set(line.customer_id, groups);
      const code = line.order_code || `#${line.id}`;
      const g = groups.get(code) ?? {
        code,
        created_at: line.created_at,
        lines: [],
        units: 0,
        revenue: 0,
        profit: 0,
        note: line.note,
      };
      groups.set(code, g);
      g.lines.push(line);
      g.units += Number(line.quantity);
      g.revenue += Number(line.sale_price) * Number(line.quantity);
      g.profit += Number(line.profit);
    }
    return customers.map((customer) => {
      const list = Array.from(byCustomer.get(customer.id)?.values() ?? []).sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime(),
      );
      const spent = list.reduce((s, o) => s + o.revenue, 0);
      return {
        customer,
        orders: list,
        orderCount: list.length,
        games: list.reduce((s, o) => s + o.units, 0),
        spent,
        profit: list.reduce((s, o) => s + o.profit, 0),
        avg: list.length ? spent / list.length : 0,
        firstAt: list.length ? list[list.length - 1].created_at : null,
        lastAt: list.length ? list[0].created_at : null,
      };
    });
  }, [customers, orders, period, dateFrom, dateTo]);

  const filtered = useMemo(() => {
    const q = normalizeSearch(search);
    const qDigits = search.replace(/\D/g, '');
    const minO = Number(minOrders) || 0;
    const minS = Number(minSpent) || 0;
    const maxS = maxSpent ? Number(maxSpent) : Infinity;
    const list = rows.filter((r) => {
      const c = r.customer;
      if (memberFilter === 'member' && !c.is_member) return false;
      if (memberFilter === 'regular' && c.is_member) return false;
      if (activity === 'bought' && r.orderCount === 0) return false;
      if (activity === 'none' && r.orderCount > 0) return false;
      if (r.orderCount < minO || r.spent < minS || r.spent > maxS) return false;
      if (q) {
        const hay = normalizeSearch(
          [c.display_name, c.phone, c.address, c.facebook_url, c.note, c.member_code ?? ''].join(' '),
        );
        if (!hay.includes(q) && !(qDigits.length >= 3 && c.phone.includes(qDigits))) return false;
      }
      return true;
    });
    const time = (v: string | null) => (v ? new Date(v).getTime() || 0 : 0);
    const value = (r: CustomerRow): number | string => {
      switch (sortKey) {
        case 'name':
          return normalizeSearch(r.customer.name);
        case 'orders':
          return r.orderCount;
        case 'games':
          return r.games;
        case 'avg':
          return r.avg;
        case 'last':
          return time(r.lastAt);
        case 'joined':
          return time(r.customer.member_since ?? r.customer.created_at);
        default:
          return r.spent;
      }
    };
    return list.sort((a, b) => {
      const va = value(a);
      const vb = value(b);
      const cmp = va < vb ? -1 : va > vb ? 1 : 0;
      return (sortDesc ? -cmp : cmp) || b.spent - a.spent || a.customer.id - b.customer.id;
    });
  }, [rows, search, memberFilter, activity, minOrders, minSpent, maxSpent, sortKey, sortDesc]);

  const summary = useMemo(() => {
    const members = filtered.filter((r) => r.customer.is_member);
    const spent = filtered.reduce((s, r) => s + r.spent, 0);
    const memberSpent = members.reduce((s, r) => s + r.spent, 0);
    const buyers = filtered.filter((r) => r.orderCount > 0).length;
    return {
      count: filtered.length,
      members: members.length,
      spent,
      memberSpent,
      orders: filtered.reduce((s, r) => s + r.orderCount, 0),
      avgPerBuyer: buyers ? spent / buyers : 0,
    };
  }, [filtered]);

  const hasFilter =
    search.trim() !== '' ||
    memberFilter !== 'all' ||
    period !== 'all' ||
    activity !== 'all' ||
    minOrders !== '' ||
    minSpent !== '' ||
    maxSpent !== '';

  const resetFilters = () => {
    setSearch('');
    setMemberFilter('all');
    setPeriod('all');
    setDateFrom('');
    setDateTo('');
    setActivity('all');
    setMinOrders('');
    setMinSpent('');
    setMaxSpent('');
  };

  const toggleSort = (key: SortKey) => {
    if (key === sortKey) setSortDesc((d) => !d);
    else {
      setSortKey(key);
      setSortDesc(SORT_DEFAULT_DESC[key]);
    }
  };

  const detail = detailId !== null ? rows.find((r) => r.customer.id === detailId) ?? null : null;
  // All-time stats come from the server; the table above may be limited to a period.
  const periodLabel = period === 'all' ? '' : ` (${PERIOD_LABELS[period].replace('...', '')})`;

  // --- Mutations ---

  const toggleMember = async (c: Customer) => {
    setBusy(true);
    try {
      await apiRequest(`/api/customers/${c.id}`, {
        method: 'PUT',
        body: JSON.stringify({ is_member: !c.is_member }),
      });
      showToast(
        'success',
        c.is_member ? `${c.display_name} không còn là hội viên.` : `${c.display_name} đã thành hội viên ★`,
      );
      await onChanged();
    } catch (err) {
      showToast('error', (err as Error).message || 'Không cập nhật được hội viên');
    } finally {
      setBusy(false);
    }
  };

  const openCreate = () => {
    setForm(EMPTY_FORM);
    setDetailId(null);
    setFormMode('create');
  };

  const openEdit = (c: Customer) => {
    setForm({
      name: c.name,
      phone: c.phone,
      facebook_url: c.facebook_url,
      address: c.address,
      note: c.note,
      is_member: c.is_member,
      birthday: c.birthday ?? '',
    });
    setFormMode('edit');
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const phone = normalizePhone(form.phone);
    if (!form.name.trim()) return showToast('error', 'Vui lòng nhập tên khách hàng.');
    if (phone.length < 9 || phone.length > 11) {
      return showToast('error', 'Số điện thoại không hợp lệ (cần 9–11 chữ số).');
    }
    setBusy(true);
    try {
      const body = JSON.stringify({ ...form, name: form.name.trim(), phone });
      if (formMode === 'edit' && detailId !== null) {
        await apiRequest(`/api/customers/${detailId}`, { method: 'PUT', body });
        showToast('success', 'Đã lưu thông tin khách hàng.');
      } else {
        const created = await apiRequest<Customer>('/api/customers', { method: 'POST', body });
        showToast('success', `Đã thêm khách ${created.display_name}.`);
        setDetailId(created.id);
      }
      setFormMode(null);
      await onChanged();
    } catch (err) {
      showToast('error', (err as Error).message || 'Không lưu được khách hàng');
    } finally {
      setBusy(false);
    }
  };

  const deleteCustomer = async (c: Customer) => {
    const ok = await confirmDialog({
      title: `Xoá khách ${c.display_name}?`,
      message: 'Thông tin liên hệ và tư cách hội viên của khách sẽ bị xoá. Không hoàn tác được.',
      confirmLabel: 'Xoá khách',
      danger: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await apiRequest(`/api/customers/${c.id}`, { method: 'DELETE' });
      showToast('success', `Đã xoá khách ${c.display_name}.`);
      setDetailId(null);
      await onChanged();
    } catch (err) {
      showToast('error', (err as Error).message || 'Không xoá được khách hàng');
    } finally {
      setBusy(false);
    }
  };

  const exportCsv = () => {
    const header = [
      'Hạng',
      'Khách hàng',
      'SĐT',
      'Hội viên',
      'Hội viên từ',
      'Mã hội viên',
      'Ngày sinh',
      `Số đơn${periodLabel}`,
      `Số game${periodLabel}`,
      `Chi tiêu${periodLabel}`,
      'TB / đơn',
      'Mua lần đầu',
      'Mua gần nhất',
      'Facebook',
      'Địa chỉ',
      'Ghi chú',
    ];
    const lines = filtered.map((r, i) => {
      const c = r.customer;
      return [
        i + 1,
        c.display_name,
        c.phone,
        c.is_member ? 'Có' : 'Không',
        shortDate(c.member_since),
        c.member_code ?? '',
        shortDate(c.birthday),
        r.orderCount,
        r.games,
        Math.round(r.spent),
        Math.round(r.avg),
        shortDate(r.firstAt),
        shortDate(r.lastAt),
        c.facebook_url,
        c.address,
        c.note,
      ]
        .map(csvCell)
        .join(',');
    });
    const blob = new Blob([`﻿${[header.join(','), ...lines].join('\n')}`], {
      type: 'text/csv;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `khach-hang-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // --- Render ---

  const inputCls =
    'w-full px-3 py-2 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500';
  const labelCls = 'block text-xs font-semibold text-stone-700 mb-1';

  const sortTh = (k: SortKey, label: string, align: 'left' | 'right' = 'right') => (
    <th className={`px-4 py-3 whitespace-nowrap ${align === 'left' ? 'text-left' : 'text-right'}`}>
      <button
        type="button"
        onClick={() => toggleSort(k)}
        className="inline-flex items-center gap-1 uppercase hover:underline"
        title="Bấm để sắp xếp"
      >
        {label}
        <span className="text-xs">{sortKey === k ? (sortDesc ? '▼' : '▲') : '↕'}</span>
      </button>
    </th>
  );

  const viewSwitch = (
    <div className="flex flex-wrap gap-2">
      {(
        [
          ['customers', `Danh sách khách (${customers.length})`],
          ['prices', `Bảng giá hội viên (${games.filter((g) => g.member_price != null).length} game)`],
        ] as const
      ).map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setView(id)}
          className={`px-3.5 py-1.5 rounded-xl text-sm font-semibold border ${
            view === id
              ? 'bg-amber-600 text-white border-amber-600'
              : 'bg-white text-stone-700 border-stone-300 hover:bg-stone-50'
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );

  if (view === 'prices') {
    return (
      <div className="space-y-5">
        {viewSwitch}
        <MemberPricesPanel games={games} onChanged={onChanged} showToast={showToast} />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {viewSwitch}
      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
        {[
          ['Khách hàng', String(summary.count)],
          ['Hội viên ★', `${summary.members}`],
          [`Đơn hàng${periodLabel}`, String(summary.orders)],
          [`Tổng chi tiêu${periodLabel}`, formatCurrency(summary.spent)],
          [
            'Hội viên chi',
            summary.spent
              ? `${formatCurrency(summary.memberSpent)} (${Math.round((summary.memberSpent / summary.spent) * 100)}%)`
              : formatCurrency(0),
          ],
        ].map(([label, value]) => (
          <div key={label} className="bg-white rounded-2xl border border-stone-200 p-4 shadow-sm">
            <p className="text-xs font-semibold text-stone-500">{label}</p>
            <p className="mt-1 text-lg font-bold text-stone-900 break-words">{value}</p>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="bg-white rounded-2xl border border-stone-200 shadow-sm p-5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-bold text-stone-900">Khách hàng & Hội viên</h2>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={exportCsv}
              disabled={filtered.length === 0}
              className="px-3.5 py-2 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-sm font-semibold disabled:opacity-50"
            >
              Xuất CSV
            </button>
            <button
              type="button"
              onClick={openCreate}
              className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold"
            >
              + Thêm khách hàng
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          <div className="sm:col-span-2">
            <label className={labelCls}>Tìm kiếm</label>
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Tên, SĐT, địa chỉ, ghi chú..."
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>Loại khách</label>
            <select
              value={memberFilter}
              onChange={(e) => setMemberFilter(e.target.value as MemberFilter)}
              className={inputCls}
            >
              <option value="all">Tất cả</option>
              <option value="member">★ Hội viên</option>
              <option value="regular">Khách thường</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>Thời gian tính chi tiêu</label>
            <select value={period} onChange={(e) => setPeriod(e.target.value as Period)} className={inputCls}>
              {(Object.keys(PERIOD_LABELS) as Period[]).map((p) => (
                <option key={p} value={p}>
                  {PERIOD_LABELS[p]}
                </option>
              ))}
            </select>
          </div>
          {period === 'custom' && (
            <>
              <div>
                <label className={labelCls}>Từ ngày</label>
                <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className={labelCls}>Đến ngày</label>
                <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className={inputCls} />
              </div>
            </>
          )}
          <div>
            <label className={labelCls}>Mua hàng{periodLabel}</label>
            <select
              value={activity}
              onChange={(e) => setActivity(e.target.value as ActivityFilter)}
              className={inputCls}
            >
              <option value="all">Tất cả</option>
              <option value="bought">Có mua</option>
              <option value="none">Không mua</option>
            </select>
          </div>
          <div>
            <label className={labelCls}>Số đơn tối thiểu</label>
            <input
              type="number"
              min={0}
              value={minOrders}
              onChange={(e) => setMinOrders(e.target.value)}
              placeholder="VD: 2"
              className={inputCls}
            />
          </div>
          <div>
            <label className={labelCls}>Chi tiêu từ (₫)</label>
            <MoneyInput value={minSpent} onValueChange={setMinSpent} placeholder="0" className={inputCls} />
          </div>
          <div>
            <label className={labelCls}>Chi tiêu đến (₫)</label>
            <MoneyInput value={maxSpent} onValueChange={setMaxSpent} placeholder="Không giới hạn" className={inputCls} />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-sm">
          <label className="flex items-center gap-2">
            <span className="text-xs font-semibold text-stone-700">Xếp hạng theo</span>
            <select
              value={`${sortKey}:${sortDesc ? 'desc' : 'asc'}`}
              onChange={(e) => {
                const [k, dir] = e.target.value.split(':');
                setSortKey(k as SortKey);
                setSortDesc(dir === 'desc');
              }}
              className="px-3 py-1.5 rounded-xl border border-stone-300 bg-white text-sm"
            >
              <option value="spent:desc">Chi tiêu: cao → thấp</option>
              <option value="spent:asc">Chi tiêu: thấp → cao</option>
              <option value="orders:desc">Số đơn: nhiều → ít</option>
              <option value="orders:asc">Số đơn: ít → nhiều</option>
              <option value="games:desc">Số game: nhiều → ít</option>
              <option value="avg:desc">Giá trị TB / đơn: cao → thấp</option>
              <option value="last:desc">Mua gần đây nhất</option>
              <option value="last:asc">Lâu chưa quay lại</option>
              <option value="joined:desc">Mới tham gia nhất</option>
              <option value="name:asc">Tên A → Z</option>
            </select>
          </label>
          {hasFilter && (
            <button
              type="button"
              onClick={resetFilters}
              className="ml-auto px-3 py-1 rounded-xl border border-stone-300 bg-white hover:bg-stone-50 text-stone-700 text-xs font-semibold"
            >
              Xoá bộ lọc
            </button>
          )}
        </div>
      </div>

      {/* Table */}
      <div className="bg-white rounded-2xl border border-stone-200 shadow-sm overflow-hidden">
        <div className="nb-table-scroll max-h-[70vh] overflow-auto">
          <table className="min-w-full divide-y divide-stone-200 text-sm">
            <thead className="bg-stone-50 text-stone-600 font-semibold">
              <tr>
                <th className="px-4 py-3 text-center w-px">#</th>
                {sortTh('name', 'Khách hàng', 'left')}
                <th className="px-4 py-3 text-center">Hội viên</th>
                {sortTh('orders', 'Đơn')}
                {sortTh('games', 'Game')}
                {sortTh('spent', 'Chi tiêu')}
                {sortTh('avg', 'TB / đơn')}
                {sortTh('last', 'Mua gần nhất', 'left')}
              </tr>
            </thead>
            <tbody className="divide-y divide-stone-100">
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-8 text-center text-stone-500">
                    {customers.length === 0
                      ? 'Chưa có khách hàng nào. Khách được tự lưu khi tạo đơn, hoặc bấm "+ Thêm khách hàng".'
                      : 'Không có khách hàng nào khớp bộ lọc.'}
                  </td>
                </tr>
              ) : (
                filtered.map((r, i) => {
                  const c = r.customer;
                  return (
                    <tr
                      key={c.id}
                      onClick={() => {
                        setDetailId(c.id);
                        setFormMode(null);
                      }}
                      className="hover:bg-amber-50/60 cursor-pointer align-top"
                    >
                      <td className="px-4 py-3 text-center font-bold text-stone-500">{i + 1}</td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-stone-900">{c.display_name}</div>
                        <div className="text-xs text-stone-500">
                          {c.phone}
                          {c.address && ` · ${c.address}`}
                        </div>
                        {c.is_member && (
                          <div className="text-xs">
                            {c.member_code ? (
                              <span className="font-mono text-amber-700">Mã: {c.member_code}</span>
                            ) : (
                              <span className="text-rose-600">Chưa có mã — cần nhập ngày sinh</span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleMember(c);
                          }}
                          title={c.is_member ? 'Bấm để bỏ hội viên' : 'Bấm để đăng ký hội viên'}
                          className={`px-2.5 py-1 rounded-full text-xs font-bold border whitespace-nowrap ${
                            c.is_member
                              ? 'bg-amber-400 border-amber-600 text-stone-900'
                              : 'bg-white border-stone-300 text-stone-500 hover:border-amber-500'
                          }`}
                        >
                          {c.is_member ? '★ Hội viên' : 'Thường'}
                        </button>
                      </td>
                      <td className="px-4 py-3 text-right font-medium">{r.orderCount}</td>
                      <td className="px-4 py-3 text-right font-medium">{r.games}</td>
                      <td className="px-4 py-3 text-right font-bold text-stone-900 whitespace-nowrap">
                        {formatCurrency(r.spent)}
                      </td>
                      <td className="px-4 py-3 text-right text-stone-700 whitespace-nowrap">
                        {r.orderCount ? formatCurrency(r.avg) : '—'}
                      </td>
                      <td className="px-4 py-3 text-xs text-stone-500 whitespace-nowrap">
                        {shortDate(r.lastAt)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Detail / edit modal */}
      {(detail || formMode === 'create') && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 overflow-y-auto"
          onClick={() => {
            setDetailId(null);
            setFormMode(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl border border-stone-200 w-full max-w-3xl max-h-[90vh] overflow-y-auto p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <h2 className="text-lg font-bold text-stone-900">
                  {formMode === 'create' ? 'Thêm khách hàng' : detail?.customer.display_name}
                </h2>
                {detail && formMode !== 'create' && (
                  <p className="text-xs text-stone-500">
                    {detail.customer.is_member
                      ? `★ Hội viên từ ${shortDate(detail.customer.member_since)}`
                      : 'Khách thường'}{' '}
                    · Khách từ {shortDate(detail.customer.created_at)}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => {
                  setDetailId(null);
                  setFormMode(null);
                }}
                className="text-stone-400 hover:text-stone-700 text-xl leading-none px-2"
              >
                ×
              </button>
            </div>

            {formMode ? (
              <form onSubmit={submitForm} className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className={labelCls}>Tên khách hàng *</label>
                    <input
                      value={form.name}
                      onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                      required
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>Số điện thoại *</label>
                    <input
                      type="tel"
                      inputMode="tel"
                      value={form.phone}
                      onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                      required
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>Link Facebook</label>
                    <input
                      type="url"
                      value={form.facebook_url}
                      onChange={(e) => setForm((f) => ({ ...f, facebook_url: e.target.value }))}
                      placeholder="https://facebook.com/..."
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>Địa chỉ</label>
                    <input
                      value={form.address}
                      onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
                      className={inputCls}
                    />
                  </div>
                </div>
                <div>
                  <label className={labelCls}>Ghi chú</label>
                  <textarea
                    rows={2}
                    value={form.note}
                    onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
                    placeholder="Sở thích, game hay chơi, lưu ý khi giao hàng..."
                    className={inputCls}
                  />
                </div>
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
                  <label className="flex items-center gap-2 text-sm font-semibold text-stone-800">
                    <input
                      type="checkbox"
                      checked={form.is_member}
                      onChange={(e) => setForm((f) => ({ ...f, is_member: e.target.checked }))}
                    />
                    ★ Là hội viên
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
                    <div>
                      <label className={labelCls}>Ngày sinh</label>
                      <input
                        type="date"
                        value={form.birthday}
                        onChange={(e) => setForm((f) => ({ ...f, birthday: e.target.value }))}
                        className={inputCls}
                      />
                    </div>
                    <div>
                      <p className={labelCls}>Mã hội viên (tự tạo)</p>
                      <p className="px-3 py-2 rounded-xl border border-stone-300 bg-white font-mono text-lg tracking-widest">
                        {memberCodeFor(normalizePhone(form.phone), form.birthday) || '— — — — — —'}
                      </p>
                    </div>
                  </div>
                  <p className="text-xs text-stone-500">
                    Mã = 2 số ngày sinh + 4 số cuối SĐT. Chưa có ngày sinh thì chưa có mã. Chỉ đăng nhập được
                    khi đang là hội viên. Đổi SĐT hoặc ngày sinh thì mã đổi theo và hội viên bị đăng xuất khỏi
                    mọi thiết bị.
                  </p>
                </div>
                {form.name.trim() && normalizePhone(form.phone).length >= 9 && (
                  <p className="text-xs text-stone-500">
                    Mã khách: <b>{customerDisplayName(form.name, normalizePhone(form.phone))}</b>
                  </p>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setFormMode(null)}
                    className="px-4 py-2 rounded-xl border border-stone-300 bg-white text-sm font-semibold text-stone-700"
                  >
                    Huỷ
                  </button>
                  <button
                    type="submit"
                    disabled={busy}
                    className="px-4 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold disabled:opacity-50"
                  >
                    {busy ? 'Đang lưu...' : 'Lưu'}
                  </button>
                </div>
              </form>
            ) : (
              detail && (
                <div className="space-y-5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1 text-sm">
                    <div>
                      <span className="text-stone-500">SĐT:</span> <b>{detail.customer.phone}</b>
                    </div>
                    <div>
                      <span className="text-stone-500">Mã hội viên:</span>{' '}
                      {detail.customer.member_code ? (
                        <b className="font-mono">{detail.customer.member_code}</b>
                      ) : (
                        <span className="text-stone-400">chưa có (cần ngày sinh)</span>
                      )}
                    </div>
                    <div>
                      <span className="text-stone-500">Ngày sinh:</span> {shortDate(detail.customer.birthday)}
                    </div>
                    <div className="truncate">
                      <span className="text-stone-500">Facebook:</span>{' '}
                      {detail.customer.facebook_url ? (
                        <a
                          href={detail.customer.facebook_url}
                          target="_blank"
                          rel="noreferrer"
                          className="underline"
                        >
                          {detail.customer.facebook_url}
                        </a>
                      ) : (
                        '—'
                      )}
                    </div>
                    <div className="sm:col-span-2">
                      <span className="text-stone-500">Địa chỉ:</span> {detail.customer.address || '—'}
                    </div>
                    {detail.customer.note && (
                      <div className="sm:col-span-2">
                        <span className="text-stone-500">Ghi chú:</span> {detail.customer.note}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {[
                      ['Tổng chi tiêu', formatCurrency(detail.customer.total_spent)],
                      ['Số đơn', String(detail.customer.order_count)],
                      ['Số game', String(detail.customer.games_bought)],
                      [
                        'TB / đơn',
                        detail.customer.order_count
                          ? formatCurrency(detail.customer.total_spent / detail.customer.order_count)
                          : '—',
                      ],
                    ].map(([label, value]) => (
                      <div key={label} className="rounded-xl border border-stone-200 bg-stone-50 p-3">
                        <p className="text-[11px] font-semibold text-stone-500">{label} (toàn bộ)</p>
                        <p className="font-bold text-stone-900">{value}</p>
                      </div>
                    ))}
                  </div>
                  <p className="text-xs text-stone-500 -mt-3">
                    Mua lần đầu {shortDate(detail.customer.first_order_at)} · gần nhất{' '}
                    {shortDate(detail.customer.last_order_at)}
                  </p>

                  <div>
                    <h3 className="text-sm font-bold text-stone-900 mb-2">
                      Đơn hàng{periodLabel} — {detail.orderCount} đơn · {formatCurrency(detail.spent)}
                    </h3>
                    {detail.orders.length === 0 ? (
                      <p className="text-sm text-stone-500">Không có đơn hàng nào trong khoảng này.</p>
                    ) : (
                      <div className="overflow-x-auto rounded-xl border border-stone-200">
                        <table className="min-w-full divide-y divide-stone-200 text-sm">
                          <thead className="bg-stone-50 text-stone-600">
                            <tr>
                              <th className="px-3 py-2 text-left">Ngày</th>
                              <th className="px-3 py-2 text-left">Game</th>
                              <th className="px-3 py-2 text-right">Tiền</th>
                              <th className="px-3 py-2 text-right">Lãi</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-stone-100">
                            {detail.orders.map((o) => (
                              <tr key={o.code} className="align-top">
                                <td className="px-3 py-2 text-xs text-stone-500 whitespace-nowrap">
                                  <div>{formatDate(o.created_at)}</div>
                                  {!o.code.startsWith('#') && <div className="font-mono">{o.code}</div>}
                                </td>
                                <td className="px-3 py-2">
                                  {o.lines.map((l) => (
                                    <div key={l.id}>
                                      {l.game_name}{' '}
                                      <span className="text-xs text-stone-500">
                                        ×{l.quantity} · {formatCurrency(l.sale_price)}
                                      </span>
                                    </div>
                                  ))}
                                  {o.note && <div className="text-xs italic text-stone-400">{o.note}</div>}
                                </td>
                                <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">
                                  {formatCurrency(o.revenue)}
                                </td>
                                <td
                                  className={`px-3 py-2 text-right whitespace-nowrap ${
                                    o.profit >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                  }`}
                                >
                                  {formatCurrency(o.profit)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap justify-between gap-2 pt-2 border-t border-stone-200">
                    <button
                      type="button"
                      disabled={busy || detail.customer.order_count > 0}
                      onClick={() => deleteCustomer(detail.customer)}
                      title={
                        detail.customer.order_count > 0
                          ? 'Khách đã có đơn hàng nên không xoá được'
                          : 'Xoá khách hàng'
                      }
                      className="px-3.5 py-2 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-sm font-semibold disabled:opacity-40"
                    >
                      Xoá khách
                    </button>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => toggleMember(detail.customer)}
                        className="px-3.5 py-2 rounded-xl border border-amber-400 bg-amber-50 hover:bg-amber-100 text-stone-800 text-sm font-semibold"
                      >
                        {detail.customer.is_member ? 'Bỏ hội viên' : '★ Đăng ký hội viên'}
                      </button>
                      <button
                        type="button"
                        onClick={() => openEdit(detail.customer)}
                        className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-sm font-semibold"
                      >
                        Sửa thông tin
                      </button>
                    </div>
                  </div>
                </div>
              )
            )}
          </div>
        </div>
      )}
    </div>
  );
}
