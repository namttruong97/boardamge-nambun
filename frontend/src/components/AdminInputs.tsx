import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

// --- Money input -----------------------------------------------------------
// Keeps the raw digit string ("1400000") in parent state but shows it grouped
// with dots ("1.400.000") while typing, preserving the caret position.

export function formatMoneyDigits(raw: string): string {
  const digits = raw.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

type MoneyInputProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'value' | 'onChange' | 'type' | 'inputMode'
> & {
  value: string;
  onValueChange: (raw: string) => void;
};

export function MoneyInput({ value, onValueChange, ...rest }: MoneyInputProps) {
  const ref = useRef<HTMLInputElement>(null);
  // Number of digits left of the caret, restored after re-format.
  const pendingCaret = useRef<number | null>(null);
  const display = formatMoneyDigits(String(value ?? ''));

  useLayoutEffect(() => {
    const el = ref.current;
    const digitsBefore = pendingCaret.current;
    if (!el || digitsBefore === null) return;
    pendingCaret.current = null;
    let pos = 0;
    let seen = 0;
    while (pos < display.length && seen < digitsBefore) {
      if (/\d/.test(display[pos])) seen += 1;
      pos += 1;
    }
    el.setSelectionRange(pos, pos);
  }, [display]);

  return (
    <input
      {...rest}
      ref={ref}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      value={display}
      onChange={(e) => {
        const el = e.target;
        const caret = el.selectionStart ?? el.value.length;
        pendingCaret.current = el.value.slice(0, caret).replace(/\D/g, '').length;
        const raw = el.value.replace(/\D/g, '').replace(/^0+(?=\d)/, '');
        onValueChange(raw);
      }}
    />
  );
}

// --- Searchable game picker ------------------------------------------------

export function normalizeSearch(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/đ/g, 'd');
}

export interface ComboboxOption {
  id: number;
  label: string;
  hint?: string;
}

interface GameComboboxProps {
  options: ComboboxOption[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  emptyText?: string;
}

export function GameCombobox({
  options,
  value,
  onChange,
  placeholder = 'Gõ tên game để tìm...',
  emptyText = 'Không tìm thấy game phù hợp.',
}: GameComboboxProps) {
  const selected = options.find((o) => String(o.id) === value) ?? null;
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);

  // Show the selected game's name when not actively searching.
  useEffect(() => {
    if (!open) setQuery(selected ? selected.label : '');
  }, [selected, open]);

  const filtered = useMemo(() => {
    const q = normalizeSearch(query);
    if (!q || (selected && query === selected.label)) return options;
    const terms = q.split(/\s+/).filter(Boolean);
    return options
      .filter((o) => {
        const name = normalizeSearch(o.label);
        return terms.every((t) => name.includes(t));
      })
      .sort((a, b) => {
        const sa = normalizeSearch(a.label).startsWith(q) ? 0 : 1;
        const sb = normalizeSearch(b.label).startsWith(q) ? 0 : 1;
        return sa - sb || a.label.localeCompare(b.label);
      });
  }, [options, query, selected]);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  useEffect(() => {
    if (!open) return;
    const el = listRef.current?.children[active] as HTMLElement | undefined;
    el?.scrollIntoView({ block: 'nearest' });
  }, [active, open]);

  const pick = (opt: ComboboxOption) => {
    onChange(String(opt.id));
    setQuery(opt.label);
    setOpen(false);
  };

  return (
    <div ref={wrapRef} className="relative">
      <input
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        value={query}
        placeholder={placeholder}
        autoComplete="off"
        onFocus={(e) => {
          setOpen(true);
          e.target.select();
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
          if (value) onChange('');
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setActive((i) => Math.min(i + 1, filtered.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === 'Enter') {
            if (open && filtered[active]) {
              e.preventDefault();
              pick(filtered[active]);
            }
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        className="w-full px-3 py-2 pr-8 rounded-xl border border-stone-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
      />
      {(query || value) && (
        <button
          type="button"
          aria-label="Xoá lựa chọn"
          onClick={() => {
            onChange('');
            setQuery('');
            setOpen(true);
          }}
          className="absolute right-2 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700 text-sm px-1"
        >
          ✕
        </button>
      )}
      {open && (
        <ul
          ref={listRef}
          role="listbox"
          className="absolute z-30 mt-1 w-full max-h-64 overflow-y-auto rounded-xl border border-stone-300 bg-white shadow-lg text-sm"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-stone-500">{emptyText}</li>
          ) : (
            filtered.map((o, i) => (
              <li
                key={o.id}
                role="option"
                aria-selected={String(o.id) === value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o);
                }}
                onMouseEnter={() => setActive(i)}
                className={`px-3 py-2 cursor-pointer ${
                  i === active ? 'bg-amber-100' : ''
                } ${String(o.id) === value ? 'font-semibold' : ''}`}
              >
                <div className="text-stone-900">{o.label}</div>
                {o.hint && <div className="text-xs text-stone-500">{o.hint}</div>}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}

// --- Free-text input with suggestions ---------------------------------------
// Unlike GameCombobox the typed text is the value; suggestions are optional shortcuts.

interface SuggestInputProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'> {
  value: string;
  onValueChange: (text: string) => void;
  suggestions: ComboboxOption[];
  onPick: (id: number) => void;
  suggestionsTitle?: string;
}

export function SuggestInput({
  value,
  onValueChange,
  suggestions,
  onPick,
  suggestionsTitle,
  className,
  ...rest
}: SuggestInputProps) {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const show = open && value.trim() !== '' && suggestions.length > 0;

  const pick = (opt: ComboboxOption) => {
    onPick(opt.id);
    setOpen(false);
    setActive(-1);
  };

  return (
    <div ref={wrapRef} className="relative">
      <input
        {...rest}
        type={rest.type ?? 'text'}
        autoComplete="off"
        value={value}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          onValueChange(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onKeyDown={(e) => {
          if (!show) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((i) => Math.min(i + 1, suggestions.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((i) => Math.max(i - 1, 0));
          } else if (e.key === 'Enter' && active >= 0) {
            e.preventDefault();
            pick(suggestions[active]);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        className={className}
      />
      {show && (
        <ul
          role="listbox"
          className="absolute z-30 mt-1 w-full max-h-72 overflow-y-auto rounded-xl border border-stone-300 bg-white shadow-lg text-sm"
        >
          {suggestionsTitle && (
            <li className="px-3 pt-2 pb-1 text-[11px] font-semibold uppercase text-stone-500">
              {suggestionsTitle}
            </li>
          )}
          {suggestions.map((o, i) => (
            <li
              key={o.id}
              role="option"
              aria-selected={i === active}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o);
              }}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-2 cursor-pointer ${i === active ? 'bg-amber-100' : ''}`}
            >
              <div className="font-semibold text-stone-900">{o.label}</div>
              {o.hint && <div className="text-xs text-stone-500">{o.hint}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Digits only; +84 / 84 prefixes become a leading 0 — same rule as the server. */
export function normalizePhone(raw: string): string {
  let digits = raw.replace(/\D/g, '');
  if (digits.startsWith('84') && (digits.length === 11 || digits.length === 12)) {
    digits = `0${digits.slice(2)}`;
  }
  return digits;
}

/** Shop convention: customer name + last 3 phone digits ("Nguyễn Văn A 567"). */
export function customerDisplayName(name: string, phone: string): string {
  return `${name.trim().replace(/\s+/g, ' ')} ${phone.slice(-3)}`.trim();
}
