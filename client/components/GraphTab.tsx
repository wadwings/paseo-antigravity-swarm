import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from "react-native";
import type { SwarmMember, SwarmMessage, SwarmSnapshot } from "../../shared/contracts";
import {
  Badge,
  CompactSwitch,
  EmptyBox,
  StatusDot,
  formatClockTime,
  formatDuration,
  parseBoardTime,
  useSwarmTheme,
  withAlpha,
  type SwarmTheme,
} from "../theme";

export interface GraphTabProps {
  snapshot: SwarmSnapshot;
  theme: PluginTheme;
  compact?: boolean;
  onSelectMember: (memberName: string) => void;
  onJumpToSeq?: (seq: number) => void;
  onLoadAllHistory?: () => Promise<void> | void;
  loadingHistory?: boolean;
}

type GraphViewMode = "hive" | "mentions";
type ReplayPacing = "even" | "real";
type ReplaySpeed = 0.5 | 1 | 2 | 4 | 8;

const REPLAY_SPEEDS: readonly ReplaySpeed[] = [0.5, 1, 2, 4, 8];

// ===========================================================================
// Pixel Bees (faithful port of Antigravity swarm_board/hive.js drawBee)
// ===========================================================================

const BEE_HUES = [12, 150, 262, 330, 196, 228, 96, 28, 290, 175, 350, 60] as const;

function hashName(s: string): number {
  let acc = 7;
  for (let i = 0; i < s.length; i += 1) {
    acc = (Math.imul(acc, 31) + s.charCodeAt(i)) >>> 0;
  }
  return acc;
}

function hueOfName(name: string): number {
  if (name === "coordinator") return 46;
  return BEE_HUES[hashName(name) % BEE_HUES.length];
}

function hsl2hex(h: number, s: number, l: number): string {
  const hh = ((h % 360) + 360) % 360;
  const ss = s / 100;
  const ll = l / 100;
  const a = ss * Math.min(ll, 1 - ll);
  const f = (n: number) => {
    const k = (n + hh / 30) % 12;
    return ll - a * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1)));
  };
  return (
    "#" +
    [f(0), f(8), f(4)]
      .map((x) => Math.round(x * 255).toString(16).padStart(2, "0"))
      .join("")
  );
}

function shiftHue(h: number, target: number, amt: number): number {
  const d = ((target - h + 540) % 360) - 180;
  return h + d * amt;
}

function beeRamp(name: string) {
  const h = hueOfName(name);
  return {
    spec: hsl2hex(shiftHue(h, 55, 0.28), 96, 90),
    hi: hsl2hex(shiftHue(h, 55, 0.18), 90, 74),
    mid: hsl2hex(h, 78, 60),
    sh: hsl2hex(shiftHue(h, 265, 0.22), 58, 44),
    ol: hsl2hex(shiftHue(h, 265, 0.35), 42, 19),
    skh: hsl2hex(shiftHue(h, 265, 0.15), 20, 30),
    sk: hsl2hex(shiftHue(h, 265, 0.3), 24, 18),
    skd: hsl2hex(shiftHue(h, 265, 0.45), 32, 10),
  };
}

type BeeArtState = "working" | "waiting_on" | "landed" | "parked";

const beeCanvasCache = new Map<string, HTMLCanvasElement>();
const beeUrlCache = new Map<string, string>();

function getBeeCanvas(
  name: string,
  artState: BeeArtState,
  frame: 0 | 1,
  isQueen = false,
): HTMLCanvasElement | null {
  if (Platform.OS !== "web" || typeof document === "undefined") return null;
  const queen = isQueen || name === "coordinator";
  const key = `${name}\0${artState}\0${frame}\0${queen ? 1 : 0}`;
  const cached = beeCanvasCache.get(key);
  if (cached) return cached;
  if (beeCanvasCache.size > 1024) beeCanvasCache.clear();

  const W = 22;
  const H = 18;
  const cv = document.createElement("canvas");
  cv.width = W;
  cv.height = H;
  const ctx = cv.getContext("2d");
  if (!ctx) return null;

  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, W, H);

  const R = beeRamp(queen ? "coordinator" : name);
  const landed = artState === "parked" || artState === "landed";
  const asleep = artState === "parked";

  const px = (x: number, y: number, col: string) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    ctx.fillStyle = col;
    ctx.fillRect(x, y, 1, 1);
  };

  const cx = 11;
  const cy = 10.5;
  const rx = 7.3;
  const ry = 4.8;
  const inside = (x: number, y: number) => {
    const nx = (x + 0.5 - cx) / rx;
    const ny = (y + 0.5 - cy) / ry;
    return nx * nx + ny * ny <= 1;
  };

  const rawL = [-0.42, -0.62, 0.66];
  const ln = Math.hypot(rawL[0], rawL[1], rawL[2]);
  const L = [rawL[0] / ln, rawL[1] / ln, rawL[2] / ln];
  const N4: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ];

  const rows = (spec: ReadonlyArray<readonly [number, number, number]>) => {
    const pts: Array<[number, number]> = [];
    for (const [y, x0, x1] of spec) {
      for (let x = x0; x <= x1; x += 1) pts.push([x, y]);
    }
    return pts;
  };

  const drawWing = (pts: ReadonlyArray<readonly [number, number]>, glint: boolean) => {
    const set = new Set(pts.map((p) => `${p[0]},${p[1]}`));
    for (const [x, y] of pts) {
      const edge = N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`));
      px(x, y, edge ? "rgba(140,160,192,0.9)" : "rgba(255,255,255,0.72)");
    }
    if (glint) {
      const inner = pts
        .filter(([x, y]) => !N4.some(([dx, dy]) => !set.has(`${x + dx},${y + dy}`)))
        .sort((a, b) => a[1] - b[1] || a[0] - b[0]);
      if (inner[0]) px(inner[0][0], inner[0][1], "#FFFFFF");
    }
  };

  let back: Array<[number, number]> | null = null;
  let front: Array<[number, number]>;
  if (landed) {
    front = rows([
      [5, 14, 17],
      [6, 13, 18],
    ]);
  } else if (frame === 0) {
    back = rows([
      [1, 16, 17],
      [2, 16, 18],
      [3, 15, 18],
      [4, 15, 17],
      [5, 15, 16],
    ]);
    front = rows([
      [0, 13, 14],
      [1, 12, 15],
      [2, 11, 15],
      [3, 11, 14],
      [4, 11, 13],
      [5, 11, 12],
    ]);
  } else {
    back = rows([
      [3, 16, 18],
      [4, 15, 19],
      [5, 16, 18],
    ]);
    front = rows([
      [3, 13, 16],
      [4, 12, 17],
      [5, 12, 17],
      [6, 13, 15],
    ]);
  }

  if (back) drawWing(back, false);

  const stripe = (x: number, y: number) => {
    const ny = (y + 0.5 - cy) / ry;
    const u = x + 0.5 + 1.15 * ny * ny;
    return (u > 10.6 && u < 12.5) || (u > 14.3 && u < 16.1) || u > 17.9;
  };

  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (!inside(x, y)) continue;
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      const rr = Math.min(1, nx * nx + ny * ny);
      const nz = Math.sqrt(1 - rr);
      const I = nx * L[0] + ny * L[1] + nz * L[2];
      px(
        x,
        y,
        stripe(x, y)
          ? I > 0.8
            ? R.skh
            : I > 0.3
              ? R.sk
              : R.skd
          : I > 0.965
            ? R.spec
            : I > 0.78
              ? R.hi
              : I > 0.26
                ? R.mid
                : R.sh,
      );
    }
  }

  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (inside(x, y)) continue;
      const nbs = N4.filter(([dx, dy]) => inside(x + dx, y + dy));
      if (!nbs.length) continue;
      const nx = (x + 0.5 - cx) / rx;
      const ny = (y + 0.5 - cy) / ry;
      const n = Math.hypot(nx, ny) || 1;
      const d = (nx / n) * L[0] + (ny / n) * L[1];
      const nextToStripe = nbs.some(([dx, dy]) => stripe(x + dx, y + dy));
      px(x, y, d > 0.5 && !nextToStripe ? R.sh : R.ol);
    }
  }

  // Stinger
  px(19, 10, R.ol);
  px(20, 10, R.ol);

  // Face
  if (asleep) {
    px(6, 10, R.ol);
    px(7, 10, R.ol);
  } else {
    px(6, 9, "#FFFFFF");
    px(7, 9, R.skd);
    px(6, 10, R.skd);
    px(7, 10, R.skd);
  }
  px(5, 11, "rgba(255,128,150,0.55)");
  px(4, 11, "rgba(255,128,150,0.35)");

  // Queen crown or worker antennae
  if (queen) {
    const g1 = "#F7CE5B";
    const g2 = "#FFE9A6";
    const g3 = "#C98A2B";
    for (const [x, y] of [
      [5, 5],
      [6, 5],
      [7, 5],
      [8, 5],
      [9, 5],
    ]) {
      px(x, y, g1);
    }
    px(5, 4, g2);
    px(7, 4, g2);
    px(9, 4, g2);
    px(7, 3, g2);
    px(5, 5, g3);
    px(9, 5, g3);
    px(7, 5, "#E4566A");
  } else {
    for (const [x, y] of [
      [7, 5],
      [6, 4],
      [5, 3],
    ]) {
      px(x, y, R.ol);
    }
    px(4, 3, R.sk);
    for (const [x, y] of [
      [9, 5],
      [9, 4],
      [9, 3],
    ]) {
      px(x, y, R.ol);
    }
    px(8, 2, R.sk);
  }

  drawWing(front, true);

  if (asleep) {
    const z = "#8C90A6";
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [2, 0],
      [3, 0],
      [2, 1],
      [1, 2],
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]) {
      px(x, y, z);
    }
  }

  beeCanvasCache.set(key, cv);
  return cv;
}

function getBeeDataUrl(
  name: string,
  artState: BeeArtState,
  frame: 0 | 1,
  isQueen = false,
): string | null {
  if (Platform.OS !== "web" || typeof document === "undefined") return null;
  const queen = isQueen || name === "coordinator";
  const key = `${name}\0${artState}\0${frame}\0${queen ? 1 : 0}`;
  const cached = beeUrlCache.get(key);
  if (cached) return cached;
  if (beeUrlCache.size > 1024) beeUrlCache.clear();
  const cv = getBeeCanvas(name, artState, frame, queen);
  if (!cv) return null;
  try {
    const url = cv.toDataURL();
    beeUrlCache.set(key, url);
    return url;
  } catch {
    return null;
  }
}

// ===========================================================================
// Lightweight GIF89a Encoder (Web Export GIF, faithful to swarm_board/gif.js)
// ===========================================================================

const LZW_HASH_SIZE = 5003;

class GifByteWriter {
  private buf: Uint8Array;
  private len = 0;

  constructor(cap = 65536) {
    this.buf = new Uint8Array(cap);
  }

  private ensure(n: number) {
    if (this.len + n <= this.buf.length) return;
    let next = this.buf.length;
    while (next < this.len + n) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }

  u8(v: number) {
    this.ensure(1);
    this.buf[this.len++] = v & 0xff;
  }

  u16(v: number) {
    this.ensure(2);
    this.buf[this.len++] = v & 0xff;
    this.buf[this.len++] = (v >> 8) & 0xff;
  }

  ascii(s: string) {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i += 1) {
      this.buf[this.len++] = s.charCodeAt(i) & 0xff;
    }
  }

  bytes(arr: Uint8Array) {
    this.ensure(arr.length);
    this.buf.set(arr, this.len);
    this.len += arr.length;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}

function quantizeGifFrames(rgbaFrames: Uint8ClampedArray[], maxColors = 255) {
  const limit = Math.max(2, Math.min(255, maxColors | 0));
  const exact = new Map<number, number>();
  let overflow = false;

  for (let f = 0; f < rgbaFrames.length && !overflow; f += 1) {
    const data = rgbaFrames[f];
    let lastRgb = -1;
    for (let i = 0; i < data.length; i += 4) {
      const rgb = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
      if (rgb === lastRgb) continue;
      lastRgb = rgb;
      if (!exact.has(rgb)) {
        if (exact.size >= limit) {
          overflow = true;
          break;
        }
        exact.set(rgb, exact.size);
      }
    }
  }

  if (!overflow) {
    const count = Math.max(1, exact.size);
    const colorBits = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(2, count + 1)))));
    const palette = new Uint8Array((1 << colorBits) * 3);
    for (const [rgb, idx] of exact) {
      palette[idx * 3] = (rgb >> 16) & 0xff;
      palette[idx * 3 + 1] = (rgb >> 8) & 0xff;
      palette[idx * 3 + 2] = rgb & 0xff;
    }
    const transparentIndex = count;
    const nearest = (r: number, g: number, b: number) => {
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < count; i += 1) {
        const dr = r - palette[i * 3];
        const dg = g - palette[i * 3 + 1];
        const db = b - palette[i * 3 + 2];
        const d = dr * dr + dg * dg + db * db;
        if (d < bestDist) {
          bestDist = d;
          best = i;
          if (d === 0) break;
        }
      }
      return best;
    };
    const mapFrame = (rgba: Uint8ClampedArray, out: Uint8Array) => {
      let lastRgb = -1;
      let lastIdx = 0;
      for (let i = 0, p = 0; i < rgba.length; i += 4, p += 1) {
        const r = rgba[i];
        const g = rgba[i + 1];
        const b = rgba[i + 2];
        const rgb = (r << 16) | (g << 8) | b;
        if (rgb !== lastRgb) {
          lastRgb = rgb;
          let idx = exact.get(rgb);
          if (idx === undefined) {
            idx = nearest(r, g, b);
            exact.set(rgb, idx);
          }
          lastIdx = idx;
        }
        out[p] = lastIdx;
      }
    };
    return { palette, colorBits, transparentIndex, mapFrame };
  }

  // 5-bit median-cut quantization for color-rich frames
  const counts = new Uint32Array(32768);
  const sumR = new Float64Array(32768);
  const sumG = new Float64Array(32768);
  const sumB = new Float64Array(32768);
  let totalPixels = 0;
  for (const frame of rgbaFrames) totalPixels += frame.length >>> 2;
  const stride = Math.max(1, Math.floor(totalPixels / 3_000_000));
  const byteStep = stride * 4;

  for (let f = 0; f < rgbaFrames.length; f += 1) {
    const data = rgbaFrames[f];
    for (let i = (f % stride) * 4; i < data.length; i += byteStep) {
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const q = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      counts[q] += 1;
      sumR[q] += r;
      sumG[q] += g;
      sumB[q] += b;
    }
  }

  interface Bucket {
    r: number;
    g: number;
    b: number;
    c: number;
    sr: number;
    sg: number;
    sb: number;
  }

  const buckets: Bucket[] = [];
  for (let q = 0; q < 32768; q += 1) {
    const c = counts[q];
    if (!c) continue;
    buckets.push({
      r: (q >> 10) & 31,
      g: (q >> 5) & 31,
      b: q & 31,
      c,
      sr: sumR[q],
      sg: sumG[q],
      sb: sumB[q],
    });
  }

  const makeBox = (items: Bucket[]) => {
    let rMin = 31;
    let rMax = 0;
    let gMin = 31;
    let gMax = 0;
    let bMin = 31;
    let bMax = 0;
    let total = 0;
    for (const it of items) {
      if (it.r < rMin) rMin = it.r;
      if (it.r > rMax) rMax = it.r;
      if (it.g < gMin) gMin = it.g;
      if (it.g > gMax) gMax = it.g;
      if (it.b < bMin) bMin = it.b;
      if (it.b > bMax) bMax = it.b;
      total += it.c;
    }
    const rRange = rMax - rMin;
    const gRange = gMax - gMin;
    const bRange = bMax - bMin;
    const span = Math.max(rRange, gRange, bRange);
    const axis: "r" | "g" | "b" = span === rRange ? "r" : span === gRange ? "g" : "b";
    return { items, total, axis, score: items.length > 1 ? span * Math.sqrt(total) : -1 };
  };

  const boxes = buckets.length ? [makeBox(buckets)] : [];
  while (boxes.length < limit) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      if (boxes[i].score > bestScore) {
        bestScore = boxes[i].score;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    const box = boxes[bestIdx];
    const axis = box.axis;
    box.items.sort((a, b) => a[axis] - b[axis]);
    const half = box.total / 2;
    let acc = 0;
    let split = 1;
    for (let i = 0; i < box.items.length - 1; i += 1) {
      acc += box.items[i].c;
      if (acc >= half) {
        split = i + 1;
        break;
      }
    }
    boxes[bestIdx] = makeBox(box.items.slice(0, split));
    boxes.push(makeBox(box.items.slice(split)));
  }

  const count = Math.max(1, boxes.length);
  const colorBits = Math.max(1, Math.min(8, Math.ceil(Math.log2(Math.max(2, count + 1)))));
  const palette = new Uint8Array((1 << colorBits) * 3);
  for (let i = 0; i < boxes.length; i += 1) {
    let sr = 0;
    let sg = 0;
    let sb = 0;
    let sc = 0;
    for (const it of boxes[i].items) {
      sr += it.sr;
      sg += it.sg;
      sb += it.sb;
      sc += it.c;
    }
    palette[i * 3] = Math.round(sr / sc);
    palette[i * 3 + 1] = Math.round(sg / sc);
    palette[i * 3 + 2] = Math.round(sb / sc);
  }
  const transparentIndex = count;
  const lut = new Int16Array(32768).fill(-1);
  const nearest = (r: number, g: number, b: number) => {
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < count; i += 1) {
      const dr = r - palette[i * 3];
      const dg = g - palette[i * 3 + 1];
      const db = b - palette[i * 3 + 2];
      const d = dr * dr + dg * dg + db * db;
      if (d < bestDist) {
        bestDist = d;
        best = i;
        if (d === 0) break;
      }
    }
    return best;
  };
  const mapFrame = (rgba: Uint8ClampedArray, out: Uint8Array) => {
    let lastQ = -1;
    let lastIdx = 0;
    for (let i = 0, p = 0; i < rgba.length; i += 4, p += 1) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const b = rgba[i + 2];
      const q = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      if (q !== lastQ) {
        lastQ = q;
        let idx = lut[q];
        if (idx < 0) {
          const c = counts[q];
          idx =
            c > 0
              ? nearest(sumR[q] / c, sumG[q] / c, sumB[q] / c)
              : nearest((q >> 10) * 8 + 4, ((q >> 5) & 31) * 8 + 4, (q & 31) * 8 + 4);
          lut[q] = idx;
        }
        lastIdx = idx;
      }
      out[p] = lastIdx;
    }
  };
  return { palette, colorBits, transparentIndex, mapFrame };
}

function writeGifLzw(
  writer: GifByteWriter,
  indices: Uint8Array,
  minCodeSize: number,
  hashKeys: Int32Array,
  hashVals: Uint16Array,
) {
  const lzwMin = Math.max(2, minCodeSize);
  writer.u8(lzwMin);

  const clearCode = 1 << lzwMin;
  const eoiCode = clearCode + 1;
  let nextCode = eoiCode + 1;
  let codeSize = lzwMin + 1;
  let maxForSize = 1 << codeSize;
  hashKeys.fill(-1);

  const sub = new Uint8Array(255);
  let subLen = 0;
  let bitBuf = 0;
  let bitCount = 0;

  const flushSub = () => {
    if (subLen === 0) return;
    writer.u8(subLen);
    writer.bytes(sub.subarray(0, subLen));
    subLen = 0;
  };
  const emit = (code: number, bits: number) => {
    bitBuf |= code << bitCount;
    bitCount += bits;
    while (bitCount >= 8) {
      sub[subLen++] = bitBuf & 0xff;
      if (subLen === 255) flushSub();
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  emit(clearCode, codeSize);
  if (indices.length > 0) {
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      let h = (Math.imul(key, 2654435761) >>> 0) % LZW_HASH_SIZE;
      let found = -1;
      while (hashKeys[h] !== -1) {
        if (hashKeys[h] === key) {
          found = hashVals[h];
          break;
        }
        h = h + 1 === LZW_HASH_SIZE ? 0 : h + 1;
      }
      if (found >= 0) {
        prefix = found;
      } else {
        emit(prefix, codeSize);
        if (nextCode < 4096) {
          if (nextCode === maxForSize && codeSize < 12) {
            codeSize += 1;
            maxForSize = 1 << codeSize;
          }
          hashKeys[h] = key;
          hashVals[h] = nextCode++;
        } else {
          emit(clearCode, codeSize);
          hashKeys.fill(-1);
          nextCode = eoiCode + 1;
          codeSize = lzwMin + 1;
          maxForSize = 1 << codeSize;
        }
        prefix = k;
      }
    }
    emit(prefix, codeSize);
    if (nextCode === maxForSize && codeSize < 12) codeSize += 1;
  }
  emit(eoiCode, codeSize);
  if (bitCount > 0) sub[subLen++] = bitBuf & 0xff;
  flushSub();
  writer.u8(0);
}

function createGifEncoder(width: number, height: number, sampleFrames: Uint8ClampedArray[]) {
  const pixelCount = width * height;
  const { palette, colorBits, transparentIndex, mapFrame } = quantizeGifFrames(sampleFrames);

  const out = new GifByteWriter(Math.max(16384, pixelCount));
  out.ascii("GIF89a");
  out.u16(width);
  out.u16(height);
  out.u8(0x80 | ((colorBits - 1) << 4) | (colorBits - 1));
  out.u8(0);
  out.u8(0);
  out.bytes(palette);

  // NETSCAPE2.0 infinite loop
  out.u8(0x21);
  out.u8(0xff);
  out.u8(0x0b);
  out.ascii("NETSCAPE2.0");
  out.u8(0x03);
  out.u8(0x01);
  out.u16(0);
  out.u8(0x00);

  const cur = new Uint8Array(pixelCount);
  const prev = new Uint8Array(pixelCount);
  const hashKeys = new Int32Array(LZW_HASH_SIZE);
  const hashVals = new Uint16Array(LZW_HASH_SIZE);
  let subBuf: Uint8Array | null = null;
  let frameIndex = 0;

  return {
    addFrame(rgba: Uint8ClampedArray, delayMs: number) {
      mapFrame(rgba, cur);
      const delayCs = Math.max(2, Math.min(65535, Math.round((delayMs || 100) / 10)));
      let left = 0;
      let top = 0;
      let fw = width;
      let fh = height;
      let pixels: Uint8Array = cur;
      let hasTrans = false;

      if (frameIndex === 0) {
        prev.set(cur);
      } else {
        let minX = width;
        let minY = height;
        let maxX = -1;
        let maxY = -1;
        for (let y = 0, p = 0; y < height; y += 1) {
          for (let x = 0; x < width; x += 1, p += 1) {
            if (cur[p] !== prev[p]) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
        hasTrans = true;
        if (maxX < minX) {
          fw = 1;
          fh = 1;
          pixels = new Uint8Array([transparentIndex]);
        } else {
          left = minX;
          top = minY;
          fw = maxX - minX + 1;
          fh = maxY - minY + 1;
          const need = fw * fh;
          if (!subBuf || subBuf.length < need) subBuf = new Uint8Array(need);
          let q = 0;
          for (let y = minY; y <= maxY; y += 1) {
            let p = y * width + minX;
            for (let x = minX; x <= maxX; x += 1, p += 1, q += 1) {
              if (cur[p] === prev[p]) {
                subBuf[q] = transparentIndex;
              } else {
                subBuf[q] = cur[p];
                prev[p] = cur[p];
              }
            }
          }
          pixels = subBuf.subarray(0, need);
        }
      }

      out.u8(0x21);
      out.u8(0xf9);
      out.u8(0x04);
      out.u8((1 << 2) | (hasTrans ? 1 : 0));
      out.u16(delayCs);
      out.u8(hasTrans ? transparentIndex : 0);
      out.u8(0x00);

      out.u8(0x2c);
      out.u16(left);
      out.u16(top);
      out.u16(fw);
      out.u16(fh);
      out.u8(0x00);

      writeGifLzw(out, pixels, colorBits, hashKeys, hashVals);
      frameIndex += 1;
    },
    finish(): Uint8Array {
      out.u8(0x3b);
      return out.finish();
    },
  };
}

// ===========================================================================
// Mention Graph Model & Layout (official app.js layout + edgeGeom)
// ===========================================================================

interface GraphNode {
  id: string;
  row: number;
  member: SwarmMember | null;
}

interface NodeBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface GraphEdgeData {
  key: string;
  from: string;
  to: string;
  direct: number;
  viaAll: number;
  total: number;
}

interface GraphModel {
  nodes: GraphNode[];
  edges: GraphEdgeData[];
  broadcasts: Map<string, number>;
  unaddressed: Map<string, number>;
  activeNodes: Set<string>;
  current: SwarmMessage | null;
  curTargets: Set<string>;
  maxEdge: number;
  upto: number;
  replaying: boolean;
}

function isGraphMessage(message: SwarmMessage): boolean {
  return message.kind !== "control" && message.kind !== "channel_control";
}

function getMessageTimeMs(message: SwarmMessage): number | null {
  if (typeof message.timeMs === "number" && Number.isFinite(message.timeMs)) {
    return message.timeMs;
  }
  return parseBoardTime(message.time);
}

function extractTargets(
  message: SwarmMessage,
  expandBroadcast: boolean,
  taskMemberNames: ReadonlySet<string>,
  roleWorkerNames: ReadonlySet<string>,
): { direct: Set<string>; viaAll: Set<string> } {
  const direct = new Set<string>();
  const viaAll = new Set<string>();

  for (const mention of message.mentions) {
    if (!mention || mention === message.agent || roleWorkerNames.has(mention)) continue;
    direct.add(mention);
  }

  if (expandBroadcast && message.all) {
    for (const memberName of taskMemberNames) {
      if (memberName !== message.agent && !direct.has(memberName)) {
        viaAll.add(memberName);
      }
    }
  }

  return { direct, viaAll };
}

function computeGraphModel(
  snapshot: SwarmSnapshot,
  allMessages: readonly SwarmMessage[],
  options: {
    replaying: boolean;
    upto: number;
    expandBroadcast: boolean;
    hideInactive: boolean;
  },
): GraphModel {
  const { replaying, upto, expandBroadcast, hideInactive } = options;
  const roster = snapshot.members;
  const roleWorkerNames = new Set(roster.filter((m) => m.roleWorker).map((m) => m.name));
  const taskMembers = roster.filter((m) => !m.roleWorker);
  const taskMemberNames = new Set(taskMembers.map((m) => m.name));

  const sortedTaskMembers = [...taskMembers].sort((a, b) => {
    if (a.role === "coordinator" && b.role !== "coordinator") return -1;
    if (b.role === "coordinator" && a.role !== "coordinator") return 1;
    return a.name.localeCompare(b.name);
  });

  const outsiderSet = new Set<string>();
  for (const message of allMessages) {
    if (!taskMemberNames.has(message.agent) && !roleWorkerNames.has(message.agent)) {
      outsiderSet.add(message.agent);
    }
  }

  const allNodes: GraphNode[] = [
    ...sortedTaskMembers.map((member) => ({
      id: member.name,
      row: member.role === "coordinator" ? 0 : 1,
      member,
    })),
    ...Array.from(outsiderSet)
      .sort()
      .map((name) => ({ id: name, row: 2, member: null })),
  ];

  const activeNodes = new Set<string>(["coordinator"]);
  const edgeMap = new Map<string, GraphEdgeData>();
  const broadcasts = new Map<string, number>();
  const unaddressed = new Map<string, number>();

  const clampedUpto = Math.max(0, Math.min(upto, allMessages.length));
  for (let i = 0; i < clampedUpto; i += 1) {
    const message = allMessages[i];
    if (roleWorkerNames.has(message.agent)) continue;
    activeNodes.add(message.agent);

    const { direct, viaAll } = extractTargets(
      message,
      expandBroadcast,
      taskMemberNames,
      roleWorkerNames,
    );

    if (message.all) {
      broadcasts.set(message.agent, (broadcasts.get(message.agent) ?? 0) + 1);
    }

    const hasOtherMention = message.mentions.some((m) => m !== message.agent);
    if (direct.size === 0 && viaAll.size === 0 && !message.all && !hasOtherMention) {
      unaddressed.set(message.agent, (unaddressed.get(message.agent) ?? 0) + 1);
    }

    for (const target of direct) {
      activeNodes.add(target);
      const key = `${message.agent}>${target}`;
      const existing = edgeMap.get(key) ?? {
        key,
        from: message.agent,
        to: target,
        direct: 0,
        viaAll: 0,
        total: 0,
      };
      existing.direct += 1;
      existing.total += 1;
      edgeMap.set(key, existing);
    }

    for (const target of viaAll) {
      if (!hideInactive) activeNodes.add(target);
      const key = `${message.agent}>${target}`;
      const existing = edgeMap.get(key) ?? {
        key,
        from: message.agent,
        to: target,
        direct: 0,
        viaAll: 0,
        total: 0,
      };
      existing.viaAll += 1;
      existing.total += 1;
      edgeMap.set(key, existing);
    }
  }

  const current = replaying && clampedUpto > 0 ? allMessages[clampedUpto - 1] : null;
  const currentDirect = new Set<string>();
  const curTargets = new Set<string>();

  if (current && !roleWorkerNames.has(current.agent)) {
    currentDirect.add(current.agent);
    const directOnly = extractTargets(current, false, taskMemberNames, roleWorkerNames);
    for (const t of directOnly.direct) currentDirect.add(t);

    const expanded = extractTargets(current, expandBroadcast, taskMemberNames, roleWorkerNames);
    for (const t of expanded.direct) curTargets.add(t);
    for (const t of expanded.viaAll) curTargets.add(t);
  }

  const nodes = hideInactive
    ? allNodes.filter((node) => {
        if (currentDirect.has(node.id)) return true;
        const isKilled = node.member?.status === "killed";
        return activeNodes.has(node.id) && !isKilled;
      })
    : allNodes;

  const visibleIds = new Set(nodes.map((n) => n.id));
  const edges = Array.from(edgeMap.values())
    .filter((edge) => visibleIds.has(edge.from) && visibleIds.has(edge.to))
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key));

  let maxEdge = 1;
  for (const edge of edges) {
    if (edge.total > maxEdge) maxEdge = edge.total;
  }

  return {
    nodes,
    edges,
    broadcasts,
    unaddressed,
    activeNodes,
    current,
    curTargets,
    maxEdge,
    upto: clampedUpto,
    replaying,
  };
}

function pillWidth(id: string, maxW: number, withBee: boolean): number {
  const base = withBee ? 54 : 34;
  const full = Math.max(72, base + Math.ceil(id.length * 6.8));
  return id === "coordinator" ? full : Math.min(maxW, full);
}

function computeMentionLayout(
  nodes: readonly GraphNode[],
  width: number,
  withBee: boolean,
): { pos: Map<string, NodeBox>; height: number } {
  const nodeH = 28;
  const pos = new Map<string, NodeBox>();

  if (nodes.length === 0) return { pos, height: 140 };

  if (nodes.length === 1) {
    const only = nodes[0];
    pos.set(only.id, {
      x: width / 2,
      y: 66,
      w: pillWidth(only.id, Math.min(180, width - 32), withBee),
      h: nodeH,
    });
    return { pos, height: 132 };
  }

  if (nodes.length <= 16) {
    const count = nodes.length;
    const maxW = Math.min(162, Math.max(116, width / Math.max(4, Math.ceil(count / 2) + 1) - 10));
    const rx = Math.max(60, width / 2 - maxW / 2 - 14);
    const ry = count <= 2 ? 60 : Math.min(220, Math.max(110, count * 20));
    const cx = width / 2;
    const cy = ry + nodeH / 2 + 20;

    nodes.forEach((node, index) => {
      const a = -Math.PI / 2 + (2 * Math.PI * index) / count;
      pos.set(node.id, {
        x: cx + rx * Math.cos(a),
        y: cy + ry * Math.sin(a),
        w: pillWidth(node.id, maxW, withBee),
        h: nodeH,
      });
    });

    return { pos, height: Math.round(cy + ry + nodeH / 2 + 20) };
  }

  const rows = new Map<number, GraphNode[]>();
  for (const node of nodes) {
    const bucket = rows.get(node.row) ?? [];
    bucket.push(node);
    rows.set(node.row, bucket);
  }

  const minNodeW = 114;
  const lineH = 64;
  const rowGap = 40;
  const perLine = Math.max(1, Math.floor(width / (minNodeW + 12)));
  let y = 32;

  for (const rowKey of Array.from(rows.keys()).sort((a, b) => a - b)) {
    const list = rows.get(rowKey) ?? [];
    for (let i = 0; i < list.length; i += perLine) {
      const line = list.slice(i, i + perLine);
      const gap = width / (line.length + 1);
      const w = Math.min(158, Math.max(minNodeW, gap - 12));
      line.forEach((node, j) => {
        pos.set(node.id, {
          x: gap * (j + 1),
          y: y + (line.length > 3 && j % 2 ? 14 : 0),
          w: pillWidth(node.id, Math.min(w, gap - 8), withBee),
          h: nodeH,
        });
      });
      y += lineH;
    }
    y += rowGap;
  }

  return { pos, height: Math.max(160, y - rowGap + 14) };
}

interface EdgeGeomResult {
  d: string;
  start: { x: number; y: number };
  mx: number;
  my: number;
  end: { x: number; y: number };
  labelX: number;
  labelY: number;
}

function computeEdgeGeometry(a: NodeBox, b: NodeBox): EdgeGeomResult {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const bend = 24;
  const mx = (a.x + b.x) / 2 + nx * bend;
  const my = (a.y + b.y) / 2 + ny * bend;

  const trim = (p: NodeBox, q: { x: number; y: number }) => {
    const tx = q.x - p.x;
    const ty = q.y - p.y;
    const l = Math.hypot(tx, ty) || 1;
    const ux = tx / l;
    const uy = ty / l;
    const toBorder = Math.min(
      ux !== 0 ? p.w / 2 / Math.abs(ux) : Infinity,
      uy !== 0 ? p.h / 2 / Math.abs(uy) : Infinity,
    );
    const t = Math.min(0.45 * l, toBorder + 4);
    return { x: p.x + ux * t, y: p.y + uy * t };
  };

  const start = trim(a, { x: mx, y: my });
  const end = trim(b, { x: mx, y: my });
  // True midpoint on quadratic Bezier curve at t = 0.5
  const labelX = 0.25 * start.x + 0.5 * mx + 0.25 * end.x;
  const labelY = 0.25 * start.y + 0.5 * my + 0.25 * end.y;
  return {
    d: `M${start.x.toFixed(1)},${start.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${end.x.toFixed(1)},${end.y.toFixed(1)}`,
    start,
    mx,
    my,
    end,
    labelX,
    labelY,
  };
}

// ===========================================================================
// Honeycomb Hive Map Model (faithful port of Antigravity swarm_board/hive.js)
// ===========================================================================

type HiveBeeStatus =
  | "working"
  | "wait"
  | "needs"
  | "issue"
  | "done"
  | "idle"
  | "retired"
  | "unborn";

interface HiveBeeState {
  st: HiveBeeStatus;
  who: string | null;
}

interface HiveWorkstream {
  id: string;
  title: string;
  owners: string[];
  state: string;
}

interface HiveCell {
  id: string;
  title: string;
  goal: string;
  bees: string[];
  total: number;
  done: number;
  count?: number;
}

const HV_RING: ReadonlyArray<readonly [number, number]> = [
  [0, -1],
  [1, -1],
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
];

const HV_FEW: Readonly<Record<number, readonly number[]>> = {
  1: [0],
  2: [5, 1],
  3: [0, 2, 4],
  4: [5, 1, 4, 2],
  5: [5, 0, 1, 4, 2],
};

const HV_ASK_RE = /\?|could you|can you|please|ping me|waiting on/i;
const HV_DONE_POST_RE = /^(@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|`|_)?\[done\]/i;
const HV_ROLE_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;
const HV_BUSY_MS = 45 * 60 * 1000;
const HV_ASK_MS = 6 * 3600 * 1000;

function isHiveRoleMember(
  name: string,
  byName: ReadonlyMap<string, SwarmMember>,
): boolean {
  const m = byName.get(name);
  return Boolean(m && (m.roleWorker || m.narrator)) || HV_ROLE_NAME_RE.test(name);
}

function isDonePostText(text: string): boolean {
  return HV_DONE_POST_RE.test(text.trim());
}

function hiveSlots(n: number): Array<readonly [number, number]> {
  if (n < 1) return [];
  if (n < 6 && HV_FEW[n]) return HV_FEW[n].map((k) => HV_RING[k]);
  const out: Array<readonly [number, number]> = [];
  const dirs: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [0, -1],
    [1, -1],
  ];
  for (let k = 1; out.length < n; k += 1) {
    let q = 0;
    let r = -k;
    for (const [dq, dr] of dirs) {
      for (let j = 0; j < k; j += 1) {
        out.push([q, r]);
        q += dq;
        r += dr;
      }
    }
  }
  return out.slice(0, n);
}

function extractHiveThreadsAndWorkstreams(
  snapshot: SwarmSnapshot,
  allByName: ReadonlyMap<string, SwarmMember>,
  team: readonly SwarmMember[],
  leadName: string,
  latestPostByAgent: ReadonlyMap<string, SwarmMessage>,
  waitingOnByAgent: ReadonlyMap<string, string>,
  finished: boolean,
): {
  threads: Array<{ id: string; title: string; goal: string; workstreams: string[] }>;
  workstreams: HiveWorkstream[];
} {
  const workstreams: HiveWorkstream[] = [];
  const threads: Array<{ id: string; title: string; goal: string; workstreams: string[] }> = [];
  const isCoordName = (name: string) =>
    name === leadName || name === "coordinator" || allByName.get(name)?.role === "coordinator";

  // 1. Prefer narrator view.json threads/workstreams if present (excluding role workers)
  const vj = snapshot.view?.json;
  const VALID_STATES = new Set(["queued", "active", "blocked", "review", "done", "failed"]);
  if (vj && Array.isArray(vj.workstreams)) {
    for (const raw of vj.workstreams) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      const id = String(obj.id ?? obj.title ?? "");
      if (!id) continue;
      const owners = Array.isArray(obj.owners)
        ? obj.owners
            .map(String)
            .filter((o) => Boolean(o) && !isHiveRoleMember(o, allByName))
        : [];
      const rawState0 = VALID_STATES.has(String(obj.state ?? ""))
        ? String(obj.state)
        : "active";
      const finalState = finished && rawState0 !== "failed" ? "done" : rawState0;
      workstreams.push({
        id,
        title: String(obj.title ?? id),
        owners: owners.length > 0 ? owners : [leadName],
        state: finalState === "failed" ? "blocked" : finalState,
      });
    }
  }
  if (vj && Array.isArray(vj.threads) && workstreams.length > 0) {
    const wsIdSet = new Set(workstreams.map((w) => w.id));
    for (const raw of vj.threads) {
      if (!raw || typeof raw !== "object") continue;
      const obj = raw as Record<string, unknown>;
      if (!obj.title || !Array.isArray(obj.workstreams)) continue;
      const wsIds = obj.workstreams.map(String).filter((id) => wsIdSet.has(id));
      if (wsIds.length === 0) continue;
      threads.push({
        id: String(obj.id ?? obj.title).slice(0, 48),
        title: String(obj.title).slice(0, 40),
        goal: String(obj.goal ?? "").slice(0, 100),
        workstreams: wsIds,
      });
    }
  }

  // 2. Fallback to plan.json threads + tasks (mirroring official hive.js fallbackState & isRole)
  if (workstreams.length === 0) {
    const planTasks = snapshot.plan?.tasks ?? {};
    const fallbackState = (m: SwarmMember | undefined, taskKey: string): string => {
      const lp = latestPostByAgent.get(m?.name ?? taskKey);
      if (m?.status === "killed") return "done";
      if (waitingOnByAgent.has(m?.name ?? taskKey)) return "blocked";
      if (m?.status === "working") return "active";
      if (lp) return finished || isDonePostText(lp.text) ? "done" : "review";
      return "queued";
    };

    const seenIds = new Set<string>();
    // Include all deliverable task workers from the roster
    for (const m of team) {
      if (m.role === "coordinator") continue;
      seenIds.add(m.name);
      const taskDesc =
        typeof planTasks[m.name] === "string" && planTasks[m.name].trim()
          ? planTasks[m.name].trim()
          : m.name;
      workstreams.push({
        id: m.name,
        title: taskDesc,
        owners: [m.name],
        state: fallbackState(m, m.name),
      });
    }
    // Also include planned tasks for not-yet-spawned deliverable workers (never role workers/coordinator)
    for (const [taskKey, taskDesc] of Object.entries(planTasks)) {
      if (
        !taskKey ||
        seenIds.has(taskKey) ||
        isCoordName(taskKey) ||
        isHiveRoleMember(taskKey, allByName)
      ) {
        continue;
      }
      seenIds.add(taskKey);
      workstreams.push({
        id: taskKey,
        title: taskDesc || taskKey,
        owners: [taskKey],
        state: fallbackState(undefined, taskKey),
      });
    }

    if (snapshot.plan && Array.isArray(snapshot.plan.threads)) {
      const wsIdSet = new Set(workstreams.map((w) => w.id));
      for (const t of snapshot.plan.threads) {
        const wsIds = t.tasks.filter(
          (id) =>
            typeof id === "string" &&
            !isCoordName(id) &&
            !isHiveRoleMember(id, allByName) &&
            wsIdSet.has(id),
        );
        if (wsIds.length === 0) continue;
        threads.push({
          id: t.id || t.title,
          title: t.title,
          goal: t.goal ?? "",
          workstreams: wsIds,
        });
      }
    }
  }

  return { threads, workstreams };
}

