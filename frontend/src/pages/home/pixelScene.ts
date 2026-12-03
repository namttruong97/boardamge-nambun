// 16-bit scene engine ported from the UX Pilot "Boardgame Nam Bun - Trang chu" v5 design.
// Sprites are drawn on a low-res canvas and scaled up with pixelated rendering.

type Sprite = HTMLCanvasElement;
type SceneMode = 'full' | 'strip';

const PAL: Record<string, string> = {
  k: '#1E1A2E', w: '#FFFFFF', c: '#F2E8D5', s: '#F2C39B', S: '#D9946A', h: '#7A4A2A', H: '#4E2E16', g: '#4E8A3A', G: '#355E28',
  b: '#3B6FB6', B: '#2A4F86', r: '#C8432F', R: '#8E2A1E', o: '#E07A2E', O: '#A8521C', y: '#F6C445', Y: '#C9952A', e: '#C9CED6', E: '#8A94A2',
  u: '#6FB7E6', U: '#3A7FB8', n: '#B86B3A', N: '#7E4220', m: '#E3A15A', p: '#F2A7C3', P: '#C75A8A', d: '#3B2A2A', t: '#D9A066',
  v: '#5C5384', V: '#352E52', x: '#FF7A6A', l: '#FFE9A8', L: '#FFB347',
};

/** Night tint: darken + shift toward moonlit blue, keeping transparency. */
const NIGHT_TINT = 'rgba(14, 18, 52, 0.62)';
const NIGHT_SPRITE_TINT = 'rgba(18, 22, 60, 0.42)';

function tinted(src: HTMLCanvasElement, color: string): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = src.width;
  c.height = src.height;
  const g = c.getContext('2d')!;
  g.drawImage(src, 0, 0);
  g.globalCompositeOperation = 'source-atop';
  g.fillStyle = color;
  g.fillRect(0, 0, c.width, c.height);
  return c;
}

function sprite(rows: string[], rim?: string): Sprite {
  const w = Math.max(...rows.map((r) => r.length));
  const h = rows.length;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const x = cv.getContext('2d')!;
  rows.forEach((r, j) =>
    [...r].forEach((ch, i) => {
      if (PAL[ch]) {
        const lit = rim && ch === 'k' && (j === 0 || !PAL[rows[j - 1][i] ?? '.']);
        x.fillStyle = lit ? rim : PAL[ch];
        x.fillRect(i, j, 1, 1);
      }
    }),
  );
  return cv;
}

function flip(cv: Sprite): Sprite {
  const c = document.createElement('canvas');
  c.width = cv.width;
  c.height = cv.height;
  const x = c.getContext('2d')!;
  x.translate(cv.width, 0);
  x.scale(-1, 1);
  x.drawImage(cv, 0, 0);
  return c;
}

const walk = (body: string[], a: string[], b: string[]): Sprite[] => [sprite(body.concat(a)), sprite(body.concat(b))];

