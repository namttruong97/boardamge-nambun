import { useEffect, useRef, useState } from 'react';
import { useIsAdmin } from '../adminSession';
import { fetchMemberChallenge, memberLogin, memberLogout, useMember } from '../member';

/** Header button: "Hội viên" login (member code + captcha), or the member's name + logout. */
export function MemberButton() {
  const isAdmin = useIsAdmin();
  const { profile, checking } = useMember();
  const [open, setOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menuOpen]);

  // Member login is for customers only; the logged-in admin already sees every price.
  if (isAdmin) return null;

  if (profile) {
    return (
      <div ref={menuRef} className="relative">
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          className="nb-pbtn flex h-10 items-center gap-2 bg-nb-gold px-3 font-vt text-xl text-nb-ink"
          aria-expanded={menuOpen}
          title={`Hội viên ${profile.display_name}`}
        >
          <i className="fa-solid fa-star text-[14px]" aria-hidden="true" />
          <span className="hidden max-w-[9rem] truncate sm:inline">{profile.name}</span>
        </button>
        {menuOpen && (
          <div className="nb-pdialog absolute right-0 top-12 z-50 w-60 p-4 text-white">
            <p className="font-pixel text-[8px] text-nb-gold">★ MEMBER</p>
            <p className="mt-2 font-vt text-2xl leading-6">{profile.display_name}</p>
            <p className="mt-1 font-vt text-lg leading-5 text-[#C9D3F5]">Đang xem giá hội viên</p>
            <button
              type="button"
              onClick={() => {
                setMenuOpen(false);
                void memberLogout();
              }}
              className="nb-pbtn mt-3 w-full bg-nb-cream py-1.5 font-vt text-xl text-nb-ink"
            >
              Đăng xuất
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={checking}
        className="nb-pbtn flex h-10 items-center gap-2 bg-nb-cream px-3 font-vt text-xl text-nb-ink"
        aria-label="Đăng nhập hội viên"
        title="Đăng nhập hội viên"
      >
        <i className="fa-regular fa-star text-[14px]" aria-hidden="true" />
        <span className="hidden sm:inline">Hội viên</span>
      </button>
      {open && <MemberLoginDialog onClose={() => setOpen(false)} />}
    </>
  );
}

function MemberLoginDialog({ onClose }: { onClose: () => void }) {
  const [code, setCode] = useState('');
  const [captcha, setCaptcha] = useState('');
  const [challenge, setChallenge] = useState<{ nonce: string; captcha_image: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const codeRef = useRef<HTMLInputElement>(null);

  const loadChallenge = async () => {
    setCaptcha('');
    try {
      setChallenge(await fetchMemberChallenge());
    } catch (err) {
      setError((err as Error).message);
    }
  };

  useEffect(() => {
    void loadChallenge();
    codeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!challenge) return;
    setBusy(true);
    setError('');
    try {
      await memberLogin(code, challenge.nonce, captcha);
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Đăng nhập thất bại');
      await loadChallenge(); // each captcha works once
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[#0E0C1A]/75 p-5"
      role="dialog"
      aria-modal="true"
      aria-labelledby="nb-member-title"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        className="nb-pdialog relative w-full max-w-sm p-6 text-white"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Đóng"
          className="nb-pbtn absolute right-3 top-3 grid h-9 w-9 place-items-center bg-nb-berry text-white"
        >
          <i className="fa-solid fa-xmark" aria-hidden="true" />
        </button>
        <p className="font-pixel text-[9px] text-nb-gold">★ PLAYER LOGIN</p>
        <h2 id="nb-member-title" className="mt-2 font-vt text-4xl leading-none">
          Đăng nhập hội viên
        </h2>
        <p className="mt-2 font-vt text-xl leading-6 text-[#C9D3F5]">
          Mã hội viên gồm 6 số: 2 số ngày sinh + 4 số cuối số điện thoại của bạn.
        </p>

        <label className="mt-5 block font-vt text-xl" htmlFor="nb-member-code">
          Mã hội viên
        </label>
        <input
          id="nb-member-code"
          ref={codeRef}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          autoComplete="off"
          inputMode="numeric"
          pattern="\d{6}"
          maxLength={6}
          placeholder="6 chữ số"
          title="6 chữ số: 2 số ngày sinh + 4 số cuối SĐT"
          required
          className="mt-1 w-full border-[3px] border-nb-ink bg-nb-cream px-3 py-2 font-vt text-2xl uppercase tracking-widest text-nb-ink outline-none focus:border-nb-gold"
        />

        <label className="mt-4 block font-vt text-xl" htmlFor="nb-member-captcha">
          Mã xác nhận
        </label>
        <div className="mt-1 flex items-center gap-2">
          {challenge ? (
            <img src={challenge.captcha_image} alt="Mã CAPTCHA" className="h-12 w-[156px] bg-white" />
          ) : (
            <div className="h-12 w-[156px] bg-white/20" />
          )}
          <button
            type="button"
            onClick={() => void loadChallenge()}
            aria-label="Đổi mã khác"
            title="Đổi mã khác"
            className="nb-pbtn grid h-10 w-10 place-items-center bg-nb-cream text-nb-ink"
          >
            <i className="fa-solid fa-rotate-right" aria-hidden="true" />
          </button>
        </div>
        <input
          id="nb-member-captcha"
          value={captcha}
          onChange={(e) => setCaptcha(e.target.value)}
          autoComplete="off"
          autoCapitalize="characters"
          required
          className="mt-2 w-full border-[3px] border-nb-ink bg-nb-cream px-3 py-2 font-vt text-2xl uppercase tracking-widest text-nb-ink outline-none focus:border-nb-gold"
        />

        {error && <p className="mt-3 font-vt text-xl leading-6 text-[#FF9C9C]">{error}</p>}

        <button
          type="submit"
          disabled={busy || !challenge}
          className="nb-pbtn mt-5 w-full bg-nb-amber py-2 font-vt text-2xl text-white"
        >
          {busy ? 'Đang kiểm tra...' : '► Đăng nhập'}
        </button>
      </form>
    </div>
  );
}