function computeHiveData(
  snapshot: SwarmSnapshot,
  allMessages: readonly SwarmMessage[],
  replaySeq: number | null,
): {
  leadName: string;
  states: Map<string, HiveBeeState>;
  cells: HiveCell[];
  beam: SwarmMessage | null;
  allDone: number;
  allTot: number;
  memberMap: Map<string, SwarmMember>;
  latestPostByAgent: Map<string, SwarmMessage>;
} {
  const allByName = new Map(snapshot.members.map((m) => [m.name, m]));
  const leadMember = snapshot.members.find((m) => m.role === "coordinator");
  const leadName = leadMember ? leadMember.name : "coordinator";
  const team = snapshot.members.filter((m) => !isHiveRoleMember(m.name, allByName));
  const memberMap = new Map(team.map((m) => [m.name, m]));
  const names = team.map((m) => m.name);
  const posts = allMessages.filter((m) => !isHiveRoleMember(m.agent, allByName));

  const latestPostByAgent = new Map<string, SwarmMessage>();
  const lastPostIdx = new Map<string, number>();
  posts.forEach((p, idx) => {
    if (replaySeq === null || p.seq <= replaySeq) {
      latestPostByAgent.set(p.agent, p);
      lastPostIdx.set(p.agent, idx);
    }
  });

  // Detect live swarm completion (matching official hive.js `closed` + all-workers-killed)
  const nonCoord = team.filter((m) => m.role !== "coordinator");
  const anyTeamWorking = team.some((m) => m.status === "working");
  const hasLiveSysAttention = snapshot.systemAttention.some(
    (a) => !isHiveRoleMember(a.member, allByName),
  );
  const lastTeamPost = posts[posts.length - 1] ?? null;
  const lastPostHasTaskMentions = Boolean(
    lastTeamPost &&
      lastTeamPost.mentions.some(
        (t) => t !== leadName && !isHiveRoleMember(t, allByName),
      ),
  );
  const closedByCoordinator =
    !anyTeamWorking &&
    !hasLiveSysAttention &&
    Boolean(lastTeamPost) &&
    lastTeamPost.agent === leadName &&
    !lastPostHasTaskMentions &&
    isDonePostText(lastTeamPost.text);
  const allWorkersKilled =
    nonCoord.length > 0 &&
    nonCoord.every((m) => m.status === "killed") &&
    !anyTeamWorking;
  const finished = closedByCoordinator || allWorkersKilled;

  // Compute live waiting-on relationships before building fallback workstreams
  const waitingOnByAgent = new Map<string, string>();
  if (replaySeq === null && !finished) {
    for (const m of team) {
      if (m.status === "killed" || m.status === "working") continue;
      const lpIdx = lastPostIdx.get(m.name);
      if (lpIdx === undefined) continue;
      const lp = posts[lpIdx];
      const directTo = lp.mentions.filter(
        (t) => t !== m.name && !isHiveRoleMember(t, allByName),
      );
      if (
        directTo.length > 0 &&
        HV_ASK_RE.test(lp.text) &&
        (lastPostIdx.get(directTo[0]) ?? -1) <= lpIdx
      ) {
        waitingOnByAgent.set(m.name, directTo[0]);
      }
    }
  }

  const { threads, workstreams } = extractHiveThreadsAndWorkstreams(
    snapshot,
    allByName,
    team,
    leadName,
    latestPostByAgent,
    waitingOnByAgent,
    finished,
  );
  const wsById = new Map(workstreams.map((w) => [w.id, w]));

  const states = new Map<string, HiveBeeState>();
  let doneFn: ((name: string) => boolean) | null = null;
  let beam: SwarmMessage | null = null;

  if (replaySeq === null) {
    // Live state calculation (faithful to hive.js `hiveStates(sc, null)`)
    const issueMembers = new Set(
      snapshot.systemAttention
        .filter((a) => !isHiveRoleMember(a.member, allByName))
        .map((a) => a.member),
    );

    for (const m of team) {
      let st: HiveBeeStatus = "idle";
      let who: string | null = null;

      if (m.status === "killed") {
        st = "retired";
      } else if (finished) {
        st = m.role === "coordinator" ? "idle" : "done";
      } else if (m.failure || issueMembers.has(m.name)) {
        st = "issue";
      } else if (m.status === "working") {
        st = "working";
      } else if (waitingOnByAgent.has(m.name)) {
        st = "wait";
        who = waitingOnByAgent.get(m.name) ?? null;
      } else if (m.role !== "coordinator") {
        const owned = workstreams.filter((w) => w.owners.includes(m.name));
        if (owned.length > 0 && owned.every((w) => w.state === "done")) {
          st = "done";
        } else if (owned.length === 0) {
          const lp = latestPostByAgent.get(m.name);
          if (lp && isDonePostText(lp.text)) st = "done";
        }
      }
      states.set(m.name, { st, who });
    }

    const coord = memberMap.get(leadName);
    if (
      !finished &&
      coord &&
      coord.status !== "killed" &&
      (coord.replyAsk ||
        snapshot.systemAttention.some((a) => a.member === leadName))
    ) {
      states.set(leadName, { st: "needs", who: null });
    }

    const lp = posts[posts.length - 1] ?? null;
    if (lp) {
      const ms = getMessageTimeMs(lp);
      if (ms !== null && Date.now() - ms < 90_000) {
        beam = lp;
      }
    }
  } else {
    // Historical replay state calculation
    let i = -1;
    while (i + 1 < posts.length && posts[i + 1].seq <= replaySeq) i += 1;

    const fin = new Map<string, number>();
    posts.forEach((p, k) => fin.set(p.agent, k));

    const lastPost = new Map<string, number>();
    const lastIn = new Map<string, number>();
    const born = new Set<string>([leadName]);

    const directRecipients = (p: SwarmMessage) =>
      p.mentions.filter((t) => t !== p.agent && !isHiveRoleMember(t, allByName));

    for (let k = 0; k <= i; k += 1) {
      const p = posts[k];
      born.add(p.agent);
      lastPost.set(p.agent, k);
      for (const t of directRecipients(p)) {
        born.add(t);
        lastIn.set(t, k);
      }
    }

    const tms = (k: number) => getMessageTimeMs(posts[k]) ?? 0;
    const now = i >= 0 ? tms(i) : 0;

    for (const n of names) {
      const m = memberMap.get(n);
      const lp = lastPost.get(n) ?? -1;
      const li = lastIn.get(n) ?? -1;
      const finIdx = fin.get(n);
      let st: HiveBeeStatus = "idle";
      let who: string | null = null;

      if (!born.has(n)) {
        st = "unborn";
      } else if (
        m?.status === "killed" &&
        (finIdx !== undefined
          ? i >= finIdx && (i > finIdx + 8 || now - tms(finIdx) > HV_BUSY_MS)
          : i > li + 8)
      ) {
        st = "retired";
      } else if (li > lp && now - tms(li) < HV_BUSY_MS) {
        st = "working";
        who = posts[li].agent;
      } else if (
        lp >= 0 &&
        HV_ASK_RE.test(posts[lp].text) &&
        directRecipients(posts[lp]).length > 0 &&
        now - tms(lp) < HV_ASK_MS &&
        (lastPost.get(directRecipients(posts[lp])[0]) ?? -1) <= lp
      ) {
        st = "wait";
        who = directRecipients(posts[lp])[0];
      } else if (lp >= 0 && finIdx !== undefined && finIdx <= i && n !== leadName) {
        st = "done";
      } else if (lp >= 0 && i - lp < 3 && now - tms(lp) < 4 * 60 * 1000) {
        st = "working";
      }
      states.set(n, { st, who: who === n ? null : who });
    }

    doneFn = (n: string) => {
      const s = states.get(n);
      const finIdx = fin.get(n);
      return Boolean(s && (s.st === "retired" || (finIdx !== undefined && finIdx <= i)));
    };
    beam = i >= 0 ? posts[i] : null;
  }

  // Build honeycomb cells
  const workers = names.filter((n) => n !== leadName && states.has(n));
  const wsDone = (w: HiveWorkstream) =>
    doneFn
      ? w.owners.every((o) => o === leadName || o === "coordinator" || doneFn!(o))
      : w.state === "done";
  const settled = (n: string) => {
    const s = states.get(n)?.st;
    return s === "done" || s === "retired";
  };

  const cells: HiveCell[] = [];
  if (threads.length > 0) {
    const cellWs = new Map<string, HiveWorkstream[]>();
    for (const t of threads) {
      const ws = t.workstreams
        .map((id) => wsById.get(id))
        .filter((item): item is HiveWorkstream => Boolean(item));
      const cell: HiveCell = {
        id: t.id,
        title: t.title,
        goal: t.goal,
        bees: [],
        total: ws.length,
        done: ws.filter(wsDone).length,
      };
      cells.push(cell);
      cellWs.set(t.id, ws);
    }

    const homed = new Set<string>();
    for (const n of workers) {
      const mine = cells.filter((c) =>
        (cellWs.get(c.id) ?? []).some((w) => w.owners.includes(n)),
      );
      if (!mine.length) continue;
      const openCell =
        mine.find((c) =>
          (cellWs.get(c.id) ?? []).some((w) => w.owners.includes(n) && !wsDone(w)),
        ) ?? mine[0];
      openCell.bees.push(n);
      homed.add(n);
    }
    const rest = workers.filter((n) => !homed.has(n));
    if (rest.length > 0) {
      cells.push({
        id: "_other",
        title: "Other",
        goal: "",
        bees: rest,
        total: rest.length,
        done: rest.filter(settled).length,
      });
    }
  } else {
    const buckets: Array<[string, (n: string) => boolean]> = [
      ["Working", (n) => states.get(n)?.st === "working"],
      [
        "Waiting",
        (n) => {
          const s = states.get(n)?.st;
          return s === "wait" || s === "issue";
        },
      ],
      ["Resting", (n) => states.get(n)?.st === "idle"],
      ["Done", settled],
    ];
    for (const [title, pick] of buckets) {
      const bees = workers.filter(pick);
      if (bees.length > 0) {
        cells.push({
          id: `_${title}`,
          title,
          goal: "",
          bees,
          total: bees.length,
          done: title === "Done" ? bees.length : 0,
          count: bees.length,
        });
      }
    }
  }

  const clampedCells = cells.slice(0, 400);
  const allDone = clampedCells.reduce((acc, c) => acc + c.done, 0);
  const allTot = clampedCells.reduce((acc, c) => acc + c.total, 0);

  return {
    leadName,
    states,
    cells: clampedCells,
    beam,
    allDone,
    allTot,
    memberMap,
    latestPostByAgent,
  };
}

