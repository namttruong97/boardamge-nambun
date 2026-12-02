import { useEffect, useRef, type ReactNode } from 'react';
import { startPixelScene } from '../pages/home/pixelScene';
import namBunLogo from '../assets/nam-bun-logo.webp';
import donutDragonsLogo from '../assets/donut-dragons-logo.png';

// Shared pixel / 16-bit chrome (HUD header, parade footer) used by every page.
// Look comes from the UX Pilot design "Boardgame Nam Bun - Trang chu" v5; classes live in styles/pixel.css.

export type NavPath = '/' | '/rules' | '/admin';

export const NAV_ITEMS: Array<{ path: NavPath; label: string }> = [
  { path: '/', label: 'Kho Boardgame' },
  { path: '/rules', label: 'Luật chơi PDF' },
  { path: '/admin', label: 'Quản trị' },
];

export const prefersReducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;

/** "Boardgame Nam Bún" in the pixel font, with a drawn accent on the U (the font has no Vietnamese glyphs). */
export function NamBunMark({ prefix = '' }: { prefix?: string }) {
  return (
    <>
      {prefix}NAM B<span className="nb-acc">U</span>N
    </>
  );
}

export function PixelCanvas({ mode, paused }: { mode: 'full' | 'strip'; paused: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pausedRef = useRef(paused);
  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    if (!canvasRef.current) return;
    return startPixelScene(canvasRef.current, mode, () => pausedRef.current);
  }, [mode]);

  return <canvas ref={canvasRef} className="nb-pixel pointer-events-none absolute left-0 top-0" aria-hidden="true" />;
}

export function SiteHeader({
  route,
  onNavigate,
  actions,
}: {
  route: NavPath;
  onNavigate: (path: NavPath) => void;
  /** Right-hand slot (e.g. the inventory bag button on the home page). */
  actions?: ReactNode;
}) {
  return (
    <header className="sticky top-0 z-40 border-b-4 border-[#0F0C1A] bg-nb-ink text-nb-cream">
      <div className="mx-auto flex w-full max-w-7xl items-center justify-between gap-4 px-4 py-3 sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={() => onNavigate('/')}
          className="flex min-w-0 items-center gap-x-3 text-left sm:gap-x-4"
          aria-label="Boardgame Nam Bún × Donut & Dragons — về trang chủ"
        >
          <span className="flex items-center gap-2.5">
            <span className="block h-11 w-11 shrink-0 rounded-full bg-nb-gold p-[3px] shadow-[3px_3px_0_#0F0C1A]">
              <img src={namBunLogo} alt="" className="h-full w-full rounded-full object-cover" />
            </span>
            <span className="whitespace-nowrap font-pixel leading-none">
              <span className="block text-[8px] text-nb-gold">BOARDGAME</span>
              <span className="mt-2 block text-[11px] text-white sm:text-[12px]">
                <NamBunMark />
              </span>
            </span>
          </span>
          <span className="nb-pbadge shrink-0 bg-nb-amber px-2 text-[11px] text-white" aria-hidden="true">
            ×
          </span>
          <span className="flex items-center gap-2.5">
            <span className="block h-11 w-11 shrink-0 overflow-hidden rounded-full bg-[#A9CBEB] p-[3px] shadow-[3px_3px_0_#0F0C1A]">
              <img src={donutDragonsLogo} alt="" className="h-full w-full scale-110 rounded-full object-cover" />
            </span>
            <span className="hidden whitespace-nowrap font-pixel leading-none sm:block">
              <span className="block text-[12px] text-[#A9CBEB]">
                DONUT <span className="text-[#F2A7C3]">&amp;</span>
              </span>
              <span className="mt-2 block text-[12px] text-[#E0A06A]">DRAGONS</span>
            </span>
          </span>
        </button>
        <nav className="hidden items-center gap-6 whitespace-nowrap font-vt text-2xl lg:flex" aria-label="Điều hướng chính">
          {NAV_ITEMS.map((item) =>
            item.path === route ? (
              <span key={item.path} className="text-nb-gold" aria-current="page">
                ► {item.label}
              </span>
            ) : (
              <button
                key={item.path}
                type="button"
                onClick={() => onNavigate(item.path)}
                className="text-[#B8B2D0] hover:text-white"
              >
                {item.label}
              </button>
            ),
          )}
        </nav>
        {actions ?? <span className="hidden lg:block lg:w-[1px]" aria-hidden="true" />}
      </div>
      {/* mobile nav */}
      <nav className="flex justify-center gap-5 whitespace-nowrap border-t-2 border-[#0F0C1A] py-1.5 font-vt text-xl lg:hidden" aria-label="Điều hướng">
        {NAV_ITEMS.map((item) => (
          <button
            key={item.path}
            type="button"
            onClick={() => onNavigate(item.path)}
            aria-current={item.path === route ? 'page' : undefined}
            className={item.path === route ? 'text-nb-gold' : 'text-[#B8B2D0]'}
          >
            {item.path === route ? '► ' : ''}
            {item.label}
          </button>
        ))}
      </nav>
    </header>
  );
}

export function SiteFooter({ paused }: { paused: boolean }) {
  return (
    <footer>
      <div className="relative h-28 overflow-hidden bg-[#86C8EE]">
        <PixelCanvas mode="strip" paused={paused} />
      </div>
      <div className="bg-nb-ink text-nb-cream">
        <div className="mx-auto flex w-full max-w-7xl flex-col items-center justify-between gap-3 px-4 py-6 sm:flex-row sm:px-6 lg:px-8">
          <p className="text-center font-vt text-xl text-[#B8B2D0] sm:text-left">
            <span className="font-pixel text-[10px] text-nb-gold">
              <NamBunMark prefix="BOARDGAME " />
            </span>{' '}
            · Cửa hàng &amp; Không gian Boardgame
          </p>
          <p className="nb-blink font-pixel text-[8px] text-nb-gold">INSERT COIN TO CONTINUE</p>
        </div>
      </div>
    </footer>
  );
}

/** Small pixel page heading used by inner pages: a pixel-font kicker above a big VT323 title. */
export function PixelPageTitle({ kicker, title, children }: { kicker: string; title: ReactNode; children?: ReactNode }) {
  return (
    <div>
      <p className="font-pixel text-[10px] text-nb-amber">{kicker}</p>
      <h1 className="mt-2 font-vt text-5xl leading-none text-nb-ink sm:text-6xl">{title}</h1>
      {children}
    </div>
  );
}
