// 화면 위쪽의 버블 띠 (PixiJS 8.23.0, MIT). 지금 보고 있는 자료를 원으로 그립니다.
// 원이 클수록 예산이 큽니다. 마감이 3일 안에 남은 공고는 주황색입니다.
// 글자는 그리지 않습니다. 글자, 링크, 검색은 아래의 표가 맡습니다.
// 이 파일은 `npm run build:vendor`로 묶여 public/vendor/bubbles.js 가 됩니다.

// CSP(script-src 'self', eval 금지)를 지키려면 이 줄이 가장 먼저 와야 합니다.
import 'pixi.js/unsafe-eval';
import { Application, Container, Graphics, Rectangle } from 'pixi.js';

const MAX_BUBBLES = 72;
const MAX_BUBBLES_SMALL = 40;
const SMALL_WIDTH = 640;
const CELL = 5;
const EASE = 0.16;
// 원들이 띠 넓이의 이 비율만큼 덮도록 크기를 맞춥니다.
const FILL = 0.4;
const STYLE = {
  normal: { fill: 0x3b82f6, fillAlpha: 0.16, ring: 0x1d4ed8, ringAlpha: 0.55 },
  soon: { fill: 0xf59e0b, fillAlpha: 0.3, ring: 0xb45309, ringAlpha: 0.85 },
};
// 뒤에서 천천히 움직이는 옅은 색 덩어리입니다. 띠에 깊이를 줍니다.
const BLOBS = [
  { color: 0x93c5fd, x: 0.12, y: 0.4, r: 0.5, phase: 0.0 },
  { color: 0xc4b5fd, x: 0.52, y: 0.7, r: 0.62, phase: 2.1 },
  { color: 0x6ee7b7, x: 0.9, y: 0.3, r: 0.46, phase: 4.2 },
];

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

let spotKey = '';
let spots = [];

/** 원을 놓을 수 있는 자리. 가운데에서 가까운 순서로 정렬하고, 가로로 더 넓게 퍼지도록 셉니다. */
function spotsFor(width, height) {
  const key = `${width}x${height}`;
  if (key === spotKey) return spots;
  const cx = width / 2;
  const cy = height / 2;
  const list = [];
  for (let y = CELL / 2; y < height; y += CELL) {
    for (let x = CELL / 2; x < width; x += CELL) {
      const dx = (x - cx) / width;
      const dy = (y - cy) / height;
      list.push({ x, y, score: dx * dx + dy * dy });
    }
  }
  list.sort((a, b) => a.score - b.score);
  spotKey = key;
  spots = list;
  return list;
}

/** 큰 원부터 차례로, 겹치지 않는 가장 가운데 자리에 놓습니다. 자리가 없는 원은 띠에서만 뺍니다 (표에는 그대로 남습니다). */
function packCircles(circles, width, height) {
  const pad = 4;
  const gap = 3;
  const candidates = spotsFor(width, height);
  const placed = [];
  for (const c of circles) {
    let found = null;
    for (const p of candidates) {
      if (p.x - c.r < pad || p.x + c.r > width - pad || p.y - c.r < pad || p.y + c.r > height - pad) continue;
      let free = true;
      for (const q of placed) {
        const min = c.r + q.r + gap;
        const dx = p.x - q.x;
        const dy = p.y - q.y;
        if (dx * dx + dy * dy < min * min) {
          free = false;
          break;
        }
      }
      if (free) {
        found = p;
        break;
      }
    }
    if (found) placed.push({ ...c, x: found.x, y: found.y });
  }
  return placed;
}

/**
 * host 안에 띠를 만듭니다. 돌려주는 값의 setItems(items)로 원을 바꿉니다.
 * items: [{ id, value, urgent, label, budgetText, deadlineText }]
 * options: { onHover(hit | null), onSelect(id) }
 */