function hiveStateLabel(s: HiveBeeState | undefined): string {
  if (!s) return "";
  switch (s.st) {
    case "working":
      return s.who ? `Working for @${s.who}` : "Working";
    case "wait":
      return s.who ? `Waiting on @${s.who}` : "Waiting";
    case "needs":
      return "Needs you";
    case "issue":
      return "Stuck";
    case "done":
      return "Done";
    case "idle":
      return "Resting";
    case "retired":
      return "Retired";
    case "unborn":
      return "Not started";
  }
}

function hexPath(x: number, y: number, r: number, a0Deg: number): string {
  let d = "";
  for (let k = 0; k < 6; k += 1) {
    const a = ((a0Deg + 60 * k) * Math.PI) / 180;
    d += `${k ? "L" : "M"}${(x + r * Math.cos(a)).toFixed(1)} ${(y + r * Math.sin(a)).toFixed(1)}`;
  }
  return `${d}Z`;
}

function wrapTitle(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const word of text.split(/\s+/)) {
    if (!word) continue;
    if (cur && cur.length + 1 + word.length > maxChars) {
      out.push(cur);
      cur = word;
    } else {
      cur = cur ? `${cur} ${word}` : word;
    }
  }
  if (cur) out.push(cur);
  if (out.length > 2) {
    out.length = 2;
    out[1] = `${out[1].slice(0, Math.max(1, out[1].length - 1))}…`;
  }
  return out;
}

