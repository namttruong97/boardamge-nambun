import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { memberHeaders, useMember } from '../member';
import {
  NamBunMark,
  PixelCanvas,
  SiteFooter,
  SiteHeader,
  SKY_BG,
  prefersReducedMotion,
  useNightMode,
  type NavPath,
} from '../components/PixelChrome';
import showcaseWingspan from '../assets/showcase/wingspan.png';
import showcaseEverdell from '../assets/showcase/everdell.png';
import showcaseCatan from '../assets/showcase/catan.png';
import showcaseRoot from '../assets/showcase/root.png';

const BGM_TRACKS = ['/audio/title-theme.mp3', '/audio/shop.mp3', '/audio/final-of-the-fantasy.mp3'];

// Home page — pixel / 16-bit RPG look from UX Pilot design "Boardgame Nam Bun - Trang chu" v5.

export interface Game {
  id: number;
  name: string;
  slug: string;
  condition: 'new' | 'used';
  category: string | null;
  players: string | null;
  playtime: string | null;
  price: number;
  /** Only present for a logged-in member, and only on games offered to members. */
  member_price?: number | null;
  /** Edition language: en (default) | zh | fr | de | it. */
  language?: string | null;
  stock: number;
  /** On its way to the shop ("Đang về") — can be pre-ordered. */
  incoming?: boolean;
  /** Free-text ETA, e.g. "tháng 12". */
  incoming_eta?: string;
  image_url: string | null;
  description: string | null;
  bgg_url: string | null;
  bgg_rating: number | null;
  bgg_weight: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface ShopSettings {
  shop_name?: string;
  shop_tagline?: string;
  facebook_page_url?: string;
  messenger_username?: string;
  /** Comma-separated game ids picked in Admin → Kệ trưng bày (max 4, in shelf order). */
  showcase_game_ids?: string;
}

interface SelectedGameItem {
  game: Game;
  quantity: number;
}

export type { NavPath };

type ConditionFilter = 'all' | 'new' | 'used';
type LanguageFilter = 'all' | 'en' | 'zh' | 'fr' | 'de' | 'it';

/** Edition languages: full name (Vietnamese) and the short code shown on cards. */
const LANGUAGES: Record<Exclude<LanguageFilter, 'all'>, { name: string; code: string }> = {
  en: { name: 'Tiếng Anh', code: 'EN' },
  zh: { name: 'Tiếng Trung', code: 'CN' },
  fr: { name: 'Tiếng Pháp', code: 'FR' },
  de: { name: 'Tiếng Đức', code: 'DE' },
  it: { name: 'Tiếng Ý', code: 'IT' },
};
const languageOf = (game: { language?: string | null }) =>
  (game.language && game.language in LANGUAGES ? game.language : 'en') as Exclude<LanguageFilter, 'all'>;
type AvailabilityFilter = 'all' | 'in_stock' | 'incoming';
type PlayerFilter = 'all' | '1-2' | '3-4' | '5+';
type PriceFilter = 'all' | 'under_500k' | '500k_1m' | 'over_1m';
type SortOption = 'newest' | 'price_asc' | 'price_desc' | 'bgg_desc' | 'name';

const STORAGE_KEY = 'nambun_selected_games';
const HOME_STATE_KEY = 'nambun_home_page_state';

interface HomePageState {
  search: string;
  conditionFilter: ConditionFilter;
  languageFilter: LanguageFilter;
  categoryFilter: CategoryFilter;
  playerFilter: PlayerFilter;
  priceFilter: PriceFilter;
  availability: AvailabilityFilter;
  sortBy: SortOption;
  rowsShown: number;
  scrollY: number;
}

const DEFAULT_HOME_STATE: HomePageState = {
  search: '',
  conditionFilter: 'all',
  languageFilter: 'all',
  categoryFilter: 'all',
  playerFilter: 'all',
  priceFilter: 'all',
  availability: 'all',
  sortBy: 'newest',
  rowsShown: 4,
  scrollY: 0,
};

function loadHomePageState(): HomePageState {
  try {
    const raw = window.sessionStorage.getItem(HOME_STATE_KEY);
    if (!raw) return DEFAULT_HOME_STATE;
    const parsed = JSON.parse(raw) as Partial<HomePageState>;
    return {
      ...DEFAULT_HOME_STATE,
      ...parsed,
      languageFilter:
        parsed.languageFilter && (parsed.languageFilter === 'all' || parsed.languageFilter in LANGUAGES)
          ? parsed.languageFilter
          : 'all',
      rowsShown: typeof parsed.rowsShown === 'number' && parsed.rowsShown >= 4 ? parsed.rowsShown : 4,
      scrollY: typeof parsed.scrollY === 'number' && parsed.scrollY >= 0 ? parsed.scrollY : 0,
    };
  } catch {
    return DEFAULT_HOME_STATE;
  }
}

function saveHomePageState(state: HomePageState): void {
  try {
    window.sessionStorage.setItem(HOME_STATE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy mode errors
  }
}
const DEFAULT_SHOP_NAME = 'Boardgame Nam Bún';
const HERO_GREETING =
  'Chào lữ khách! Kệ gỗ nhỏ này đầy những hộp board game thú vị đang chờ bạn khám phá. Chọn hành trang, rủ bạn bè và lên đường phiêu lưu nào!';

// Shown on the showcase cabinet until the admin picks games (pre-pixelated 64px covers).
const PLACEHOLDER_SHOWCASE = [
  { name: 'Wingspan', src: showcaseWingspan },
  { name: 'Everdell', src: showcaseEverdell },
  { name: 'Catan', src: showcaseCatan },
  { name: 'Root', src: showcaseRoot },
];
const SHOWCASE_WIDTHS = ['w-[23%]', 'w-[31%]', 'w-[23%]', 'w-[19%]'];

function parseShowcaseIds(raw: string | undefined): number[] {
  return (raw ?? '')
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isInteger(id) && id > 0);
}

function formatVND(amount: number): string {
  return amount.toLocaleString('vi-VN') + '₫';
}

const pad = (n: number) => String(n).padStart(2, '0');

function normalizeSearch(text: string): string {
  return text.trim().toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/đ/g, 'd');
}

type CategoryFilter =
  | 'all'
  | 'party'
  | 'deduction'
  | 'strategy'
  | 'cooperative'
  | 'family'
  | 'dexterity'
  | 'card'
  | 'economic';

const CATEGORY_TAGS: ReadonlyArray<readonly [CategoryFilter, string]> = [
  ['all', 'Tất cả'],
  ['party', 'Party'],
  ['deduction', 'Deduction'],
  ['strategy', 'Strategy'],
  ['cooperative', 'Cooperative'],
  ['family', 'Family'],
  ['dexterity', 'Dexterity'],
  ['card', 'Card Game'],
  ['economic', 'Economic'],
];

// A game's free-text category matches a tag when it mentions any of these (diacritics-insensitive) keywords,
// e.g. "Hidden Role / Social Deduction" → Deduction, "Co-op, Family" → Cooperative + Family.
const CATEGORY_KEYWORDS: Record<Exclude<CategoryFilter, 'all'>, string[]> = {
  party: ['party'],
  deduction: ['deduction', 'suy luan', 'hidden role'],
  strategy: ['strategy', 'chien thuat', 'chien luoc'],
  cooperative: ['cooperative', 'co-op', 'coop', 'hop tac'],
  family: ['family', 'gia dinh'],
  dexterity: ['dexterity', 'kheo leo'],
  card: ['card game', 'the bai'],
  economic: ['economic', 'kinh te'],
};

function matchesCategory(category: string | null | undefined, filter: CategoryFilter): boolean {
  if (filter === 'all') return true;
  const text = normalizeSearch(category ?? '');
  return CATEGORY_KEYWORDS[filter].some((keyword) => text.includes(keyword));
}