async function mount(host, options = {}) {
  const reduce = Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  let W = host.clientWidth;
  let H = host.clientHeight;

  const app = new Application();
  await app.init({
    width: Math.max(W, 1),
    height: Math.max(H, 1),
    backgroundAlpha: 0,
    antialias: true,
    autoDensity: true,
    resolution: Math.min(window.devicePixelRatio || 1, 2),
    preference: 'webgl',
    autoStart: false,
    hello: false,
  });
  if (app.renderer.events) app.renderer.events.autoPreventDefault = false;
  app.canvas.setAttribute('aria-hidden', 'true');
  // Pixi 는 캔버스에 touch-action: none 을 줍니다. 띠 위에서도 휴대폰 화면이 위아래로 밀리도록 바꿉니다.
  app.canvas.style.touchAction = 'pan-y';
  host.appendChild(app.canvas);

  app.stage.eventMode = 'static';
  app.stage.hitArea = new Rectangle(0, 0, Math.max(W, 1), Math.max(H, 1));
  const bgLayer = new Container();
  const bubbleLayer = new Container();
  app.stage.addChild(bgLayer);
  app.stage.addChild(bubbleLayer);

  const blobs = BLOBS.map((b) => {
    const g = new Graphics();
    bgLayer.addChild(g);
    return { ...b, g };
  });

  const nodes = new Map();
  let hovered = null;
  let lastItems = [];
  let onScreen = true;
  let frame = 0;

  const maxCount = () => (W < SMALL_WIDTH ? MAX_BUBBLES_SMALL : MAX_BUBBLES);

  function drawNode(node) {
    const style = node.data.urgent ? STYLE.soon : STYLE.normal;
    const r = node.r;
    const g = node.g;
    g.clear();
    g.circle(0, 0, r).fill({ color: style.fill, alpha: style.fillAlpha });
    g.circle(0, 0, r * 0.64).fill({ color: style.fill, alpha: style.fillAlpha * 0.9 });
    g.circle(0, 0, r).stroke({ width: 1.25, color: style.ring, alpha: style.ringAlpha });
    g.circle(-r * 0.36, -r * 0.4, Math.max(r * 0.15, 1.2)).fill({ color: 0xffffff, alpha: 0.75 });
  }

  function createNode(data) {
    const container = new Container();
    const g = new Graphics();
    container.addChild(g);
    bubbleLayer.addChild(container);
    const node = {
      data,
      r: data.r,
      g,
      container,
      x: W / 2,
      y: H / 2,
      tx: data.x,
      ty: data.y,
      s: 0,
      phase: Math.random() * Math.PI * 2,
      leaving: false,
    };
    drawNode(node);
    nodes.set(data.id, node);
    return node;
  }

  /** 한 장면을 계산합니다. instant 이면 움직이지 않고 목표 상태로 바로 놓습니다. */
  function step(now, instant) {
    for (const b of blobs) {
      const t = now * 0.00035 + b.phase;
      const cx = W * b.x + (reduce ? 0 : Math.sin(t) * W * 0.03);
      const cy = H * b.y + (reduce ? 0 : Math.cos(t * 0.8) * H * 0.08);
      const r = H * b.r * 1.5;
      b.g.clear();
      b.g.circle(cx, cy, r).fill({ color: b.color, alpha: 0.12 });
      b.g.circle(cx, cy, r * 0.6).fill({ color: b.color, alpha: 0.08 });
    }
    const ease = instant ? 1 : EASE;
    for (const [id, node] of nodes) {
      node.x += (node.tx - node.x) * ease;
      node.y += (node.ty - node.y) * ease;
      let target = 1;
      if (node.leaving) target = 0;
      else if (hovered === node) target = 1.08;
      node.s += (target - node.s) * ease;
      const fx = reduce ? 0 : Math.sin(now * 0.0011 + node.phase) * 1.2;
      const fy = reduce ? 0 : Math.cos(now * 0.0009 + node.phase) * 1.2;
      const pulse = !reduce && node.data.urgent ? 1 + Math.sin(now * 0.0035 + node.phase) * 0.03 : 1;
      node.container.position.set(node.x + fx, node.y + fy);
      node.container.scale.set(Math.max(node.s, 0) * pulse);
      if (node.leaving && node.s < 0.02) {
        node.container.destroy({ children: true });
        nodes.delete(id);
      }
    }
  }

  /** 움직이는 동안에는 requestAnimationFrame 으로 그립니다. */
  function loop(now) {
    step(now, false);
    app.render();
    frame = requestAnimationFrame(loop);
  }

  function setMoving(on) {
    if (on && !frame) frame = requestAnimationFrame(loop);
    if (!on && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  }

  /** 지금 상태를 그립니다. 움직이는 중이면 다음 프레임이 그리므로 여기서는 멈추기만 맞춥니다. */
  function paint() {
    const moving = !reduce && onScreen && !document.hidden && W >= 1 && H >= 1;
    setMoving(moving);
    if (!moving && W >= 1 && H >= 1) {
      step(performance.now(), true);
      app.render();
    }
  }

  /** 항목을 원으로 바꿉니다. 같은 항목은 자리를 옮기고, 없어진 항목은 작아지며 사라집니다. */
  function setItems(items) {
    lastItems = items;
    if (W < 10 || H < 10) return 0;
    const sorted = items.slice().sort((a, b) => b.value - a.value).slice(0, maxCount());
    // 넓이가 예산에 비례하도록 정합니다. 전체 넓이는 띠의 FILL 비율이 되게 맞추고, 최소와 최대 크기 안에서만 조정합니다.
    const total = sorted.reduce((sum, item) => sum + Math.max(item.value, 0), 0);
    const scale = total > 0 ? Math.sqrt((FILL * W * H) / (Math.PI * total)) : 0;
    const maxR = H * 0.42;
    const minR = clamp(H * 0.07, 5, 12);
    const circles = sorted.map((item) => ({
      ...item,
      r: item.value > 0 ? clamp(scale * Math.sqrt(item.value), minR, maxR) : minR,
    }));
    const placed = packCircles(circles, W, H);
    const keep = new Set();
    for (const p of placed) {
      keep.add(p.id);
      const node = nodes.get(p.id);
      if (!node) {
        createNode(p);
        continue;
      }
      const changed = node.r !== p.r || node.data.urgent !== p.urgent;
      node.data = p;
      node.r = p.r;
      node.tx = p.x;
      node.ty = p.y;
      node.leaving = false;
      if (changed) drawNode(node);
    }
    for (const [id, node] of nodes) {
      if (!keep.has(id)) node.leaving = true;
    }
    if (hovered && (hovered.leaving || !nodes.has(hovered.data.id))) {
      hovered = null;
      if (options.onHover) options.onHover(null);
    }
    paint();
    return placed.length;
  }

  function hitAt(x, y) {
    let best = null;
    let bestD = Infinity;
    for (const node of nodes.values()) {
      if (node.leaving || node.s < 0.3) continue;
      const dx = x - node.x;
      const dy = y - node.y;
      const d2 = dx * dx + dy * dy;
      const reach = node.r * node.s;
      if (d2 <= reach * reach && d2 < bestD) {
        best = node;
        bestD = d2;
      }
    }
    return best;
  }

  function setHovered(next) {
    if (next === hovered) return;
    hovered = next;
    host.style.cursor = next ? 'pointer' : '';
    if (options.onHover) {
      options.onHover(next ? { data: next.data, x: next.x, y: next.y, r: next.r } : null);
    }
    paint();
  }

  app.stage.on('pointermove', (event) => setHovered(hitAt(event.global.x, event.global.y)));
  app.stage.on('pointertap', (event) => {
    const hit = hitAt(event.global.x, event.global.y);
    if (hit && options.onSelect) options.onSelect(hit.data.id);
  });
  host.addEventListener('pointerleave', () => setHovered(null));

  const io = new IntersectionObserver((entries) => {
    onScreen = entries.some((entry) => entry.isIntersecting);
    paint();
  });
  io.observe(host);

  const onVisibility = () => paint();
  document.addEventListener('visibilitychange', onVisibility);

  const ro = new ResizeObserver(() => {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (w < 10 || h < 10 || (w === W && h === H)) return;
    W = w;
    H = h;
    app.renderer.resize(W, H);
    app.stage.hitArea = new Rectangle(0, 0, W, H);
    setItems(lastItems);
  });
  ro.observe(host);

  paint();

  return {
    setItems,
    destroy() {
      ro.disconnect();
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      setMoving(false);
      app.destroy(true, { children: true });
    },
  };
}

globalThis.NJTBubbles = { mount };
