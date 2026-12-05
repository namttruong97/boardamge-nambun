import { useEffect, useRef, useSyncExternalStore } from 'react';

// In-page replacement for window.confirm(): `await confirmDialog({...})` resolves true / false.
// <ConfirmHost /> is mounted once (in App) and renders whichever request is open.

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button + focus starts on "Huỷ" (for deletes and other irreversible actions). */
  danger?: boolean;
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

let current: Pending | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  current?.resolve(false); // a new question replaces an unanswered one
  return new Promise<boolean>((resolve) => {
    current = { ...options, resolve };
    emit();
  });
}

function answer(ok: boolean) {
  const pending = current;
  current = null;
  emit();
  pending?.resolve(ok);
}

export function ConfirmHost() {
  const request = useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
  const cancelRef = useRef<HTMLButtonElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!request) return;
    const previous = document.activeElement as HTMLElement | null;
    (request.danger ? cancelRef : okRef).current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        answer(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      previous?.focus?.();
    };
  }, [request]);

  if (!request) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-[#0E0C1A]/75 p-5"
      onClick={() => answer(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="nb-confirm-title"
        aria-describedby={request.message ? 'nb-confirm-message' : undefined}
        className="nb-pdialog w-full max-w-md p-6 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <p className={`font-pixel text-[9px] ${request.danger ? 'text-[#FF9C9C]' : 'text-nb-gold'}`}>
          {request.danger ? '! WARNING' : '? CONFIRM'}
        </p>
        <h2 id="nb-confirm-title" className="mt-2 font-vt text-3xl leading-8">
          {request.title}
        </h2>
        {request.message && (
          <p id="nb-confirm-message" className="mt-2 font-vt text-xl leading-6 text-[#C9D3F5]">
            {request.message}
          </p>
        )}
        <div className="mt-6 flex justify-end gap-3">
          <button
            ref={cancelRef}
            type="button"
            onClick={() => answer(false)}
            className="nb-pbtn bg-nb-cream px-5 py-2 font-vt text-2xl text-nb-ink"
          >
            {request.cancelLabel ?? 'Huỷ'}
          </button>
          <button
            ref={okRef}
            type="button"
            onClick={() => answer(true)}
            className={`nb-pbtn px-5 py-2 font-vt text-2xl text-white ${request.danger ? 'bg-nb-berry' : 'bg-nb-amber'}`}
          >
            {request.confirmLabel ?? 'Đồng ý'}
          </button>
        </div>
      </div>
    </div>
  );
}
