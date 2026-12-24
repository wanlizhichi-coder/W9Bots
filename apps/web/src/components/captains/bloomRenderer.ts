/**
 * Browser-side procedural Bloom Avatar renderer ported 1:1 from Kanchuang MiniProgram's
 * `apps/api/src/modules/auth/bloom-avatar.ts` (8 shapes × 12 faces × 12 watercolor palettes).
 * Zero external dependencies; renders to an offscreen <canvas> with true LRU caching.
 */

export type BloomShapeId =
  | "circle"
  | "pill-h"
  | "pill-v"
  | "squircle"
  | "pebble"
  | "cloud"
  | "egg"
  | "bean";

export type BloomFaceId =
  | "giddy"
  | "chuckle"
  | "wink"
  | "smirk"
  | "drowsy"
  | "oops"
  | "pout"
  | "peeking"
  | "starry"
  | "cheeky"
  | "blush"
  | "cool";

export type BloomColorId =
  | "peach"
  | "coral"
  | "sky"
  | "matcha"
  | "lavender"
  | "mango"
  | "berry"
  | "mint"
  | "aurora"
  | "sakura"
  | "ocean"
  | "citrus";

type RGB = readonly [number, number, number];
interface Wash {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly rgb: RGB;
}
interface PaletteDef {
  readonly id: BloomColorId;
  readonly bg: RGB;
  readonly washes: readonly Wash[];
  readonly swatch: string;
  readonly accentHex: string;
  readonly ink?: RGB;
}

function hex(h: string): RGB {
  const n = Number.parseInt(h.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255] as const;
}

