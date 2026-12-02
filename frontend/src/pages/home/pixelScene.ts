// 16-bit scene engine ported from the UX Pilot "Boardgame Nam Bun - Trang chu" v5 design.
// Sprites are drawn on a low-res canvas and scaled up with pixelated rendering.

type Sprite = HTMLCanvasElement;
type SceneMode = 'full' | 'strip';

const PAL: Record<string, string> = {
  k: '#1E1A2E', w: '#FFFFFF', c: '#F2E8D5', s: '#F2C39B', S: '#D9946A', h: '#7A4A2A', H: '#4E2E16', g: '#4E8A3A', G: '#355E28',
  b: '#3B6FB6', B: '#2A4F86', r: '#C8432F', R: '#8E2A1E', o: '#E07A2E', O: '#A8521C', y: '#F6C445', Y: '#C9952A', e: '#C9CED6', E: '#8A94A2',
  u: '#6FB7E6', U: '#3A7FB8', n: '#B86B3A', N: '#7E4220', m: '#E3A15A', p: '#F2A7C3', P: '#C75A8A', d: '#3B2A2A', t: '#D9A066',
};

function sprite(rows: string[]): Sprite {
  const w = Math.max(...rows.map((r) => r.length));
  const h = rows.length;
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const x = cv.getContext('2d')!;
  rows.forEach((r, j) =>
    [...r].forEach((ch, i) => {
      if (PAL[ch]) {
        x.fillStyle = PAL[ch];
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
  bank = { SPR, FLIP, MUSH, CLOUDS };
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
}

interface Cloud {
  x: number;
  y: number;
  v: number;
  i: number;
}

/**
 * Starts an animated pixel scene inside `canvas` (sized to its parent element).
 * `isPaused` is read every frame. Returns a cleanup function.
 */
export function startPixelScene(canvas: HTMLCanvasElement, mode: SceneMode, isPaused: () => boolean): () => void {
  const host = canvas.parentElement;
  const ctx = canvas.getContext('2d');
  if (!host || !ctx) return () => {};
  const { SPR, FLIP, MUSH, CLOUDS } = getBank();

  let W = 0, H = 0, gt = 0, pt = 0, pb = 0;
  let bg: HTMLCanvasElement | null = null;
  let actors: Actor[] = [];
  let clouds: Cloud[] = [];
  let t = 0;
  let last = performance.now();
  let visible = true;
  let raf = 0;

  function buildBg(): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d')!;
    const R = rng(7);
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

    const sky = ['#3C97D6', '#4BA4DE', '#5CB0E4', '#70BCE9', '#86C8EE', '#9ED4F2', '#B8E0F5'];
    const bh = gt / sky.length;
    sky.forEach((col, i) => rect(0, Math.floor(i * bh), W, Math.ceil(bh) + 1, col));
    for (let i = 1; i < sky.length; i++) {
      const y = Math.floor(i * bh);
      for (let x = 0; x < W; x += 2) { px(x, y - 1, sky[i]); px(x + 1, y, sky[i - 1]); }
    }

    if (mode === 'full') {
      const farY = (x: number) => Math.round(gt - 22 - Math.sin(x * 0.035) * 7 - Math.sin(x * 0.013 + 1.3) * 9);
      for (let x = 0; x < W; x++) { const y = farY(x); rect(x, y, 1, gt - y, '#A7CFD6'); px(x, y, '#C4E0E4'); }
      // distant tower
      const tx = Math.round(W * 0.52), ty = farY(tx);
      rect(tx, ty - 14, 5, 15, '#86AEB8'); rect(tx + 4, ty - 14, 1, 15, '#6E98A3'); rect(tx - 1, ty - 15, 7, 1, '#86AEB8');
      [tx - 1, tx + 1, tx + 3, tx + 5].forEach((x) => px(x, ty - 16, '#86AEB8')); px(tx + 2, ty - 10, '#4E6E78');
      rect(tx + 2, ty - 21, 1, 5, '#4E6E78'); rect(tx + 3, ty - 21, 3, 2, '#D86A4A');
      // mid hills
      const midY = (x: number) => Math.round(gt - 8 - Math.sin(x * 0.022 + 2) * 5 - Math.sin(x * 0.06) * 2);
      for (let x = 0; x < W; x++) { const y = midY(x); rect(x, y, 1, gt - y, '#5FAE45'); px(x, y, '#8CCB5A'); if (x % 2 === 0) px(x, y + 1, '#8CCB5A'); }
      for (let i = 0; i < W * 1.2; i++) px(R() * W, gt - 1 - R() * 6, '#4E9A38');
      // tiny village
      [0.36, 0.4, 0.62].forEach((f, i) => {
        const hx = Math.round(W * f), hy = midY(hx) + 2;
        rect(hx, hy - 4, 5, 4, '#F2E8D5'); rect(hx - 1, hy - 6, 7, 2, i === 1 ? '#5C8D9B' : '#C8432F'); px(hx + 2, hy - 2, '#4E2E16');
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
    return c;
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
      actors.push({ k: 'cat', x: W * 0.08, y: back, vx: 15, ft: 0.14, ph: 0 });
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
      if (c.x > W + 4) c.x = -CLOUDS[c.i].width - 4;
    });
  }

  function draw() {
    if (!bg || !ctx) return;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(bg, 0, 0);
    clouds.forEach((c) => ctx.drawImage(CLOUDS[c.i], Math.round(c.x), Math.round(c.y)));
    actors
      .slice()
      .sort((a, b) => a.y - b.y)
      .forEach((a) => {
        const f = Math.abs(Math.floor((t + a.ph) / a.ft)) % 2;
        const img = (a.vx < 0 ? FLIP : SPR)[a.k][f];
        const bob = a.air ? 0 : f ? -1 : 0;
        ctx.drawImage(img, Math.round(a.x), Math.round(a.y - img.height + bob));
        if (a.butterfly) {
          const fl = SPR.fly[Math.floor(t / 0.15) % 2];
          ctx.drawImage(fl, Math.round(a.x + 4 + Math.sin(t * 2.2) * 7), Math.round(a.y - 26 + Math.sin(t * 3.3) * 3));
        }
      });
    if (mode === 'full') {
      const fl = SPR.fly[Math.floor(t / 0.17 + 1) % 2];
      ctx.drawImage(fl, Math.round(W - 30 + Math.sin(t * 1.3) * 8), Math.round(gt - 34 + Math.cos(t * 2.1) * 5));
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
    bg = buildBg();
    setup();
    draw();
  }

  function loop(now: number) {
    const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
    last = now;
    if (visible && !isPaused()) {
      t += dt;
      update(dt);
      draw();
    }
    raf = requestAnimationFrame(loop);
  }

  const ro = new ResizeObserver(resize);
  ro.observe(host);
  const io = new IntersectionObserver((es) => es.forEach((e) => (visible = e.isIntersecting)));
  io.observe(host);
  resize();
  raf = requestAnimationFrame(loop);

  return () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    io.disconnect();
  };
}