function clipStr(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function computeReplayDelayMs(
  allMessages: readonly SwarmMessage[],
  idx: number,
  speed: ReplaySpeed,
  pacing: ReplayPacing,
): number {
  if (pacing === "even" || idx <= 0 || idx >= allMessages.length) {
    return Math.max(140, Math.round(1400 / speed));
  }
  const curMs = getMessageTimeMs(allMessages[idx]);
  const prevMs = getMessageTimeMs(allMessages[idx - 1]);
  if (curMs === null || prevMs === null) {
    return Math.max(140, Math.round(1400 / speed));
  }
  const gap = Math.max(0, curMs - prevMs);
  return Math.min(4000, Math.max(250, Math.round(gap / 60 / speed)));
}

// ===========================================================================
// Canvas Frame Renderer for Web GIF Export
// ===========================================================================

function roundRectCanvas(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

function fitCanvasText(ctx: CanvasRenderingContext2D, text: string, maxW: number): string {
  if (maxW <= 0) return "";
  if (ctx.measureText(text).width <= maxW) return text;
  const ell = "…";
  const ellW = ctx.measureText(ell).width;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (ctx.measureText(text.slice(0, mid)).width + ellW <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? text.slice(0, lo) + ell : "";
}

function drawExportGraphFrame(
  ctx: CanvasRenderingContext2D,
  params: {
    width: number;
    height: number;
    headerH: number;
    footerH: number;
    graphOffsetY: number;
    st: SwarmTheme;
    title: string;
    model: GraphModel;
    pos: Map<string, NodeBox>;
    expandBroadcast: boolean;
    totalPosts: number;
    memberCount: number;
    totalDurMs: number;
    dotT: number | null;
    stepLabel: string;
    isOverview: boolean;
  },
) {
  const {
    width,
    height,
    headerH,
    footerH,
    graphOffsetY,
    st,
    title,
    model,
    pos,
    expandBroadcast,
    totalPosts,
    memberCount,
    totalDurMs,
    dotT,
    stepLabel,
    isOverview,
  } = params;

  const font = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const bg = st.colors.surface0;
  const fg = st.colors.foreground;
  const muted = st.colors.foregroundMuted;
  const nodeBorder = withAlpha(fg, 0.22);
  const ringStroke = withAlpha(fg, 0.3);
  const bcastBorder = withAlpha(fg, 0.18);
  const arrowCol = withAlpha(fg, 0.45);

  ctx.save();
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // Header
  const padX = 16;
  ctx.font = `500 11px ${font}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = muted;
  const stepW = ctx.measureText(stepLabel).width;
  ctx.fillText(stepLabel, width - padX, headerH / 2);

  ctx.font = `600 13px ${font}`;
  ctx.textAlign = "left";
  ctx.fillStyle = fg;
  ctx.fillText(
    fitCanvasText(ctx, title, Math.max(40, width - padX * 2 - stepW - 14)),
    padX,
    headerH / 2,
  );

  ctx.strokeStyle = st.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH - 0.5);
  ctx.lineTo(width, headerH - 0.5);
  ctx.stroke();

  // Graph body
  ctx.save();
  ctx.translate(0, graphOffsetY);

  const countLabels: Array<{ x: number; y: number; text: string }> = [];
  const movingDots: EdgeGeomResult[] = [];

  for (const edge of model.edges) {
    const a = pos.get(edge.from);
    const b = pos.get(edge.to);
    if (!a || !b) continue;
    const geom = computeEdgeGeometry(a, b);
    const w = 1 + (3 * edge.total) / model.maxEdge;
    const cur = Boolean(
      model.current && edge.from === model.current.agent && model.curTargets.has(edge.to),
    );

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(geom.start.x, geom.start.y);
    ctx.quadraticCurveTo(geom.mx, geom.my, geom.end.x, geom.end.y);
    ctx.strokeStyle = fg;
    ctx.lineWidth = w;
    ctx.lineCap = "round";
    if (edge.direct === 0) ctx.setLineDash([4, 4]);
    ctx.globalAlpha = cur ? 0.85 : model.replaying ? 0.12 : edge.direct > 0 ? 0.28 : 0.18;
    ctx.stroke();
    ctx.restore();

    // Arrowhead
    const ang = Math.atan2(geom.end.y - geom.my, geom.end.x - geom.mx);
    ctx.save();
    ctx.translate(geom.end.x, geom.end.y);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(-6, -3.04);
    ctx.lineTo(0.4, 0);
    ctx.lineTo(-6, 3.04);
    ctx.quadraticCurveTo(-4.72, 0, -6, -3.04);
    ctx.closePath();
    if (cur) {
      ctx.fillStyle = fg;
      ctx.globalAlpha = 0.85;
    } else {
      ctx.fillStyle = arrowCol;
      ctx.globalAlpha = model.replaying ? 0.4 : 1;
    }
    ctx.fill();
    ctx.restore();

    if (edge.total > 1) {
      countLabels.push({ x: geom.labelX, y: geom.labelY, text: String(edge.total) });
    }
    if (cur && dotT !== null) movingDots.push(geom);
  }

  for (const node of model.nodes) {
    const p = pos.get(node.id);
    if (!p) continue;
    const status = node.member?.status ?? "";
    const dotX = p.x - p.w / 2 + 14;
    const labelX = status ? dotX + 9 : p.x - p.w / 2 + 12;
    const maxChars = Math.max(4, Math.floor((p.x + p.w / 2 - 10 - labelX) / 6.8));
    const label = node.id.length > maxChars ? `${node.id.slice(0, maxChars - 1)}…` : node.id;
    const hot = Boolean(
      model.current && (node.id === model.current.agent || model.curTargets.has(node.id)),
    );
    const ring = model.unaddressed.get(node.id) ?? 0;
    const bcast = expandBroadcast ? 0 : (model.broadcasts.get(node.id) ?? 0);
    const killed = status === "killed";
    const active = !model.replaying || model.activeNodes.has(node.id);

    ctx.save();
    if (!active) ctx.globalAlpha = 0.2;

    if (ring > 0) {
      ctx.save();
      roundRectCanvas(
        ctx,
        p.x - p.w / 2 - 4,
        p.y - p.h / 2 - 4,
        p.w + 8,
        p.h + 8,
        p.h / 2 + 4,
      );
      ctx.strokeStyle = ringStroke;
      ctx.lineWidth = 1;
      ctx.setLineDash([2, 2.5]);
      ctx.stroke();
      ctx.restore();
    }

    roundRectCanvas(ctx, p.x - p.w / 2, p.y - p.h / 2, p.w, p.h, p.h / 2);
    ctx.fillStyle = bg;
    ctx.fill();
    if (hot) {
      ctx.fillStyle = st.fill;
      ctx.fill();
    }
    ctx.save();
    ctx.strokeStyle = hot ? fg : nodeBorder;
    ctx.lineWidth = hot ? 1.5 : 1;
    if (!node.member) ctx.setLineDash([3, 2]);
    else if (killed) ctx.setLineDash([2, 2]);
    ctx.stroke();
    ctx.restore();

    if (status) {
      ctx.beginPath();
      ctx.arc(dotX, p.y, 3.25, 0, Math.PI * 2);
      if (status === "working") {
        ctx.fillStyle = st.colors.statusSuccess;
        ctx.fill();
      } else if (status === "waiting") {
        ctx.strokeStyle = st.faint;
        ctx.lineWidth = 1.5;
        ctx.stroke();
      } else {
        ctx.fillStyle = st.faint;
        ctx.fill();
      }
    }

    ctx.font = `500 12px ${font}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillStyle = killed ? muted : fg;
    ctx.fillText(label, labelX, p.y + 0.5);
    if (killed) {
      const tw = ctx.measureText(label).width;
      ctx.strokeStyle = muted;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(labelX, p.y + 0.5);
      ctx.lineTo(labelX + tw, p.y + 0.5);
      ctx.stroke();
    }

    if (bcast > 0) {
      const bw = 30 + 6 * String(bcast).length;
      const bx = p.x + p.w / 2 - bw + 6;
      const by = p.y - p.h / 2 - 7;
      roundRectCanvas(ctx, bx, by, bw, 14, 7);
      ctx.fillStyle = bg;
      ctx.fill();
      ctx.strokeStyle = bcastBorder;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.font = `600 9px ${font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = muted;
      ctx.fillText(`@all ${bcast}`, bx + bw / 2, by + 7.5);
    }
    ctx.restore();
  }

  if (countLabels.length > 0) {
    ctx.font = `500 10px ${font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 4;
    ctx.lineJoin = "round";
    ctx.strokeStyle = bg;
    ctx.fillStyle = muted;
    for (const c of countLabels) {
      ctx.strokeText(c.text, c.x, c.y + 0.5);
      ctx.fillText(c.text, c.x, c.y + 0.5);
    }
  }

  for (const geom of movingDots) {
    const t = dotT ?? 1;
    const u = 1 - t;
    const dx = u * u * geom.start.x + 2 * u * t * geom.mx + t * t * geom.end.x;
    const dy = u * u * geom.start.y + 2 * u * t * geom.my + t * t * geom.end.y;
    if (t < 1) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(dx, dy, 7.5, 0, Math.PI * 2);
      ctx.fillStyle = fg;
      ctx.globalAlpha = 0.16;
      ctx.fill();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(dx, dy, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = fg;
    ctx.fill();
    ctx.strokeStyle = bg;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
  ctx.restore();

  // Footer progress bar + single-line caption
  const footY = height - footerH;
  const pct = totalPosts > 0 ? Math.min(1, model.upto / totalPosts) : isOverview ? 1 : 0;
  ctx.fillStyle = withAlpha(fg, 0.12);
  ctx.fillRect(0, footY, width, 2);
  if (pct > 0) {
    ctx.fillStyle = fg;
    ctx.fillRect(0, footY, Math.round(width * pct), 2);
  }

  const capY = footY + 2 + (footerH - 2) / 2;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  let x = padX;
  const maxRight = width - padX;
  if (model.current) {
    const sender = `@${model.current.agent}`;
    ctx.font = `600 11.5px ${font}`;
    ctx.fillStyle = fg;
    ctx.fillText(sender, x, capY);
    x += ctx.measureText(sender).width;

    const recips = [
      ...model.current.mentions.filter((n) => n !== model.current!.agent).map((n) => `@${n}`),
      ...(model.current.all ? ["@all"] : []),
    ].join(" ");
    const snippet = model.current.text.replace(/\s+/g, " ").trim();
    const rest = `${recips ? ` → ${recips}` : ""}${snippet ? ` · ${snippet}` : ""}`;
    if (rest && x < maxRight - 10) {
      ctx.font = `400 11.5px ${font}`;
      ctx.fillStyle = muted;
      ctx.fillText(fitCanvasText(ctx, rest, maxRight - x), x, capY);
    }
  } else {
    ctx.font = `400 11.5px ${font}`;
    ctx.fillStyle = muted;
    const summary = isOverview
      ? `${totalPosts} ${totalPosts === 1 ? "post" : "posts"} · ${memberCount} ${memberCount === 1 ? "member" : "members"}${totalDurMs > 0 ? ` · ${formatDuration(totalDurMs)}` : ""}`
      : `Swarm start · ${memberCount} ${memberCount === 1 ? "member" : "members"}`;
    ctx.fillText(fitCanvasText(ctx, summary, maxRight - x), x, capY);
  }

  ctx.restore();
}

// ===========================================================================
// Canvas Hive Frame Renderer for Web Hive GIF Export
// ===========================================================================

type HiveDataResult = ReturnType<typeof computeHiveData>;

function traceHexCanvas(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  a0Deg = 0,
) {
  ctx.beginPath();
  for (let k = 0; k < 6; k += 1) {
    const a = ((a0Deg + 60 * k) * Math.PI) / 180;
    const x = cx + r * Math.cos(a);
    const y = cy + r * Math.sin(a);
    if (k === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function strokeHexProgressCanvas(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  frac: number,
  color: string,
  lineWidth = 2.5,
) {
  const clamped = Math.max(0, Math.min(1, frac));
  if (clamped <= 0) return;
  const pts: Array<[number, number]> = [];
  for (let k = 0; k <= 6; k += 1) {
    const a = ((-120 + 60 * k) * Math.PI) / 180;
    pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  const totalSegs = 6 * clamped;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(pts[0][0], pts[0][1]);
  for (let i = 0; i < 6; i += 1) {
    const segFrac = Math.max(0, Math.min(1, totalSegs - i));
    if (segFrac <= 0) break;
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[i + 1];
    ctx.lineTo(x0 + (x1 - x0) * segFrac, y0 + (y1 - y0) * segFrac);
  }
  if (clamped >= 1) ctx.closePath();
  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();
  ctx.restore();
}

function computeHiveCanvasMetrics(cellCount: number, width: number) {
  const K = Math.sqrt(3) / 2;
  const slots = hiveSlots(cellCount);
  const ux = (q: number) => 1.5 * q;
  const uy = (q: number, r: number) => 2 * K * (r + q / 2);
  const xs = [0, ...slots.map(([q]) => ux(q))];
  const ys = [0, ...slots.map(([q, r]) => uy(q, r))];
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = maxX - minX + 2;
  const spanY = maxY - minY + 2 * K;

  const padX = 16;
  const fit = (Math.max(320, width) - padX * 2) / spanX;
  const gap = fit < 44 ? 3 : 7;
  const R = Math.max(18, Math.min(96, fit - gap / 2));
  const G = R + gap / 2;
  const mode: "full" | "mid" | "tiny" = R >= 72 ? "full" : R >= 40 ? "mid" : "tiny";
  const showNames = R >= 82;

  const ox = width / 2 - ((maxX + minX) / 2) * G;
  const oy = 12 + K * R - minY * G;
  const graphH = Math.max(170, Math.ceil(spanY * G + 24));

  return { K, slots, ux, uy, R, G, mode, showNames, ox, oy, graphH };
}

function drawExportHiveFrame(
  ctx: CanvasRenderingContext2D,
  params: {
    width: number;
    height: number;
    headerH: number;
    legendH: number;
    footerH: number;
    graphAreaH: number;
    st: SwarmTheme;
    title: string;
    hive: HiveDataResult;
    currentMsg: SwarmMessage | null;
    totalPosts: number;
    upto: number;
    memberCount: number;
    totalDurMs: number;
    dotT: number | null;
    animTick: number;
    stepLabel: string;
    isOverview: boolean;
  },
) {
  const {
    width,
    height,
    headerH,
    legendH,
    footerH,
    graphAreaH,
    st,
    title,
    hive,
    currentMsg,
    totalPosts,
    upto,
    memberCount,
    totalDurMs,
    dotT,
    animTick,
    stepLabel,
    isOverview,
  } = params;

  const font = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const bg = st.colors.surface0;
  const cardFill = st.colors.surface1;
  const hubFill = st.isDark ? "#1c1b22" : st.colors.surface1;
  const fg = st.colors.foreground;
  const muted = st.colors.foregroundMuted;
  const borderCol = st.colors.border;
  const okCol = st.colors.statusSuccess;
  const warnCol = st.colors.statusWarning;
  const badCol = st.colors.statusDanger;
  const infoCol = st.colors.accent;

  ctx.save();
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);

  // 1. Header bar
  const padX = 16;
  ctx.font = `500 11px ${font}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = muted;
  const stepW = ctx.measureText(stepLabel).width;
  ctx.fillText(stepLabel, width - padX, headerH / 2);

  ctx.font = `600 13px ${font}`;
  ctx.textAlign = "left";
  ctx.fillStyle = fg;
  ctx.fillText(
    fitCanvasText(ctx, title, Math.max(40, width - padX * 2 - stepW - 14)),
    padX,
    headerH / 2,
  );

  ctx.strokeStyle = st.line;
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, headerH - 0.5);
  ctx.lineTo(width, headerH - 0.5);
  ctx.stroke();

  // 2. Hive honeycomb stage
  const { leadName, cells, states, beam, allDone, allTot, memberMap } = hive;
  const metrics = computeHiveCanvasMetrics(cells.length, width);
  const { K, slots, ux, uy, R, G, mode, showNames, ox, oy, graphH } = metrics;
  const stageOffsetY = headerH + Math.max(0, Math.floor((graphAreaH - graphH) / 2));

  ctx.save();
  ctx.translate(0, stageOffsetY);

  type CanvasBeePos = { x: number; y: number; size: "q" | "m" | "xs"; cell?: boolean };
  const beePos = new Map<string, CanvasBeePos>();
  const tucked = new Set<string>();

  const aggOf = (c: HiveCell): "" | "bad" | "warn" | "busy" => {
    const sts = c.bees.map((n) => states.get(n)?.st);
    if (sts.includes("issue")) return "bad";
    if (sts.includes("wait")) return "warn";
    if (sts.includes("working")) return "busy";
    return "";
  };

  const cellFillFor = (f: number, agg: string): string => {
    if (mode === "tiny") {
      if (agg === "bad") return withAlpha(badCol, 0.3);
      if (agg === "warn") return withAlpha(warnCol, 0.34);
      if (agg === "busy") return withAlpha(infoCol, 0.22);
      if (f >= 1) return withAlpha(okCol, 0.26);
    } else if (f >= 1 && !agg) {
      return withAlpha(okCol, st.isDark ? 0.16 : 0.1);
    }
    return cardFill;
  };

  // Coordinator center hex
  const coordNeeds = states.get(leadName)?.st === "needs";
  const hubFrac = allTot > 0 ? Math.min(1, allDone / allTot) : 0;
  const hubSubLabel = coordNeeds
    ? "Needs you"
    : allTot > 0
      ? `${allDone} of ${allTot} done`
      : `${memberMap.size} ${memberMap.size === 1 ? "member" : "members"}`;
  const hubSubShort = coordNeeds
    ? "Needs you"
    : allTot > 0
      ? `${allDone}/${allTot}`
      : `${memberMap.size}`;

  traceHexCanvas(ctx, ox, oy, R, 0);
  ctx.fillStyle = hubFrac >= 1 ? withAlpha(okCol, st.isDark ? 0.14 : 0.08) : hubFill;
  ctx.fill();
  if (st.isDark) {
    // Subtle translucent base overlay on dark coordinator hex
    ctx.save();
    ctx.globalAlpha = 0.05;
    traceHexCanvas(ctx, ox, oy, R * 0.72, 0);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  traceHexCanvas(ctx, ox, oy, R, 0);
  ctx.strokeStyle = mode === "tiny" ? muted : borderCol;
  ctx.lineWidth = 1;
  ctx.stroke();
  if (hubFrac > 0 && (hubFrac < 1 || mode !== "tiny")) {
    strokeHexProgressCanvas(ctx, ox, oy, R - 2, hubFrac, okCol, 2.5);
  }

  // Defer text labels so bees sit beneath labels cleanly where expected
  const textDraws: Array<() => void> = [];
  if (mode === "full") {
    beePos.set(leadName, { x: ox, y: oy - R * 0.12, size: "q" });
    textDraws.push(() => {
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.font = `600 12px ${font}`;
      ctx.fillStyle = fg;
      ctx.fillText("Coordinator", ox, oy + R * 0.44);
      ctx.font = `${coordNeeds ? 600 : 400} 11px ${font}`;
      ctx.fillStyle = coordNeeds ? warnCol : muted;
      ctx.fillText(hubSubLabel, ox, oy + R * 0.44 + 15);
    });
  } else if (mode === "mid") {
    beePos.set(leadName, { x: ox, y: oy - 6, size: "m" });
    textDraws.push(() => {
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.font = `500 10px ${font}`;
      ctx.fillStyle = coordNeeds ? warnCol : muted;
      ctx.fillText(hubSubShort, ox, oy + R * 0.62);
    });
  } else {
    beePos.set(leadName, { x: ox, y: oy, size: R >= 26 ? "m" : "xs" });
  }

  // Surrounding honeycomb cells
  cells.forEach((c, idx) => {
    const [q, r] = slots[idx];
    const x = ox + ux(q) * G;
    const y = oy + uy(q, r) * G;
    const frac = c.total > 0 ? Math.min(1, c.done / c.total) : c.done > 0 ? 1 : 0;
    const agg = aggOf(c);

    traceHexCanvas(ctx, x, y, R, 0);
    ctx.fillStyle = cellFillFor(frac, agg);
    ctx.fill();
    ctx.strokeStyle = borderCol;
    ctx.lineWidth = 1;
    ctx.stroke();

    if (frac > 0 && (frac < 1 || mode !== "tiny")) {
      strokeHexProgressCanvas(ctx, x, y, R - 2, frac, okCol, 2.5);
    }

    if (mode === "tiny") {
      const pick =
        R >= 18
          ? c.bees.find((n) => states.get(n)?.st === "issue") ??
            c.bees.find((n) => states.get(n)?.st === "wait") ??
            c.bees.find((n) => states.get(n)?.st === "working")
          : undefined;
      for (const n of c.bees) {
        if (n === pick) beePos.set(n, { x, y, size: "xs" });
        else {
          beePos.set(n, { x, y, size: "xs", cell: true });
          tucked.add(n);
        }
      }
      return;
    }

    const rank = (n: string) => {
      const s = states.get(n)?.st;
      if (s === "issue") return 0;
      if (s === "wait") return 1;
      if (s === "working") return 2;
      return 3;
    };
    const born = c.bees
      .filter((n) => states.get(n)?.st !== "unborn")
      .sort((a, b) => rank(a) - rank(b));

    for (const n of c.bees) {
      if (!born.includes(n)) beePos.set(n, { x, y, size: "xs" });
    }

    if (mode === "mid") {
      const ty = y - K * R + 15;
      const titleClipped = clipStr(c.title, Math.floor((R + 8) / 6.2));
      const countText = String(c.count ?? `${c.done}/${c.total}`);
      textDraws.push(() => {
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.font = `600 10px ${font}`;
        ctx.fillStyle = fg;
        ctx.fillText(titleClipped, x, ty);
        ctx.font = `400 10px ${font}`;
        ctx.fillStyle = muted;
        ctx.fillText(countText, x, ty + 12);
      });
      const show = born.length > 3 ? born.slice(0, 2) : born;
      const by = y + R * 0.34;
      show.forEach((n, j) => {
        const span = show.length - 1 + (show.length < born.length ? 1 : 0);
        beePos.set(n, { x: x + (j - span / 2) * 24, y: by, size: "xs" });
      });
      if (show.length < born.length) {
        const moreText = `+${born.length - show.length}`;
        textDraws.push(() => {
          ctx.textAlign = "center";
          ctx.textBaseline = "alphabetic";
          ctx.font = `400 10px ${font}`;
          ctx.fillStyle = muted;
          ctx.fillText(moreText, x + 24, by + 4);
        });
        for (const extra of born.slice(show.length)) {
          beePos.set(extra, { x: x + 24, y: by, size: "xs" });
          tucked.add(extra);
        }
      }
      return;
    }

    // Full mode
    const lines = wrapTitle(c.title, R >= 88 ? 15 : 12);
    const ty = y - K * R + (lines.length > 1 ? 20 : 25);
    const countText = String(c.count ?? `${c.done}/${c.total}`);
    textDraws.push(() => {
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.font = `600 11.5px ${font}`;
      ctx.fillStyle = fg;
      lines.forEach((line, j) => {
        ctx.fillText(line, x, ty + j * 14);
      });
      ctx.font = `400 10.5px ${font}`;
      ctx.fillStyle = muted;
      ctx.fillText(countText, x, ty + lines.length * 14);
    });

    const per = Math.max(2, Math.min(3, Math.floor((1.6 * R) / 50)));
    const cap = per * 2;
    const show = born.length > cap ? born.slice(0, cap - 1) : born;
    const sw = Math.min(58, (1.66 * R) / per);
    const beeRows = show.length > per ? [show.slice(0, per), show.slice(per)] : [show];
    const rg = showNames ? 50 : 38;
    const top = ty + lines.length * 14 + 8;
    const bot = y + K * R - (showNames ? 16 : 6);
    const y0 = (top + bot) / 2 - ((beeRows.length - 1) * rg) / 2 - (showNames ? 6 : 0);
    beeRows.forEach((rw, ri) => {
      rw.forEach((n, j) => {
        beePos.set(n, {
          x: x + (j - (rw.length - 1) / 2) * sw,
          y: y0 + ri * rg,
          size: "m",
        });
      });
    });
    if (show.length < born.length) {
      const lr = beeRows[beeRows.length - 1];
      const px = x + ((lr.length + 1) / 2) * sw - sw / 2 + 4;
      const py = y0 + (beeRows.length - 1) * rg;
      const moreText = `+${born.length - show.length}`;
      textDraws.push(() => {
        ctx.textAlign = "center";
        ctx.textBaseline = "alphabetic";
        ctx.font = `400 10.5px ${font}`;
        ctx.fillStyle = muted;
        ctx.fillText(moreText, px, py + 4);
      });
      for (const extra of born.slice(show.length)) {
        beePos.set(extra, { x: px, y: py, size: "xs" });
        tucked.add(extra);
      }
    }
  });

  // Draw cell titles & counts
  for (const draw of textDraws) draw();

  // Waiting dashed amber arrows + Message beam curves
  const PAD = { q: 36, m: 24, xs: 13 } as const;
  const padOf = (p: CanvasBeePos) => (p.cell ? R * 0.5 : PAD[p.size]);
  const seenBee = (n: string) =>
    beePos.has(n) && states.has(n) && states.get(n)?.st !== "unborn";
  const drawnLinks = new Set<string>();
  const movingDots: Array<{
    x1: number;
    y1: number;
    mx: number;
    my: number;
    x2: number;
    y2: number;
  }> = [];

  const drawLink = (a: CanvasBeePos, b: CanvasBeePos, kind: "wait" | "beam") => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    const pa = padOf(a);
    const pb = padOf(b);
    if (len < pa + pb + 6) return;
    const sig = `${kind}|${a.x.toFixed(0)},${a.y.toFixed(0)}|${b.x.toFixed(0)},${b.y.toFixed(0)}`;
    if (drawnLinks.has(sig)) return;
    drawnLinks.add(sig);

    const vx = dx / len;
    const vy = dy / len;
    const x1 = a.x + vx * pa;
    const y1 = a.y + vy * pa;
    const x2 = b.x - vx * pb;
    const y2 = b.y - vy * pb;
    const bend = Math.min(26, (len - pa - pb) * 0.2);
    const mx = (x1 + x2) / 2 - vy * bend;
    const my = (y1 + y2) / 2 + vx * bend;
    const isShort = len - pa - pb < 30;
    const cut = kind === "wait" && !isShort ? 9 : 0;
    const hl = Math.hypot(x2 - mx, y2 - my) || 1;
    const ex = x2 - ((x2 - mx) / hl) * cut;
    const ey = y2 - ((y2 - my) / hl) * cut;

    if (!(kind === "wait" && isShort)) {
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.quadraticCurveTo(mx, my, ex, ey);
      ctx.strokeStyle =
        kind === "wait" ? warnCol : withAlpha(infoCol, st.isDark ? 0.85 : 0.72);
      ctx.lineWidth = kind === "wait" ? 1.6 : 1.6;
      ctx.lineCap = "round";
      ctx.globalAlpha = kind === "wait" ? 0.65 : 0.72;
      if (kind === "wait") {
        ctx.setLineDash([4, 4]);
        ctx.lineDashOffset = -(animTick * 2.5);
      }
      ctx.stroke();
      ctx.restore();
    }

    if (kind === "wait") {
      const fx = isShort ? a.x : mx;
      const fy = isShort ? a.y : my;
      const l = Math.hypot(x2 - fx, y2 - fy) || 1;
      const tx = (x2 - fx) / l;
      const ty = (y2 - fy) / l;
      const bx = x2 - tx * 10;
      const by = y2 - ty * 10;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x2, y2);
      ctx.lineTo(bx - ty * 3.8, by + tx * 3.8);
      ctx.lineTo(bx + ty * 3.8, by - tx * 3.8);
      ctx.closePath();
      ctx.fillStyle = warnCol;
      ctx.globalAlpha = 0.65;
      ctx.fill();
      ctx.restore();
    } else if (kind === "beam") {
      movingDots.push({ x1, y1, mx, my, x2, y2 });
    }
  };

  if (cells.length <= 18) {
    for (const [n, s] of states.entries()) {
      if (s.st === "wait" && s.who && seenBee(n) && seenBee(s.who)) {
        drawLink(beePos.get(n)!, beePos.get(s.who)!, "wait");
      }
    }
  }

  if (beam && seenBee(beam.agent)) {
    const targets = beam.mentions.filter((t) => t !== beam.agent && seenBee(t));
    if (targets.length > 0) {
      for (const t of targets) {
        drawLink(beePos.get(beam.agent)!, beePos.get(t)!, "beam");
      }
    } else if (beam.all && dotT !== null) {
      // Subtle broadcast ring around sender on @all posts with no direct mentions
      const sp = beePos.get(beam.agent)!;
      const baseR = sp.size === "q" ? 32 : sp.size === "m" ? 22 : 12;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sp.x, sp.y, baseR + dotT * 10, 0, Math.PI * 2);
      ctx.strokeStyle = infoCol;
      ctx.lineWidth = 1.5;
      ctx.globalAlpha = Math.max(0.15, (1 - dotT) * 0.7);
      ctx.stroke();
      ctx.restore();
    }
  }

  // Draw pixel bees (sharp integer scaling with imageSmoothingEnabled = false!)
  for (const [n, p] of beePos.entries()) {
    const m = memberMap.get(n);
    const s = states.get(n);
    if (!m || !s || s.st === "unborn" || tucked.has(n)) continue;
    const queen = n === leadName || n === "coordinator";
    const art: BeeArtState =
      s.st === "working"
        ? "working"
        : s.st === "wait"
          ? "waiting_on"
          : s.st === "idle" && !queen
            ? "parked"
            : "landed";
    const wingFrame: 0 | 1 =
      art === "working"
        ? ((animTick % 2) as 0 | 1)
        : art === "waiting_on"
          ? (((animTick >> 1) % 2) as 0 | 1)
          : 0;
    const beeCv = getBeeCanvas(n, art, wingFrame, queen);
    const [bw, bh] = p.size === "q" ? [66, 54] : p.size === "m" ? [44, 36] : [22, 18];
    const bobY = s.st === "working" && animTick % 2 === 1 ? -2.5 : 0;

    ctx.save();
    if (s.st === "retired") ctx.globalAlpha = 0.35;
    if (beeCv) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.translate(Math.round(p.x), Math.round(p.y + bobY));
      if (s.st === "wait") ctx.rotate((-14 * Math.PI) / 180);
      ctx.drawImage(beeCv, Math.round(-bw / 2), Math.round(-bh / 2), bw, bh);
      ctx.restore();
    }

    const dotBg =
      s.st === "wait" || s.st === "needs"
        ? warnCol
        : s.st === "issue"
          ? badCol
          : s.st === "done"
            ? okCol
            : null;
    if (dotBg) {
      const dr = p.size === "xs" ? 3 : 4.5;
      const dx = p.x + bw / 2 - 2;
      const dy = p.y + bobY - bh / 2 + 2;
      ctx.beginPath();
      ctx.arc(dx, dy, dr, 0, Math.PI * 2);
      ctx.fillStyle = dotBg;
      ctx.fill();
      ctx.strokeStyle = cardFill;
      ctx.lineWidth = p.size === "xs" ? 1 : 2;
      ctx.stroke();
    }

    if (showNames && !queen) {
      ctx.font = `400 10px ${font}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = muted;
      ctx.fillText(clipStr(n, 11), p.x, p.y + bh / 2 + 2);
    }
    ctx.restore();
  }

  // Draw travelling beam dots on top of bees so they're crisp and visible
  for (const seg of movingDots) {
    const t = dotT ?? 1;
    const u = 1 - t;
    const dx = u * u * seg.x1 + 2 * u * t * seg.mx + t * t * seg.x2;
    const dy = u * u * seg.y1 + 2 * u * t * seg.my + t * t * seg.y2;
    if (t < 1) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(dx, dy, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = infoCol;
      ctx.globalAlpha = 0.22;
      ctx.fill();
      ctx.restore();
    }
    ctx.beginPath();
    ctx.arc(dx, dy, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = infoCol;
    ctx.fill();
    ctx.strokeStyle = bg;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }

  ctx.restore();

  // 3. Legend strip above footer
  const legendY = height - footerH - legendH / 2;
  ctx.save();
  ctx.font = `400 10.5px ${font}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  let lx = padX;

  // Tasks done
  ctx.strokeStyle = okCol;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(lx, legendY);
  ctx.lineTo(lx + 14, legendY);
  ctx.stroke();
  lx += 19;
  ctx.fillStyle = muted;
  ctx.fillText("Tasks done", lx, legendY);
  lx += ctx.measureText("Tasks done").width + 16;

  // Message sent
  ctx.strokeStyle = withAlpha(infoCol, 0.78);
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(lx, legendY);
  ctx.lineTo(lx + 14, legendY);
  ctx.stroke();
  lx += 19;
  ctx.fillStyle = muted;
  ctx.fillText("Message sent", lx, legendY);
  lx += ctx.measureText("Message sent").width + 16;

  // Waiting on
  ctx.save();
  ctx.strokeStyle = warnCol;
  ctx.lineWidth = 2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(lx, legendY);
  ctx.lineTo(lx + 14, legendY);
  ctx.stroke();
  ctx.restore();
  ctx.beginPath();
  ctx.moveTo(lx + 18, legendY);
  ctx.lineTo(lx + 12, legendY - 3);
  ctx.lineTo(lx + 12, legendY + 3);
  ctx.closePath();
  ctx.fillStyle = warnCol;
  ctx.fill();
  lx += 23;
  ctx.fillStyle = muted;
  ctx.fillText("Waiting on", lx, legendY);
  ctx.restore();

  // 4. Footer progress bar + single-line caption
  const footY = height - footerH;
  const pct = totalPosts > 0 ? Math.min(1, upto / totalPosts) : isOverview ? 1 : 0;
  ctx.fillStyle = withAlpha(fg, 0.12);
  ctx.fillRect(0, footY, width, 2);
  if (pct > 0) {
    ctx.fillStyle = okCol;
    ctx.fillRect(0, footY, Math.round(width * pct), 2);
  }

  const capY = footY + 2 + (footerH - 2) / 2;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  let x = padX;
  const maxRight = width - padX;
  if (currentMsg && !isOverview) {
    const sender = `@${currentMsg.agent}`;
    ctx.font = `600 11.5px ${font}`;
    ctx.fillStyle = fg;
    ctx.fillText(sender, x, capY);
    x += ctx.measureText(sender).width;

    const recips = [
      ...currentMsg.mentions.filter((n) => n !== currentMsg.agent).map((n) => `@${n}`),
      ...(currentMsg.all ? ["@all"] : []),
    ].join(" ");
    const snippet = currentMsg.text.replace(/\s+/g, " ").trim();
    const rest = `${recips ? ` → ${recips}` : ""} · #${currentMsg.seq}${snippet ? ` · ${snippet}` : ""}`;
    if (rest && x < maxRight - 10) {
      ctx.font = `400 11.5px ${font}`;
      ctx.fillStyle = muted;
      ctx.fillText(fitCanvasText(ctx, rest, maxRight - x), x, capY);
    }
  } else {
    ctx.font = `400 11.5px ${font}`;
    ctx.fillStyle = muted;
    const summary = isOverview
      ? `${allTot > 0 ? `${allDone} of ${allTot} done · ` : ""}${totalPosts} ${totalPosts === 1 ? "post" : "posts"} · ${memberCount} ${memberCount === 1 ? "member" : "members"}${totalDurMs > 0 ? ` · ${formatDuration(totalDurMs)}` : ""}`
      : `Hive start · ${memberCount} ${memberCount === 1 ? "member" : "members"}`;
    ctx.fillText(fitCanvasText(ctx, summary, maxRight - x), x, capY);
  }

  ctx.restore();
}

// ===========================================================================
// Main Component
// ===========================================================================

export function GraphTab({
  snapshot,
  theme,
  compact = false,
  onSelectMember,
  onJumpToSeq,
  onLoadAllHistory,
  loadingHistory = false,
}: GraphTabProps) {
  const st = useSwarmTheme(theme);
  const toast = useToast();
  const rawUid = useId();
  const uid = useMemo(() => `swg_${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`, [rawUid]);

  const [viewMode, setViewMode] = useState<GraphViewMode>("hive");
  const [hideInactive, setHideInactive] = useState(false);
  const [expandBroadcast, setExpandBroadcast] = useState(false);
  const [replayIdx, setReplayIdx] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [pacing, setPacing] = useState<ReplayPacing>("even");
  const [speed, setSpeed] = useState<ReplaySpeed>(1);

  // Web interactive hover / Hive selection & zoom
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string | null>(null);
  const [selectedCellId, setSelectedCellId] = useState<string | null>(null);
  const [hiveZoom, setHiveZoom] = useState<number>(1);

  // GIF export modal state (Web only)
  const [exportingGif, setExportingGif] = useState(false);
  const [gifPreview, setGifPreview] = useState<{
    url: string;
    filename: string;
    meta: string;
  } | null>(null);

  // Responsive container measurement (RN onLayout + Web ResizeObserver)
  const [canvasWidth, setCanvasWidth] = useState<number>(compact ? 340 : 580);
  const [scrubberWidth, setScrubberWidth] = useState<number>(220);
  const webCanvasHostRef = useRef<HTMLDivElement | null>(null);

  // Single-play animation tracking (never replays on 2s polls or aborts mid-flight)
  const startedMotionElsRef = useRef<WeakSet<object>>(new WeakSet());
  const completedMotionKeysRef = useRef<Set<string>>(new Set());
  const motionTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  const prevEdgeCountsRef = useRef<Map<string, number>>(new Map());
  const prevHeadRef = useRef<number>(snapshot.head);
  const [livePulsingEdges, setLivePulsingEdges] = useState<Set<string>>(() => new Set());
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const allMessages = useMemo(
    () => snapshot.messages.filter(isGraphMessage),
    [snapshot.messages],
  );
  const total = allMessages.length;

  // Web ResizeObserver for crisp dynamic sizing on pane/split drags
  useEffect(() => {
    if (Platform.OS !== "web" || typeof ResizeObserver === "undefined") return;
    const node = webCanvasHostRef.current;
    if (!node) return;
    const measure = () => {
      const w = Math.floor(node.clientWidth);
      if (w >= 240) {
        setCanvasWidth((prev) => (Math.abs(prev - w) >= 2 ? w : prev));
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => {
      ro.disconnect();
    };
  }, [viewMode]);

  // Revoke GIF object URL and guard async export on unmount
  const mountedRef = useRef(true);
  const gifUrlRef = useRef<string | null>(null);
  useEffect(() => {
    gifUrlRef.current = gifPreview?.url ?? null;
  }, [gifPreview]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
      for (const t of motionTimersRef.current) clearTimeout(t);
      motionTimersRef.current.clear();
      if (Platform.OS === "web" && gifUrlRef.current && typeof URL !== "undefined") {
        try {
          URL.revokeObjectURL(gifUrlRef.current);
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const closeGifPreview = useCallback(() => {
    setGifPreview((prev) => {
      if (prev && Platform.OS === "web" && typeof URL !== "undefined") {
        try {
          URL.revokeObjectURL(prev.url);
        } catch {
          // ignore
        }
      }
      return null;
    });
  }, []);

  // Reset replay/selection when switching swarms
  const prevSwarmIdRef = useRef<string | null>(snapshot.swarmId);
  useEffect(() => {
    if (prevSwarmIdRef.current !== snapshot.swarmId) {
      prevSwarmIdRef.current = snapshot.swarmId;
      setReplayIdx(null);
      setPlaying(false);
      setSelectedCellId(null);
      setHiveZoom(1);
      setHoveredNodeId(null);
      setHoveredEdgeKey(null);
      setLivePulsingEdges(new Set());
      completedMotionKeysRef.current.clear();
    }
  }, [snapshot.swarmId]);

  useEffect(() => {
    if (replayIdx !== null && replayIdx > total) {
      setReplayIdx(total);
    }
  }, [replayIdx, total]);

  // Playback loop (supports Even & Real-time compressed pacing!)
  useEffect(() => {
    if (!playing) return;
    if (total === 0) {
      setPlaying(false);
      return;
    }
    const cur = replayIdx ?? 0;
    if (cur >= total) {
      setPlaying(false);
      return;
    }

    const delayMs = computeReplayDelayMs(allMessages, cur, speed, pacing);
    const timer = setTimeout(() => {
      setReplayIdx((prev) => {
        const next = (prev ?? 0) + 1;
        if (next >= total) {
          setPlaying(false);
          return total;
        }
        return next;
      });
    }, delayMs);

    return () => clearTimeout(timer);
  }, [playing, replayIdx, speed, pacing, total, allMessages]);

  const replaying = replayIdx !== null;
  const upto = replaying ? Math.min(replayIdx, total) : total;

  const model = useMemo(
    () =>
      computeGraphModel(snapshot, allMessages, {
        replaying,
        upto,
        expandBroadcast,
        hideInactive,
      }),
    [snapshot, allMessages, replaying, upto, expandBroadcast, hideInactive],
  );

  const replaySeq = replaying ? (model.current ? model.current.seq : 0) : null;

  const hiveData = useMemo(
    () => computeHiveData(snapshot, allMessages, replaySeq),
    [snapshot, allMessages, replaySeq],
  );

  // Single-play live pulse when new posts arrive (never re-triggers on identical polls)
  useEffect(() => {
    const nextCounts = new Map<string, number>();
    for (const edge of model.edges) {
      nextCounts.set(edge.key, edge.total);
    }
    if (!replaying && snapshot.head > prevHeadRef.current) {
      const added = new Set<string>();
      for (const [key, count] of nextCounts.entries()) {
        if (count > (prevEdgeCountsRef.current.get(key) ?? 0)) {
          added.add(key);
        }
      }
      if (added.size > 0) {
        if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
        setLivePulsingEdges(added);
        pulseTimerRef.current = setTimeout(() => {
          setLivePulsingEdges(new Set());
          pulseTimerRef.current = null;
        }, 1600);
      }
    }
    prevEdgeCountsRef.current = nextCounts;
    prevHeadRef.current = snapshot.head;
  }, [model.edges, replaying, snapshot.head]);

  // Clear stale completed-motion keys when stepping away so stepping back replays once
  const curSeq = model.current?.seq ?? null;
  useEffect(() => {
    const keepPrefix = curSeq !== null ? `m:${curSeq}:` : null;
    for (const k of Array.from(completedMotionKeysRef.current)) {
      if (k.startsWith("m:") && (!keepPrefix || !k.startsWith(keepPrefix))) {
        completedMotionKeysRef.current.delete(k);
      }
    }
  }, [curSeq]);

  const hiveBeamSeq = hiveData.beam?.seq ?? null;
  useEffect(() => {
    const keepPrefix = hiveBeamSeq !== null ? `h:${hiveBeamSeq}:` : null;
    for (const k of Array.from(completedMotionKeysRef.current)) {
      if (k.startsWith("h:") && (!keepPrefix || !k.startsWith(keepPrefix))) {
        completedMotionKeysRef.current.delete(k);
      }
    }
  }, [hiveBeamSeq]);

  const startAnimateMotionOnce = useCallback(
    (el: { beginElement?: () => void } | null, motionKey: string, durMs: number) => {
      if (!el || typeof el.beginElement !== "function") return;
      if (startedMotionElsRef.current.has(el)) return;
      startedMotionElsRef.current.add(el);
      const trigger = () => {
        try {
          el.beginElement?.();
        } catch {
          // ignore
        }
      };
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(trigger);
      } else {
        trigger();
      }
      const timer = setTimeout(() => {
        motionTimersRef.current.delete(timer);
        if (completedMotionKeysRef.current.size > 256) {
          completedMotionKeysRef.current.clear();
        }
        completedMotionKeysRef.current.add(motionKey);
      }, durMs + 150);
      motionTimersRef.current.add(timer);
    },
    [],
  );

  // Replay handlers
  const handleStart = useCallback(() => {
    setPlaying(false);
    setReplayIdx(0);
  }, []);

  const handleStepBack = useCallback(() => {
    setPlaying(false);
    setReplayIdx((prev) => {
      const cur = prev === null ? total : prev;
      return Math.max(0, cur - 1);
    });
  }, [total]);

  const handleTogglePlay = useCallback(() => {
    if (total === 0) return;
    if (playing) {
      setPlaying(false);
      return;
    }
    if (replayIdx === null || replayIdx >= total) {
      setReplayIdx(1);
    }
    setPlaying(true);
  }, [playing, replayIdx, total]);

  const handleStepForward = useCallback(() => {
    setPlaying(false);
    setReplayIdx((prev) => {
      if (prev === null) return null;
      return Math.min(total, prev + 1);
    });
  }, [total]);

  const handleLive = useCallback(() => {
    setPlaying(false);
    setReplayIdx(null);
  }, []);

  const handleSeek = useCallback(
    (nextIndex: number) => {
      setPlaying(false);
      setReplayIdx(Math.max(0, Math.min(total, Math.round(nextIndex))));
    },
    [total],
  );

  // Focus-scoped keyboard shortcuts on Web (Left / Right / Space / Escape)
  const handleWebKeyDown = useCallback(
    (e: {
      key: string;
      metaKey: boolean;
      ctrlKey: boolean;
      altKey: boolean;
      target: unknown;
      preventDefault: () => void;
    }) => {
      const target = e.target as { tagName?: string; isContentEditable?: boolean } | null;
      const tag = target?.tagName?.toUpperCase() ?? "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
        return;
      }
      if (e.key === "Escape" && selectedCellId) {
        setSelectedCellId(null);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        handleStepBack();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handleStepForward();
      } else if (e.key === " ") {
        if (tag === "BUTTON") return;
        e.preventDefault();
        handleTogglePlay();
      }
    },
    [selectedCellId, handleStepBack, handleStepForward, handleTogglePlay],
  );

  // Export animated GIF matching active viewMode ("hive" or "mentions", Web only)
  const handleExportGif = useCallback(async () => {
    if (Platform.OS !== "web" || typeof document === "undefined" || exportingGif) return;
    setExportingGif(true);
    try {
      const exportView = viewMode;
      const logicalW = Math.min(
        720,
        Math.max(exportView === "hive" ? 560 : 520, Math.round(canvasWidth || 640)),
      );
      const title = snapshot.title || "Untitled swarm";
      const allByName = new Map(snapshot.members.map((m) => [m.name, m]));
      const memberCount = snapshot.members.filter(
        (m) => !isHiveRoleMember(m.name, allByName),
      ).length;
      const firstMsVal = allMessages.length > 0 ? getMessageTimeMs(allMessages[0]) : null;
      const lastMsVal =
        allMessages.length > 0 ? getMessageTimeMs(allMessages[allMessages.length - 1]) : null;
      const totalDurMs =
        firstMsVal !== null && lastMsVal !== null && lastMsVal > firstMsVal
          ? lastMsVal - firstMsVal
          : 0;

      const MAX_STEPS = 120;
      const stepKs: number[] = [];
      if (allMessages.length <= MAX_STEPS) {
        for (let k = 1; k <= allMessages.length; k += 1) stepKs.push(k);
      } else {
        for (let i = 0; i < MAX_STEPS; i += 1) {
          const k = Math.max(
            1,
            Math.min(
              allMessages.length,
              Math.round(1 + (i * (allMessages.length - 1)) / (MAX_STEPS - 1)),
            ),
          );
          if (stepKs[stepKs.length - 1] !== k) stepKs.push(k);
        }
      }

      const dotTs =
        allMessages.length <= 25
          ? [0.1, 0.38, 0.7, 1.0]
          : allMessages.length <= 60
            ? [0.22, 0.62, 1.0]
            : [0.5, 1.0];

      const headerH = 38;
      const footerH = 34;
      const slug =
        title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 48) || "swarm";
      const pacingTag = `${speed}×${pacing === "real" ? " real" : ""}`;

      if (exportView === "hive") {
        interface HivePlanFrame {
          upto: number;
          isOverview: boolean;
          dotT: number | null;
          animTick: number;
          stepLabel: string;
          delayMs: number;
          hive: HiveDataResult;
          currentMsg: SwarmMessage | null;
        }

        const frames: HivePlanFrame[] = [];
        let maxGraphH = 200;
        let tick = 0;

        const liveHive = computeHiveData(snapshot, allMessages, null);
        if (liveHive.memberMap.size === 0) {
          toast.show("Nothing to export yet", { variant: "info" });
          return;
        }
        maxGraphH = Math.max(
          maxGraphH,
          computeHiveCanvasMetrics(liveHive.cells.length, logicalW).graphH,
        );

        if (allMessages.length === 0) {
          frames.push({
            upto: 0,
            isOverview: true,
            dotT: null,
            animTick: 0,
            stepLabel: `Hive · ${liveHive.allTot > 0 ? `${liveHive.allDone}/${liveHive.allTot} done` : "Live"}`,
            delayMs: 1400,
            hive: liveHive,
            currentMsg: null,
          });
        } else {
          // Start frame (seq 0)
          const h0 = computeHiveData(snapshot, allMessages, 0);
          maxGraphH = Math.max(
            maxGraphH,
            computeHiveCanvasMetrics(h0.cells.length, logicalW).graphH,
          );
          frames.push({
            upto: 0,
            isOverview: false,
            dotT: null,
            animTick: tick++,
            stepLabel: `Hive · 0/${allMessages.length} · ${pacingTag}`,
            delayMs: 550,
            hive: h0,
            currentMsg: null,
          });

          for (const k of stepKs) {
            const msg = allMessages[k - 1];
            const hk = computeHiveData(snapshot, allMessages, msg.seq);
            maxGraphH = Math.max(
              maxGraphH,
              computeHiveCanvasMetrics(hk.cells.length, logicalW).graphH,
            );
            const stepDelay = computeReplayDelayMs(allMessages, k - 1, speed, pacing);
            const msgMs = getMessageTimeMs(msg);
            const elapsedStr =
              firstMsVal !== null && msgMs !== null && msgMs >= firstMsVal
                ? ` · +${formatDuration(msgMs - firstMsVal)}`
                : "";
            const stepLabel = `Hive · #${msg.seq} · ${k}/${allMessages.length}${elapsedStr} · ${pacingTag}`;

            const hasBeamTarget =
              hk.beam !== null &&
              (hk.beam.mentions.some(
                (t) =>
                  t !== hk.beam!.agent &&
                  hk.states.has(t) &&
                  hk.states.get(t)?.st !== "unborn",
              ) ||
                hk.beam.all);
            const anyBuzzing = Array.from(hk.states.values()).some(
              (s) => s.st === "working" || s.st === "wait",
            );
            const ts = hasBeamTarget ? dotTs : anyBuzzing ? [0, 1] : [1];
            const subDelay = Math.max(
              90,
              Math.round((stepDelay * 0.5) / Math.max(1, ts.length - 1)),
            );

            ts.forEach((dt, idx) => {
              frames.push({
                upto: k,
                isOverview: false,
                dotT: hasBeamTarget ? dt : null,
                animTick: tick++,
                stepLabel,
                delayMs:
                  idx === ts.length - 1
                    ? Math.max(220, Math.round(stepDelay * 0.55))
                    : subDelay,
                hive: hk,
                currentMsg: msg,
              });
            });
          }

          // Final hold frames on Live state (clearly shows `5 of 5 done` and full green hexes!)
          const finalLabel = `Hive · ${liveHive.allTot > 0 ? `${liveHive.allDone} of ${liveHive.allTot} done` : `${allMessages.length}/${allMessages.length}`}`;
          const finalBuzzing = Array.from(liveHive.states.values()).some(
            (s) => s.st === "working" || s.st === "wait",
          );
          if (finalBuzzing) {
            for (let b = 0; b < 4; b += 1) {
              frames.push({
                upto: allMessages.length,
                isOverview: true,
                dotT: null,
                animTick: tick++,
                stepLabel: finalLabel,
                delayMs: 450,
                hive: liveHive,
                currentMsg: null,
              });
            }
          } else {
            frames.push({
              upto: allMessages.length,
              isOverview: true,
              dotT: null,
              animTick: tick++,
              stepLabel: finalLabel,
              delayMs: 2200,
              hive: liveHive,
              currentMsg: null,
            });
          }
        }

        const legendH = 24;
        const totalH = headerH + maxGraphH + legendH + footerH;
        const cv = document.createElement("canvas");
        cv.width = logicalW;
        cv.height = totalH;
        const ctx = cv.getContext("2d", { willReadFrequently: true });
        if (!ctx) {
          toast.error("Canvas 2D unavailable for GIF export");
          return;
        }

        const renderHiveRgba = (fr: HivePlanFrame): Uint8ClampedArray => {
          drawExportHiveFrame(ctx, {
            width: logicalW,
            height: totalH,
            headerH,
            legendH,
            footerH,
            graphAreaH: maxGraphH,
            st,
            title,
            hive: fr.hive,
            currentMsg: fr.currentMsg,
            totalPosts: allMessages.length,
            upto: fr.upto,
            memberCount,
            totalDurMs,
            dotT: fr.dotT,
            animTick: fr.animTick,
            stepLabel: fr.stepLabel,
            isOverview: fr.isOverview,
          });
          return ctx.getImageData(0, 0, logicalW, totalH).data;
        };

        // Sample up to 10 frames evenly (always including first & final finished frame)
        const sampleIndices = new Set<number>([0, frames.length - 1]);
        for (let s = 1; s < 9 && frames.length > 2; s += 1) {
          sampleIndices.add(Math.floor((s * (frames.length - 1)) / 9));
        }
        const sampleFrames: Uint8ClampedArray[] = [];
        for (const idx of sampleIndices) {
          sampleFrames.push(new Uint8ClampedArray(renderHiveRgba(frames[idx])));
        }

        const encoder = createGifEncoder(logicalW, totalH, sampleFrames);
        for (let i = 0; i < frames.length; i += 1) {
          if (!mountedRef.current) return;
          encoder.addFrame(renderHiveRgba(frames[i]), frames[i].delayMs);
          if (i % 8 === 7) {
            await new Promise<void>((r) => setTimeout(r, 0));
          }
        }

        if (!mountedRef.current) return;
        const gifBytes = encoder.finish();
        const blob = new Blob([gifBytes.buffer as ArrayBuffer], { type: "image/gif" });
        const filename = `${slug}-hive.gif`;
        const url = URL.createObjectURL(blob);
        if (!mountedRef.current) {
          URL.revokeObjectURL(url);
          return;
        }

        closeGifPreview();
        const kb = (gifBytes.byteLength / 1024).toFixed(1);
        setGifPreview({
          url,
          filename,
          meta: `Hive · ${logicalW}×${totalH} · ${frames.length} frames · ${kb} KB`,
        });
        toast.show(`Exported ${filename} (${kb} KB)`, { variant: "success" });
        return;
      }

      // Mentions view GIF export
      interface PlanFrame {
        k: number;
        isOverview: boolean;
        dotT: number | null;
        stepLabel: string;
        delayMs: number;
        model: GraphModel;
        pos: Map<string, NodeBox>;
      }

      const frames: PlanFrame[] = [];
      let maxGraphH = 180;

      if (allMessages.length === 0) {
        const m = computeGraphModel(snapshot, allMessages, {
          replaying: false,
          upto: 0,
          expandBroadcast,
          hideInactive,
        });
        if (m.nodes.length === 0) {
          toast.show("Nothing to export yet", { variant: "info" });
          return;
        }
        const lay = computeMentionLayout(m.nodes, logicalW, false);
        maxGraphH = Math.max(maxGraphH, lay.height);
        frames.push({
          k: 0,
          isOverview: true,
          dotT: null,
          stepLabel: "Mentions · Overview",
          delayMs: 1200,
          model: m,
          pos: lay.pos,
        });
      } else {
        // Start frame
        const m0 = computeGraphModel(snapshot, allMessages, {
          replaying: true,
          upto: 0,
          expandBroadcast,
          hideInactive,
        });
        const l0 = computeMentionLayout(m0.nodes, logicalW, false);
        maxGraphH = Math.max(maxGraphH, l0.height);
        frames.push({
          k: 0,
          isOverview: false,
          dotT: null,
          stepLabel: `Mentions · 0 / ${allMessages.length}`,
          delayMs: 550,
          model: m0,
          pos: l0.pos,
        });

        for (const k of stepKs) {
          const mk = computeGraphModel(snapshot, allMessages, {
            replaying: true,
            upto: k,
            expandBroadcast,
            hideInactive,
          });
          const lk = computeMentionLayout(mk.nodes, logicalW, false);
          maxGraphH = Math.max(maxGraphH, lk.height);
          const stepDelay = computeReplayDelayMs(allMessages, k - 1, speed, pacing);
          const hasCurEdge =
            mk.current !== null &&
            mk.edges.some(
              (e) => e.from === mk.current!.agent && mk.curTargets.has(e.to),
            );
          const ts = hasCurEdge ? dotTs : [1.0];
          const subDelay = Math.max(80, Math.round((stepDelay * 0.45) / Math.max(1, ts.length - 1)));
          ts.forEach((dt, idx) => {
            frames.push({
              k,
              isOverview: false,
              dotT: hasCurEdge ? dt : null,
              stepLabel: `${k} / ${allMessages.length}`,
              delayMs: idx === ts.length - 1 ? Math.max(220, Math.round(stepDelay * 0.6)) : subDelay,
              model: mk,
              pos: lk.pos,
            });
          });
        }

        // Hold final overview frame
        const mEnd = computeGraphModel(snapshot, allMessages, {
          replaying: false,
          upto: allMessages.length,
          expandBroadcast,
          hideInactive,
        });
        const lEnd = computeMentionLayout(mEnd.nodes, logicalW, false);
        maxGraphH = Math.max(maxGraphH, lEnd.height);
        frames.push({
          k: allMessages.length,
          isOverview: true,
          dotT: null,
          stepLabel: `${allMessages.length} / ${allMessages.length}`,
          delayMs: 1800,
          model: mEnd,
          pos: lEnd.pos,
        });
      }

      const totalH = headerH + maxGraphH + footerH;

      const cv = document.createElement("canvas");
      cv.width = logicalW;
      cv.height = totalH;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        toast.error("Canvas 2D unavailable for GIF export");
        return;
      }

      const renderRgba = (fr: PlanFrame): Uint8ClampedArray => {
        drawExportGraphFrame(ctx, {
          width: logicalW,
          height: totalH,
          headerH,
          footerH,
          graphOffsetY: headerH,
          st,
          title,
          model: fr.model,
          pos: fr.pos,
          expandBroadcast,
          totalPosts: allMessages.length,
          memberCount,
          totalDurMs,
          dotT: fr.dotT,
          stepLabel: fr.stepLabel,
          isOverview: fr.isOverview,
        });
        return ctx.getImageData(0, 0, logicalW, totalH).data;
      };

      // Sample up to 8 frames for global palette quantization
      const sampleIndices = new Set<number>([0, frames.length - 1]);
      for (let s = 1; s < 7 && frames.length > 2; s += 1) {
        sampleIndices.add(Math.floor((s * (frames.length - 1)) / 7));
      }
      const sampleFrames: Uint8ClampedArray[] = [];
      for (const idx of sampleIndices) {
        sampleFrames.push(new Uint8ClampedArray(renderRgba(frames[idx])));
      }

      const encoder = createGifEncoder(logicalW, totalH, sampleFrames);
      for (let i = 0; i < frames.length; i += 1) {
        if (!mountedRef.current) return;
        encoder.addFrame(renderRgba(frames[i]), frames[i].delayMs);
        if (i % 12 === 11) {
          await new Promise<void>((r) => setTimeout(r, 0));
        }
      }

      if (!mountedRef.current) return;
      const gifBytes = encoder.finish();
      const blob = new Blob([gifBytes.buffer as ArrayBuffer], { type: "image/gif" });
      const filename = `${slug}-mentions.gif`;
      const url = URL.createObjectURL(blob);
      if (!mountedRef.current) {
        URL.revokeObjectURL(url);
        return;
      }

      // Show preview modal (safe in both Electron & sandboxed webviews)
      closeGifPreview();
      const kb = (gifBytes.byteLength / 1024).toFixed(1);
      setGifPreview({
        url,
        filename,
        meta: `Mentions · ${logicalW}×${totalH} · ${frames.length} frames · ${kb} KB`,
      });
      toast.show(`Exported ${filename} (${kb} KB)`, { variant: "success" });
    } catch (err: unknown) {
      if (mountedRef.current) {
        toast.error(
          `GIF export failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      if (mountedRef.current) {
        setExportingGif(false);
      }
    }
  }, [
    allMessages,
    canvasWidth,
    closeGifPreview,
    expandBroadcast,
    exportingGif,
    hideInactive,
    pacing,
    snapshot,
    speed,
    st,
    toast,
    viewMode,
  ]);

  const handleNativeTrackPress = (event: GestureResponderEvent) => {
    if (total <= 0 || scrubberWidth <= 0) return;
    const ratio = Math.max(0, Math.min(1, event.nativeEvent.locationX / scrubberWidth));
    handleSeek(Math.round(ratio * total));
  };

  const handleCanvasLayout = (event: LayoutChangeEvent) => {
    const nextW = Math.floor(event.nativeEvent.layout.width);
    if (nextW >= 240 && Math.abs(nextW - canvasWidth) >= 2) {
      setCanvasWidth(nextW);
    }
  };

  const firstMs = allMessages.length > 0 ? getMessageTimeMs(allMessages[0]) : null;
  const lastMs =
    allMessages.length > 0 ? getMessageTimeMs(allMessages[allMessages.length - 1]) : null;
  const curMs = model.current ? getMessageTimeMs(model.current) : null;

  const shownUpto = replaying ? upto : total;
  const pct = total > 0 ? Math.min(100, Math.max(0, (shownUpto / total) * 100)) : 100;

  const layoutWidth = Math.max(300, canvasWidth);
  const mentionLayout = useMemo(
    () => computeMentionLayout(model.nodes, layoutWidth, Platform.OS === "web"),
    [model.nodes, layoutWidth],
  );

  const isCurrentEdge = (from: string, to: string): boolean =>
    Boolean(model.current && from === model.current.agent && model.curTargets.has(to));

  // Connected peers for hover highlight in Mentions SVG
  const hoveredPeers = useMemo(() => {
    if (!hoveredNodeId) return null;
    const peers = new Set<string>([hoveredNodeId]);
    for (const e of model.edges) {
      if (e.from === hoveredNodeId) peers.add(e.to);
      if (e.to === hoveredNodeId) peers.add(e.from);
    }
    return peers;
  }, [hoveredNodeId, model.edges]);

  const hoveredEdgeObj = useMemo(
    () => (hoveredEdgeKey ? (model.edges.find((e) => e.key === hoveredEdgeKey) ?? null) : null),
    [hoveredEdgeKey, model.edges],
  );

  // =========================================================================
  // Web Honeycomb Hive Renderer (faithful port of swarm_board/hive.js + hive.css)
  // =========================================================================

  const renderWebHive = () => {
    const { leadName, cells, states, beam, allDone, allTot, memberMap, latestPostByAgent } =
      hiveData;
    const K = Math.sqrt(3) / 2;
    const slots = hiveSlots(cells.length);
    const selCell = cells.find((c) => c.id === selectedCellId) ?? null;

    const ux = (q: number) => 1.5 * q;
    const uy = (q: number, r: number) => 2 * K * (r + q / 2);
    const xs = [0, ...slots.map(([q]) => ux(q))];
    const ys = [0, ...slots.map(([q, r]) => uy(q, r))];
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const spanX = maxX - minX + 2;
    const spanY = maxY - minY + 2 * K;

    const availW = Math.max(280, layoutWidth - 8);
    const fit = (availW - 8) / spanX;
    const gap = fit < 44 ? 3 : 7;
    const Rfit = Math.max(16, Math.min(104, fit - gap / 2));
    const zmax = Math.max(1, 104 / Rfit);
    const clampedZoom = Math.max(1, Math.min(zmax, hiveZoom));
    const R = Math.min(104, Rfit * clampedZoom);
    const G = R + gap / 2;
    const mode: "full" | "mid" | "tiny" = R >= 74 ? "full" : R >= 40 ? "mid" : "tiny";
    const showNames = R >= 88;

    const CW = Math.max(availW, Math.ceil(spanX * G + 8));
    const ox = CW / 2 - ((maxX + minX) / 2) * G;
    const oy = 6 + K * R - minY * G;
    const H = Math.ceil(spanY * G + 12);

    type BeePos = { x: number; y: number; size: "q" | "m" | "xs"; cell?: boolean };
    const beePos = new Map<string, BeePos>();
    const tucked = new Set<string>();

    const aggOf = (c: HiveCell): "" | "bad" | "warn" | "busy" => {
      const sts = c.bees.map((n) => states.get(n)?.st);
      if (sts.includes("issue")) return "bad";
      if (sts.includes("wait")) return "warn";
      if (sts.includes("working")) return "busy";
      return "";
    };

    const cardFill = st.colors.surface1;
    const okCol = st.colors.statusSuccess;
    const warnCol = st.colors.statusWarning;
    const badCol = st.colors.statusDanger;
    const infoCol = st.colors.accent;

    const cellFillFor = (f: number, agg: string, isSelected: boolean): string => {
      if (isSelected) return withAlpha(infoCol, st.isDark ? 0.16 : 0.09);
      if (mode === "tiny") {
        if (agg === "bad") return withAlpha(badCol, 0.3);
        if (agg === "warn") return withAlpha(warnCol, 0.34);
        if (agg === "busy") return withAlpha(infoCol, 0.22);
        if (f >= 1) return withAlpha(okCol, 0.26);
      } else if (f >= 1 && !agg) {
        return withAlpha(okCol, st.isDark ? 0.14 : 0.09);
      }
      return cardFill;
    };

    const cellSvgs: ReturnType<typeof createElement>[] = [];
    const textSvgs: ReturnType<typeof createElement>[] = [];
    let selRingSvg: ReturnType<typeof createElement> | null = null;

    // Coordinator hub cell
    const coordNeeds = states.get(leadName)?.st === "needs";
    const hubFrac = allTot > 0 ? Math.min(1, allDone / allTot) : 0;
    const hubSubLabel = coordNeeds
      ? "Needs you"
      : allTot > 0
        ? `${allDone} of ${allTot} done`
        : `${memberMap.size} ${memberMap.size === 1 ? "member" : "members"}`;
    const hubSubShort = coordNeeds
      ? "Needs you"
      : allTot > 0
        ? `${allDone}/${allTot}`
        : `${memberMap.size}`;
    const hubTip = `Coordinator · ${hubSubLabel}`;

    cellSvgs.push(
      createElement(
        "g",
        { key: "cell-hub" },
        createElement(
          "path",
          {
            d: hexPath(ox, oy, R, 0),
            fill: cellFillFor(hubFrac, "", false),
            stroke: mode === "tiny" ? st.colors.foregroundMuted : st.colors.border,
            strokeWidth: 1,
          },
          createElement("title", null, hubTip),
        ),
        hubFrac > 0 && (hubFrac < 1 || mode !== "tiny")
          ? createElement("path", {
              d: hexPath(ox, oy, R - 2, -120),
              fill: "none",
              stroke: okCol,
              strokeWidth: 2.5,
              strokeLinejoin: "round",
              strokeLinecap: "round",
              pathLength: 1,
              strokeDasharray: `${hubFrac.toFixed(3)} 1`,
              pointerEvents: "none",
            })
          : null,
      ),
    );

    if (mode === "full") {
      beePos.set(leadName, { x: ox, y: oy - R * 0.12, size: "q" });
      textSvgs.push(
        createElement(
          "text",
          {
            key: "hub-t",
            x: ox,
            y: Number((oy + R * 0.44).toFixed(1)),
            textAnchor: "middle",
            fontSize: 12,
            fontWeight: 600,
            fill: st.colors.foreground,
            pointerEvents: "none",
          },
          "Coordinator",
        ),
        createElement(
          "text",
          {
            key: "hub-n",
            x: ox,
            y: Number((oy + R * 0.44 + 15).toFixed(1)),
            textAnchor: "middle",
            fontSize: 11,
            fontWeight: coordNeeds ? 600 : 400,
            fill: coordNeeds ? warnCol : st.colors.foregroundMuted,
            pointerEvents: "none",
          },
          hubSubLabel,
        ),
      );
    } else if (mode === "mid") {
      beePos.set(leadName, { x: ox, y: oy - 6, size: "m" });
      textSvgs.push(
        createElement(
          "text",
          {
            key: "hub-nm",
            x: ox,
            y: Number((oy + R * 0.62).toFixed(1)),
            textAnchor: "middle",
            fontSize: 10,
            fill: coordNeeds ? warnCol : st.colors.foregroundMuted,
            pointerEvents: "none",
          },
          hubSubShort,
        ),
      );
    } else {
      beePos.set(leadName, { x: ox, y: oy, size: R >= 26 ? "m" : "xs" });
    }

    // Surrounding honeycomb cells
    cells.forEach((c, idx) => {
      const [q, r] = slots[idx];
      const x = ox + ux(q) * G;
      const y = oy + uy(q, r) * G;
      const frac = c.total > 0 ? Math.min(1, c.done / c.total) : c.done > 0 ? 1 : 0;
      const agg = aggOf(c);
      const isSelected = selCell?.id === c.id;
      const tip = `${c.title} · ${c.count ?? (c.total ? `${c.done}/${c.total} done` : "no tasks")}${
        c.bees.length
          ? ` · ${c.bees
              .slice(0, 6)
              .map((n) => `@${n}`)
              .join(", ")}${c.bees.length > 6 ? ` +${c.bees.length - 6}` : ""}`
          : ""
      }`;

      cellSvgs.push(
        createElement(
          "g",
          {
            key: `cell-${c.id}`,
            style: { cursor: mode === "tiny" && zmax >= 1.15 ? "zoom-in" : "pointer" },
            onClick: () => {
              if (mode === "tiny" && zmax >= 1.15) {
                setHiveZoom((z) => Math.min(zmax, Math.max(z * 1.6, 86 / Rfit)));
              } else {
                setSelectedCellId((prev) => (prev === c.id ? null : c.id));
              }
            },
          },
          createElement(
            "path",
            {
              d: hexPath(x, y, R, 0),
              fill: cellFillFor(frac, agg, isSelected),
              stroke: st.colors.border,
              strokeWidth: 1,
            },
            createElement("title", null, tip),
          ),
          frac > 0 && (frac < 1 || mode !== "tiny")
            ? createElement("path", {
                d: hexPath(x, y, R - 2, -120),
                fill: "none",
                stroke: okCol,
                strokeWidth: 2.5,
                strokeLinejoin: "round",
                strokeLinecap: "round",
                pathLength: 1,
                strokeDasharray: `${frac.toFixed(3)} 1`,
                pointerEvents: "none",
              })
            : null,
        ),
      );

      if (isSelected) {
        selRingSvg = createElement("path", {
          key: "sel-ring",
          d: hexPath(x, y, R + 1.5, 0),
          fill: "none",
          stroke: infoCol,
          strokeWidth: 2.5,
          strokeLinejoin: "round",
          pointerEvents: "none",
        });
      }

      if (mode === "tiny") {
        const pick =
          R >= 18
            ? c.bees.find((n) => states.get(n)?.st === "issue") ??
              c.bees.find((n) => states.get(n)?.st === "wait") ??
              c.bees.find((n) => states.get(n)?.st === "working")
            : undefined;
        for (const n of c.bees) {
          if (n === pick) beePos.set(n, { x, y, size: "xs" });
          else {
            beePos.set(n, { x, y, size: "xs", cell: true });
            tucked.add(n);
          }
        }
        return;
      }

      const rank = (n: string) => {
        const s = states.get(n)?.st;
        if (s === "issue") return 0;
        if (s === "wait") return 1;
        if (s === "working") return 2;
        return 3;
      };
      const born = c.bees
        .filter((n) => states.get(n)?.st !== "unborn")
        .sort((a, b) => rank(a) - rank(b));

      for (const n of c.bees) {
        if (!born.includes(n)) beePos.set(n, { x, y, size: "xs" });
      }

      if (mode === "mid") {
        const ty = y - K * R + 15;
        textSvgs.push(
          createElement(
            "text",
            {
              key: `ct-${c.id}`,
              x: Number(x.toFixed(1)),
              y: Number(ty.toFixed(1)),
              textAnchor: "middle",
              fontSize: 10,
              fontWeight: 600,
              fill: st.colors.foreground,
              pointerEvents: "none",
            },
            clipStr(c.title, Math.floor((R + 8) / 6.2)),
          ),
          createElement(
            "text",
            {
              key: `cn-${c.id}`,
              x: Number(x.toFixed(1)),
              y: Number((ty + 12).toFixed(1)),
              textAnchor: "middle",
              fontSize: 10,
              fill: st.colors.foregroundMuted,
              pointerEvents: "none",
            },
            String(c.count ?? `${c.done}/${c.total}`),
          ),
        );
        const show = born.length > 3 ? born.slice(0, 2) : born;
        const by = y + R * 0.34;
        show.forEach((n, j) => {
          const span = show.length - 1 + (show.length < born.length ? 1 : 0);
          beePos.set(n, { x: x + (j - span / 2) * 24, y: by, size: "xs" });
        });
        if (show.length < born.length) {
          textSvgs.push(
            createElement(
              "text",
              {
                key: `cm-${c.id}`,
                x: Number((x + 24).toFixed(1)),
                y: Number((by + 4).toFixed(1)),
                textAnchor: "middle",
                fontSize: 10,
                fill: st.colors.foregroundMuted,
                pointerEvents: "none",
              },
              `+${born.length - show.length}`,
            ),
          );
          for (const extra of born.slice(show.length)) {
            beePos.set(extra, { x: x + 24, y: by, size: "xs" });
            tucked.add(extra);
          }
        }
        return;
      }

      // Full mode
      const lines = wrapTitle(c.title, R >= 90 ? 15 : 12);
      const ty = y - K * R + (lines.length > 1 ? 20 : 25);
      lines.forEach((line, j) => {
        textSvgs.push(
          createElement(
            "text",
            {
              key: `ct-${c.id}-${j}`,
              x: Number(x.toFixed(1)),
              y: Number((ty + j * 14).toFixed(1)),
              textAnchor: "middle",
              fontSize: 12,
              fontWeight: 600,
              fill: st.colors.foreground,
              pointerEvents: "none",
            },
            line,
          ),
        );
      });
      textSvgs.push(
        createElement(
          "text",
          {
            key: `cn-${c.id}`,
            x: Number(x.toFixed(1)),
            y: Number((ty + lines.length * 14).toFixed(1)),
            textAnchor: "middle",
            fontSize: 11,
            fill: st.colors.foregroundMuted,
            pointerEvents: "none",
          },
          String(c.count ?? `${c.done}/${c.total}`),
        ),
      );

      const per = Math.max(2, Math.min(3, Math.floor((1.6 * R) / 50)));
      const cap = per * 2;
      const show = born.length > cap ? born.slice(0, cap - 1) : born;
      const sw = Math.min(58, (1.66 * R) / per);
      const beeRows = show.length > per ? [show.slice(0, per), show.slice(per)] : [show];
      const rg = showNames ? 52 : 40;
      const top = ty + lines.length * 14 + 8;
      const bot = y + K * R - (showNames ? 16 : 6);
      const y0 = (top + bot) / 2 - ((beeRows.length - 1) * rg) / 2 - (showNames ? 6 : 0);
      beeRows.forEach((rw, ri) => {
        rw.forEach((n, j) => {
          beePos.set(n, {
            x: x + (j - (rw.length - 1) / 2) * sw,
            y: y0 + ri * rg,
            size: "m",
          });
        });
      });
      if (show.length < born.length) {
        const lr = beeRows[beeRows.length - 1];
        const px = x + ((lr.length + 1) / 2) * sw - sw / 2 + 4;
        const py = y0 + (beeRows.length - 1) * rg;
        textSvgs.push(
          createElement(
            "text",
            {
              key: `cm-${c.id}`,
              x: Number(px.toFixed(1)),
              y: Number((py + 4).toFixed(1)),
              textAnchor: "middle",
              fontSize: 11,
              fill: st.colors.foregroundMuted,
              pointerEvents: "none",
            },
            `+${born.length - show.length}`,
          ),
        );
        for (const extra of born.slice(show.length)) {
          beePos.set(extra, { x: px, y: py, size: "xs" });
          tucked.add(extra);
        }
      }
    });

    // Waiting dashed arrows & message beam
    const PAD = { q: 36, m: 24, xs: 13 } as const;
    const padOf = (p: BeePos) => (p.cell ? R * 0.5 : PAD[p.size]);
    const drawnLinks = new Set<string>();
    const lineSvgs: ReturnType<typeof createElement>[] = [];
    const seenBee = (n: string) =>
      beePos.has(n) && states.has(n) && states.get(n)?.st !== "unborn";

    const addHiveLink = (a: BeePos, b: BeePos, kind: "wait" | "beam", linkKey: string) => {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const pa = padOf(a);
      const pb = padOf(b);
      if (len < pa + pb + 6) return;
      const sig = `${kind}|${a.x.toFixed(0)},${a.y.toFixed(0)}|${b.x.toFixed(0)},${b.y.toFixed(0)}`;
      if (drawnLinks.has(sig)) return;
      drawnLinks.add(sig);

      const vx = dx / len;
      const vy = dy / len;
      const x1 = a.x + vx * pa;
      const y1 = a.y + vy * pa;
      const x2 = b.x - vx * pb;
      const y2 = b.y - vy * pb;
      const bend = Math.min(26, (len - pa - pb) * 0.2);
      const mx = (x1 + x2) / 2 - vy * bend;
      const my = (y1 + y2) / 2 + vx * bend;
      const isShort = len - pa - pb < 30;
      const cut = kind === "wait" && !isShort ? 9 : 0;
      const hl = Math.hypot(x2 - mx, y2 - my) || 1;
      const ex = x2 - ((x2 - mx) / hl) * cut;
      const ey = y2 - ((y2 - my) / hl) * cut;
      const d = `M${x1.toFixed(1)} ${y1.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;

      if (!(kind === "wait" && isShort)) {
        lineSvgs.push(
          createElement("path", {
            key: kind === "beam" ? `ln-${linkKey}-${beam?.seq ?? 0}` : `ln-${linkKey}`,
            d,
            fill: "none",
            stroke:
              kind === "wait"
                ? warnCol
                : withAlpha(infoCol, st.isDark ? 0.8 : 0.7),
            strokeWidth: kind === "wait" ? 1.6 : 1.5,
            strokeDasharray: kind === "wait" ? "4 4" : undefined,
            strokeLinecap: "round",
            opacity: 0.6,
            className: kind === "wait" ? `${uid}-march` : `${uid}-beam-fade`,
            pointerEvents: "none",
          }),
        );
      }

      if (kind === "wait") {
        const fx = isShort ? a.x : mx;
        const fy = isShort ? a.y : my;
        const l = Math.hypot(x2 - fx, y2 - fy) || 1;
        const tx = (x2 - fx) / l;
        const ty = (y2 - fy) / l;
        const bx = x2 - tx * 10;
        const by = y2 - ty * 10;
        lineSvgs.push(
          createElement("path", {
            key: `ah-${linkKey}`,
            d: `M${x2.toFixed(1)} ${y2.toFixed(1)}L${(bx - ty * 3.8).toFixed(1)} ${(by + tx * 3.8).toFixed(1)}L${(bx + ty * 3.8).toFixed(1)} ${(by - tx * 3.8).toFixed(1)}Z`,
            fill: warnCol,
            opacity: 0.6,
            pointerEvents: "none",
          }),
        );
      } else if (kind === "beam") {
        const motionKey = `h:${beam?.seq ?? 0}:${linkKey}`;
        if (!completedMotionKeysRef.current.has(motionKey)) {
          lineSvgs.push(
            createElement(
              "circle",
              {
                key: motionKey,
                r: 2.8,
                fill: infoCol,
                opacity: 0.92,
                pointerEvents: "none",
              },
              createElement("animateMotion", {
                dur: "0.7s",
                begin: "indefinite",
                fill: "freeze",
                calcMode: "spline",
                keyTimes: "0;1",
                keySplines: ".3 0 .2 1",
                path: d,
                ref: (el: { beginElement?: () => void } | null) =>
                  startAnimateMotionOnce(el, motionKey, 700),
              }),
            ),
          );
        } else {
          lineSvgs.push(
            createElement("circle", {
              key: `${motionKey}-rest`,
              r: 2.8,
              cx: Number(x2.toFixed(1)),
              cy: Number(y2.toFixed(1)),
              fill: infoCol,
              opacity: 0.9,
              pointerEvents: "none",
            }),
          );
        }
      }
    };

    for (const [n, s] of states.entries()) {
      if (
        s.st === "wait" &&
        s.who &&
        seenBee(n) &&
        seenBee(s.who) &&
        (selCell
          ? selCell.bees.includes(n) || selCell.bees.includes(s.who)
          : cells.length <= 18)
      ) {
        addHiveLink(beePos.get(n)!, beePos.get(s.who)!, "wait", `w-${n}-${s.who}`);
      }
    }

    if (beam && seenBee(beam.agent)) {
      const targets = beam.mentions.filter((t) => t !== beam.agent && seenBee(t));
      for (const t of targets) {
        addHiveLink(beePos.get(beam.agent)!, beePos.get(t)!, "beam", `b-${beam.agent}-${t}`);
      }
    }

    // Animated pixel bee overlay buttons
    const beeButtons: ReturnType<typeof createElement>[] = [];
    for (const [n, p] of beePos.entries()) {
      const m = memberMap.get(n);
      const s = states.get(n);
      if (!m || !s || tucked.has(n)) continue;
      const queen = n === leadName || n === "coordinator";
      const art: BeeArtState =
        s.st === "working"
          ? "working"
          : s.st === "wait"
            ? "waiting_on"
            : s.st === "idle" && !queen
              ? "parked"
              : "landed";
      const url0 = getBeeDataUrl(n, art, 0);
      const url1 = art === "working" || art === "waiting_on" ? getBeeDataUrl(n, art, 1) : null;
      const [bw, bh] =
        p.size === "q" ? [66, 54] : p.size === "m" ? [44, 36] : [22, 18];

      const dotBg =
        s.st === "wait" || s.st === "needs"
          ? warnCol
          : s.st === "issue"
            ? badCol
            : s.st === "done"
              ? okCol
              : null;

      const tip = `@${n}${m.role && !queen ? ` · ${m.role}` : ""} · ${hiveStateLabel(s)}${m.activity && s.st === "working" ? `\n${m.activity}` : ""}\nClick to inspect transcript`;

      beeButtons.push(
        createElement(
          "button",
          {
            key: `bee-${n}`,
            type: "button",
            title: tip,
            "aria-label": tip,
            disabled: s.st === "unborn",
            onClick: (ev: { stopPropagation: () => void }) => {
              ev.stopPropagation();
              onSelectMember(n);
            },
            className: `${uid}-hvbee ${s.st === "working" ? `${uid}-bob` : ""}`,
            style: {
              all: "unset",
              boxSizing: "border-box",
              position: "absolute",
              left: 0,
              top: 0,
              width: `${bw}px`,
              height: `${bh}px`,
              cursor: s.st === "unborn" ? "default" : "pointer",
              transform: `translate(${Math.round(p.x - bw / 2)}px, ${Math.round(p.y - bh / 2)}px)`,
              transition: "transform 0.55s cubic-bezier(.3,.7,.2,1), opacity 0.3s, filter 0.3s",
              opacity: s.st === "unborn" ? 0 : s.st === "retired" ? 0.34 : 1,
              filter: s.st === "retired" ? "grayscale(1)" : undefined,
              pointerEvents: s.st === "unborn" ? "none" : "auto",
            },
          },
          createElement(
            "span",
            {
              style: {
                position: "relative",
                display: "block",
                width: "100%",
                height: "100%",
                transform: s.st === "wait" ? "rotate(-14deg)" : undefined,
              },
            },
            url0
              ? createElement("img", {
                  src: url0,
                  alt: "",
                  width: bw,
                  height: bh,
                  draggable: false,
                  style: {
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    imageRendering: "pixelated",
                    display: "block",
                  },
                })
              : null,
            url1
              ? createElement("img", {
                  src: url1,
                  alt: "",
                  width: bw,
                  height: bh,
                  draggable: false,
                  className: s.st === "working" ? `${uid}-flap-fast` : `${uid}-flap-slow`,
                  style: {
                    position: "absolute",
                    inset: 0,
                    width: "100%",
                    height: "100%",
                    imageRendering: "pixelated",
                    display: "block",
                  },
                })
              : null,
          ),
          dotBg
            ? createElement("i", {
                style: {
                  position: "absolute",
                  right: p.size === "xs" ? "-3px" : "-2px",
                  top: p.size === "xs" ? "-3px" : "-2px",
                  width: p.size === "xs" ? "6px" : "9px",
                  height: p.size === "xs" ? "6px" : "9px",
                  borderRadius: "999px",
                  background: dotBg,
                  border: `${p.size === "xs" ? 1 : 2}px solid ${cardFill}`,
                  display: "block",
                },
              })
            : null,
          showNames && !queen
            ? createElement(
                "span",
                {
                  style: {
                    position: "absolute",
                    top: "100%",
                    left: "50%",
                    transform: "translateX(-50%)",
                    marginTop: "1px",
                    maxWidth: "60px",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "10px",
                    color: st.colors.foregroundMuted,
                    textAlign: "center",
                    pointerEvents: "none",
                  },
                },
                n,
              )
            : null,
        ),
      );
    }

    const hiveCss = `
      @keyframes ${uid}_march { to { stroke-dashoffset: -8; } }
      @keyframes ${uid}_beamfade { from { opacity: 0; } }
      @keyframes ${uid}_bob { 0%, 100% { translate: 0 0; } 50% { translate: 0 -3px; } }
      @keyframes ${uid}_flap { 0% { opacity: 0; } 50% { opacity: 1; } 100% { opacity: 0; } }
      .${uid}-march { animation: ${uid}_march 1s linear infinite; }
      .${uid}-beam-fade { animation: ${uid}_beamfade 0.35s ease-out; }
      .${uid}-bob > span { animation: ${uid}_bob 1.1s ease-in-out infinite; }
      .${uid}-flap-fast { animation: ${uid}_flap 0.2s steps(1, end) infinite; }
      .${uid}-flap-slow { animation: ${uid}_flap 0.9s steps(1, end) infinite; }
      .${uid}-hvbee:hover { filter: brightness(1.08); }
      @media (prefers-reduced-motion: reduce) {
        .${uid}-march, .${uid}-beam-fade, .${uid}-bob > span, .${uid}-flap-fast, .${uid}-flap-slow { animation: none !important; }
        .${uid}-hvbee { transition: none !important; }
      }
    `;

    return createElement(
      "div",
      { style: { width: "100%", position: "relative" } },
      createElement("style", null, hiveCss),
      // Zoom controls (only when swarm is large enough to zoom)
      zmax >= 1.15
        ? createElement(
            "div",
            {
              style: {
                display: "flex",
                justifyContent: "flex-end",
                gap: "4px",
                marginBottom: "6px",
              },
            },
            createElement(
              "button",
              {
                type: "button",
                disabled: clampedZoom <= 1.001,
                title: "Zoom out",
                onClick: () => setHiveZoom((z) => Math.max(1, z / 1.6)),
                style: {
                  border: `1px solid ${st.line}`,
                  background: st.fill,
                  color: st.colors.foreground,
                  borderRadius: "6px",
                  padding: "2px 8px",
                  fontSize: "12px",
                  cursor: clampedZoom <= 1.001 ? "default" : "pointer",
                  opacity: clampedZoom <= 1.001 ? 0.4 : 1,
                },
              },
              "−",
            ),
            createElement(
              "button",
              {
                type: "button",
                disabled: clampedZoom >= zmax - 0.001,
                title: "Zoom in",
                onClick: () => setHiveZoom((z) => Math.min(zmax, z * 1.6)),
                style: {
                  border: `1px solid ${st.line}`,
                  background: st.fill,
                  color: st.colors.foreground,
                  borderRadius: "6px",
                  padding: "2px 8px",
                  fontSize: "12px",
                  cursor: clampedZoom >= zmax - 0.001 ? "default" : "pointer",
                  opacity: clampedZoom >= zmax - 0.001 ? 0.4 : 1,
                },
              },
              "+",
            ),
            createElement(
              "button",
              {
                type: "button",
                disabled: clampedZoom <= 1.001,
                title: "Fit whole swarm",
                onClick: () => setHiveZoom(1),
                style: {
                  border: `1px solid ${st.line}`,
                  background: st.fill,
                  color: st.colors.foreground,
                  borderRadius: "6px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  cursor: clampedZoom <= 1.001 ? "default" : "pointer",
                  opacity: clampedZoom <= 1.001 ? 0.4 : 1,
                },
              },
              "Fit",
            ),
          )
        : null,
      // Scrollable viewport when zoomed
      createElement(
        "div",
        {
          style: {
            width: "100%",
            overflow: clampedZoom > 1.001 ? "auto" : "visible",
            maxHeight: clampedZoom > 1.001 ? "460px" : undefined,
          },
          onClick: (ev: { target: unknown; currentTarget: unknown }) => {
            if (ev.target === ev.currentTarget && selectedCellId) {
              setSelectedCellId(null);
            }
          },
        },
        createElement(
          "div",
          {
            style: {
              position: "relative",
              width: `${CW}px`,
              height: `${H}px`,
              margin: "0 auto",
            },
          },
          createElement(
            "svg",
            {
              viewBox: `0 0 ${CW} ${H}`,
              width: CW,
              height: H,
              role: "img",
              "aria-label": "Swarm hive map",
              style: {
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                overflow: "visible",
                display: "block",
                userSelect: "none",
              },
            },
            ...cellSvgs,
            selRingSvg,
            ...lineSvgs,
            ...textSvgs,
          ),
          createElement(
            "div",
            {
              style: {
                position: "absolute",
                inset: 0,
                pointerEvents: "none",
              },
            },
            ...beeButtons,
          ),
        ),
      ),
      // Hive legend
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexWrap: "wrap",
            gap: "6px 16px",
            marginTop: "10px",
            fontSize: "11px",
            color: st.colors.foregroundMuted,
            alignItems: "center",
          },
        },
        createElement(
          "span",
          { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
          createElement("span", {
            style: { display: "inline-block", width: "16px", height: "2px", background: okCol },
          }),
          "Tasks done",
        ),
        createElement(
          "span",
          { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
          createElement("span", {
            style: {
              display: "inline-block",
              width: "16px",
              height: "2px",
              background: withAlpha(infoCol, 0.7),
            },
          }),
          "Message sent",
        ),
        createElement(
          "span",
          { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
          createElement("span", {
            style: {
              display: "inline-block",
              width: "16px",
              height: "0",
              borderTop: `2px dashed ${warnCol}`,
            },
          }),
          "Waiting on",
        ),
      ),
      // Selected honeycomb thread card
      selCell
        ? createElement(
            "div",
            {
              style: {
                marginTop: "12px",
                padding: "12px 14px",
                borderRadius: "10px",
                border: `1px solid ${st.colors.border}`,
                background: st.colors.surface1,
              },
            },
            createElement(
              "div",
              {
                style: {
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: "10px",
                },
              },
              createElement(
                "div",
                { style: { minWidth: 0, flex: 1 } },
                createElement(
                  "div",
                  {
                    style: {
                      fontSize: "14px",
                      fontWeight: 600,
                      color: st.colors.foreground,
                    },
                  },
                  selCell.title,
                ),
                selCell.goal
                  ? createElement(
                      "div",
                      {
                        style: {
                          fontSize: "12px",
                          color: st.colors.foregroundMuted,
                          marginTop: "2px",
                        },
                      },
                      selCell.goal,
                    )
                  : null,
              ),
              createElement(
                "div",
                { style: { display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 } },
                createElement(
                  "span",
                  {
                    style: {
                      fontSize: "11px",
                      color: st.colors.foregroundMuted,
                      fontVariantNumeric: "tabular-nums",
                    },
                  },
                  selCell.count == null && selCell.total
                    ? `${selCell.done} of ${selCell.total} done`
                    : `${selCell.bees.length} ${selCell.bees.length === 1 ? "bee" : "bees"}`,
                ),
                createElement(
                  "button",
                  {
                    type: "button",
                    "aria-label": "Close thread card",
                    onClick: () => setSelectedCellId(null),
                    style: {
                      border: `1px solid ${st.line}`,
                      background: st.fill,
                      color: st.colors.foregroundMuted,
                      borderRadius: "6px",
                      width: "24px",
                      height: "24px",
                      cursor: "pointer",
                      fontSize: "13px",
                      lineHeight: "20px",
                      textAlign: "center",
                    },
                  },
                  "×",
                ),
              ),
            ),
            selCell.bees.length > 0
              ? createElement(
                  "div",
                  {
                    style: {
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      marginTop: "10px",
                    },
                  },
                  ...selCell.bees.map((n) => {
                    const m = memberMap.get(n);
                    const s = states.get(n);
                    const beeSrc = getBeeDataUrl(n, "landed", 0);
                    const lp = latestPostByAgent.get(n);
                    const line =
                      m?.activity && s?.st === "working"
                        ? m.activity
                        : lp
                          ? lp.text.replace(/\s+/g, " ").trim().slice(0, 90)
                          : "";
                    const statusCol =
                      s?.st === "working"
                        ? infoCol
                        : s?.st === "wait" || s?.st === "needs"
                          ? warnCol
                          : s?.st === "issue"
                            ? badCol
                            : s?.st === "done"
                              ? okCol
                              : st.colors.foregroundMuted;
                    return createElement(
                      "button",
                      {
                        key: `row-${n}`,
                        type: "button",
                        onClick: () => onSelectMember(n),
                        style: {
                          all: "unset",
                          boxSizing: "border-box",
                          display: "flex",
                          alignItems: "center",
                          gap: "10px",
                          width: "100%",
                          padding: "6px 8px",
                          borderRadius: "8px",
                          cursor: "pointer",
                          background: st.fill,
                        },
                      },
                      beeSrc
                        ? createElement("img", {
                            src: beeSrc,
                            alt: "",
                            width: 33,
                            height: 27,
                            style: { imageRendering: "pixelated", flexShrink: 0 },
                          })
                        : null,
                      createElement(
                        "div",
                        { style: { flex: 1, minWidth: 0 } },
                        createElement(
                          "div",
                          {
                            style: {
                              fontSize: "13px",
                              fontWeight: 600,
                              color: st.colors.foreground,
                            },
                          },
                          `@${n}`,
                        ),
                        line
                          ? createElement(
                              "div",
                              {
                                style: {
                                  fontSize: "11px",
                                  color: st.colors.foregroundMuted,
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                },
                              },
                              line,
                            )
                          : null,
                      ),
                      createElement(
                        "span",
                        {
                          style: {
                            fontSize: "11px",
                            fontWeight: 500,
                            color: statusCol,
                            whiteSpace: "nowrap",
                            flexShrink: 0,
                          },
                        },
                        hiveStateLabel(s),
                      ),
                    );
                  }),
                )
              : createElement(
                  "div",
                  {
                    style: {
                      marginTop: "8px",
                      fontSize: "12px",
                      color: st.colors.foregroundMuted,
                    },
                  },
                  "No workers assigned to this thread yet.",
                ),
          )
        : null,
    );
  };

  // =========================================================================
  // Web Mentions SVG Renderer (faithful low-chrome port + pixel bees + hover)
  // =========================================================================

  const renderWebMentionsSvg = () => {
    const arrowNormalId = `${uid}_arrow`;
    const arrowHotId = `${uid}_arrow_hot`;
    const arrowHoverId = `${uid}_arrow_hover`;
    const { pos, height } = mentionLayout;

    const fg = st.colors.foreground;
    const bg = st.colors.surface0;
    const muted = st.colors.foregroundMuted;
    const arrowBase = withAlpha(fg, 0.45);
    const hasHover = hoveredNodeId !== null || hoveredEdgeKey !== null;

    const edgeElements: ReturnType<typeof createElement>[] = [];
    const countElements: ReturnType<typeof createElement>[] = [];
    const dotElements: ReturnType<typeof createElement>[] = [];

    model.edges.forEach((edge, idx) => {
      const a = pos.get(edge.from);
      const b = pos.get(edge.to);
      if (!a || !b) return;

      const geom = computeEdgeGeometry(a, b);
      const strokeW = Number((1 + (3 * edge.total) / model.maxEdge).toFixed(2));
      const cur = isCurrentEdge(edge.from, edge.to);
      const livePulse = !replaying && livePulsingEdges.has(edge.key);
      const isViaAllOnly = edge.direct === 0 && edge.viaAll > 0;
      const isHoverHit =
        hoveredEdgeKey === edge.key ||
        (hoveredNodeId !== null && (edge.from === hoveredNodeId || edge.to === hoveredNodeId));
      const isHoverDim = hasHover && !isHoverHit;

      const pathId = cur ? `${uid}_cur_${curSeq ?? 0}_${idx}` : undefined;

      const strokeCol = isHoverHit ? st.colors.accent : fg;
      const strokeOpacity = isHoverHit
        ? 0.9
        : isHoverDim
          ? 0.08
          : cur
            ? 0.85
            : replaying
              ? 0.12
              : isViaAllOnly
                ? 0.18
                : 0.28;

      const markerId = isHoverHit ? arrowHoverId : cur ? arrowHotId : arrowNormalId;

      edgeElements.push(
        createElement(
          "g",
          {
            key: `edge-${edge.key}`,
            style: { cursor: "pointer" },
            onMouseEnter: () => setHoveredEdgeKey(edge.key),
            onMouseLeave: () => setHoveredEdgeKey((prev) => (prev === edge.key ? null : prev)),
          },
          // Wide invisible hit path so thin arrows are effortless to hover
          createElement("path", {
            d: geom.d,
            fill: "none",
            stroke: "transparent",
            strokeWidth: 12,
          }),
          createElement(
            "path",
            {
              id: pathId,
              d: geom.d,
              fill: "none",
              stroke: strokeCol,
              strokeOpacity,
              strokeWidth: isHoverHit ? Math.max(2.2, strokeW) : strokeW,
              strokeDasharray: isViaAllOnly ? "4 4" : undefined,
              strokeLinecap: "round",
              markerEnd: `url(#${markerId})`,
              className: livePulse || cur ? `${uid}-pulse` : undefined,
              style: { transition: "stroke-opacity 0.18s ease, stroke 0.18s ease" },
            },
            createElement(
              "title",
              null,
              `${edge.from} → ${edge.to}: ${edge.direct} direct${edge.viaAll > 0 ? `, ${edge.viaAll} via @all` : ""}`,
            ),
          ),
        ),
      );

      // Official paint-order stroke halo count (crisp, zero cluttering boxes!)
      if (edge.total > 1) {
        countElements.push(
          createElement(
            "text",
            {
              key: `cnt-${edge.key}`,
              x: Number(geom.labelX.toFixed(1)),
              y: Number((geom.labelY + 3).toFixed(1)),
              textAnchor: "middle",
              fontSize: 10,
              fontWeight: 500,
              fill: isHoverHit ? st.colors.accent : muted,
              opacity: isHoverDim ? 0.2 : 1,
              stroke: bg,
              strokeWidth: 4,
              strokeLinejoin: "round",
              pointerEvents: "none",
              style: { paintOrder: "stroke", fontVariantNumeric: "tabular-nums" },
            },
            String(edge.total),
          ),
        );
      }

      // Single-play travelling dot on replay current step (stays mounted across mid-flight
      // hover/poll re-renders and rests at arrowhead once complete)
      if (cur && curSeq !== null) {
        const motionKey = `m:${curSeq}:${edge.key}`;
        const durSec = Math.max(0.25, Math.min(0.9, 0.85 / speed));
        const durMs = Math.round(durSec * 1000);
        if (!completedMotionKeysRef.current.has(motionKey)) {
          dotElements.push(
            createElement(
              "circle",
              {
                key: motionKey,
                r: 4.5,
                fill: fg,
                stroke: bg,
                strokeWidth: 2,
                pointerEvents: "none",
              },
              createElement("animateMotion", {
                dur: `${durSec.toFixed(2)}s`,
                begin: "indefinite",
                repeatCount: 1,
                fill: "freeze",
                path: geom.d,
                ref: (el: { beginElement?: () => void } | null) =>
                  startAnimateMotionOnce(el, motionKey, durMs),
              }),
            ),
          );
        } else {
          dotElements.push(
            createElement("circle", {
              key: `${motionKey}-rest`,
              r: 4.5,
              cx: Number(geom.end.x.toFixed(1)),
              cy: Number(geom.end.y.toFixed(1)),
              fill: fg,
              stroke: bg,
              strokeWidth: 2,
              pointerEvents: "none",
            }),
          );
        }
      } else if (livePulse) {
        dotElements.push(
          createElement("circle", {
            key: `live-dot-${edge.key}`,
            r: 4,
            cx: Number(geom.end.x.toFixed(1)),
            cy: Number(geom.end.y.toFixed(1)),
            fill: fg,
            stroke: bg,
            strokeWidth: 1.8,
            className: `${uid}-pulse`,
            pointerEvents: "none",
          }),
        );
      }
    });

    const nodeElements = model.nodes.map((node) => {
      const p = pos.get(node.id);
      if (!p) return null;

      const status = node.member?.status ?? "";
      const isKilled = status === "killed";
      const isActive = !replaying || model.activeNodes.has(node.id);
      const isHot = Boolean(
        model.current && (node.id === model.current.agent || model.curTargets.has(node.id)),
      );
      const isNodeHover =
        hoveredNodeId === node.id ||
        (hoveredEdgeObj !== null &&
          (hoveredEdgeObj.from === node.id || hoveredEdgeObj.to === node.id));
      const isHoverDim =
        (hoveredPeers !== null && !hoveredPeers.has(node.id)) ||
        (hoveredEdgeObj !== null &&
          hoveredEdgeObj.from !== node.id &&
          hoveredEdgeObj.to !== node.id);

      const ringCount = model.unaddressed.get(node.id) ?? 0;
      const bcastCount = expandBroadcast ? 0 : (model.broadcasts.get(node.id) ?? 0);
      const bw = 30 + 6 * String(bcastCount).length;

      const beeSrc = getBeeDataUrl(node.id, "landed", 0);
      const beeX = p.x - p.w / 2 + 8;
      const dotX = beeSrc ? beeX + 22 : p.x - p.w / 2 + 14;
      const dotY = beeSrc ? p.y - 7 : p.y;
      const labelX = beeSrc ? beeX + 28 : status ? dotX + 9 : p.x - p.w / 2 + 12;
      const maxChars = Math.max(4, Math.floor((p.x + p.w / 2 - 10 - labelX) / 6.8));
      const label = node.id.length > maxChars ? `${node.id.slice(0, maxChars - 1)}…` : node.id;

      const tooltipLines = node.member
        ? [
            `${node.id} · ${node.member.role}${node.member.model ? ` · ${node.member.model}` : ""}`,
            `${status} · ${node.member.steps} steps · ${node.member.posts} posts · ${node.member.unread} unread`,
            ...(ringCount > 0 ? [`${ringCount} unaddressed`] : []),
            ...(model.broadcasts.get(node.id) ? [`${model.broadcasts.get(node.id)} @all`] : []),
            ...(node.member.activity && status === "working" ? [node.member.activity] : []),
            "Click to inspect worker transcript",
          ]
        : [`${node.id} (not on roster)`];

      const groupOpacity = isHoverDim ? 0.22 : !isActive ? 0.2 : 1;

      return createElement(
        "g",
        {
          key: `node-${node.id}`,
          opacity: groupOpacity,
          style: {
            cursor: node.member ? "pointer" : "default",
            transition: "opacity 0.22s ease",
          },
          onMouseEnter: () => setHoveredNodeId(node.id),
          onMouseLeave: () => setHoveredNodeId((prev) => (prev === node.id ? null : prev)),
          onClick: node.member ? () => onSelectMember(node.id) : undefined,
        },
        createElement("title", null, tooltipLines.join("\n")),
        ringCount > 0
          ? createElement("rect", {
              x: p.x - p.w / 2 - 4,
              y: p.y - p.h / 2 - 4,
              width: p.w + 8,
              height: p.h + 8,
              rx: p.h / 2 + 4,
              fill: "none",
              stroke: withAlpha(fg, 0.3),
              strokeDasharray: "2 2.5",
              strokeWidth: 1,
            })
          : null,
        createElement("rect", {
          x: p.x - p.w / 2,
          y: p.y - p.h / 2,
          width: p.w,
          height: p.h,
          rx: p.h / 2,
          fill: isHot ? st.fill : bg,
          stroke: isNodeHover
            ? st.colors.accent
            : isHot
              ? fg
              : withAlpha(fg, 0.22),
          strokeWidth: isHot || isNodeHover ? 1.5 : 1,
          strokeDasharray: !node.member ? "3 2" : isKilled ? "2 2" : undefined,
          style: { transition: "stroke 0.18s ease" },
        }),
        beeSrc
          ? createElement("image", {
              href: beeSrc,
              x: beeX,
              y: p.y - 9,
              width: 22,
              height: 18,
              style: {
                imageRendering: "pixelated",
                filter: isKilled ? "grayscale(1)" : undefined,
                opacity: isKilled ? 0.5 : 1,
              },
            })
          : null,
        status
          ? createElement("circle", {
              cx: dotX,
              cy: dotY,
              r: beeSrc ? 3 : 3.25,
              fill:
                status === "working"
                  ? st.colors.statusSuccess
                  : status === "waiting"
                    ? "none"
                    : st.faint,
              stroke: status === "waiting" ? st.faint : "none",
              strokeWidth: status === "waiting" ? 1.5 : 0,
            })
          : null,
        createElement(
          "text",
          {
            x: labelX,
            y: p.y + 4,
            fontSize: 12,
            fontWeight: 500,
            fill: isKilled ? muted : fg,
            textDecoration: isKilled ? "line-through" : undefined,
          },
          label,
        ),
        bcastCount > 0
          ? createElement(
              "g",
              { pointerEvents: "none" },
              createElement("rect", {
                x: p.x + p.w / 2 - bw + 6,
                y: p.y - p.h / 2 - 7,
                width: bw,
                height: 14,
                rx: 7,
                fill: bg,
                stroke: withAlpha(fg, 0.18),
                strokeWidth: 1,
              }),
              createElement(
                "text",
                {
                  x: p.x + p.w / 2 - bw / 2 + 6,
                  y: p.y - p.h / 2 + 3,
                  textAnchor: "middle",
                  fontSize: 9,
                  fontWeight: 600,
                  fill: muted,
                },
                `@all ${bcastCount}`,
              ),
            )
          : null,
      );
    });

    const svgCss = `
      @keyframes ${uid}_pulse {
        from { stroke-opacity: 0.92; }
      }
      .${uid}-pulse {
        animation: ${uid}_pulse 1.6s ease-out;
      }
      @media (prefers-reduced-motion: reduce) {
        .${uid}-pulse { animation: none !important; }
      }
    `;

    return createElement(
      "div",
      { style: { width: "100%" } },
      createElement(
        "svg",
        {
          viewBox: `0 0 ${layoutWidth} ${height}`,
          width: "100%",
          height,
          preserveAspectRatio: "xMidYMin meet",
          role: "img",
          "aria-label": "Who @mentions whom",
          style: {
            display: "block",
            width: "100%",
            height: `${height}px`,
            userSelect: "none",
          },
        },
        createElement(
          "defs",
          null,
          createElement("style", null, svgCss),
          createElement(
            "marker",
            {
              id: arrowNormalId,
              viewBox: "0 0 10 10",
              refX: 8.5,
              refY: 5,
              markerUnits: "userSpaceOnUse",
              markerWidth: 8,
              markerHeight: 8,
              orient: "auto-start-reverse",
            },
            createElement("path", {
              d: "M1,1.2 L9,5 L1,8.8 Q2.6,5 1,1.2 z",
              fill: arrowBase,
            }),
          ),
          createElement(
            "marker",
            {
              id: arrowHotId,
              viewBox: "0 0 10 10",
              refX: 8.5,
              refY: 5,
              markerUnits: "userSpaceOnUse",
              markerWidth: 8.5,
              markerHeight: 8.5,
              orient: "auto-start-reverse",
            },
            createElement("path", {
              d: "M1,1.2 L9,5 L1,8.8 Q2.6,5 1,1.2 z",
              fill: fg,
            }),
          ),
          createElement(
            "marker",
            {
              id: arrowHoverId,
              viewBox: "0 0 10 10",
              refX: 8.5,
              refY: 5,
              markerUnits: "userSpaceOnUse",
              markerWidth: 8.5,
              markerHeight: 8.5,
              orient: "auto-start-reverse",
            },
            createElement("path", {
              d: "M1,1.2 L9,5 L1,8.8 Q2.6,5 1,1.2 z",
              fill: st.colors.accent,
            }),
          ),
        ),
        ...edgeElements,
        ...nodeElements,
        ...countElements,
        ...dotElements,
      ),
      // Official Graph Legend (with live hover readout when hovering an edge)
      createElement(
        "div",
        {
          style: {
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "6px 14px",
            marginTop: "8px",
            fontSize: "11px",
            color: muted,
          },
        },
        createElement(
          "div",
          { style: { display: "flex", flexWrap: "wrap", gap: "4px 14px", alignItems: "center" } },
          createElement(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            createElement(
              "svg",
              { width: 22, height: 8, viewBox: "0 0 24 8" },
              createElement("path", { d: "M1 4h18", stroke: muted, strokeWidth: 1.5, fill: "none" }),
              createElement("path", { d: "M17 1l5 3-5 3z", fill: muted }),
            ),
            "@mention, width = count",
          ),
          createElement(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            createElement(
              "svg",
              { width: 22, height: 8, viewBox: "0 0 24 8" },
              createElement("path", {
                d: "M1 4h18",
                stroke: muted,
                strokeWidth: 1.5,
                strokeDasharray: "4 3",
                fill: "none",
              }),
              createElement("path", { d: "M17 1l5 3-5 3z", fill: muted }),
            ),
            "via @all",
          ),
          createElement(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            createElement(
              "svg",
              { width: 16, height: 10, viewBox: "0 0 16 10" },
              createElement("rect", {
                x: 1,
                y: 1,
                width: 14,
                height: 8,
                rx: 4,
                fill: "none",
                stroke: muted,
                strokeDasharray: "2 2",
              }),
            ),
            "posted with no mention",
          ),
          createElement(
            "span",
            { style: { display: "inline-flex", alignItems: "center", gap: "6px" } },
            createElement(
              "span",
              {
                style: {
                  padding: "0 5px",
                  borderRadius: "999px",
                  fontSize: "9px",
                  fontWeight: 600,
                  lineHeight: "14px",
                  color: muted,
                  background: st.fill,
                },
              },
              "@all 2",
            ),
            "@all posts, drawn by Expand @all",
          ),
        ),
        hoveredEdgeObj
          ? createElement(
              "span",
              {
                style: {
                  fontSize: "11px",
                  fontWeight: 600,
                  color: st.colors.accent,
                  fontVariantNumeric: "tabular-nums",
                },
              },
              `${hoveredEdgeObj.from} → ${hoveredEdgeObj.to}: ${hoveredEdgeObj.direct} direct${hoveredEdgeObj.viaAll > 0 ? `, ${hoveredEdgeObj.viaAll} via @all` : ""}`,
            )
          : null,
      ),
    );
  };

  // =========================================================================
  // Native RN Fallback (both Hive cells and Mentions bars, zero DOM/SVG)
  // =========================================================================

  const renderNativeHive = () => (
    <View style={styles.nativeContainer}>
      <View style={styles.nativeSection}>
        <Text style={[styles.sectionHeading, { color: st.colors.foregroundMuted }]}>
          HIVE THREADS ({hiveData.cells.length}) · {hiveData.allDone}/{hiveData.allTot} DONE
        </Text>
        <View style={styles.edgeBarList}>
          {hiveData.cells.map((cell) => {
            const pctDone =
              cell.total > 0 ? Math.min(100, Math.round((cell.done / cell.total) * 100)) : 0;
            return (
              <View
                key={cell.id}
                style={[
                  styles.edgeBarCard,
                  { backgroundColor: st.colors.surface1, borderColor: st.line },
                ]}
              >
                <View style={styles.edgeBarHeader}>
                  <Text style={[styles.edgeName, { color: st.colors.foreground }]}>
                    {cell.title}
                  </Text>
                  <Text
                    style={[
                      styles.edgeTotal,
                      { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
                    ]}
                  >
                    {cell.count ?? `${cell.done}/${cell.total}`}
                  </Text>
                </View>
                <View style={[styles.edgeTrack, { backgroundColor: st.fill }]}>
                  <View
                    style={[
                      styles.edgeFill,
                      { width: `${pctDone}%`, backgroundColor: st.colors.statusSuccess },
                    ]}
                  />
                </View>
                {cell.bees.length > 0 ? (
                  <View style={styles.nodePillWrap}>
                    {cell.bees.map((n) => {
                      const m = hiveData.memberMap.get(n);
                      const s = hiveData.states.get(n);
                      return (
                        <Pressable
                          key={n}
                          onPress={() => onSelectMember(n)}
                          style={({ pressed }) => [
                            styles.nativeNodePill,
                            {
                              backgroundColor: pressed ? st.fillHover : st.colors.surface0,
                              borderColor: st.line,
                              opacity: s?.st === "retired" ? 0.5 : 1,
                            },
                          ]}
                        >
                          {m ? <StatusDot status={m.status} theme={theme} size={7} /> : null}
                          <Text style={[styles.nativeNodeLabel, { color: st.colors.foreground }]}>
                            {n}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
              </View>
            );
          })}
        </View>
      </View>
    </View>
  );

  const renderNativeMentions = () => (
    <View style={styles.nativeContainer}>
      <View style={styles.nativeSection}>
        <Text style={[styles.sectionHeading, { color: st.colors.foregroundMuted }]}>
          PARTICIPANTS ({model.nodes.length})
        </Text>
        <View style={styles.nodePillWrap}>
          {model.nodes.map((node) => {
            const isActive = !replaying || model.activeNodes.has(node.id);
            const isHot = Boolean(
              model.current && (node.id === model.current.agent || model.curTargets.has(node.id)),
            );
            const bcastCount = expandBroadcast ? 0 : (model.broadcasts.get(node.id) ?? 0);
            const isKilled = node.member?.status === "killed";
            return (
              <Pressable
                key={node.id}
                disabled={!node.member}
                onPress={() => {
                  if (node.member) onSelectMember(node.id);
                }}
                style={({ pressed }) => [
                  styles.nativeNodePill,
                  {
                    backgroundColor: isHot
                      ? st.accentTint
                      : pressed
                        ? st.fillHover
                        : st.colors.surface1,
                    borderColor: isHot ? st.colors.accent : st.line,
                    opacity: isKilled ? 0.55 : isActive ? 1 : 0.4,
                  },
                ]}
              >
                {node.member ? <StatusDot status={node.member.status} theme={theme} size={7} /> : null}
                <Text
                  style={[
                    styles.nativeNodeLabel,
                    {
                      color: st.colors.foreground,
                      textDecorationLine: isKilled ? "line-through" : "none",
                    },
                  ]}
                  numberOfLines={1}
                >
                  {node.id}
                </Text>
                {bcastCount > 0 ? (
                  <Badge label={`@all ${bcastCount}`} theme={theme} mono />
                ) : null}
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={styles.nativeSection}>
        <Text style={[styles.sectionHeading, { color: st.colors.foregroundMuted }]}>
          DIRECTED MENTIONS ({model.edges.length})
        </Text>
        {model.edges.length === 0 ? (
          <Text style={[styles.emptyHint, { color: st.colors.foregroundMuted }]}>
            {replaying && upto === 0
              ? "Step forward or press Play to watch interactions unfold."
              : "No directed @mentions yet."}
          </Text>
        ) : (
          <View style={styles.edgeBarList}>
            {model.edges.map((edge) => {
              const cur = isCurrentEdge(edge.from, edge.to);
              const pulsing = cur || (!replaying && livePulsingEdges.has(edge.key));
              const widthPct = Math.max(8, Math.round((edge.total / model.maxEdge) * 100));
              return (
                <View
                  key={edge.key}
                  style={[
                    styles.edgeBarCard,
                    {
                      backgroundColor: pulsing ? st.accentTint : st.colors.surface1,
                      borderColor: pulsing ? st.accentBorder : st.line,
                    },
                  ]}
                >
                  <View style={styles.edgeBarHeader}>
                    <View style={styles.edgeEndpoints}>
                      <Pressable onPress={() => onSelectMember(edge.from)}>
                        <Text style={[styles.edgeName, { color: st.colors.foreground }]}>
                          {edge.from}
                        </Text>
                      </Pressable>
                      <Icon name="ArrowRight" size={12} color={st.colors.foregroundMuted} />
                      <Pressable onPress={() => onSelectMember(edge.to)}>
                        <Text style={[styles.edgeName, { color: st.colors.foreground }]}>
                          {edge.to}
                        </Text>
                      </Pressable>
                    </View>
                    <View style={styles.edgeCounts}>
                      {edge.viaAll > 0 ? (
                        <Badge label={`${edge.viaAll} @all`} theme={theme} tone="neutral" mono />
                      ) : null}
                      <Text
                        style={[
                          styles.edgeTotal,
                          {
                            color: pulsing ? st.colors.accent : st.colors.foreground,
                            fontFamily: st.monoFont,
                          },
                        ]}
                      >
                        {edge.total}
                      </Text>
                    </View>
                  </View>
                  <View style={[styles.edgeTrack, { backgroundColor: st.fill }]}>
                    <View
                      style={[
                        styles.edgeFill,
                        {
                          width: `${widthPct}%`,
                          backgroundColor: pulsing
                            ? st.colors.accent
                            : withAlpha(st.colors.foregroundMuted, 0.5),
                        },
                      ]}
                    />
                  </View>
                </View>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );

  // =========================================================================
  // Progress Label
  // =========================================================================

  const progressBold = !replaying
    ? `${total} ${total === 1 ? "post" : "posts"}`
    : `${upto}`;
  const progressRest = (() => {
    if (!replaying) {
      return firstMs !== null && lastMs !== null && lastMs > firstMs
        ? ` over ${formatDuration(lastMs - firstMs)}`
        : "";
    }
    const base = ` of ${total}`;
    if (!model.current) return base;
    const clock = curMs !== null ? formatClockTime(curMs) : "";
    const elapsed =
      firstMs !== null && curMs !== null && curMs >= firstMs
        ? ` (+${formatDuration(curMs - firstMs)})`
        : "";
    return `${base} · #${model.current.seq}${clock ? ` at ${clock}` : ""}${elapsed}`;
  })();

  const cycleSpeed = () => {
    const idx = REPLAY_SPEEDS.indexOf(speed);
    setSpeed(REPLAY_SPEEDS[(idx + 1) % REPLAY_SPEEDS.length]);
  };

  const innerContent = (
    <>
      {/* Official 2-Row Player Bar (steps both Hive & Mentions) */}
      <View style={styles.player}>
        {/* Row 1: Transport + Full-width Scrubber + Live Pill */}
        <View style={styles.playerRow}>
          <View style={[styles.btnGroup, { borderColor: st.line, backgroundColor: st.fill }]}>
            <Pressable
              onPress={handleStart}
              disabled={total === 0 || replayIdx === 0}
              accessibilityLabel="Jump to start"
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  backgroundColor: pressed ? st.fillHover : "transparent",
                  opacity: total === 0 || replayIdx === 0 ? 0.35 : 1,
                },
              ]}
            >
              <Icon name="SkipBack" size={14} color={st.colors.foreground} />
            </Pressable>
            <Pressable
              onPress={handleStepBack}
              disabled={total === 0 || shownUpto <= 0}
              accessibilityLabel="Previous post"
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  backgroundColor: pressed ? st.fillHover : "transparent",
                  opacity: total === 0 || shownUpto <= 0 ? 0.35 : 1,
                },
              ]}
            >
              <Icon name="ChevronLeft" size={15} color={st.colors.foreground} />
            </Pressable>
            <Pressable
              onPress={handleTogglePlay}
              disabled={total === 0}
              accessibilityLabel={playing ? "Pause replay" : "Play replay"}
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  backgroundColor: playing
                    ? st.colors.foreground
                    : pressed
                      ? st.fillHover
                      : "transparent",
                  opacity: total === 0 ? 0.35 : 1,
                },
              ]}
            >
              <Icon
                name={playing ? "Pause" : "Play"}
                size={13}
                color={playing ? st.colors.surface0 : st.colors.foreground}
              />
            </Pressable>
            <Pressable
              onPress={handleStepForward}
              disabled={!replaying || shownUpto >= total}
              accessibilityLabel="Next post"
              style={({ pressed }) => [
                styles.iconBtn,
                {
                  backgroundColor: pressed ? st.fillHover : "transparent",
                  opacity: !replaying || shownUpto >= total ? 0.35 : 1,
                },
              ]}
            >
              <Icon name="ChevronRight" size={15} color={st.colors.foreground} />
            </Pressable>
          </View>

          <View style={styles.sliderWrap}>
            {Platform.OS === "web" ? (
              createElement("input", {
                type: "range",
                min: 0,
                max: Math.max(total, 1),
                value: total === 0 ? 0 : shownUpto,
                disabled: total === 0,
                "aria-label": "Replay position",
                title: "Scrub through board posts",
                onChange: (ev: { target: { value: string } }) => {
                  const v = Number(ev.target.value);
                  if (Number.isFinite(v)) handleSeek(v);
                },
                style: {
                  width: "100%",
                  accentColor: st.colors.foreground,
                  cursor: total > 0 ? "pointer" : "default",
                  margin: 0,
                  height: "18px",
                },
              })
            ) : (
              <Pressable
                onPress={handleNativeTrackPress}
                onLayout={(e) => {
                  const w = e.nativeEvent.layout.width;
                  if (w > 0) setScrubberWidth(w);
                }}
                style={styles.nativeScrubberHit}
              >
                <View style={[styles.nativeScrubberTrack, { backgroundColor: st.fillStrong }]}>
                  <View
                    style={[
                      styles.nativeScrubberFill,
                      { width: `${pct}%`, backgroundColor: st.colors.foreground },
                    ]}
                  />
                </View>
              </Pressable>
            )}
          </View>

          <Pressable
            onPress={handleLive}
            accessibilityRole="button"
            accessibilityState={{ selected: !replaying }}
            style={({ pressed }) => [
              styles.liveBtn,
              {
                backgroundColor: !replaying
                  ? st.fillStrong
                  : pressed
                    ? st.fillHover
                    : st.fill,
                borderColor: !replaying ? withAlpha(st.colors.foreground, 0.22) : st.line,
              },
            ]}
          >
            <View
              style={[
                styles.liveDot,
                {
                  backgroundColor: !replaying
                    ? st.colors.statusSuccess
                    : st.colors.foregroundMuted,
                },
              ]}
            />
            <Text
              style={[
                styles.liveLabel,
                { color: !replaying ? st.colors.foreground : st.colors.foregroundMuted },
              ]}
            >
              Live
            </Text>
          </Pressable>
        </View>

        {/* Row 2: Replay Counter + Hive/Mentions Segmented + Toggles + Pacing + Speed + Export GIF */}
        <View style={styles.playerSubRow}>
          <Text
            style={[
              styles.replayLabel,
              { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
            ]}
            numberOfLines={1}
          >
            <Text style={{ color: st.colors.foreground, fontWeight: "600" }}>{progressBold}</Text>
            {progressRest}
          </Text>

          <View style={styles.subControlsRight}>
            {/* Hive | Mentions segmented view switch */}
            <View style={[styles.segmented, { backgroundColor: st.fill, borderColor: st.line }]}>
              <Pressable
                onPress={() => setViewMode("hive")}
                accessibilityRole="button"
                accessibilityState={{ selected: viewMode === "hive" }}
                style={[
                  styles.segBtn,
                  viewMode === "hive" ? { backgroundColor: st.colors.surface0 } : null,
                ]}
              >
                <Text
                  style={[
                    styles.segLabel,
                    {
                      color:
                        viewMode === "hive" ? st.colors.foreground : st.colors.foregroundMuted,
                      fontWeight: viewMode === "hive" ? "600" : "500",
                    },
                  ]}
                >
                  Hive
                </Text>
              </Pressable>
              <Pressable
                onPress={() => setViewMode("mentions")}
                accessibilityRole="button"
                accessibilityState={{ selected: viewMode === "mentions" }}
                style={[
                  styles.segBtn,
                  viewMode === "mentions" ? { backgroundColor: st.colors.surface0 } : null,
                ]}
              >
                <Text
                  style={[
                    styles.segLabel,
                    {
                      color:
                        viewMode === "mentions"
                          ? st.colors.foreground
                          : st.colors.foregroundMuted,
                      fontWeight: viewMode === "mentions" ? "600" : "500",
                    },
                  ]}
                >
                  Mentions
                </Text>
              </Pressable>
            </View>

            {/* Mentions-specific switches */}
            {viewMode === "mentions" ? (
              <View style={styles.switchGroup}>
                <CompactSwitch
                  value={hideInactive}
                  onValueChange={setHideInactive}
                  label="Hide inactive"
                  theme={theme}
                />
                <CompactSwitch
                  value={expandBroadcast}
                  onValueChange={setExpandBroadcast}
                  label="Expand @all"
                  theme={theme}
                />
              </View>
            ) : null}

            {/* Pacing toggle: Even vs Real-time */}
            <Pressable
              onPress={() => setPacing((p) => (p === "even" ? "real" : "even"))}
              accessibilityLabel="Toggle replay pacing"
              style={({ pressed }) => [
                styles.compactChip,
                {
                  backgroundColor: pressed ? st.fillHover : st.fill,
                  borderColor: st.line,
                },
              ]}
            >
              <Text style={[styles.compactChipText, { color: st.colors.foreground }]}>
                {pacing === "even" ? "Even pacing" : "Real-time gaps"}
              </Text>
            </Pressable>

            {/* Speed selector (0.5x / 1x / 2x / 4x / 8x) */}
            {Platform.OS === "web" ? (
              createElement(
                "select",
                {
                  value: String(speed),
                  "aria-label": "Replay speed",
                  title: "Replay speed",
                  onChange: (ev: { target: { value: string } }) => {
                    const parsed = Number(ev.target.value) as ReplaySpeed;
                    if (REPLAY_SPEEDS.includes(parsed)) setSpeed(parsed);
                  },
                  style: {
                    height: "24px",
                    padding: "0 6px",
                    borderRadius: "6px",
                    border: `1px solid ${st.line}`,
                    background: st.fill,
                    color: st.colors.foreground,
                    fontSize: "11px",
                    fontWeight: 500,
                    cursor: "pointer",
                  },
                },
                ...REPLAY_SPEEDS.map((opt) =>
                  createElement("option", { key: opt, value: String(opt) }, `${opt}×`),
                ),
              )
            ) : (
              <Pressable
                onPress={cycleSpeed}
                style={({ pressed }) => [
                  styles.compactChip,
                  { backgroundColor: pressed ? st.fillHover : st.fill, borderColor: st.line },
                ]}
              >
                <Text
                  style={[
                    styles.compactChipText,
                    { color: st.colors.foreground, fontFamily: st.monoFont },
                  ]}
                >
                  {speed}×
                </Text>
              </Pressable>
            )}

            {/* Export GIF (Web only, matches active Hive or Mentions view) */}
            {Platform.OS === "web" ? (
              <Pressable
                onPress={() => {
                  void handleExportGif();
                }}
                disabled={exportingGif}
                accessibilityLabel={`Export ${viewMode === "hive" ? "Hive" : "Mentions"} replay as animated GIF`}
                style={({ pressed }) => [
                  styles.compactChip,
                  {
                    backgroundColor: pressed ? st.fillHover : st.fill,
                    borderColor: st.line,
                    opacity: exportingGif ? 0.55 : 1,
                  },
                ]}
              >
                <Icon name="Download" size={12} color={st.colors.foregroundMuted} />
                <Text style={[styles.compactChipText, { color: st.colors.foreground }]}>
                  {exportingGif ? "Exporting…" : "Export GIF"}
                </Text>
              </Pressable>
            ) : null}

            {/* Load full history chip if truncated */}
            {snapshot.messagesOffset > 0 && onLoadAllHistory ? (
              <Pressable
                disabled={loadingHistory}
                onPress={() => {
                  void onLoadAllHistory();
                }}
                style={({ pressed }) => [
                  styles.compactChip,
                  {
                    backgroundColor: pressed ? st.fillHover : st.fill,
                    borderColor: st.line,
                    opacity: loadingHistory ? 0.55 : 1,
                  },
                ]}
              >
                <Icon name="History" size={12} color={st.colors.foregroundMuted} />
                <Text style={[styles.compactChipText, { color: st.colors.foreground }]}>
                  {loadingHistory ? "Loading…" : `+${snapshot.messagesOffset} earlier`}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      </View>

      {/* Main Graph Stage (Hive or Mentions) */}
      <View onLayout={handleCanvasLayout} style={styles.stageWrap}>
        {Platform.OS === "web" ? (
          createElement(
            "div",
            {
              ref: webCanvasHostRef,
              style: { width: "100%" },
            },
            viewMode === "hive"
              ? hiveData.memberMap.size === 0
                ? createElement(EmptyBox, {
                    icon: "Network",
                    title: "No members yet",
                    body: "Members will appear here as soon as the swarm spawns workers.",
                    theme,
                  })
                : renderWebHive()
              : model.nodes.length === 0
                ? createElement(EmptyBox, {
                    icon: "Network",
                    title: "No visible members",
                    body: hideInactive
                      ? "All members are inactive or killed. Turn off 'Hide inactive' to see the roster."
                      : "Members will appear here as soon as the swarm spawns workers.",
                    theme,
                  })
                : renderWebMentionsSvg(),
          )
        ) : viewMode === "hive" ? (
          hiveData.memberMap.size === 0 ? (
            <EmptyBox
              icon="Network"
              title="No members yet"
              body="Members will appear here as soon as the swarm spawns workers."
              theme={theme}
            />
          ) : (
            renderNativeHive()
          )
        ) : model.nodes.length === 0 ? (
          <EmptyBox
            icon="Network"
            title="No visible members"
            body={
              hideInactive
                ? "All members are inactive or killed. Turn off 'Hide inactive' to view the full roster."
                : "Members will appear here as soon as the swarm spawns workers."
            }
            theme={theme}
          />
        ) : (
          renderNativeMentions()
        )}
      </View>

      {/* Stabilized Replay Post Caption Card (bounded scroll so layout never jumps) */}
      {model.current ? (
        <View
          style={[
            styles.captionCard,
            {
              backgroundColor: st.fill,
              borderColor: st.line,
            },
          ]}
        >
          <View style={styles.captionHeader}>
            <View style={styles.captionWho}>
              <Pressable onPress={() => onSelectMember(model.current!.agent)}>
                <Text style={[styles.captionSender, { color: st.colors.foreground }]}>
                  {model.current.agent}
                </Text>
              </Pressable>
              {model.current.all || model.current.mentions.length > 0 ? (
                <>
                  <Icon name="ArrowRight" size={12} color={st.colors.foregroundMuted} />
                  <Text
                    style={[styles.captionRecipients, { color: st.colors.foregroundMuted }]}
                    numberOfLines={1}
                  >
                    {[
                      ...(model.current.all ? ["@all"] : []),
                      ...model.current.mentions
                        .filter((m) => m !== model.current!.agent)
                        .map((m) => `@${m}`),
                    ].join(" ")}
                  </Text>
                </>
              ) : null}
            </View>

            <View style={styles.captionRight}>
              {onJumpToSeq ? (
                <Pressable onPress={() => onJumpToSeq(model.current!.seq)}>
                  <Badge label={`#${model.current.seq}`} theme={theme} tone="accent" mono />
                </Pressable>
              ) : (
                <Badge label={`#${model.current.seq}`} theme={theme} tone="accent" mono />
              )}
              {curMs !== null ? (
                <Text
                  style={[
                    styles.captionTime,
                    { color: st.colors.foregroundMuted, fontFamily: st.monoFont },
                  ]}
                >
                  {formatClockTime(curMs)}
                </Text>
              ) : null}
            </View>
          </View>

          <ScrollView
            style={styles.captionBodyScroll}
            nestedScrollEnabled
            showsVerticalScrollIndicator
          >
            <Text style={[styles.captionBody, { color: st.colors.foreground }]} selectable>
              {model.current.text.trim()}
            </Text>
          </ScrollView>
        </View>
      ) : null}

      {/* GIF Export Preview Modal (Web only) */}
      {Platform.OS === "web" && gifPreview ? (
        <Modal
          title={gifPreview.filename}
          open={Boolean(gifPreview)}
          onOpenChange={(open) => {
            if (!open) closeGifPreview();
          }}
        >
          <Modal.Content>
            {createElement(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: "12px" } },
              createElement(
                "div",
                { style: { fontSize: "12px", color: st.colors.foregroundMuted } },
                gifPreview.meta,
              ),
              createElement("img", {
                src: gifPreview.url,
                alt: "Exported swarm graph replay",
                style: {
                  width: "100%",
                  maxHeight: "60vh",
                  objectFit: "contain",
                  borderRadius: "8px",
                  border: `1px solid ${st.line}`,
                  display: "block",
                },
              }),
              createElement(
                "div",
                {
                  style: {
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                  },
                },
                createElement(
                  "span",
                  { style: { fontSize: "12px", color: st.colors.foregroundMuted } },
                  "Right-click image to save, or click Download.",
                ),
                createElement(
                  "a",
                  {
                    href: gifPreview.url,
                    download: gifPreview.filename,
                    style: {
                      padding: "6px 12px",
                      borderRadius: "6px",
                      background: st.colors.accent,
                      color: st.colors.accentForeground,
                      fontSize: "12px",
                      fontWeight: 600,
                      textDecoration: "none",
                    },
                  },
                  "Download GIF",
                ),
              ),
            )}
          </Modal.Content>
        </Modal>
      ) : null}
    </>
  );

  return (
    <ScrollView
      style={[styles.root, { backgroundColor: st.colors.surface0 }]}
      contentContainerStyle={[styles.content, { padding: compact ? 10 : 14 }]}
    >
      {Platform.OS === "web"
        ? createElement(
            "div",
            {
              tabIndex: -1,
              onKeyDown: handleWebKeyDown,
              style: {
                width: "100%",
                outline: "none",
                display: "flex",
                flexDirection: "column",
                gap: "10px",
              },
            },
            innerContent,
          )
        : innerContent}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    width: "100%",
  },
  content: {
    width: "100%",
    gap: 10,
  },
  player: {
    width: "100%",
    gap: 6,
  },
  playerRow: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  btnGroup: {
    flexDirection: "row",
    alignItems: "center",
    borderRadius: 6,
    borderWidth: 1,
    overflow: "hidden",
    flexShrink: 0,
  },
  iconBtn: {
    width: 28,
    height: 26,
    alignItems: "center",
    justifyContent: "center",
  },
  sliderWrap: {
    flex: 1,
    minWidth: 60,
    justifyContent: "center",
  },
  nativeScrubberHit: {
    width: "100%",
    paddingVertical: 8,
  },
  nativeScrubberTrack: {
    width: "100%",
    height: 5,
    borderRadius: 3,
    overflow: "hidden",
  },
  nativeScrubberFill: {
    height: "100%",
    borderRadius: 3,
  },
  liveBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 26,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: 1,
    flexShrink: 0,
  },
  liveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  liveLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  playerSubRow: {
    width: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  replayLabel: {
    fontSize: 11,
    flexShrink: 1,
  },
  subControlsRight: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 8,
  },
  segmented: {
    flexDirection: "row",
    alignItems: "center",
    padding: 2,
    borderRadius: 7,
    borderWidth: 1,
    gap: 2,
  },
  segBtn: {
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 5,
  },
  segLabel: {
    fontSize: 11,
  },
  switchGroup: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  compactChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: 1,
  },
  compactChipText: {
    fontSize: 11,
    fontWeight: "500",
  },
  stageWrap: {
    width: "100%",
    minHeight: 160,
  },
  nativeContainer: {
    width: "100%",
    gap: 14,
  },
  nativeSection: {
    width: "100%",
    gap: 8,
  },
  sectionHeading: {
    fontSize: 10,
    fontWeight: "700",
    letterSpacing: 0.6,
  },
  nodePillWrap: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  nativeNodePill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
  },
  nativeNodeLabel: {
    fontSize: 12,
    fontWeight: "600",
    maxWidth: 150,
  },
  emptyHint: {
    fontSize: 12,
    lineHeight: 17,
  },
  edgeBarList: {
    width: "100%",
    gap: 8,
  },
  edgeBarCard: {
    width: "100%",
    borderRadius: 8,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  edgeBarHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  edgeEndpoints: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 1,
  },
  edgeName: {
    fontSize: 12,
    fontWeight: "600",
  },
  edgeCounts: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
  },
  edgeTotal: {
    fontSize: 12,
    fontWeight: "700",
  },
  edgeTrack: {
    width: "100%",
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
  },
  edgeFill: {
    height: "100%",
    borderRadius: 3,
  },
  captionCard: {
    width: "100%",
    borderRadius: 10,
    borderWidth: 1,
    padding: 10,
    gap: 6,
  },
  captionHeader: {
    width: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  captionWho: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flex: 1,
    minWidth: 0,
  },
  captionSender: {
    fontSize: 13,
    fontWeight: "700",
  },
  captionRecipients: {
    fontSize: 12,
    flexShrink: 1,
  },
  captionRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexShrink: 0,
  },
  captionTime: {
    fontSize: 11,
  },
  captionBodyScroll: {
    maxHeight: 156,
    minHeight: 44,
    width: "100%",
  },
  captionBody: {
    fontSize: 13,
    lineHeight: 19,
  },
});