export const BLOOM_PALETTES: Readonly<Record<BloomColorId, PaletteDef>> = {
  peach: {
    id: "peach",
    bg: hex("#F5DBD7"),
    accentHex: "#F16A9C",
    swatch: "radial-gradient(circle at 30% 30%, #E5B7EC, #F16A9C 55%, #FC9A67)",
    washes: [
      { cx: 29, cy: 35, r: 64, rgb: hex("#E5B7EC") },
      { cx: 72, cy: 54, r: 66, rgb: hex("#F16A9C") },
      { cx: 92, cy: 92, r: 62, rgb: hex("#FC9A67") },
      { cx: 56, cy: 110, r: 60, rgb: hex("#F9C896") },
    ],
  },
  coral: {
    id: "coral",
    bg: hex("#FADBD6"),
    accentHex: "#F35579",
    swatch: "radial-gradient(circle at 75% 28%, #FFB77C, #F35579 58%, #8D90E8)",
    washes: [
      { cx: 82, cy: 30, r: 64, rgb: hex("#FFB77C") },
      { cx: 30, cy: 90, r: 64, rgb: hex("#8D90E8") },
      { cx: 78, cy: 82, r: 58, rgb: hex("#F35579") },
      { cx: 36, cy: 32, r: 54, rgb: hex("#FAD3C6") },
    ],
  },
  sky: {
    id: "sky",
    bg: hex("#D3ECF3"),
    accentHex: "#4F8FF7",
    swatch: "radial-gradient(circle at 70% 30%, #73D0F5, #4F8FF7 60%, #E7F3C8)",
    washes: [
      { cx: 30, cy: 82, r: 64, rgb: hex("#E7F3C8") },
      { cx: 88, cy: 94, r: 68, rgb: hex("#4F8FF7") },
      { cx: 78, cy: 36, r: 62, rgb: hex("#73D0F5") },
      { cx: 36, cy: 34, r: 56, rgb: hex("#B7E8EA") },
    ],
  },
  matcha: {
    id: "matcha",
    bg: hex("#E3EDC9"),
    accentHex: "#46B497",
    swatch: "radial-gradient(circle at 75% 28%, #DAF078, #8AD7A8 55%, #46B497)",
    washes: [
      { cx: 90, cy: 30, r: 62, rgb: hex("#DAF078") },
      { cx: 32, cy: 86, r: 68, rgb: hex("#46B497") },
      { cx: 86, cy: 94, r: 60, rgb: hex("#8AD7A8") },
      { cx: 34, cy: 30, r: 56, rgb: hex("#EFE3A8") },
    ],
  },
  lavender: {
    id: "lavender",
    bg: hex("#E2E3F2"),
    accentHex: "#9C72F2",
    swatch: "radial-gradient(circle at 75% 75%, #9C72F2, #B7B6F5 52%, #82C7D6)",
    washes: [
      { cx: 86, cy: 92, r: 68, rgb: hex("#9C72F2") },
      { cx: 30, cy: 80, r: 62, rgb: hex("#82C7D6") },
      { cx: 80, cy: 30, r: 60, rgb: hex("#BCE0B9") },
      { cx: 34, cy: 32, r: 58, rgb: hex("#B7B6F5") },
    ],
  },
  mango: {
    id: "mango",
    bg: hex("#F8E4C2"),
    accentHex: "#F5B841",
    swatch: "radial-gradient(circle at 30% 30%, #F7936B, #FAD24D 58%, #97D8BC)",
    washes: [
      { cx: 28, cy: 34, r: 64, rgb: hex("#F7936B") },
      { cx: 92, cy: 62, r: 68, rgb: hex("#FAD24D") },
      { cx: 30, cy: 96, r: 64, rgb: hex("#97D8BC") },
      { cx: 80, cy: 108, r: 58, rgb: hex("#FFE494") },
    ],
  },
  berry: {
    id: "berry",
    bg: hex("#F3D9E8"),
    accentHex: "#9668EE",
    swatch: "radial-gradient(circle at 35% 35%, #F9A8C6, #F5B8E4 48%, #9668EE)",
    washes: [
      { cx: 34, cy: 48, r: 64, rgb: hex("#F9A8C6") },
      { cx: 90, cy: 92, r: 68, rgb: hex("#9668EE") },
      { cx: 86, cy: 34, r: 58, rgb: hex("#F5B8E4") },
      { cx: 30, cy: 98, r: 58, rgb: hex("#F4CDD8") },
    ],
  },
  mint: {
    id: "mint",
    bg: hex("#D5EEE5"),
    accentHex: "#56CBB9",
    swatch: "radial-gradient(circle at 30% 70%, #56CBB9, #94DCEF 55%, #7B9BF2)",
    washes: [
      { cx: 88, cy: 52, r: 64, rgb: hex("#7B9BF2") },
      { cx: 32, cy: 86, r: 68, rgb: hex("#56CBB9") },
      { cx: 32, cy: 28, r: 58, rgb: hex("#C9ECAD") },
      { cx: 90, cy: 102, r: 56, rgb: hex("#94DCEF") },
    ],
  },
  aurora: {
    id: "aurora",
    bg: hex("#DCEAF7"),
    accentHex: "#C77CF2",
    swatch: "radial-gradient(circle at 25% 30%, #6AE2DB, #C77CF2 55%, #FF8AB8)",
    washes: [
      { cx: 28, cy: 36, r: 66, rgb: hex("#6AE2DB") },
      { cx: 92, cy: 42, r: 64, rgb: hex("#C77CF2") },
      { cx: 76, cy: 100, r: 64, rgb: hex("#FF8AB8") },
      { cx: 32, cy: 96, r: 58, rgb: hex("#95E8C8") },
    ],
  },
  sakura: {
    id: "sakura",
    bg: hex("#FCE8EE"),
    accentHex: "#FF9BB8",
    swatch: "radial-gradient(circle at 30% 30%, #FF9BB8, #D8B3F5 55%, #FFC994)",
    washes: [
      { cx: 34, cy: 36, r: 64, rgb: hex("#FF9BB8") },
      { cx: 92, cy: 40, r: 62, rgb: hex("#D8B3F5") },
      { cx: 84, cy: 98, r: 64, rgb: hex("#FFC994") },
      { cx: 34, cy: 96, r: 58, rgb: hex("#FFDCE6") },
    ],
  },
  ocean: {
    id: "ocean",
    bg: hex("#D4E5F7"),
    accentHex: "#5374EB",
    swatch: "radial-gradient(circle at 28% 30%, #58CED8, #5374EB 62%, #A89CF5)",
    washes: [
      { cx: 28, cy: 34, r: 64, rgb: hex("#58CED8") },
      { cx: 90, cy: 86, r: 70, rgb: hex("#5374EB") },
      { cx: 88, cy: 28, r: 58, rgb: hex("#A89CF5") },
      { cx: 34, cy: 96, r: 60, rgb: hex("#87DBF0") },
    ],
  },
  citrus: {
    id: "citrus",
    bg: hex("#FDE7D4"),
    accentHex: "#FF7868",
    swatch: "radial-gradient(circle at 28% 30%, #FF7868, #FFBF52 60%, #FFA1B9)",
    washes: [
      { cx: 30, cy: 34, r: 66, rgb: hex("#FF7868") },
      { cx: 92, cy: 86, r: 68, rgb: hex("#FFBF52") },
      { cx: 86, cy: 32, r: 60, rgb: hex("#FFA1B9") },
      { cx: 34, cy: 98, r: 58, rgb: hex("#FFE09E") },
    ],
  },
};