function rng(seed: number) {
  return function () {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeCloud(w: number, h: number): Sprite {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const fill = new Set<string>();
  const blobs: Array<[number, number, number]> = [
    [w * 0.3, h * 0.62, h * 0.38], [w * 0.55, h * 0.45, h * 0.48], [w * 0.75, h * 0.65, h * 0.32],
    [w * 0.15, h * 0.72, h * 0.25], [w * 0.88, h * 0.75, h * 0.22],
  ];
  blobs.forEach(([cx, cy, r]) => {
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r && y < h - 1) fill.add(x + ',' + y);
  });
  fill.forEach((p) => {
    const [x, y] = p.split(',').map(Number);
    g.fillStyle = y > h * 0.68 ? '#D4EAF6' : !fill.has(x + ',' + (y - 1)) ? '#FFFFFF' : '#F4FAFD';
    g.fillRect(x, y, 1, 1);
  });
  return c;
}

interface SpriteBank {
  SPR: Record<string, Sprite[]>;
  FLIP: Record<string, Sprite[]>;
  MUSH: Sprite;
  CLOUDS: Sprite[];
  /** Night variants: moonlit-tinted sprites, bats instead of birds, dim clouds, lantern frames. */
  NSPR: Record<string, Sprite[]>;
  NFLIP: Record<string, Sprite[]>;
  NCLOUDS: Sprite[];
  LANTERN: Sprite[];
}

let bank: SpriteBank | null = null;

function getBank(): SpriteBank {
  if (bank) return bank;
  const SPR: Record<string, Sprite[]> = {
    traveler: walk(
      ['....kkkk....', '...khhhhk...', '..khhhhhhk..', '.kHHHHHHHHHk', '...kssssk...', '...kskssk...', '...kHHHHsk..', '....kssk....',
        '..NNkggggk..', '.NnnkgggggK.', '.Nnnkggggsk.', '.NnnkgggGk..', '..NNkgggGk..', '....kbbbbk..', '....kbbBbk..', '....kbbBbk..'],
      ['...kbbkbbk..', '..kbbk.kbbk.', '..kBk...kBk.', '.kHHk...kHHk'],
      ['....kbbbk...', '....kbBbk...', '....kbBbk...', '...kHHHHk...'],
    ),
    girl: walk(
      ['...kkkk...', '..krrrrk..', '.krrrrrrk.', '.krsssssk.', '.krsksskk.', '..ksssskY.', '...kssk.Y.', '..krrcrrk.',
        '.krrcccrrk', '.skrwwwrks', '..kwwwwwk.', '..kbwwwbk.', '.kbbbbbbbk', '.kBBBBBBBk'],
      ['..ks..sk..', '.kk....kk.'],
      ['...kssk...', '...kkkk...'],
    ),
    goat: walk(
      ['..k.......k..', '.kOk.....kOk.', '..kOk...kOk..', '...kokkkok...', 'okkoooooookko', '..kowkoowkk..', '..koooooook..', '..kowwwwwok..',
        '...kooooook..', '....kooook...', '..kokyyyyk...', '.kookyYYyhhhh', '.koookyyk....', '..kookkk.....', '...koooook...', '...koOOook...'],
      ['..kok..kok...', '.kOk....kOk..'],
      ['...kok.kok...', '...kOk.kOk...'],
    ),
    wizard: walk(
      ['.....kk......', '....khhk.....', '...khhhk.....', '..khhhhhk....', 'kHHHHHHHHHk.Y', '...ksssk....h', '...kskssk...h', '..keeeeeek..h',
        '..keeeeeeek.h', '.kEeeeeeeekSh', '.kEeeeeeeek.h', '.kEEeeeeeek.h', '.khhheeehhk.h', '.khhhhhhhhk.h', '.khhhhhhhhk.h', '.khhhhhhhhk.h'],
      ['..kHk..kHk..h', '.kkk....kkk.h'],
      ['...kHk.kHk..h', '...kkk.kkk..h'],
    ),
    goose: walk(
      ['.......kkk...', '......kwwwk..', '......kwkwkoo', '......kwwwkoo', '.......kwwk..', 'k......kwwk..', 'kwk...kwwwk..', 'kwwkkkwwwwwk.',
        '.kwwweewwwwk.', '..kwwwwwwwk..', '...kkkkkkk...'],
      ['....ko..ko...', '...oo..oo....'],
      ['.....koko....', '.....oooo....'],
    ),
    robot: walk(
      ['.....k.....', '.....y.....', '....knk....', '...knnnk...', '..knmmnnk..', '.knmnnnnnk.', '.knkknkknk.', '.knkknkknk.',
        '.knnnnnnnk.', '.kNnnnnnNk.', '..kkkkkkk..', '...knnnk...', '..knyynnk..', '.knkyynknk.', '.nk.kNNk.kn', '....kNNk...'],
      ['...kN.kN...', '..kNN..kNN.'],
      ['....kNNk...', '...kNNNNk..'],
    ),
    cat: walk(
      ['.........k.k.', 'k.......kkkkk', 'k.......kykyk', '.k.....kkkkkk', '.kkkkkkkkkkk.', '..kkkkkkkkk..'],
      ['..k.k...k.k..'],
      ['...k.k.k.k...'],
    ),
    calico: walk(
      ['........k...k...', '.......kok.kdk..', '.......koowddk..', '.......kwkwwkk...', '.......kwwwwkpPp.', 'k......kkwwwkpkp.',
        'kok....kkwwk.pp..', '.kokkkkkwwwk.....', '..koooddwwwk.....', '..kwwddwwwwk.....', '..kwwwwwwwwk.....'],
      ['..kw.k...kw.k...'],
      ['...kwk..kwk.....'],
    ),
    shiba: walk(
      ['............k..k.', '...........kdk.kdk', '...........kdddddk', '..kk.......kdkdddk', '.ktdk......ktttttkk',
        '.kddk.....kdtccctk.', '..kdk.kkkkddddcckk.', '...kddddddddddck...', '...kddddddddddck...', '...ktddddddddttk...'],
      ['...ktk....ktk.....', '..ktk......ktk....'],
      ['....ktk..ktk......', '....ktk..ktk......'],
    ),
    bird: [
      sprite(['U......U..', '.uU..Uu...', '..uuuuuuky', '...UUUUU..']),
      sprite(['..........', '..uuuuuuky', '.uU..Uu...', 'U......U..']),
    ],
    fly: [sprite(['oo.oo', 'omkmo', '.oko.', 'o...o']), sprite(['..k..', '.oko.', '.oko.', '.....'])],
  };
  const MUSH = sprite(['...kkk...', '..krrrk..', '.krwrrrk.', 'krrrrwrrk', 'krwrrrrrk', 'kkkkkkkkk', '...kcck..', '...kcck..', '...kcck..', '..kkkkk..']);
  const FLIP: Record<string, Sprite[]> = {};
  Object.keys(SPR).forEach((k) => (FLIP[k] = SPR[k].map(flip)));
  const CLOUDS = [makeCloud(34, 13), makeCloud(24, 10), makeCloud(44, 15)];

  const NSPR: Record<string, Sprite[]> = {};
  Object.keys(SPR).forEach((k) => (NSPR[k] = SPR[k].map((f) => tinted(f, NIGHT_SPRITE_TINT))));
  // black cat curled up asleep (night only): ears, closed eyes, wrapped tail; 2 breathing frames, moonlit rim
  NSPR.catSleep = [
    sprite(['..k.k.........', '.kkkkk..kkkk..', '.kvkvkkkkkkkk.', '.kkkkkkkkkkkkk', 'kkkkkkkkkkkkkk', 'kvvvvvvvvkkkkk', '.kkkkkkkkkkkk.'], '#8C86C8'),
    sprite(['........kkk...', '..k.k..kkkkk..', '.kkkkkkkkkkkk.', '.kvkvkkkkkkkkk', 'kkkkkkkkkkkkkk', 'kvvvvvvvvkkkkk', '.kkkkkkkkkkkk.'], '#8C86C8'),
  ];
  NSPR.bird = [
    sprite(['v.......v', 'vV.VxV.Vv', '.VVVVVVV.', '...V.V...']),
    sprite(['...V.V...', '.VVVVVVV.', 'vV.VxV.Vv', 'v.......v']),
  ];
  const NFLIP: Record<string, Sprite[]> = {};
  Object.keys(NSPR).forEach((k) => (NFLIP[k] = NSPR[k].map(flip)));
  const NCLOUDS = CLOUDS.map((c) => tinted(c, 'rgba(40, 44, 92, 0.78)'));
  // lantern: handle, cap, glowing body (two flicker frames), base
  const LANTERN = [
    sprite(['.k.', 'kkk', 'kLk', 'klk', 'kLk', 'kkk']),
    sprite(['.k.', 'kkk', 'klk', 'kwk', 'klk', 'kkk']),
  ];
  bank = { SPR, FLIP, MUSH, CLOUDS, NSPR, NFLIP, NCLOUDS, LANTERN };
  return bank;
}

interface Actor {
  k: string;
  x: number;
  y: number;
  vx: number;
  ft: number;
  ph: number;
  party?: boolean;
  butterfly?: boolean;
  air?: boolean;
  /** Night: carries a lantern on a stick. */
  lantern?: boolean;
  /** Night: stays put and snores (Zzz). */
  sleep?: boolean;
}

interface Glow {
  x: number;
  y: number;
  r: number;
  a: number;
}

/** Light-yellow halo, drawn additively on the low-res canvas so it stays pixelated when scaled. */
function drawGlow(g: CanvasRenderingContext2D, { x, y, r, a }: Glow, rgb = '255, 196, 102') {
  const grad = g.createRadialGradient(x, y, 0, x, y, r);
  grad.addColorStop(0, `rgba(${rgb}, ${a})`);
  grad.addColorStop(0.45, `rgba(${rgb}, ${a * 0.4})`);
  grad.addColorStop(1, `rgba(${rgb}, 0)`);
  g.save();
  g.globalCompositeOperation = 'lighter';
  g.fillStyle = grad;
  g.fillRect(x - r, y - r, r * 2, r * 2);
  g.restore();
}

interface Cloud {
  x: number;
  y: number;
  v: number;
  i: number;
}

interface Layers {
  sky: HTMLCanvasElement;
  land: HTMLCanvasElement;
}

export interface PixelSceneController {
  /** Switch day ↔ night; with `animate`, the sun sets / moon rises (or the reverse) over ~2.6 s. */
  setNight: (night: boolean, animate?: boolean) => void;
  stop: () => void;
}

const TRANSITION_SECONDS = 2.6;
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const smooth = (e0: number, e1: number, v: number) => {
  const k = clamp01((v - e0) / (e1 - e0));
  return k * k * (3 - 2 * k);
};

function discOn(g: CanvasRenderingContext2D, cx: number, cy: number, r: number, col: string) {
  g.fillStyle = col;
  for (let y = -r; y <= r; y++) {
    const hw = Math.floor(Math.sqrt(r * r - y * y));
    g.fillRect(Math.round(cx - hw), Math.round(cy + y), hw * 2 + 1, 1);
  }
}

/** Blend two #rrggbb colours. */
function mix(a: string, b: string, k: number): string {
  const pa = [1, 3, 5].map((i) => parseInt(a.slice(i, i + 2), 16));
  const pb = [1, 3, 5].map((i) => parseInt(b.slice(i, i + 2), 16));
  return `rgb(${pa.map((v, i) => Math.round(lerp(v, pb[i], k))).join(',')})`;
}

/**
 * Starts an animated pixel scene inside `canvas` (sized to its parent element).
 * `isPaused` is read every frame. Returns a controller (day/night switch + cleanup).
 */
export function startPixelScene(
  canvas: HTMLCanvasElement,
  mode: SceneMode,
  isPaused: () => boolean,
  startNight = false,
): PixelSceneController {
  const host = canvas.parentElement;
  const ctx = canvas.getContext('2d');
  if (!host || !ctx) return { setNight: () => {}, stop: () => {} };
  const B = getBank();
  const { MUSH } = B;

  // `night` = which sprite set / actor behaviour is active (flips halfway through a transition);
  // `nightness` 0..1 drives every cross-fade.
  let night = startNight;
  let nightness = startNight ? 1 : 0;
  let trans: { toNight: boolean; start: number; from: number } | null = null;

  let stars: Array<{ x: number; y: number; ph: number; sp: number; big: boolean }> = [];
  let flies: Array<{ x: number; y: number; ph: number; rx: number; ry: number }> = [];
  let W = 0, H = 0, gt = 0, pt = 0, pb = 0;
  let dayL: Layers | null = null;
  let nightL: Layers | null = null;
  let actors: Actor[] = [];
  let clouds: Cloud[] = [];
  let t = 0;
  let last = performance.now();
  let visible = true;
  let raf = 0;

  /** Sky (gradient + faint stars) and landscape (transparent elsewhere) for one time of day. */
  function buildLayers(night: boolean): Layers {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    let g = c.getContext('2d')!;
    const R = rng(7);
    const lights: Array<[number, number, number, number]> = []; // lit windows (x, y, w, h), drawn after the night tint
    const glows: Glow[] = [];
    const px = (x: number, y: number, col: string) => { g.fillStyle = col; g.fillRect(Math.round(x), Math.round(y), 1, 1); };
    const rect = (x: number, y: number, w: number, h: number, col: string) => {
      g.fillStyle = col;
      g.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h));
    };
    const disc = (cx: number, cy: number, r: number, col: string) => {
      g.fillStyle = col;
      for (let y = -r; y <= r; y++) {
        const hw = Math.floor(Math.sqrt(r * r - y * y));
        g.fillRect(Math.round(cx - hw), Math.round(cy + y), hw * 2 + 1, 1);
      }
    };

    const sky = night
      ? ['#0A0F25', '#0F1633', '#151E43', '#1C2653', '#252F63', '#333A73', '#45457F']
      : ['#3C97D6', '#4BA4DE', '#5CB0E4', '#70BCE9', '#86C8EE', '#9ED4F2', '#B8E0F5'];
    const bh = gt / sky.length;
    sky.forEach((col, i) => rect(0, Math.floor(i * bh), W, Math.ceil(bh) + 1, col));
    for (let i = 1; i < sky.length; i++) {
      const y = Math.floor(i * bh);
      for (let x = 0; x < W; x += 2) { px(x, y - 1, sky[i]); px(x + 1, y, sky[i - 1]); }
    }

    if (night) {
      // faint static stars (twinkling ones are drawn per frame)
      for (let i = 0; i < W * gt * 0.004; i++) px(R() * W, R() * (gt - 30), R() < 0.5 ? '#4E5A8C' : '#6B74A6');
    }
    // landscape goes on its own layer: the sun / moon pass behind it, and at night it is tinted
    const layer = document.createElement('canvas');
    layer.width = W;
    layer.height = H;
    g = layer.getContext('2d')!;

    if (mode === 'full') {
      const farY = (x: number) => Math.round(gt - 22 - Math.sin(x * 0.035) * 7 - Math.sin(x * 0.013 + 1.3) * 9);
      for (let x = 0; x < W; x++) { const y = farY(x); rect(x, y, 1, gt - y, '#A7CFD6'); px(x, y, '#C4E0E4'); }
      if (!night) {
        // distant tower
        const tx = Math.round(W * 0.52), ty = farY(tx);
        rect(tx, ty - 14, 5, 15, '#86AEB8'); rect(tx + 4, ty - 14, 1, 15, '#6E98A3'); rect(tx - 1, ty - 15, 7, 1, '#86AEB8');
        [tx - 1, tx + 1, tx + 3, tx + 5].forEach((x) => px(x, ty - 16, '#86AEB8')); px(tx + 2, ty - 10, '#4E6E78');
        rect(tx + 2, ty - 21, 1, 5, '#4E6E78'); rect(tx + 3, ty - 21, 3, 2, '#D86A4A');
      } else {
        // castle on the far hill, windows lit
        const cx = Math.round(W * 0.52), by = farY(cx) + 3;
        const wall = '#7C8CB0', shade = '#5E6C90', roof = '#9A4458';
        const crenel = (x: number, y: number, w: number) => { for (let i = 0; i < w; i += 2) rect(x + i, y - 2, 1, 2, wall); };
        const cone = (x: number, y: number, w: number, h: number) => {
          for (let j = 0; j < h; j++) { const hw = Math.round(((j + 1) / h) * (w / 2)); rect(x + w / 2 - hw, y - h + j, hw * 2, 1, roof); }
        };
        rect(cx - 22, by - 12, 44, 12, wall); rect(cx + 16, by - 12, 6, 12, shade); crenel(cx - 22, by - 12, 44); // curtain wall
        rect(cx - 9, by - 28, 18, 16, wall); rect(cx + 5, by - 28, 4, 16, shade); crenel(cx - 9, by - 28, 18); // keep
        rect(cx - 3, by - 38, 6, 10, wall); rect(cx + 2, by - 38, 1, 10, shade); cone(cx - 4, by - 38, 8, 7); // spire
        rect(cx, by - 51, 1, 6, '#3A3352'); rect(cx + 1, by - 51, 4, 2, '#E0B341'); // flag
        [cx - 26, cx + 20].forEach((x) => {
          rect(x, by - 22, 7, 22, wall); rect(x + 5, by - 22, 2, 22, shade); cone(x - 1, by - 22, 9, 8); // side towers
          lights.push([x + 3, by - 17, 1, 2]);
        });
        rect(cx - 3, by - 7, 6, 7, '#2A2440'); // gate
        lights.push([cx - 2, by - 6, 4, 6], [cx - 6, by - 24, 2, 3], [cx + 3, by - 24, 2, 3], [cx - 1, by - 35, 2, 2],
          [cx - 15, by - 8, 1, 2], [cx + 13, by - 8, 1, 2], [cx - 6, by - 18, 1, 2], [cx + 4, by - 18, 1, 2]);
        glows.push({ x: cx, y: by - 4, r: 16, a: 0.4 }, { x: cx, y: by - 22, r: 22, a: 0.22 });
      }
      // mid hills
      const midY = (x: number) => Math.round(gt - 8 - Math.sin(x * 0.022 + 2) * 5 - Math.sin(x * 0.06) * 2);
      for (let x = 0; x < W; x++) { const y = midY(x); rect(x, y, 1, gt - y, '#5FAE45'); px(x, y, '#8CCB5A'); if (x % 2 === 0) px(x, y + 1, '#8CCB5A'); }
      for (let i = 0; i < W * 1.2; i++) px(R() * W, gt - 1 - R() * 6, '#4E9A38');
      // tiny village
      [0.36, 0.4, 0.62].forEach((f, i) => {
        const hx = Math.round(W * f), hy = midY(hx) + 2;
        rect(hx, hy - 4, 5, 4, '#F2E8D5'); rect(hx - 1, hy - 6, 7, 2, i === 1 ? '#5C8D9B' : '#C8432F'); px(hx + 2, hy - 2, '#4E2E16');
        if (night) { lights.push([hx + 1, hy - 3, 1, 1], [hx + 3, hy - 3, 1, 1]); glows.push({ x: hx + 2, y: hy - 2, r: 7, a: 0.3 }); }
      });
      // trees (left)
      const tree = (cx: number, base: number, r: number, cols: string[]) => {
        rect(cx - 1, base - r, 3, r + 1, '#5A3820');
        disc(cx, base - r - r * 0.6, r, cols[0]);
        disc(cx - 1, base - r - r * 0.8, Math.round(r * 0.72), cols[1]);
        disc(cx - 2, base - r - r, Math.round(r * 0.38), cols[2]);
      };
      tree(-2, gt + 2, 16, ['#2B5E33', '#3A7A42', '#57A055']);
      tree(34, gt + 2, 10, ['#7A4A62', '#94607A', '#B27D96']);
      tree(14, gt + 3, 12, ['#2F6B3A', '#3F8A47', '#62A85A']);
      // rusty ruins (right)
      const x0 = W - 60;
      rect(x0 - 8, gt - 50, 2, 50, '#5A3820'); rect(x0 - 12, gt - 48, 10, 2, '#5A3820');
      for (let i = 0; i < 28; i++) px(x0 - 6 + i, gt - 46 + Math.round(Math.sin((i / 28) * Math.PI) * 3), '#2A2440');
      rect(x0 + 18, gt - 62, 24, 62, '#B5643A'); rect(x0 + 36, gt - 62, 6, 62, '#7E4220'); rect(x0 + 18, gt - 62, 24, 2, '#E3A15A');
      for (let y = gt - 58; y < gt; y += 8) { px(x0 + 20, y, '#E3A15A'); px(x0 + 33, y, '#E3A15A'); }
      rect(x0 + 22, gt - 48, 8, 10, '#2A2440'); rect(x0 + 23, gt - 47, 6, 1, '#6FB7E6');
      if (night) {
        lights.push([x0 + 23, gt - 46, 6, 7], [x0 + 21, gt - 74, 3, 6], [x0 + 52, gt - 34, 3, 4]);
        glows.push({ x: x0 + 26, y: gt - 43, r: 18, a: 0.35 }, { x: x0 + 23, y: gt - 71, r: 12, a: 0.25 });
        // lamp post at the ruins gate
        glows.push({ x: x0 - 3, y: gt - 22, r: 14, a: 0.45 });
      }
      rect(x0 + 14, gt - 80, 30, 18, '#8FA9B8'); rect(x0 + 14, gt - 80, 30, 2, '#C4D4DC'); rect(x0 + 38, gt - 80, 6, 18, '#6C8696');
      rect(x0 + 20, gt - 75, 5, 8, '#2A2440'); rect(x0 + 29, gt - 75, 5, 8, '#2A2440');
      rect(x0 + 28, gt - 90, 2, 10, '#5A3820'); rect(x0 + 24, gt - 92, 10, 2, '#E3A15A');
      rect(x0 - 4, gt - 18, 26, 4, '#9DB0BC'); rect(x0 - 4, gt - 18, 26, 1, '#D2DEE5'); rect(x0 - 6, gt - 20, 3, 8, '#6C8696');
      rect(x0 + 8, gt - 30, 4, 30, '#9DB0BC'); rect(x0 + 8, gt - 30, 1, 30, '#D2DEE5');
      rect(x0 + 44, gt - 22, W - x0 - 44, 22, '#A0532E'); rect(x0 + 44, gt - 22, W - x0 - 44, 2, '#E3A15A');
      rect(x0 + 48, gt - 40, 14, 18, '#C27445'); rect(x0 + 48, gt - 40, 14, 2, '#E3A15A'); rect(x0 + 58, gt - 40, 4, 18, '#7E4220');
      for (let i = 0; i < 22; i++) px(x0 + 18 + R() * 24, gt - 62 + R() * 60, '#4E9A38');
    }

    // ground + path
    rect(0, gt, W, H - gt, '#5DA83A');
    for (let x = 0; x < W; x++) {
      px(x, gt, '#8CCB5A');
      if (R() < 0.35) px(x, gt - 1, '#8CCB5A');
      if (R() < 0.12) px(x, gt - 2, '#6DB548');
    }
    for (let i = 0; i < W * (H - gt) * 0.06; i++) px(R() * W, gt + 1 + R() * (H - gt), '#4A8F2F');
    for (let x = 0; x < W; x++) {
      const top = pt + Math.round(Math.sin(x * 0.045) * 2), bot = pb - Math.round(Math.sin(x * 0.03 + 1));
      rect(x, top, 1, bot - top, '#C98F4E'); px(x, top, '#A8703A'); px(x, bot, '#4A8F2F');
    }
    for (let i = 0; i < W * 1.4; i++) px(R() * W, pt + 2 + R() * Math.max(1, pb - pt - 3), R() < 0.5 ? '#A8703A' : '#E0AD6A');
    const fc = ['#E58BB0', '#F6C445', '#FFFFFF', '#B27DD6'];
    for (let i = 0; i < W * 0.3; i++) {
      const x = R() * W, y = gt + 2 + R() * Math.max(1, pt - gt - 4);
      px(x, y, fc[(R() * 4) | 0]); px(x, y + 1, '#3E7A2B');
    }
    if (mode === 'full') g.drawImage(MUSH, Math.round(W * 0.24), pt - 9);

    if (!night) return { sky: c, land: layer };
    {
      const lit = tinted(layer, NIGHT_TINT);
      g = lit.getContext('2d')!;
      // glowing mushroom stays bright
      if (mode === 'full') {
        const mx = Math.round(W * 0.24);
        g.drawImage(MUSH, mx, pt - 9);
        drawGlow(g, { x: mx + 4, y: pt - 5, r: 12, a: 0.3 }, '255, 120, 140');
      }
      lights.forEach(([x, y, w, h]) => { rect(x, y, w, h, '#FFD36B'); px(x, y, '#FFF1B8'); });
      glows.forEach((gl) => drawGlow(g, gl));
      if (mode === 'full') {
        // lamp post head at the ruins
        const x0 = W - 60;
        rect(x0 - 3, gt - 21, 2, 21, '#2A2440'); rect(x0 - 5, gt - 25, 6, 4, '#2A2440'); rect(x0 - 4, gt - 24, 4, 2, '#FFE9A8');
      }
      return { sky: c, land: lit };
    }
  }

  const restX = () => Math.round(W * (W > 200 ? 0.53 : 0.82)); // sun / moon rest spot: sky strip left visible above the hero panels
  const REST_Y = 10;

  function catHome(): number {
    return mode === 'full' ? Math.round(W * 0.24) - 16 : Math.round(W * 0.8);
  }

  /** Per-actor day/night behaviour: lanterns, the cat naps at night, the strip gets a lantern bearer. */
  function applyTimeOfDay() {
    actors.forEach((a) => {
      if (a.k === 'traveler' || a.k === 'girl') a.lantern = night && (mode === 'full' || a.k === 'traveler');
      if (night && a.k === 'cat') {
        Object.assign(a, { k: 'catSleep', vx: 0, ft: 0.8, sleep: true });
        if (a.x < 0 || a.x > W - 14) a.x = catHome();
      } else if (!night && a.k === 'catSleep') {
        Object.assign(a, { k: 'cat', vx: mode === 'full' ? 15 : -12, ft: 0.14, sleep: false });
      }
    });
    if (mode === 'strip') {
      const has = actors.some((a) => a.k === 'traveler');
      if (night && !has) {
        const lead = actors.find((a) => a.k === 'goose');
        actors.push({ k: 'traveler', x: (lead?.x ?? W * 0.3) + 20, y: pb - 1, vx: 8, ft: 0.22, ph: 0.05, party: true, lantern: true });
      } else if (!night && has) {
        actors = actors.filter((a) => a.k !== 'traveler');
      }
    }
  }

  function setup() {
    actors = [];
    clouds = [];
    const front = pb - 1, back = pt;
    if (mode === 'full') {
      const start = W * 0.4;
      ([['goose', 0], ['wizard', -18], ['goat', -35], ['girl', -50], ['traveler', -63], ['goose', -82]] as const).forEach(([k, off], i) =>
        actors.push({ k, x: start + off, y: front, vx: 9, ft: 0.22, ph: i * 0.11, party: true }),
      );
      actors.push({ k: 'robot', x: W * 0.72, y: back, vx: -5, ft: 0.3, ph: 0, butterfly: true });
      actors.push(night ? { k: 'cat', x: catHome(), y: back, vx: 0, ft: 0.14, ph: 0 } : { k: 'cat', x: W * 0.08, y: back, vx: 15, ft: 0.14, ph: 0 });
      actors.push({ k: 'shiba', x: W * 0.5, y: back, vx: 11, ft: 0.18, ph: 0, party: true });
      actors.push({ k: 'calico', x: W * 0.5 + 22, y: back, vx: 11, ft: 0.18, ph: 0.09, party: true });
      actors.push({ k: 'bird', x: W * 0.6, y: Math.max(10, gt * 0.14), vx: -13, ft: 0.25, ph: 0, air: true });
      actors.push({ k: 'bird', x: W * 0.95, y: Math.max(18, gt * 0.24), vx: -10, ft: 0.3, ph: 0.1, air: true });
      clouds = [
        { x: W * 0.06, y: Math.max(4, gt * 0.06), v: 2, i: 0 },
        { x: W * 0.42, y: Math.max(10, gt * 0.16), v: 1.4, i: 1 },
        { x: W * 0.78, y: Math.max(2, gt * 0.03), v: 2.4, i: 2 },
      ];
    } else {
      ([['goose', 0], ['goose', -16], ['goose', -30]] as const).forEach(([k, off], i) =>
        actors.push({ k, x: W * 0.3 + off, y: front, vx: 8, ft: 0.2, ph: i * 0.13, party: true }),
      );
      actors.push({ k: 'cat', x: W * 0.8, y: front, vx: -12, ft: 0.14, ph: 0 });
      actors.push({ k: 'shiba', x: W * 0.1, y: front, vx: 9, ft: 0.18, ph: 0, party: true });
      actors.push({ k: 'calico', x: W * 0.1 + 22, y: front, vx: 9, ft: 0.18, ph: 0.09, party: true });
      actors.push({ k: 'robot', x: W * 0.55, y: front - 1, vx: 4, ft: 0.32, ph: 0, butterfly: true });
      clouds = [{ x: W * 0.2, y: 1, v: 1.5, i: 1 }, { x: W * 0.7, y: 2, v: 1.1, i: 0 }];
    }
    applyTimeOfDay();
    // stars & fireflies always exist; their opacity follows `nightness`
    const R = rng(11);
    const skyH = Math.max(4, gt - (mode === 'full' ? 34 : 4));
    stars = [];
    for (let i = 0; i < W * skyH * 0.0035; i++)
      stars.push({ x: Math.round(R() * W), y: Math.round(R() * skyH), ph: R() * 6.28, sp: 0.8 + R() * 2.2, big: R() < 0.12 });
    flies = [];
    const n = mode === 'full' ? Math.round(W / 22) : Math.round(W / 40);
    for (let i = 0; i < n; i++)
      flies.push({ x: R() * W, y: gt - 4 - R() * (mode === 'full' ? 26 : 6), ph: R() * 6.28, rx: 4 + R() * 8, ry: 2 + R() * 4 });
  }

  function update(dt: number) {
    actors.forEach((a) => {
      a.x += a.vx * dt;
      if (a.party) {
        if (a.x > W + 24) a.x -= W + 130;
      } else {
        if (a.vx > 0 && a.x > W + 24) a.x = -24;
        if (a.vx < 0 && a.x < -24) a.x = W + 24;
      }
    });
    clouds.forEach((c) => {
      c.x += c.v * dt;
      if (c.x > W + 4) c.x = -B.CLOUDS[c.i].width - 4;
    });
  }

  /** Advance the day↔night transition (real time, also while the animation is paused). */
  function stepTransition(now: number) {
    if (!trans) return;
    const p = clamp01((now - trans.start) / (TRANSITION_SECONDS * 1000));
    const k = smooth(0.12, 0.88, p);
    nightness = trans.toNight ? lerp(trans.from, 1, k) : lerp(trans.from, 0, k);
    if (night !== trans.toNight && p >= 0.5) {
      night = trans.toNight;
      applyTimeOfDay();
    }
    if (p >= 1) trans = null;
  }

  function transitionProgress(now: number): number | null {
    return trans ? clamp01((now - trans.start) / (TRANSITION_SECONDS * 1000)) : null;
  }

  function drawSun(x: number, y: number, low: number) {
    const core = mix('#FFE066', '#FF6A3A', low);
    drawGlow(ctx!, { x, y, r: 24, a: 0.32 }, low > 0.5 ? '255, 140, 80' : '255, 230, 140');
    discOn(ctx!, x, y, 7, core);
    discOn(ctx!, x - 1, y - 1, 5, mix('#FFF2A8', '#FF9A5A', low));
  }

  function drawMoon(x: number, y: number) {
    drawGlow(ctx!, { x, y, r: 26, a: 0.22 }, '190, 200, 255');
    discOn(ctx!, x, y, 7, '#F4EFD2');
    discOn(ctx!, x + 2, y - 1, 6, '#FFF9E2');
    ctx!.fillStyle = '#D9D2B0';
    [[-3, 2], [-2, 2], [1, 4], [-4, -2]].forEach(([dx, dy]) => ctx!.fillRect(Math.round(x + dx), Math.round(y + dy), 1, 1));
  }

  /** Sun and moon: at rest in the sky strip; during a transition one sets to the right, the other rises from the left. */
  function drawSkyBodies(p: number | null) {
    if (mode !== 'full') return;
    const mx = restX(), horizon = gt - 4, span = W * 0.22;
    const setting = (s: number) => ({ x: lerp(mx, mx + span, s), y: lerp(REST_Y, horizon, s * s) });
    const rising = (r: number) => ({ x: lerp(mx - span, mx, r), y: lerp(horizon, REST_Y, 1 - (1 - r) * (1 - r)) });
    if (p === null) {
      if (night) drawMoon(mx, REST_Y);
      else drawSun(mx, REST_Y, 0);
      return;
    }
    const s = clamp01(p / 0.55), r = clamp01((p - 0.45) / 0.55);
    const toNight = trans!.toNight;
    if (s < 1) {
      const o = setting(s);
      if (toNight) drawSun(o.x, o.y, s);
      else drawMoon(o.x, o.y);
    }
    if (r > 0) {
      const o = rising(r);
      if (toNight) drawMoon(o.x, o.y);
      else drawSun(o.x, o.y, 1 - r);
    }
  }

  function draw(now = performance.now()) {
    if (!dayL || !nightL || !ctx) return;
    const n = nightness;
    const p = transitionProgress(now);
    const SPR = night ? B.NSPR : B.SPR;
    const FLIP = night ? B.NFLIP : B.FLIP;
    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = 1;

    // sky
    ctx.drawImage(dayL.sky, 0, 0);
    if (n > 0) { ctx.globalAlpha = n; ctx.drawImage(nightL.sky, 0, 0); ctx.globalAlpha = 1; }
    // sunset (to night) / sunrise (to day) glow on the horizon, strongest mid-transition
    const glowAmt = p === null ? 0 : Math.sin(Math.PI * clamp01(p / 0.85)) * 0.6;
    const glowRGB = trans?.toNight ? '255, 110, 50' : '255, 140, 160';
    if (glowAmt > 0.01) {
      const gr = ctx.createLinearGradient(0, 0, 0, gt);
      gr.addColorStop(0, `rgba(${glowRGB}, 0)`);
      gr.addColorStop(0.55, `rgba(${glowRGB}, ${(glowAmt * 0.35).toFixed(3)})`);
      gr.addColorStop(1, `rgba(${glowRGB}, ${glowAmt.toFixed(3)})`);
      ctx.fillStyle = gr;
      ctx.fillRect(0, 0, W, gt);
    }
    if (n > 0.02) {
      stars.forEach((st) => {
        const a = n * (0.35 + 0.65 * (0.5 + 0.5 * Math.sin(t * st.sp + st.ph)));
        ctx.fillStyle = `rgba(255, 248, 220, ${a.toFixed(2)})`;
        ctx.fillRect(st.x, st.y, 1, 1);
        if (st.big && a > 0.8) {
          ctx.fillStyle = `rgba(255, 248, 220, ${(a - 0.6).toFixed(2)})`;
          ctx.fillRect(st.x - 1, st.y, 3, 1);
          ctx.fillRect(st.x, st.y - 1, 1, 3);
        }
      });
    }
    drawSkyBodies(p);
    clouds.forEach((c) => {
      if (n < 1) { ctx.globalAlpha = 1 - n; ctx.drawImage(B.CLOUDS[c.i], Math.round(c.x), Math.round(c.y)); }
      if (n > 0) { ctx.globalAlpha = n; ctx.drawImage(B.NCLOUDS[c.i], Math.round(c.x), Math.round(c.y)); }
    });
    ctx.globalAlpha = 1;

    // landscape
    ctx.drawImage(dayL.land, 0, 0);
    if (n > 0) { ctx.globalAlpha = n; ctx.drawImage(nightL.land, 0, 0); ctx.globalAlpha = 1; }
    if (glowAmt > 0.01) {
      ctx.save();
      ctx.globalCompositeOperation = 'soft-light';
      ctx.fillStyle = `rgba(${glowRGB}, ${(glowAmt * 0.5).toFixed(3)})`;
      ctx.fillRect(0, gt - 40, W, H - gt + 40);
      ctx.restore();
    }

    actors
      .slice()
      .sort((a, b) => a.y - b.y)
      .forEach((a) => {
        const f = Math.abs(Math.floor((t + a.ph) / a.ft)) % 2;
        const img = (a.vx < 0 ? FLIP : SPR)[a.k][f];
        const bob = a.air || a.sleep ? 0 : f ? -1 : 0;
        const ix = Math.round(a.x), iy = Math.round(a.y - img.height + bob);
        if (a.lantern) {
          // light pool on the path, under the sprite
          const lx = a.vx > 0 ? ix + img.width + 2 : ix - 3;
          ctx.save();
          ctx.globalCompositeOperation = 'lighter';
          ctx.fillStyle = `rgba(255, 190, 90, ${(0.1 * n).toFixed(3)})`;
          ctx.beginPath();
          ctx.ellipse(lx, a.y, 14, 3, 0, 0, Math.PI * 2);
          ctx.fill();
          ctx.restore();
        }
        ctx.drawImage(img, ix, iy);
        if (a.lantern) {
          // stick from the hand to a hanging lantern, with a flickering halo
          const dir = a.vx > 0 ? 1 : -1;
          const hx = dir > 0 ? ix + img.width - 3 : ix + 2;
          const hy = iy + Math.round(img.height * 0.55);
          const tx = hx + dir * 5, ty = iy - 1;
          ctx.fillStyle = '#4E2E16';
          for (let s = 0; s <= 5; s++) ctx.fillRect(Math.round(hx + ((tx - hx) * s) / 5), Math.round(hy + ((ty - hy) * s) / 5), 1, 1);
          const lan = B.LANTERN[Math.floor((t + a.ph) / 0.18) % 2];
          const lx = tx - 1, ly = ty + 1;
          ctx.drawImage(lan, lx, ly);
          const flick = 0.5 + 0.08 * Math.sin(t * 13 + a.ph * 7) + 0.05 * Math.sin(t * 7.3);
          drawGlow(ctx, { x: lx + 1.5, y: ly + 3, r: 20, a: flick * n });
        }
        if (a.sleep) {
          // three pixel "z" drifting up and fading
          for (let i = 0; i < 3; i++) {
            const zp = (t * 0.45 + i / 3) % 1;
            const sz = 2 + Math.round(zp * 2);
            const zx = Math.round(ix + 4 + zp * 8 + Math.sin(zp * 6) * 1.5), zy = Math.round(iy - 2 - zp * 12);
            ctx.fillStyle = `rgba(214, 222, 255, ${(1 - zp).toFixed(2)})`;
            ctx.fillRect(zx, zy, sz, 1);
            ctx.fillRect(zx + sz - 1, zy + 1, 1, 1);
            if (sz > 2) ctx.fillRect(zx + 1, zy + 2, 1, 1);
            ctx.fillRect(zx, zy + sz, sz, 1);
          }
        }
        if (night && a.k === 'wizard') {
          // the staff orb glows
          const ox = a.vx > 0 ? ix + img.width - 1 : ix;
          drawGlow(ctx, { x: ox + 0.5, y: iy + 0.5, r: 9, a: (0.45 + 0.1 * Math.sin(t * 4)) * n }, '170, 200, 255');
        }
        if (a.butterfly && !night) {
          const fl = SPR.fly[Math.floor(t / 0.15) % 2];
          ctx.drawImage(fl, Math.round(a.x + 4 + Math.sin(t * 2.2) * 7), Math.round(a.y - 26 + Math.sin(t * 3.3) * 3));
        }
      });
    if (mode === 'full' && !night) {
      const fl = SPR.fly[Math.floor(t / 0.17 + 1) % 2];
      ctx.drawImage(fl, Math.round(W - 30 + Math.sin(t * 1.3) * 8), Math.round(gt - 34 + Math.cos(t * 2.1) * 5));
    }
    if (n > 0.02) {
      flies.forEach((f) => {
        const a = n * (0.5 + 0.5 * Math.sin(t * 2.4 + f.ph * 3));
        if (a < 0.15) return;
        const x = Math.round(f.x + Math.sin(t * 0.7 + f.ph) * f.rx), y = Math.round(f.y + Math.cos(t * 1.1 + f.ph) * f.ry);
        ctx.fillStyle = `rgba(222, 255, 140, ${a.toFixed(2)})`;
        ctx.fillRect(x, y, 1, 1);
        drawGlow(ctx, { x: x + 0.5, y: y + 0.5, r: 4, a: a * 0.35 }, '200, 255, 120');
      });
    }
  }

  function resize() {
    const w = host!.clientWidth, h = host!.clientHeight;
    if (!w || !h) return;
    const scale = w < 640 ? 3 : 4;
    W = Math.ceil(w / scale);
    H = Math.ceil(h / scale);
    canvas.width = W;
    canvas.height = H;
    canvas.style.width = W * scale + 'px';
    canvas.style.height = H * scale + 'px';
    gt = mode === 'full' ? H - 44 : H - 14;
    pt = mode === 'full' ? gt + 14 : gt + 5;
    pb = H - 3;
    dayL = buildLayers(false);
    nightL = buildLayers(true);
    setup();
    draw();
  }

  function loop(now: number) {
    const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
    last = now;
    const transitioning = trans !== null;
    stepTransition(now);
    if (visible && (!isPaused() || transitioning)) {
      if (!isPaused()) {
        t += dt;
        update(dt);
      }
      draw(now);
    }
    raf = requestAnimationFrame(loop);
  }

  const ro = new ResizeObserver(resize);
  ro.observe(host);
  const io = new IntersectionObserver((es) => es.forEach((e) => (visible = e.isIntersecting)));
  io.observe(host);
  resize();
  raf = requestAnimationFrame(loop);

  return {
    setNight(next, animate = true) {
      const target = trans ? trans.toNight : night;
      if (next === target) return;
      if (!animate || !visible) {
        trans = null;
        night = next;
        nightness = next ? 1 : 0;
        applyTimeOfDay();
        draw();
        return;
      }
      trans = { toNight: next, start: performance.now(), from: nightness };
    },
    stop() {
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
    },
  };
}