function matchesPlayerFilter(playersStr: string | null | undefined, filter: PlayerFilter): boolean {
  if (filter === 'all') return true;
  if (!playersStr) return false;
  const numbers = playersStr.match(/\d+/g)?.map(Number) ?? [];
  if (numbers.length === 0) return false;
  const minPlayers = numbers[0];
  const maxPlayers = playersStr.includes('+') ? Infinity : numbers.length >= 2 ? Math.max(...numbers) : minPlayers;
  if (filter === '1-2') return minPlayers >= 1 && maxPlayers <= 2;
  if (filter === '3-4') return minPlayers <= 4 && maxPlayers >= 3;
  if (filter === '5+') return maxPlayers >= 5;
  return true;
}

function getGameLanguage(game: Game): string {
  const name = game.name ?? '';
  const normName = normalizeSearch(name);
  const normDesc = normalizeSearch(game.description ?? '');
  const combined = `${normName} ${normDesc}`;

  let lang = 'Tiếng Anh';
  if (/\bCN\b/i.test(name) || /\b(tieng|ban)\s+trung\b/.test(combined)) {
    lang = 'Tiếng Trung';
  } else if (/\b(tieng|ban)\s+phap\b/.test(combined)) {
    lang = 'Tiếng Pháp';
  } else if (/\b(tieng|ban)\s+thai\b/.test(combined)) {
    lang = 'Tiếng Thái';
  }

  if (/\bno[\s-]?text\b/.test(combined)) {
    return `${lang}, no text`;
  }
  return lang;
}

function loadSelectedFromStorage(): SelectedGameItem[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SelectedGameItem =>
        item &&
        typeof item === 'object' &&
        item.game &&
        typeof item.game.id === 'number' &&
        typeof item.quantity === 'number' &&
        item.quantity > 0,
    );
  } catch {
    return [];
  }
}

function saveSelectedToStorage(items: SelectedGameItem[]): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota or privacy mode errors
  }
}

function buildMessengerUrl(settings: ShopSettings, prefillText?: string): string | null {
  const username = settings.messenger_username?.trim().replace(/^@/, '');
  if (username) {
    const base = `https://m.me/${encodeURIComponent(username)}`;
    return prefillText ? `${base}?text=${encodeURIComponent(prefillText)}` : base;
  }
  const fbUrl = settings.facebook_page_url?.trim();
  return fbUrl || null;
}

function formatSelectionText(
  items: SelectedGameItem[],
  shopName: string,
  priceOf: (game: Game) => number,
  memberName?: string,
): string {
  const lines = items.map((item, idx) => {
    const lang = languageOf(item.game);
    const condLabel = `${item.game.condition === 'new' ? 'Mới' : 'Used'}${lang !== 'en' ? `, ${LANGUAGES[lang].name}` : ''}`;
    const preorder = item.game.incoming
      ? `, đặt trước${item.game.incoming_eta ? ` – dự kiến ${item.game.incoming_eta}` : ''}`
      : '';
    return `${idx + 1}. ${item.game.name} (${condLabel}${preorder}) x${item.quantity} — ${formatVND(priceOf(item.game) * item.quantity)}`;
  });
  const total = items.reduce((sum, item) => sum + priceOf(item.game) * item.quantity, 0);
  const intro = memberName
    ? `Chào ${shopName}, mình là hội viên ${memberName}, mình muốn hỏi các game sau (giá hội viên):`
    : `Chào ${shopName}, mình muốn hỏi các game sau:`;
  return [intro, ...lines, `Tạm tính: ${formatVND(total)}`].join('\n');
}

type GameImageProps = { src: string | null | undefined; alt: string; className?: string };

// Keyed by src so the failed state resets when the image changes.
function GameImage(props: GameImageProps) {
  return <GameImageInner key={props.src ?? ''} {...props} />;
}

function GameImageInner({ src, alt, className = '' }: GameImageProps) {
  const [failed, setFailed] = useState(false);

  if (!src || failed) {
    return (
      <span className={`flex flex-col items-center justify-center bg-nb-plum text-nb-gold ${className}`} role="img" aria-label={alt}>
        <i className="fa-solid fa-dice-five text-2xl" aria-hidden="true" />
        <span className="mt-1 font-pixel text-[7px] text-[#B8B2D0]">NO IMAGE</span>
      </span>
    );
  }
  return <img src={src} alt={alt} loading="lazy" onError={() => setFailed(true)} className={`object-cover ${className}`} />;
}

const PIXEL_COVER_SIZE = 128;

/** Draws a cover into a tiny canvas (center-cropped square) that is scaled up crisp — the pixel-art look. */
function PixelCover({ src, alt }: { src: string | null | undefined; alt: string }) {
  return <PixelCoverInner key={src ?? ''} src={src} alt={alt} />;
}

function PixelCoverInner({ src, alt }: { src: string | null | undefined; alt: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [failed, setFailed] = useState(!src);

  useEffect(() => {
    if (!src) return;
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (cancelled || !canvas || !ctx) return;
      const side = Math.min(img.naturalWidth, img.naturalHeight);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        img,
        (img.naturalWidth - side) / 2,
        (img.naturalHeight - side) / 2,
        side,
        side,
        0,
        0,
        PIXEL_COVER_SIZE,
        PIXEL_COVER_SIZE,
      );
    };
    img.onerror = () => {
      if (!cancelled) setFailed(true);
    };
    img.src = src;
    return () => {
      cancelled = true;
    };
  }, [src]);

  if (failed) return <GameImage src={null} alt={alt} className="h-full w-full" />;
  return (
    <canvas
      ref={canvasRef}
      width={PIXEL_COVER_SIZE}
      height={PIXEL_COVER_SIZE}
      role="img"
      aria-label={alt}
      className="nb-pixel block h-full w-full"
    />
  );
}

/** Columns of the game grid at a viewport width — must match the grid's Tailwind breakpoints
 * (grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5) so every row is filled. */
function columnsForWidth(width: number): number {
  if (width >= 1280) return 5;
  if (width >= 1024) return 4;
  if (width >= 768) return 3;
  return 2;
}

/** A game can go in the bag when it's in stock or on its way (pre-order). */
const canSelect = (game: Game) => game.stock > 0 || Boolean(game.incoming);

function StatusBadge({ game }: { game: Game }) {
  if (game.incoming)
    return <span className="nb-pbadge bg-nb-leaf font-vt text-[15px] text-white">ĐANG VỀ</span>;
  if (game.stock <= 0) return <span className="nb-pbadge bg-nb-ink text-white">SOLD OUT</span>;
  return game.condition === 'new' ? (
    <span className="nb-pbadge bg-nb-moss text-white">NEW</span>
  ) : (
    <span className="nb-pbadge bg-nb-sky text-white">USED</span>
  );
}

function PillGroup<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (value: T) => void;
}) {
  return (
    <>
      <span className="basis-full font-vt text-xl uppercase text-nb-ink2 md:shrink-0 md:basis-auto">{label}</span>
      <div className="flex flex-wrap gap-3 md:shrink-0 md:flex-nowrap" role="radiogroup" aria-label={label}>
        {options.map(([option, text]) => (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={value === option}
            onClick={() => onChange(option)}
            className={`nb-ptag px-3 py-1 text-xl ${value === option ? 'is-on' : ''}`}
          >
            {text}
          </button>
        ))}
      </div>
    </>
  );
}

// Filter rows wrap on phones; on md+ they stay on one line and scroll sideways. `relative` keeps the
// sr-only checkbox inside the scroll box (otherwise it escapes and widens the page).
const FILTER_ROW =
  'nb-no-scrollbar relative mt-4 flex flex-wrap items-center gap-3 px-1 py-1 md:flex-nowrap md:gap-4 md:overflow-x-auto';

const Divider = () => <span className="hidden h-6 w-1 shrink-0 bg-[#E2CC9C] md:block" aria-hidden="true" />;