function sdCircle(px: number, py: number, cx: number, cy: number, r: number): number {
  return Math.hypot(px - cx, py - cy) - r;
}

function sdRoundBox(
  px: number,
  py: number,
  cx: number,
  cy: number,
  bx: number,
  by: number,
  r: number,
): number {
  const qx = Math.abs(px - cx) - (bx - r);
  const qy = Math.abs(py - cy) - (by - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdEllipse(
  px: number,
  py: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
): number {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const len = Math.hypot(dx, dy);
  if (len === 0) return -Math.min(rx, ry);
  const k1 = Math.hypot(dx / rx, dy / ry);
  return ((len - 1) * len) / k1;
}

function sdSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdPolyline(
  px: number,
  py: number,
  pts: readonly (readonly [number, number])[],
): number {
  let d = 1e9;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const seg = sdSegment(px, py, pts[i]![0], pts[i]![1], pts[i + 1]![0], pts[i + 1]![1]);
    if (seg < d) d = seg;
  }
  return d;
}

function sampleQuad(
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  steps = 12,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    out.push([
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}

function sampleCubic(
  p0: readonly [number, number],
  p1: readonly [number, number],
  p2: readonly [number, number],
  p3: readonly [number, number],
  steps = 16,
): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const mt = 1 - t;
    const mt2 = mt * mt;
    const t2 = t * t;
    out.push([
      mt2 * mt * p0[0] + 3 * mt2 * t * p1[0] + 3 * mt * t2 * p2[0] + t2 * t * p3[0],
      mt2 * mt * p0[1] + 3 * mt2 * t * p1[1] + 3 * mt * t2 * p2[1] + t2 * t * p3[1],
    ]);
  }
  return out;
}

function sdStar4(px: number, py: number, cx: number, cy: number, r: number): number {
  const dx = Math.abs(px - cx);
  const dy = Math.abs(py - cy);
  const p = 0.62;
  const val = Math.pow(dx / r, p) + Math.pow(dy / r, p);
  return (Math.pow(val, 1 / p) - 1) * r * 0.58;
}

function sdShape(shape: BloomShapeId, x: number, y: number): number {
  switch (shape) {
    case "circle":
      return sdCircle(x, y, 64, 64, 54);
    case "pill-h":
      return sdRoundBox(x, y, 64, 64, 56, 42, 34);
    case "pill-v":
      return sdRoundBox(x, y, 64, 64, 42, 55, 32);
    case "squircle": {
      const dx = Math.abs(x - 64) / 53;
      const dy = Math.abs(y - 64) / 53;
      const n = 3.6;
      const g = Math.pow(Math.pow(dx, n) + Math.pow(dy, n), 1 / n);
      return (g - 1) * 53 * 0.85;
    }
    case "pebble": {
      const dx = x - 64;
      const dy = y - 66;
      const ang = Math.atan2(dy, dx);
      const r =
        51 +
        4.8 * Math.cos(ang - 0.55) +
        3.2 * Math.cos(2 * ang + 0.9) -
        2.2 * Math.sin(3 * ang - 0.4);
      return Math.hypot(dx, dy) - r;
    }
    case "cloud": {
      const dx = x - 64;
      const dy = y - 64;
      const ang = Math.atan2(dy, dx);
      const r = 50.5 + 4.8 * Math.cos(6 * ang);
      return (Math.hypot(dx, dy) - r) * 0.85;
    }
    case "egg": {
      const dy = (y - 65) / 55;
      const widthScale = 49 * (1 + 0.13 * dy);
      const dx = (x - 64) / widthScale;
      const len = Math.hypot(dx, dy);
      return (len - 1) * 50;
    }
    case "bean": {
      const c = Math.cos(-0.16);
      const s = Math.sin(-0.16);
      const rx = (x - 64) * c - (y - 64) * s + 64;
      const ry = (x - 64) * s + (y - 64) * c + 64;
      return sdRoundBox(rx, ry, 64, 64, 54, 45, 38);
    }
  }
}

interface FaceDraw {
  readonly hairMaxY: number;
  readonly hairSdf: (x: number, y: number) => number;
  readonly faceSdf: (x: number, y: number) => number;
  readonly accent?: (x: number, y: number) => { sdf: number; rgb: RGB; alpha: number } | null;
}

function buildFace(face: BloomFaceId, shape: BloomShapeId): FaceDraw {
  const topY = shape === "pill-h" ? 23 : shape === "bean" ? 20 : shape === "pebble" ? 14 : 11;
  const faceY = shape === "pill-h" ? 2 : shape === "egg" ? 3 : 0;
  const hairMaxY = topY + 22;

  const hairWave = sampleCubic(
    [34, topY - 4],
    [48, topY + 11],
    [63, topY + 13],
    [74, topY + 5],
    14,
  ).concat(sampleQuad([74, topY + 5], [82, topY], [89, topY + 4], 8));
  const hairArc = sampleQuad([34, topY - 2], [54, topY + 13], [70, topY - 1], 12);
  const hairDouble = sampleQuad([43, topY - 3], [52, topY + 10], [60, topY + 1], 8).concat(
    sampleQuad([60, topY + 1], [68, topY + 10], [77, topY - 3], 8),
  );
  const hairLoop = sampleQuad([50, topY - 4], [64, topY + 17], [78, topY - 4], 12);
  const hairRight = sampleQuad([55, topY - 4], [64, topY + 9], [72, topY + 1], 8).concat(
    sampleQuad([72, topY + 1], [80, topY + 9], [87, topY + 1], 8),
  );
  const hairFlick = sampleQuad([46, topY + 10], [58, topY + 7], [65, topY - 4], 10);
  const hairCurl = sampleCubic(
    [64, topY - 4],
    [60, topY + 12],
    [75, topY + 14],
    [75, topY - 2],
    14,
  );
  const hairTwinL = sampleQuad([48, topY - 3], [55, topY + 11], [62, topY + 1], 8);
  const hairTwinR = sampleQuad([62, topY + 1], [72, topY + 10], [80, topY - 2], 8);

  const eyeArchL = sampleQuad([48, 59 + faceY], [53, 52.5 + faceY], [58, 59 + faceY], 8);
  const eyeArchR = sampleQuad([70, 59 + faceY], [75, 52.5 + faceY], [80, 59 + faceY], 8);
  const drowsyL = sampleQuad([46, 61 + faceY], [53, 66.5 + faceY], [59, 61 + faceY], 8);
  const drowsyR = sampleQuad([69, 61 + faceY], [75, 66.5 + faceY], [82, 61 + faceY], 8);
  const winkR = sampleQuad([69, 61.5 + faceY], [75, 57 + faceY], [80, 61.5 + faceY], 8);
  const smileSoft = sampleQuad([56.5, 70 + faceY], [64, 77 + faceY], [72.5, 69 + faceY], 10);
  const smirkMouth = sampleQuad([54.5, 71 + faceY], [64, 79 + faceY], [71.5, 69 + faceY], 10);
  const poutMouth = sampleQuad([56, 75 + faceY], [64, 68.5 + faceY], [72, 74 + faceY], 10);
  const catMouthL = sampleQuad([54, 71.5 + faceY], [59, 77 + faceY], [64, 71.5 + faceY], 8);
  const catMouthR = sampleQuad([64, 71.5 + faceY], [69, 77 + faceY], [74, 71.5 + faceY], 8);

  const sdOpenMouth = (x: number, y: number, cy: number, rx: number, ry: number): number => {
    const e = sdEllipse(x, y, 64, cy, rx, ry);
    return Math.max(e, cy - 1.5 - y);
  };

  switch (face) {
    case "giddy":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairWave) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdPolyline(x, y, eyeArchL) - 2.8,
            sdPolyline(x, y, eyeArchR) - 2.8,
            sdOpenMouth(x, y, 71 + faceY, 10.5, 9.8),
          ),
        accent: (x, y) => {
          const mouth = sdOpenMouth(x, y, 71 + faceY, 9.2, 8.6);
          const tongue = sdEllipse(x, y, 64, 78.5 + faceY, 5.2, 3.6);
          return { sdf: Math.max(mouth, tongue), rgb: [238, 138, 171], alpha: 1 };
        },
      };
    case "chuckle": {
      const mArc = sampleQuad([54, 69 + faceY], [64, 83 + faceY], [75, 66.5 + faceY], 12);
      const rotC = Math.cos(-0.12);
      const rotS = Math.sin(-0.12);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairArc) - 4.0,
        faceSdf: (x, y) => {
          const el = sdCircle(x, y, 54.5, 57.5 + faceY, 3.6);
          const er = sdCircle(x, y, 71, 56 + faceY, 3.6);
          const cy = 70 + faceY;
          const rx = (x - 64) * rotC - (y - cy) * rotS + 64;
          const ry = (x - 64) * rotS + (y - cy) * rotC + cy;
          const m = sdOpenMouth(rx, ry, cy, 11.2, 10.2);
          return Math.min(el, er, m, sdPolyline(x, y, mArc) - 1.2);
        },
      };
    }
    case "wink":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairDouble) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdEllipse(x, y, 54.5, 60.5 + faceY, 3.3, 4.1),
            sdPolyline(x, y, winkR) - 2.8,
            sdPolyline(x, y, smileSoft) - 2.8,
          ),
      };
    case "smirk":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairFlick) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdCircle(x, y, 56.5, 59 + faceY, 3.5),
            sdCircle(x, y, 72.5, 59 + faceY, 3.5),
            sdPolyline(x, y, smirkMouth) - 2.9,
          ),
      };
    case "drowsy": {
      const tinyMouth = sampleQuad([60, 72 + faceY], [64, 75.5 + faceY], [68, 72 + faceY], 8);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairRight) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdPolyline(x, y, drowsyL) - 2.8,
            sdPolyline(x, y, drowsyR) - 2.8,
            sdPolyline(x, y, tinyMouth) - 2.7,
          ),
      };
    }
    case "oops":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairLoop) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdEllipse(x, y, 54, 57 + faceY, 3.2, 4.2),
            sdEllipse(x, y, 73.5, 55.5 + faceY, 3.2, 4.2),
            Math.abs(sdEllipse(x, y, 64, 72 + faceY, 7.6, 8.8)) - 3.0,
          ),
      };
    case "pout":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairWave) - 3.8,
        faceSdf: (x, y) =>
          Math.min(
            sdSegment(x, y, 50, 59 + faceY, 59, 59.5 + faceY) - 2.9,
            sdSegment(x, y, 69, 59.5 + faceY, 78, 59 + faceY) - 2.9,
            sdPolyline(x, y, poutMouth) - 2.8,
          ),
      };
    case "peeking": {
      const peekMouth = sampleQuad([63.5, 72 + faceY], [69.5, 74.5 + faceY], [74.5, 71.5 + faceY], 8);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairCurl) - 3.8,
        faceSdf: (x, y) =>
          Math.min(
            sdEllipse(x, y, 60.5, 57 + faceY, 3.1, 3.8),
            sdEllipse(x, y, 75.5, 60.5 + faceY, 3.1, 3.8),
            sdPolyline(x, y, peekMouth) - 2.7,
          ),
      };
    }
    case "starry":
      return {
        hairMaxY,
        hairSdf: (x, y) =>
          Math.min(sdPolyline(x, y, hairTwinL), sdPolyline(x, y, hairTwinR)) - 3.4,
        faceSdf: (x, y) =>
          Math.min(
            sdStar4(x, y, 53.5, 57.5 + faceY, 7.8),
            sdStar4(x, y, 74.5, 57.5 + faceY, 7.8),
            sdOpenMouth(x, y, 71.5 + faceY, 9.6, 8.4),
          ),
        accent: (x, y) => {
          const mouth = sdOpenMouth(x, y, 71.5 + faceY, 8.2, 7.2);
          const tongue = sdEllipse(x, y, 64, 78 + faceY, 4.6, 3.2);
          return { sdf: Math.max(mouth, tongue), rgb: [242, 145, 178], alpha: 1 };
        },
      };
    case "cheeky": {
      const mLine = sampleQuad([53, 69 + faceY], [64, 75 + faceY], [75, 69 + faceY], 10);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairArc) - 3.6,
        faceSdf: (x, y) =>
          Math.min(
            sdPolyline(x, y, eyeArchL) - 2.7,
            sdCircle(x, y, 74.5, 58 + faceY, 3.6),
            sdPolyline(x, y, mLine) - 2.8,
          ),
        accent: (x, y) => {
          const t = sdRoundBox(x, y, 68.5, 76.5 + faceY, 4.8, 5.4, 4.4);
          return { sdf: Math.max(t, 71.5 + faceY - y), rgb: [242, 126, 164], alpha: 1 };
        },
      };
    }
    case "blush":
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairDouble) - 3.4,
        faceSdf: (x, y) =>
          Math.min(
            sdEllipse(x, y, 53.5, 58 + faceY, 3.4, 4.2),
            sdEllipse(x, y, 74.5, 58 + faceY, 3.4, 4.2),
            Math.min(sdPolyline(x, y, catMouthL), sdPolyline(x, y, catMouthR)) - 2.4,
          ),
        accent: (x, y) => {
          const bl = sdEllipse(x, y, 44.5, 66.5 + faceY, 6.4, 3.9);
          const br = sdEllipse(x, y, 83.5, 66.5 + faceY, 6.4, 3.9);
          return { sdf: Math.min(bl, br), rgb: [255, 92, 132], alpha: 0.52 };
        },
      };
    case "cool": {
      const coolSmile = sampleQuad([56, 72.5 + faceY], [65, 76.5 + faceY], [74, 70 + faceY], 10);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairFlick) - 3.8,
        faceSdf: (x, y) =>
          Math.min(
            sdRoundBox(x, y, 51, 57 + faceY, 11, 7.5, 5),
            sdRoundBox(x, y, 77, 57 + faceY, 11, 7.5, 5),
            sdSegment(x, y, 60, 55.5 + faceY, 68, 55.5 + faceY) - 2.2,
            sdPolyline(x, y, coolSmile) - 2.7,
          ),
        accent: (x, y) => {
          const gl = sdSegment(x, y, 44.5, 54.5 + faceY, 49, 59 + faceY) - 1.1;
          const gr = sdSegment(x, y, 70.5, 54.5 + faceY, 75, 59 + faceY) - 1.1;
          return { sdf: Math.min(gl, gr), rgb: [255, 255, 255], alpha: 0.38 };
        },
      };
    }
  }
}

function washOpacity(t: number): number {
  if (t >= 1) return 0;
  if (t <= 0.3) return 1 - (t / 0.3) * 0.06;
  if (t <= 0.58) return 0.94 - ((t - 0.3) / 0.28) * 0.32;
  if (t <= 0.82) return 0.62 - ((t - 0.58) / 0.24) * 0.39;
  return 0.23 * (1 - (t - 0.82) / 0.18);
}

/** Resolution-independent 2×2 paper grain in 128-viewBox space. */
function grainAtView(x: number, y: number): number {
  const gx = Math.floor(x) >> 0;
  const gy = Math.floor(y) >> 0;
  let n = Math.imul(gx, 374761393) + Math.imul(gy, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

const DATA_URL_CACHE = new Map<string, string>();
const MAX_CACHE = 512;
let canvasUnsupported = false;

/**
 * Renders a Bloom avatar into a true-LRU cached transparent PNG data URL.
 * Pass `includeFace = false` for tiny icons (< 28px) to render crisp watercolor silhouettes.
 */
export function renderBloomDataUrl(
  shape: BloomShapeId,
  face: BloomFaceId,
  color: BloomColorId,
  size = 96,
  includeFace = true,
): string {
  const key = `${shape}__${includeFace ? face : "plain"}__${color}@${size}`;
  const cached = DATA_URL_CACHE.get(key);
  if (cached !== undefined) {
    // True LRU touch
    DATA_URL_CACHE.delete(key);
    DATA_URL_CACHE.set(key, cached);
    return cached;
  }

  if (canvasUnsupported || typeof document === "undefined") return "";
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    canvasUnsupported = true;
    return "";
  }
  if (!ctx) {
    canvasUnsupported = true;
    return "";
  }

  const pal = BLOOM_PALETTES[color] ?? BLOOM_PALETTES.aurora;
  const ink: RGB = pal.ink ?? [33, 24, 35];
  const faceDraw = includeFace ? buildFace(face, shape) : null;
  const imageData = ctx.createImageData(size, size);
  const rgba = imageData.data;
  const scale = 128 / size;
  const aa = Math.min(1.45, 0.75 * scale);

  for (let py = 0; py < size; py += 1) {
    const y = (py + 0.5) * scale;
    const inHairY = faceDraw !== null && y < faceDraw.hairMaxY;
    const inFaceY = faceDraw !== null && y > 44 && y < 90;
    for (let px = 0; px < size; px += 1) {
      const x = (px + 0.5) * scale;
      const dShape = sdShape(shape, x, y);
      if (dShape >= aa) continue;
      const shapeAlpha = dShape <= -aa ? 1 : 0.5 - dShape / (2 * aa);

      let r = pal.bg[0];
      let g = pal.bg[1];
      let b = pal.bg[2];

      for (let w = 0; w < pal.washes.length; w += 1) {
        const ws = pal.washes[w]!;
        const dist = Math.hypot(x - ws.cx, y - ws.cy) / ws.r;
        if (dist < 1) {
          const a = washOpacity(dist);
          r = r * (1 - a) + ws.rgb[0] * a;
          g = g * (1 - a) + ws.rgb[1] * a;
          b = b * (1 - a) + ws.rgb[2] * a;
        }
      }

      const gr = (grainAtView(x, y) - 0.5) * 11;
      r = Math.max(0, Math.min(255, r + gr));
      g = Math.max(0, Math.min(255, g + gr));
      b = Math.max(0, Math.min(255, b + gr));

      if (faceDraw !== null) {
        const inFaceBox = inFaceY && x > 34 && x < 94;
        let dInk = 1e9;
        if (inHairY) dInk = Math.min(dInk, faceDraw.hairSdf(x, y));
        if (inFaceBox) dInk = Math.min(dInk, faceDraw.faceSdf(x, y));
        if (dInk < aa) {
          const inkA = dInk <= -aa ? 1 : 0.5 - dInk / (2 * aa);
          r = r * (1 - inkA) + ink[0] * inkA;
          g = g * (1 - inkA) + ink[1] * inkA;
          b = b * (1 - inkA) + ink[2] * inkA;
        }

        if (inFaceBox && faceDraw.accent) {
          const acc = faceDraw.accent(x, y);
          if (acc && acc.sdf < aa) {
            const accA = (acc.sdf <= -aa ? 1 : 0.5 - acc.sdf / (2 * aa)) * acc.alpha;
            r = r * (1 - accA) + acc.rgb[0] * accA;
            g = g * (1 - accA) + acc.rgb[1] * accA;
            b = b * (1 - accA) + acc.rgb[2] * accA;
          }
        }
      }

      const idx = (py * size + px) * 4;
      rgba[idx] = Math.round(r);
      rgba[idx + 1] = Math.round(g);
      rgba[idx + 2] = Math.round(b);
      rgba[idx + 3] = Math.round(shapeAlpha * 255);
    }
  }

  ctx.putImageData(imageData, 0, 0);
  const url = canvas.toDataURL("image/png");
  if (DATA_URL_CACHE.size >= MAX_CACHE) {
    const oldest = DATA_URL_CACHE.keys().next().value;
    if (oldest !== undefined) DATA_URL_CACHE.delete(oldest);
  }
  DATA_URL_CACHE.set(key, url);
  return url;
}