export default function HomePage({ onNavigate }: { onNavigate: (path: NavPath, search?: string) => void }) {
  const [games, setGames] = useState<Game[]>([]);
  const member = useMember();
  const gamesById = useMemo(() => new Map(games.map((g) => [g.id, g])), [games]);
  // Price this visitor pays. The bag keeps old game snapshots, so always read the live game:
  // after a logout the live list no longer carries member prices.
  const priceOf = useCallback(
    (game: Game) => {
      const live = gamesById.get(game.id);
      if (!live) return game.price;
      return live.member_price ?? live.price;
    },
    [gamesById],
  );
  const [rulesCount, setRulesCount] = useState<number | null>(null);
  const [settings, setSettings] = useState<ShopSettings>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const initialHomeState = useMemo(() => loadHomePageState(), []);

  // Filters & sorting
  const [search, setSearch] = useState(initialHomeState.search);
  const [conditionFilter, setConditionFilter] = useState<ConditionFilter>(initialHomeState.conditionFilter);
  const [languageFilter, setLanguageFilter] = useState<LanguageFilter>(initialHomeState.languageFilter);
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>(initialHomeState.categoryFilter);
  const [playerFilter, setPlayerFilter] = useState<PlayerFilter>(initialHomeState.playerFilter);
  const [priceFilter, setPriceFilter] = useState<PriceFilter>(initialHomeState.priceFilter);
  const [availability, setAvailability] = useState<AvailabilityFilter>(initialHomeState.availability);
  const [sortBy, setSortBy] = useState<SortOption>(initialHomeState.sortBy);
  const [filtersOpen, setFiltersOpen] = useState(false); // mobile only: filter rows are collapsed behind a toggle
  const [colsPerRow, setColsPerRow] = useState<number>(() =>
    typeof window === 'undefined' ? 5 : columnsForWidth(window.innerWidth),
  );
  const [rowsShown, setRowsShown] = useState<number>(initialHomeState.rowsShown);
  const loadMoreRef = useRef<HTMLDivElement | null>(null);
  const filtersMountedRef = useRef(false);
  const restoredScrollRef = useRef(false);
  const scrollYRef = useRef(initialHomeState.scrollY);
  const latestStateRef = useRef<HomePageState>(initialHomeState);

  useEffect(() => {
    const onResize = () => {
      const next = columnsForWidth(window.innerWidth);
      setColsPerRow((prev) => (prev === next ? prev : next));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!filtersMountedRef.current) {
      filtersMountedRef.current = true;
      return;
    }
    setRowsShown(4);
  }, [search, conditionFilter, languageFilter, categoryFilter, playerFilter, priceFilter, availability, sortBy]);

  useEffect(() => {
    const nextState: HomePageState = {
      search,
      conditionFilter,
      languageFilter,
      categoryFilter,
      playerFilter,
      priceFilter,
      availability,
      sortBy,
      rowsShown,
      scrollY: scrollYRef.current,
    };
    latestStateRef.current = nextState;
    saveHomePageState(nextState);
  }, [search, conditionFilter, languageFilter, categoryFilter, playerFilter, priceFilter, availability, sortBy, rowsShown]);

  useEffect(() => {
    let timer: number | undefined;
    const persistScroll = () => {
      scrollYRef.current = window.scrollY;
      latestStateRef.current = { ...latestStateRef.current, scrollY: window.scrollY };
      saveHomePageState(latestStateRef.current);
    };
    const onScroll = () => {
      scrollYRef.current = window.scrollY;
      window.clearTimeout(timer);
      timer = window.setTimeout(persistScroll, 150);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('scroll', onScroll);
      persistScroll();
    };
  }, []);

  useEffect(() => {
    if (loading || restoredScrollRef.current) return;
    restoredScrollRef.current = true;
    if (initialHomeState.scrollY > 0) {
      window.requestAnimationFrame(() => {
        window.scrollTo(0, initialHomeState.scrollY);
      });
    }
  }, [loading, initialHomeState.scrollY]);

  // Detail modal, inventory drawer, toast, animation
  const [detailGame, setDetailGame] = useState<Game | null>(null);
  const [selectedItems, setSelectedItems] = useState<SelectedGameItem[]>(() => loadSelectedFromStorage());
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; key: number } | null>(null);
  const [animPaused, setAnimPaused] = useState(prefersReducedMotion);
  const night = useNightMode();
  // Background music: one of three tracks picked at random per visit; muted until the user opts in.
  const [musicOn, setMusicOn] = useState(false);
  const bgmTrack = useMemo(() => BGM_TRACKS[Math.floor(Math.random() * BGM_TRACKS.length)], []);
  const bgmRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const audio = bgmRef.current;
    if (!audio) return;
    if (musicOn) {
      audio.volume = 0.35;
      audio.play().catch(() => setMusicOn(false));
    } else {
      audio.pause();
    }
  }, [musicOn]);
  const toastTimer = useRef<number | undefined>(undefined);

  const showToast = (text: string) => {
    setToast({ text, key: Date.now() });
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 1800);
  };
  useEffect(() => () => window.clearTimeout(toastTimer.current), []);

  const fetchData = async () => {
    setLoading(true);
    setError(null);
    try {
      const [gamesRes, settingsRes, rulesRes] = await Promise.all([
        fetch('/api/games', { headers: memberHeaders() }),
        fetch('/api/settings').catch(() => null),
        fetch('/api/rules/search').catch(() => null),
      ]);
      if (!gamesRes.ok) throw new Error(`Không thể tải danh sách game (${gamesRes.status})`);
      const gamesData = await gamesRes.json();
      setGames(Array.isArray(gamesData?.items) ? gamesData.items : []);
      if (settingsRes && settingsRes.ok) {
        const settingsData = await settingsRes.json();
        if (settingsData && typeof settingsData === 'object') setSettings(settingsData);
      }
      if (rulesRes && rulesRes.ok) {
        const rulesData = await rulesRes.json();
        setRulesCount(Array.isArray(rulesData?.items) ? rulesData.items.length : 0);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Đã xảy ra lỗi khi tải dữ liệu.');
    } finally {
      setLoading(false);
    }
  };

  // Reload when a member logs in or out: the server decides who sees member prices.
  useEffect(() => {
    fetchData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member.token]);

  useEffect(() => saveSelectedToStorage(selectedItems), [selectedItems]);

  // Escape closes modal first, then drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (detailGame) setDetailGame(null);
      else if (drawerOpen) setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [detailGame, drawerOpen]);

  // Lock page scroll while an overlay is open
  useEffect(() => {
    if (!detailGame && !drawerOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prev;
    };
  }, [detailGame, drawerOpen]);

  const filteredGames = useMemo(() => {
    const q = normalizeSearch(search);
    const list = games.filter((game) => {
      if (conditionFilter !== 'all' && game.condition !== conditionFilter) return false;
      if (languageFilter !== 'all' && languageOf(game) !== languageFilter) return false;
      if (!matchesCategory(game.category, categoryFilter)) return false;
      if (availability === 'in_stock' && game.stock <= 0) return false;
      if (availability === 'incoming' && !game.incoming) return false;
      if (!matchesPlayerFilter(game.players, playerFilter)) return false;
      const price = game.member_price ?? game.price;
      if (priceFilter === 'under_500k' && price >= 500_000) return false;
      if (priceFilter === '500k_1m' && (price < 500_000 || price > 1_000_000)) return false;
      if (priceFilter === 'over_1m' && price <= 1_000_000) return false;
      if (q) {
        const normName = normalizeSearch(game.name);
        if (q.length <= 2) {
          const words = normName.split(/[^a-z0-9]+/).filter(Boolean);
          if (!words.some((w) => w === q || w.startsWith(q))) return false;
        } else if (!normName.includes(q)) {
          return false;
        }
      }
      return true;
    });

    list.sort((a, b) => {
      switch (sortBy) {
        case 'price_asc':
          return (a.member_price ?? a.price) - (b.member_price ?? b.price);
        case 'price_desc':
          return (b.member_price ?? b.price) - (a.member_price ?? a.price);
        case 'bgg_desc':
          return (b.bgg_rating ?? -1) - (a.bgg_rating ?? -1);
        case 'name':
          return a.name.localeCompare(b.name, 'vi');
        case 'newest':
        default: {
          const timeA = a.created_at ? Date.parse(a.created_at) : 0;
          const timeB = b.created_at ? Date.parse(b.created_at) : 0;
          return timeA !== timeB ? timeB - timeA : b.id - a.id;
        }
      }
    });
    return list;
  }, [games, search, conditionFilter, languageFilter, categoryFilter, playerFilter, priceFilter, availability, sortBy]);

  const visibleGames = useMemo(
    () => filteredGames.slice(0, rowsShown * colsPerRow),
    [filteredGames, rowsShown, colsPerRow],
  );
  const remainingCount = Math.max(0, filteredGames.length - visibleGames.length);

  useEffect(() => {
    const el = loadMoreRef.current;
    if (!el || remainingCount <= 0 || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setRowsShown((r) => r + 4);
        }
      },
      { rootMargin: '250px 0px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [remainingCount, rowsShown]);

  // Showcase cabinet: games picked in Admin (in their order); placeholder covers until something is picked
  const showcaseGames = useMemo(() => {
    const byId = new Map(games.map((g) => [g.id, g]));
    return parseShowcaseIds(settings.showcase_game_ids)
      .map((id) => byId.get(id))
      .filter((g): g is Game => Boolean(g))
      .slice(0, PLACEHOLDER_SHOWCASE.length);
  }, [games, settings.showcase_game_ids]);

  const inStockCount = useMemo(() => games.filter((g) => g.stock > 0).length, [games]);
  // Only offer languages the shop actually has (English first).
  const languageOptions = useMemo(() => {
    const present = new Set(games.map(languageOf));
    const opts: [LanguageFilter, string][] = [['all', 'Tất cả']];
    for (const [code, lang] of Object.entries(LANGUAGES)) {
      if (present.has(code as Exclude<LanguageFilter, 'all'>)) opts.push([code as LanguageFilter, lang.name]);
    }
    return opts;
  }, [games]);
  const incomingCount = useMemo(() => games.filter((g) => g.incoming).length, [games]);

  const hasActiveFilters =
    search.trim() !== '' ||
    conditionFilter !== 'all' ||
    languageFilter !== 'all' ||
    categoryFilter !== 'all' ||
    playerFilter !== 'all' ||
    priceFilter !== 'all' ||
    availability !== 'all';

  const activeFilterCount = [
    conditionFilter !== 'all',
    languageFilter !== 'all',
    categoryFilter !== 'all',
    playerFilter !== 'all',
    priceFilter !== 'all',
    availability !== 'all',
    sortBy !== 'newest',
  ].filter(Boolean).length;

  const resetFilters = () => {
    setSearch('');
    setConditionFilter('all');
    setLanguageFilter('all');
    setCategoryFilter('all');
    setPlayerFilter('all');
    setPriceFilter('all');
    setAvailability('all');
  };

  const selectedIds = useMemo(() => new Set(selectedItems.map((item) => item.game.id)), [selectedItems]);

  const toggleSelectGame = (game: Game) => {
    if (selectedIds.has(game.id)) {
      setSelectedItems((prev) => prev.filter((item) => item.game.id !== game.id));
      showToast(`Đã bỏ “${game.name}”`);
    } else if (canSelect(game)) {
      setSelectedItems((prev) => [...prev, { game, quantity: 1 }]);
      showToast(game.incoming && game.stock <= 0 ? `Đặt trước “${game.name}”` : `+1 ITEM! “${game.name}” vào túi`);
    }
  };

  const updateQuantity = (gameId: number, delta: number) => {
    setSelectedItems((prev) =>
      prev
        .map((item) => {
          if (item.game.id !== gameId) return item;
          const maxStock = item.game.stock > 0 ? item.game.stock : 99;
          return { ...item, quantity: Math.min(maxStock, item.quantity + delta) };
        })
        .filter((item) => item.quantity > 0),
    );
  };

  const removeSelected = (gameId: number) => setSelectedItems((prev) => prev.filter((item) => item.game.id !== gameId));

  const clearSelected = () => {
    setSelectedItems([]);
    showToast('Đã dọn sạch túi đồ');
  };

  const totalCount = useMemo(() => selectedItems.reduce((sum, item) => sum + item.quantity, 0), [selectedItems]);
  const totalPrice = useMemo(
    () => selectedItems.reduce((sum, item) => sum + priceOf(item.game) * item.quantity, 0),
    [selectedItems, priceOf],
  );

  const shopName = settings.shop_name?.trim() || DEFAULT_SHOP_NAME;
  const selectionText = useMemo(
    () =>
      selectedItems.length
        ? formatSelectionText(selectedItems, shopName, priceOf, member.profile?.display_name)
        : '',
    [selectedItems, shopName, priceOf, member.profile],
  );
  const messengerUrl = useMemo(() => buildMessengerUrl(settings, selectionText), [settings, selectionText]);

  const handleCopyList = async (toastMsg = 'Đã sao chép danh sách!') => {
    if (selectedItems.length === 0) {
      showToast('Túi đồ đang trống');
      return;
    }
    const text = formatSelectionText(selectedItems, shopName, priceOf, member.profile?.display_name);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
      } catch {
        // ignore
      }
      textarea.remove();
    }
    if (toastMsg) showToast(toastMsg);
  };

  const goRules = (gameName?: string) =>
    onNavigate('/rules', gameName ? `?q=${encodeURIComponent(gameName)}` : '');

  return (
    <div className="nb-home min-h-screen">
      {/* HUD HEADER */}
      <SiteHeader
        route="/"
        onNavigate={onNavigate}
        actions={
          <button
            type="button"
            onClick={() => setDrawerOpen(true)}
            className="nb-pbtn flex items-center gap-2 bg-nb-gold px-3 py-2 text-xl text-nb-ink"
          >
            <i className="fa-solid fa-bag-shopping text-base" aria-hidden="true" />
            <span className="hidden sm:inline">Túi đồ</span>
            <span className="font-pixel text-[10px]">×{pad(totalCount)}</span>
          </button>
        }
      />

      {/* HERO: 16-bit animated scene */}
      <section className={`relative overflow-hidden ${night ? SKY_BG.night : SKY_BG.day}`}>
        <PixelCanvas mode="full" paused={animPaused} night={night} />
        <audio ref={bgmRef} src={bgmTrack} loop preload="none" />
        <button
          type="button"
          onClick={() => setMusicOn((on) => !on)}
          className="nb-pbtn absolute right-3 top-3 z-10 flex items-center gap-2 bg-nb-cream px-3 py-2 font-pixel text-[8px] text-nb-ink sm:right-4 sm:top-4"
          aria-label={musicOn ? 'Tắt nhạc nền' : 'Bật nhạc nền'}
          aria-pressed={musicOn}
          title={musicOn ? 'Tắt nhạc nền' : 'Bật nhạc nền'}
        >
          <i className={`fa-solid ${musicOn ? 'fa-volume-high' : 'fa-volume-xmark'} text-[13px] leading-none`} aria-hidden="true" />
        </button>

        <div className="relative mx-auto grid w-full max-w-7xl gap-10 px-4 pb-[300px] pt-14 sm:px-6 lg:grid-cols-[minmax(0,11fr)_minmax(0,10fr)] lg:items-stretch lg:gap-12 lg:px-8 lg:pb-[346px] lg:pt-12">
          <div className="lg:flex lg:flex-col lg:pt-5">
            <h1 className="sr-only">{shopName} × Donut &amp; Dragons</h1>

            <div className="nb-ppanel nb-pdrop mx-1 flex max-w-xl flex-col p-5 sm:p-6 lg:flex-1">
              <p className="font-pixel text-[10px] text-nb-amber">
                <NamBunMark />:
              </p>
              <p className="mt-2 font-vt text-[24px] leading-7 text-nb-ink sm:text-[26px]">
                {HERO_GREETING} <span className="nb-blink text-nb-amber">▼</span>
              </p>
              <div className="mt-5 flex flex-wrap gap-4">
                <a href="#shelf" className="nb-pbtn inline-flex items-center gap-2 bg-nb-amber px-5 py-3 text-2xl text-white">
                  ► Xem kệ game
                </a>
                <button
                  type="button"
                  onClick={() => goRules()}
                  className="nb-pbtn inline-flex items-center gap-2 bg-nb-cream px-5 py-3 text-2xl text-nb-ink"
                >
                  <i className="fa-solid fa-scroll text-base text-nb-moss" aria-hidden="true" /> Tìm luật chơi
                </button>
              </div>
              <div className="flex-1" aria-hidden="true" />
              <div className="mt-6 flex flex-wrap gap-x-6 gap-y-2 border-t-4 border-dotted border-[#E2CC9C] pt-4 font-pixel text-[9px] leading-4 sm:text-[10px]">
                <span>
                  GAMES <span className="text-nb-amber">{loading ? '--' : pad(games.length)}</span>
                </span>
                <span>
                  IN STOCK <span className="text-nb-moss">{loading ? '--' : pad(inStockCount)}</span>
                </span>
                <span>
                  COMING <span className="text-nb-leaf">{loading ? '--' : pad(incomingCount)}</span>
                </span>
                <button type="button" onClick={() => goRules()} className="hover:underline">
                  RULES PDF <span className="text-nb-sky">{loading || rulesCount === null ? '--' : pad(rulesCount)}</span>
                </button>
              </div>
            </div>
          </div>

          {/* showcase cabinet */}
          <div className="relative mx-auto flex w-full max-w-[560px] flex-col">
            <div className="relative z-10 mx-auto w-fit">
              <div className="flex justify-between px-8">
                <span className="h-5 w-1 bg-[#2A1A0E]" />
                <span className="h-5 w-1 bg-[#2A1A0E]" />
              </div>
              <div className="nb-wood-sign px-5 py-2 font-vt text-[26px] leading-none text-[#FFE3A8]">★ Những game hot mới về ★</div>
            </div>
            <span className="nb-blink pointer-events-none absolute -left-2 top-16 font-pixel text-sm text-nb-gold">✦</span>
            <span className="nb-blink pointer-events-none absolute -right-1 top-28 font-pixel text-xs text-white [animation-delay:.5s]">
              ✦
            </span>
            <div className="nb-cabinet nb-pdrop mt-4 flex flex-1 flex-col px-4 pt-8 sm:px-6">
              <div className="flex min-h-[120px] flex-1 items-end justify-center gap-3 sm:gap-4">
                {loading ? (
                  <p className="pb-6 font-vt text-2xl text-[#C9A27A]">LOADING…</p>
                ) : showcaseGames.length > 0 ? (
                  showcaseGames.map((g, i) => (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => setDetailGame(g)}
                      className={`${SHOWCASE_WIDTHS[i]} block transition-transform duration-150 hover:-translate-y-2`}
                      aria-label={`Xem ${g.name}`}
                    >
                      <ShowcaseBox index={i}>
                        <PixelCover src={g.image_url} alt={`Bìa hộp ${g.name}`} />
                      </ShowcaseBox>
                    </button>
                  ))
                ) : (
                  PLACEHOLDER_SHOWCASE.map((item, i) => (
                    <span key={item.name} className={`${SHOWCASE_WIDTHS[i]} block`} title={item.name}>
                      <ShowcaseBox index={i}>
                        <img src={item.src} alt={`Bìa hộp ${item.name}`} className="nb-pixel block h-full w-full" />
                      </ShowcaseBox>
                    </span>
                  ))
                )}
              </div>
              <div className="nb-plank -mx-4 h-6 sm:-mx-6" />
              <div className="flex justify-between py-2 font-pixel text-[8px] text-[#C9A27A]">
                <span>P1 ▸ PICK A BOX</span>
                <span className="nb-blink">PRESS START</span>
              </div>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={() => setAnimPaused((p) => !p)}
          className="nb-pbtn absolute bottom-3 right-3 z-10 flex items-center gap-2 bg-nb-cream px-3 py-2 font-pixel text-[8px] text-nb-ink sm:bottom-4 sm:right-4"
          aria-label={animPaused ? 'Chạy hoạt cảnh' : 'Tạm dừng hoạt cảnh'}
        >
          <i className={`fa-solid ${animPaused ? 'fa-play' : 'fa-pause'}`} aria-hidden="true" />
          <span>{animPaused ? 'PLAY' : 'PAUSE'}</span>
        </button>
      </section>

      <div className="nb-soil h-4" />

      <main className="nb-checker">
        <div className="mx-auto w-full max-w-7xl px-4 pb-20 pt-8 sm:px-6 lg:px-8">
          {/* FILTER MENU */}
          <section className="nb-ppanel nb-pdrop relative z-30 mx-1 p-4 sm:p-5 md:sticky md:top-[118px] lg:top-[76px]" aria-label="Bộ lọc">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
              <div className="flex items-center gap-4 lg:flex-1">
              <label className="relative min-w-0 flex-1">
                <span className="sr-only">Tìm boardgame</span>
                <i
                  className="fa-solid fa-magnifying-glass pointer-events-none absolute left-4 top-1/2 -translate-y-1/2 text-sm text-nb-ink2"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Tìm game…"
                  className="nb-ptag w-full py-2.5 pl-11 pr-4 font-vt text-2xl text-nb-ink outline-none placeholder:text-nb-ink2/60 focus:bg-white"
                />
              </label>
              <button
                type="button"
                onClick={() => setFiltersOpen((open) => !open)}
                aria-expanded={filtersOpen}
                aria-controls="nb-filter-rows"
                className={`nb-pbtn flex shrink-0 items-center gap-2 px-3 py-2.5 text-xl md:hidden ${
                  filtersOpen ? 'bg-nb-amber text-white' : 'bg-nb-cream text-nb-ink'
                }`}
              >
                <i className="fa-solid fa-sliders text-sm" aria-hidden="true" />
                Lọc
                {activeFilterCount > 0 && <span className="font-pixel text-[9px]">{pad(activeFilterCount)}</span>}
              </button>
              </div>
              <div
                id="nb-filter-rows"
                className={`${filtersOpen ? 'grid' : 'hidden'} grid-cols-1 gap-4 min-[420px]:grid-cols-2 md:flex md:flex-wrap md:items-center`}
              >
                <div className="relative">
                  <select
                    aria-label="Khoảng giá"
                    value={priceFilter}
                    onChange={(e) => setPriceFilter(e.target.value as PriceFilter)}
                    className="nb-ptag w-full py-2.5 pl-4 pr-9 text-xl text-nb-ink outline-none md:w-auto"
                  >
                    <option value="all">Giá: Tất cả</option>
                    <option value="under_500k">Dưới 500.000₫</option>
                    <option value="500k_1m">500.000₫ – 1.000.000₫</option>
                    <option value="over_1m">Trên 1.000.000₫</option>
                  </select>
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-pixel text-[8px]">▼</span>
                </div>
                <div className="relative">
                  <select
                    aria-label="Sắp xếp"
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value as SortOption)}
                    className="nb-ptag w-full py-2.5 pl-4 pr-9 text-xl text-nb-ink outline-none md:w-auto"
                  >
                    <option value="newest">Sắp xếp: Mới nhất</option>
                    <option value="price_asc">Giá: thấp → cao</option>
                    <option value="price_desc">Giá: cao → thấp</option>
                    <option value="bgg_desc">Điểm BGG cao nhất</option>
                    <option value="name">Tên A → Z</option>
                  </select>
                  <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-pixel text-[8px]">▼</span>
                </div>
              </div>
            </div>
            <div className={`${filtersOpen ? 'block' : 'hidden'} md:block`}>
            <div className={FILTER_ROW}>
              <PillGroup<CategoryFilter>
                label="Thể loại"
                value={categoryFilter}
                options={CATEGORY_TAGS}
                onChange={setCategoryFilter}
              />
            </div>
            <div className={FILTER_ROW}>
              <PillGroup<ConditionFilter>
                label="Tình trạng"
                value={conditionFilter}
                options={[['all', 'Tất cả'], ['new', 'Mới'], ['used', 'Used']]}
                onChange={setConditionFilter}
              />
              <Divider />
              <PillGroup<PlayerFilter>
                label="Người chơi"
                value={playerFilter}
                options={[['all', 'Tất cả'], ['1-2', '1–2'], ['3-4', '3–4'], ['5+', '5+']]}
                onChange={setPlayerFilter}
              />
              <Divider />
              <PillGroup<AvailabilityFilter>
                label="Kho"
                value={availability}
                options={[['all', 'Tất cả'], ['in_stock', 'Còn hàng'], ['incoming', 'Đang về']]}
                onChange={setAvailability}
              />
            </div>
            {languageOptions.length > 2 && (
              <div className={FILTER_ROW}>
                <PillGroup<LanguageFilter>
                  label="Ngôn ngữ"
                  value={languageFilter}
                  options={languageOptions}
                  onChange={setLanguageFilter}
                />
              </div>
            )}
            </div>
          </section>

          {/* MAIN SHELF */}
          <section id="shelf" className="scroll-mt-60 pt-12" aria-labelledby="shelf-heading">
            <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
              <div>
                <p className="font-pixel text-[10px] text-nb-amber">STAGE 1-1 ▸ MAIN SHELF</p>
                <h2 id="shelf-heading" className="mt-2 font-vt text-5xl leading-none text-nb-ink sm:text-6xl">
                  Kệ trưng bày chính
                </h2>
              </div>
              <p role="status" className="nb-ppanel mx-1 px-3 py-1 font-vt text-2xl">
                {loading ? 'LOADING…' : error ? 'ERROR' : `${pad(filteredGames.length)} / ${pad(games.length)} game`}
              </p>
            </div>

            {loading ? (
              <div className="grid grid-cols-2 gap-3 px-1 sm:gap-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                {Array.from({ length: 10 }).map((_, i) => (
                  <div key={i} className="nb-pcard animate-pulse p-2">
                    <div className="aspect-square w-full bg-[#E2D6BC]" />
                    <div className="mt-2 h-5 w-3/4 bg-[#E2D6BC]" />
                    <div className="mt-1.5 h-4 w-1/2 bg-[#EBDBB6]" />
                    <div className="mt-2 h-8 w-full bg-[#E2D6BC]" />
                  </div>
                ))}
              </div>
            ) : error ? (
              <div className="nb-ppanel mx-1 px-6 py-14 text-center">
                <p className="font-pixel text-sm text-nb-berry">CONNECTION LOST</p>
                <h3 className="mt-4 font-vt text-3xl">{error}</h3>
                <button type="button" onClick={fetchData} className="nb-pbtn mt-6 bg-nb-amber px-5 py-3 text-2xl text-white">
                  ► Thử lại
                </button>
              </div>
            ) : filteredGames.length === 0 ? (
              <div className="nb-ppanel mx-1 px-6 py-14 text-center">
                <p className="font-pixel text-sm text-nb-berry">GAME OVER?</p>
                <h3 className="mt-4 font-vt text-4xl">
                  {games.length ? 'Không tìm thấy game phù hợp' : 'Kệ game đang trống'}
                </h3>
                {games.length > 0 && (
                  <p className="mt-1 font-vt text-xl text-nb-ink2">Thử bỏ bớt bộ lọc hoặc tìm bằng một tên khác xem sao.</p>
                )}
                {hasActiveFilters && (
                  <button type="button" onClick={resetFilters} className="nb-pbtn mt-6 bg-nb-amber px-5 py-3 text-2xl text-white">
                    ► Thử lại
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 px-1 sm:gap-5 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                  {visibleGames.map((game) => {
                  const sel = selectedIds.has(game.id);
                  const out = !canSelect(game);
                  const preorder = Boolean(game.incoming) && game.stock <= 0;
                  return (
                    <article key={game.id} className="nb-pcard group flex flex-col">
                      <div className="relative p-2 pb-0">
                        <button
                          type="button"
                          onClick={() => setDetailGame(game)}
                          className="block w-full bg-nb-ink p-[3px]"
                          aria-label={`Chi tiết ${game.name}`}
                        >
                          <span className="block aspect-square overflow-hidden">
                            <GameImage
                              src={game.image_url}
                              alt={`Bìa hộp ${game.name}`}
                              className={`nb-pixel h-full w-full transition-transform duration-300 group-hover:scale-105 ${out ? 'opacity-70 grayscale' : ''}`}
                            />
                          </span>
                        </button>
                        <span className="absolute left-3.5 top-3.5">
                          <StatusBadge game={game} />
                        </span>
                        {sel && <span className="nb-pbadge absolute right-3.5 top-3.5 bg-nb-gold text-nb-ink">★</span>}
                        {languageOf(game) !== 'en' && (
                          <span
                            className="nb-pbadge absolute bottom-1.5 left-3.5 bg-nb-sky text-white"
                            title={LANGUAGES[languageOf(game)].name}
                          >
                            {LANGUAGES[languageOf(game)].code}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-1 flex-col px-2.5 pb-2.5 pt-1.5">
                        <button
                          type="button"
                          onClick={() => setDetailGame(game)}
                          className="text-left"
                          title={game.name}
                        >
                          <h3 className="line-clamp-1 font-vt text-[21px] leading-6 text-nb-ink sm:text-[23px]">{game.name}</h3>
                        </button>
                        {game.category && (
                          <p className="line-clamp-1 font-vt text-[16px] leading-5 text-nb-ink2 sm:text-[17px]" title={game.category}>
                            {game.category}
                          </p>
                        )}
                        <div className="flex gap-x-2.5 overflow-hidden whitespace-nowrap font-vt text-[16px] leading-5 text-nb-ink2 sm:text-[17px]">
                          {game.players && (
                            <span>
                              <i className="fa-solid fa-user-group mr-1 text-[10px] text-nb-moss" aria-hidden="true" />
                              {game.players.replace(' người', '')}
                            </span>
                          )}
                          {game.playtime && (
                            <span className="hidden sm:inline">
                              <i className="fa-solid fa-hourglass-half mr-1 text-[10px] text-nb-sky" aria-hidden="true" />
                              {game.playtime.replace(' phút', '′')}
                            </span>
                          )}
                          {game.bgg_rating != null && (
                            <span>
                              <i className="fa-solid fa-star mr-1 text-[10px] text-nb-amber" aria-hidden="true" />
                              {Number(game.bgg_rating).toFixed(1)}
                            </span>
                          )}
                        </div>
                        {game.incoming && (
                          <p className="line-clamp-1 font-vt text-[16px] leading-5 text-nb-moss">
                            ► Về{game.incoming_eta ? `: ${game.incoming_eta}` : ' sớm'}
                          </p>
                        )}
                        {/* Price and the select button share one row to keep the card short. */}
                        <div className="mt-auto flex items-end justify-between gap-2 pt-1.5">
                          <div className="min-w-0">
                            {game.member_price != null && (
                              <p className="font-vt text-[15px] leading-4 text-[#8A7F99] line-through">{formatVND(game.price)}</p>
                            )}
                            <p className="nb-price truncate font-vt text-[22px] leading-7 sm:text-[26px]">
                              {game.member_price != null && (
                                <i className="fa-solid fa-star mr-1 text-[12px] text-nb-amber" aria-label="Giá hội viên" />
                              )}
                              {formatVND(game.member_price ?? game.price)}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={out && !sel}
                            onClick={() => toggleSelectGame(game)}
                            aria-label={
                              sel ? `Bỏ chọn ${game.name}` : out ? 'Hết hàng' : preorder ? `Đặt trước ${game.name}` : `Chọn ${game.name}`
                            }
                            title={sel ? 'Bỏ chọn' : out ? 'Hết hàng' : preorder ? 'Đặt trước' : 'Chọn game'}
                            className={`nb-pbtn shrink-0 whitespace-nowrap px-3 py-1 text-[20px] leading-6 sm:px-2.5 ${
                              sel
                                ? 'bg-nb-moss text-white'
                                : out
                                  ? 'bg-[#E2D6BC] text-nb-ink2'
                                  : preorder
                                    ? 'bg-nb-leaf text-white'
                                    : 'bg-nb-amber text-white'
                            }`}
                          >
                            {sel ? (
                              '✓'
                            ) : out ? (
                              'Hết'
                            ) : (
                              <>
                                +<span className="hidden sm:inline"> {preorder ? 'Đặt' : 'Chọn'}</span>
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
                </div>
                {remainingCount > 0 && (
                  <div ref={loadMoreRef} className="mt-10 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setRowsShown((r) => r + 4)}
                      className="nb-pbtn bg-nb-amber px-8 py-3 font-vt text-2xl text-white sm:text-3xl"
                    >
                      ▼ Xem thêm ({remainingCount} game nữa)
                    </button>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      </main>

      {/* FOOTER with walking parade */}
      <SiteFooter paused={animPaused} />

      {/* FLOATING INVENTORY BAR */}
      {selectedItems.length > 0 && !drawerOpen && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-6">
          <div className="nb-pdialog pointer-events-auto flex w-full max-w-xl items-center gap-4 px-4 py-3">
            <div className="flex gap-1.5">
              {selectedItems.slice(0, 4).map(({ game }) => (
                <span key={game.id} className="block h-10 w-10 bg-white p-[2px]">
                  <GameImage src={game.image_url} alt="" className="nb-pixel h-full w-full" />
                </span>
              ))}
            </div>
            <p className="flex-1 font-vt text-2xl leading-6">
              ITEM × <span className="text-nb-gold">{pad(totalCount)}</span>{' '}
              <span className="hidden text-[#9FB4F0] sm:inline">· {formatVND(totalPrice)}</span>
            </p>
            <button type="button" onClick={() => setDrawerOpen(true)} className="nb-pbtn bg-nb-gold px-4 py-2 text-xl text-nb-ink">
              Mở túi
            </button>
          </div>
        </div>
      )}

      {/* DETAIL MODAL (RPG dialog) */}
      {detailGame && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#0E0C1A]/75 p-5"
          role="dialog"
          aria-modal="true"
          aria-labelledby="nb-detail-title"
          onClick={() => setDetailGame(null)}
        >
          <div className="nb-pdialog relative max-h-[88vh] w-full max-w-4xl overflow-y-auto" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setDetailGame(null)}
              aria-label="Đóng"
              className="nb-pbtn absolute right-4 top-4 z-10 grid h-10 w-10 place-items-center bg-nb-berry text-lg text-white"
            >
              <i className="fa-solid fa-xmark" aria-hidden="true" />
            </button>
            <div className="grid gap-7 p-6 sm:p-8 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
              <div>
                <div className="mx-auto max-w-[260px] bg-white p-1 md:max-w-none">
                  <div className="aspect-square overflow-hidden bg-nb-ink">
                    <GameImage src={detailGame.image_url} alt={`Bìa hộp ${detailGame.name}`} className="nb-pixel h-full w-full" />
                  </div>
                </div>
                <p className="mt-3 font-pixel text-[8px] text-[#9FB4F0]">
                  ► ITEM #{String(detailGame.id).padStart(3, '0')} · <NamBunMark /> SHOP
                </p>
                <dl className="mt-4 space-y-2 font-vt text-xl">
                  <SpecRow label="► NGƯỜI CHƠI">
                    {detailGame.players
                      ? detailGame.players.includes('người')
                        ? detailGame.players
                        : `${detailGame.players} người`
                      : '—'}
                  </SpecRow>
                  <SpecRow label="► THỜI GIAN">{detailGame.playtime || '—'}</SpecRow>
                  <SpecRow label="► ĐIỂM BGG">
                    {detailGame.bgg_rating != null ? (
                      <>
                        {Array.from({ length: 10 }, (_, i) => (
                          <span
                            key={i}
                            className={`inline-block h-3 w-3 ${i < Math.round(Number(detailGame.bgg_rating)) ? 'bg-nb-gold' : 'bg-[#3A4C8F]'}`}
                          />
                        ))}
                        <span className="ml-2 text-nb-gold">{Number(detailGame.bgg_rating).toFixed(1)}</span>
                      </>
                    ) : (
                      '—'
                    )}
                  </SpecRow>
                  {detailGame.bgg_weight != null && (
                    <SpecRow label="► ĐỘ KHÓ">{`${Number(detailGame.bgg_weight).toFixed(1)} / 5`}</SpecRow>
                  )}
                  <SpecRow label="► TÌNH TRẠNG">{detailGame.condition === 'new' ? 'Mới nguyên seal' : 'Đã qua sử dụng'}</SpecRow>
                  <SpecRow label="► NGÔN NGỮ">{getGameLanguage(detailGame)}</SpecRow>
                  {detailGame.incoming && (
                    <SpecRow label="► DỰ KIẾN VỀ">{detailGame.incoming_eta || 'Đang cập nhật'}</SpecRow>
                  )}
                </dl>
              </div>
              <div className="flex flex-col pr-0 md:pr-6">
                <div className="flex flex-wrap gap-3 pl-0.5 pt-1">
                  <StatusBadge game={detailGame} />
                  {detailGame.category && (
                    <span className="nb-pbadge bg-nb-cream text-nb-ink">{detailGame.category.toUpperCase()}</span>
                  )}
                  {detailGame.stock > 0 && <span className="nb-pbadge bg-nb-gold text-nb-ink">STOCK {pad(detailGame.stock)}</span>}
                  <span className="nb-pbadge bg-nb-sky font-vt text-[15px] text-white">
                    {LANGUAGES[languageOf(detailGame)].name.toUpperCase()}
                  </span>
                </div>
                <h3 id="nb-detail-title" className="mt-4 font-vt text-[44px] leading-[40px]">
                  {detailGame.name}
                </h3>
                {detailGame.member_price != null ? (
                  <div className="mt-3">
                    <p className="font-pixel text-[9px] text-nb-gold">★ GIÁ HỘI VIÊN</p>
                    <p className="mt-1 font-vt text-[42px] leading-none text-nb-gold">{formatVND(detailGame.member_price)}</p>
                    <p className="mt-1 font-vt text-2xl leading-none text-[#B8B2D0] line-through">
                      {formatVND(detailGame.price)}
                    </p>
                  </div>
                ) : (
                  <p className="mt-3 font-vt text-[42px] leading-none text-nb-gold">{formatVND(detailGame.price)}</p>
                )}
                <p className="mt-3 whitespace-pre-line font-vt text-[22px] leading-6 text-[#E4E9FF]">
                  {detailGame.description?.trim() || 'Chưa có mô tả cho game này.'}
                </p>
                <div className="mt-7 flex flex-wrap gap-4 pl-1">
                  <button
                    type="button"
                    disabled={!canSelect(detailGame) && !selectedIds.has(detailGame.id)}
                    onClick={() => toggleSelectGame(detailGame)}
                    className={`nb-pbtn px-5 py-3 text-2xl ${
                      selectedIds.has(detailGame.id)
                        ? 'bg-nb-moss text-white'
                        : detailGame.stock > 0
                          ? 'bg-nb-gold text-nb-ink'
                          : detailGame.incoming
                            ? 'bg-nb-leaf text-white'
                            : 'bg-[#8A8FB0] text-[#E4E9FF]'
                    }`}
                  >
                    {selectedIds.has(detailGame.id)
                      ? '✓ Đã trong túi — bỏ chọn'
                      : detailGame.stock > 0
                        ? '► Chọn game này'
                        : detailGame.incoming
                          ? '► Đặt trước game này'
                          : 'Tạm hết hàng'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const name = detailGame.name;
                      setDetailGame(null);
                      goRules(name);
                    }}
                    className="nb-pbtn inline-flex items-center gap-2 bg-nb-cream px-5 py-3 text-2xl text-nb-ink"
                  >
                    <i className="fa-solid fa-file-pdf text-base text-nb-berry" aria-hidden="true" /> Luật chơi
                  </button>
                  {detailGame.bgg_url && (
                    <a
                      href={detailGame.bgg_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="nb-pbtn inline-flex items-center gap-2 bg-nb-sky px-5 py-3 text-2xl text-white"
                    >
                      BGG <i className="fa-solid fa-arrow-up-right-from-square text-sm" aria-hidden="true" />
                    </a>
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* INVENTORY DRAWER */}
      {drawerOpen && (
        <div className="fixed inset-0 z-50 flex justify-end bg-[#0E0C1A]/60" onClick={() => setDrawerOpen(false)}>
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Túi đồ đã chọn"
            className="nb-drawer-enter flex h-full w-full max-w-md flex-col border-l-4 border-white bg-nb-plum text-white"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b-4 border-nb-ink px-6 py-5">
              <div>
                <p className="font-pixel text-[10px] text-nb-gold">INVENTORY</p>
                <h3 className="mt-1 font-vt text-4xl leading-none">Túi đồ đã chọn</h3>
              </div>
              <button
                type="button"
                onClick={() => setDrawerOpen(false)}
                aria-label="Đóng túi đồ"
                className="nb-pbtn grid h-10 w-10 place-items-center bg-nb-berry text-lg text-white"
              >
                <i className="fa-solid fa-xmark" aria-hidden="true" />
              </button>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto px-6 py-6">
              {selectedItems.length === 0 ? (
                <div className="px-2 py-14 text-center">
                  <p className="font-pixel text-[10px] text-nb-gold">EMPTY SLOT</p>
                  <div className="mx-auto mt-5 grid w-fit grid-cols-3 gap-3">
                    {Array.from({ length: 6 }).map((_, i) => (
                      <span key={i} className="block h-12 w-12 border-4 border-dashed border-[#4A4370]" />
                    ))}
                  </div>
                  <p className="mt-5 font-vt text-2xl">Túi đồ còn trống</p>
                  <p className="mt-1 font-vt text-lg text-[#B8B2D0]">Bấm “+ Chọn game” trên kệ để nhặt hộp vào túi.</p>
                </div>
              ) : (
                selectedItems.map(({ game, quantity }, i) => {
                  const maxStock = game.stock > 0 ? game.stock : 99;
                  return (
                    <div key={game.id} className="nb-ppanel mx-1 flex items-center gap-3 p-2.5 text-nb-ink">
                      <span className="font-pixel text-[8px] text-nb-ink2">{pad(i + 1)}</span>
                      <span className="block h-16 w-16 shrink-0 bg-nb-ink p-[2px]">
                        <GameImage src={game.image_url} alt={game.name} className="nb-pixel h-full w-full" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-vt text-2xl leading-6">{game.name}</p>
                        <p className="font-vt text-lg leading-5 text-nb-ink2">
                          {game.players ? `${game.players} người · ` : ''}
                          {game.condition === 'new' ? 'Mới' : 'Used'}
                          {game.incoming && game.stock <= 0 && <span className="text-nb-moss"> · Đặt trước</span>}
                        </p>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => updateQuantity(game.id, -1)}
                              aria-label={`Giảm số lượng ${game.name}`}
                              className="nb-pbtn grid h-6 w-6 place-items-center bg-nb-cream text-lg text-nb-ink"
                            >
                              −
                            </button>
                            <span className="min-w-[1.5rem] text-center font-pixel text-[9px]">{pad(quantity)}</span>
                            <button
                              type="button"
                              disabled={quantity >= maxStock}
                              onClick={() => updateQuantity(game.id, 1)}
                              aria-label={`Tăng số lượng ${game.name}`}
                              className="nb-pbtn grid h-6 w-6 place-items-center bg-nb-cream text-lg text-nb-ink disabled:opacity-40"
                            >
                              +
                            </button>
                          </div>
                          <p className="nb-price font-vt text-2xl leading-6">{formatVND(priceOf(game) * quantity)}</p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => removeSelected(game.id)}
                        aria-label={`Bỏ ${game.name}`}
                        className="nb-pbtn mr-1 grid h-9 w-9 shrink-0 place-items-center bg-nb-berry text-sm text-white"
                      >
                        <i className="fa-solid fa-trash-can" aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="border-t-4 border-nb-ink bg-[#221D3A] px-6 py-5">
              <div className="flex items-center justify-between">
                <span className="font-vt text-xl text-[#B8B2D0]">TỔNG ({pad(totalCount)} game)</span>
                <span className="font-vt text-4xl leading-none text-nb-gold">{formatVND(totalPrice)}</span>
              </div>
              <div className="mt-5 grid grid-cols-1">
                {messengerUrl ? (
                  <a
                    href={messengerUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={() => {
                      if (selectedItems.length) handleCopyList('');
                    }}
                    className="nb-pbtn inline-flex items-center justify-center gap-2 bg-nb-sky px-4 py-3 text-2xl text-white"
                  >
                    <i className="fa-brands fa-facebook-messenger text-base" aria-hidden="true" /> Nhắn shop
                  </a>
                ) : (
                  <button
                    type="button"
                    disabled
                    title="Chưa cấu hình Messenger trong cài đặt"
                    className="nb-pbtn inline-flex items-center justify-center gap-2 bg-[#4A4370] px-4 py-3 text-2xl text-[#8A84A8]"
                  >
                    <i className="fa-brands fa-facebook-messenger text-base" aria-hidden="true" /> Nhắn shop
                  </button>
                )}
              </div>
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  onClick={clearSelected}
                  className="mt-4 w-full text-center font-vt text-lg text-[#B8B2D0] underline decoration-dotted underline-offset-4 hover:text-nb-gold"
                >
                  Bỏ chọn tất cả
                </button>
              )}
            </div>
          </aside>
        </div>
      )}

      {/* TOAST */}
      {toast && (
        <div
          key={toast.key}
          role="status"
          className="nb-ppanel nb-pop pointer-events-none fixed left-1/2 top-24 z-[70] flex w-max max-w-[calc(100vw-2.5rem)] -translate-x-1/2 items-center gap-2 px-4 py-2 font-vt text-2xl text-nb-ink"
        >
          <span className="text-nb-amber">★</span>
          <span>{toast.text}</span>
        </div>
      )}
    </div>
  );
}

function ShowcaseBox({ index, children }: { index: number; children: ReactNode }) {
  return (
    <span
      className="nb-bob block bg-nb-ink p-[3px] shadow-[4px_4px_0_#2A1408]"
      style={{ animationDelay: `${index * 0.35}s` }}
    >
      <span className="block aspect-square overflow-hidden">{children}</span>
    </span>
  );
}

function SpecRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center gap-3">
      <dt className="w-32 shrink-0 text-[#9FB4F0]">{label}</dt>
      <dd className="flex items-center gap-1">{children}</dd>
    </div>
  );
}
