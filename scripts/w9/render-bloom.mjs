#!/usr/bin/env node
/** Standalone zero-dependency procedural Bloom Avatar PNG renderer CLI. */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

function hex(h) {
  const n = parseInt(h.replace("#", ""), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export const PALETTES = {
  peach: {
    id: "peach",
    bg: hex("#F5DBD7"),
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
    washes: [
      { cx: 30, cy: 34, r: 66, rgb: hex("#FF7868") },
      { cx: 92, cy: 86, r: 68, rgb: hex("#FFBF52") },
      { cx: 86, cy: 32, r: 60, rgb: hex("#FFA1B9") },
      { cx: 34, cy: 98, r: 58, rgb: hex("#FFE09E") },
    ],
  },
};

export const SHAPES = ["circle", "pill-h", "pill-v", "squircle", "pebble", "cloud", "egg", "bean"];
export const FACES = [
  "giddy",
  "chuckle",
  "wink",
  "smirk",
  "drowsy",
  "oops",
  "pout",
  "peeking",
  "starry",
  "cheeky",
  "blush",
  "cool",
];

function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}
function sdRoundBox(px, py, cx, cy, bx, by, r) {
  const qx = Math.abs(px - cx) - (bx - r);
  const qy = Math.abs(py - cy) - (by - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdEllipse(px, py, cx, cy, rx, ry) {
  const dx = (px - cx) / rx;
  const dy = (py - cy) / ry;
  const len = Math.hypot(dx, dy);
  if (len === 0) return -Math.min(rx, ry);
  const k1 = Math.hypot(dx / rx, dy / ry);
  return ((len - 1) * len) / k1;
}
function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax,
    pay = py - ay;
  const bax = bx - ax,
    bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? Math.max(0, Math.min(1, (pax * bax + pay * bay) / denom)) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}
function sdPolyline(px, py, pts) {
  let d = 1e9;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const seg = sdSegment(px, py, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]);
    if (seg < d) d = seg;
  }
  return d;
}
function sampleQuad(p0, p1, p2, steps = 12) {
  const out = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps,
      mt = 1 - t;
    out.push([
      mt * mt * p0[0] + 2 * mt * t * p1[0] + t * t * p2[0],
      mt * mt * p0[1] + 2 * mt * t * p1[1] + t * t * p2[1],
    ]);
  }
  return out;
}
function sampleCubic(p0, p1, p2, p3, steps = 16) {
  const out = [];
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps,
      mt = 1 - t,
      mt2 = mt * mt,
      t2 = t * t;
    out.push([
      mt2 * mt * p0[0] + 3 * mt2 * t * p1[0] + 3 * mt * t2 * p2[0] + t2 * t * p3[0],
      mt2 * mt * p0[1] + 3 * mt2 * t * p1[1] + 3 * mt * t2 * p2[1] + t2 * t * p3[1],
    ]);
  }
  return out;
}
function sdStar4(px, py, cx, cy, r) {
  const dx = Math.abs(px - cx),
    dy = Math.abs(py - cy),
    p = 0.62;
  const val = Math.pow(dx / r, p) + Math.pow(dy / r, p);
  return (Math.pow(val, 1 / p) - 1) * r * 0.58;
}
function sdShape(shape, x, y) {
  switch (shape) {
    case "circle":
      return sdCircle(x, y, 64, 64, 54);
    case "pill-h":
      return sdRoundBox(x, y, 64, 64, 56, 42, 34);
    case "pill-v":
      return sdRoundBox(x, y, 64, 64, 42, 55, 32);
    case "squircle": {
      const dx = Math.abs(x - 64) / 53,
        dy = Math.abs(y - 64) / 53,
        n = 3.6;
      const g = Math.pow(Math.pow(dx, n) + Math.pow(dy, n), 1 / n);
      return (g - 1) * 53 * 0.85;
    }
    case "pebble": {
      const dx = x - 64,
        dy = y - 66,
        ang = Math.atan2(dy, dx);
      const r =
        51 +
        4.8 * Math.cos(ang - 0.55) +
        3.2 * Math.cos(2 * ang + 0.9) -
        2.2 * Math.sin(3 * ang - 0.4);
      return Math.hypot(dx, dy) - r;
    }
    case "cloud": {
      const dx = x - 64,
        dy = y - 64,
        ang = Math.atan2(dy, dx);
      const r = 50.5 + 4.8 * Math.cos(6 * ang);
      return (Math.hypot(dx, dy) - r) * 0.85;
    }
    case "egg": {
      const dy = (y - 65) / 55,
        widthScale = 49 * (1 + 0.13 * dy),
        dx = (x - 64) / widthScale;
      return (Math.hypot(dx, dy) - 1) * 50;
    }
    case "bean": {
      const c = Math.cos(-0.16),
        s = Math.sin(-0.16);
      const rx = (x - 64) * c - (y - 64) * s + 64;
      const ry = (x - 64) * s + (y - 64) * c + 64;
      return sdRoundBox(rx, ry, 64, 64, 54, 45, 38);
    }
    default:
      return sdCircle(x, y, 64, 64, 54);
  }
}

function buildFace(face, shape) {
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

  const sdOpenMouth = (x, y, cy, rx, ry) => Math.max(sdEllipse(x, y, 64, cy, rx, ry), cy - 1.5 - y);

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
      const rotC = Math.cos(-0.12),
        rotS = Math.sin(-0.12);
      return {
        hairMaxY,
        hairSdf: (x, y) => sdPolyline(x, y, hairArc) - 4.0,
        faceSdf: (x, y) => {
          const el = sdCircle(x, y, 54.5, 57.5 + faceY, 3.6);
          const er = sdCircle(x, y, 71, 56 + faceY, 3.6);
          const cy = 70 + faceY;
          const rx = (x - 64) * rotC - (y - cy) * rotS + 64;
          const ry = (x - 64) * rotS + (y - cy) * rotC + cy;
          return Math.min(
            el,
            er,
            sdOpenMouth(rx, ry, cy, 11.2, 10.2),
            sdPolyline(x, y, mArc) - 1.2,
          );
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
      const peekMouth = sampleQuad(
        [63.5, 72 + faceY],
        [69.5, 74.5 + faceY],
        [74.5, 71.5 + faceY],
        8,
      );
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
        hairSdf: (x, y) => Math.min(sdPolyline(x, y, hairTwinL), sdPolyline(x, y, hairTwinR)) - 3.4,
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
    default:
      return buildFace("smirk", shape);
  }
}

function washOpacity(t) {
  if (t >= 1) return 0;
  if (t <= 0.3) return 1 - (t / 0.3) * 0.06;
  if (t <= 0.58) return 0.94 - ((t - 0.3) / 0.28) * 0.32;
  if (t <= 0.82) return 0.62 - ((t - 0.58) / 0.24) * 0.39;
  return 0.23 * (1 - (t - 0.82) / 0.18);
}

function grainAt(ix, iy) {
  const gx = ix >> 1,
    gy = iy >> 1;
  let n = Math.imul(gx, 374761393) + Math.imul(gy, 668265263);
  n = (n ^ (n >>> 13)) >>> 0;
  n = Math.imul(n, 1274126177) >>> 0;
  return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n += 1) {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const tag = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0);
  return Buffer.concat([len, tag, data, crcBuf]);
}
function encodeRgbaPng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 1;
    const srcOff = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      raw[rowOff + 1 + x] = (rgba[srcOff + x] - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const idat = NodeZlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

export function renderBloomAvatarPng(shape, face, color, size = 256) {
  const pal = PALETTES[color] ?? PALETTES.peach;
  const ink = pal.ink ?? [33, 24, 35];
  const faceDraw = buildFace(face, shape);
  const rgba = new Uint8Array(size * size * 4);
  const scale = 128 / size;
  const aa = 0.75 * scale;

  for (let py = 0; py < size; py += 1) {
    const y = (py + 0.5) * scale;
    const inHairY = y < faceDraw.hairMaxY;
    const inFaceY = y > 44 && y < 90;
    for (let px = 0; px < size; px += 1) {
      const x = (px + 0.5) * scale;
      const dShape = sdShape(shape, x, y);
      if (dShape >= aa) continue;
      const shapeAlpha = dShape <= -aa ? 1 : 0.5 - dShape / (2 * aa);

      let r = pal.bg[0],
        g = pal.bg[1],
        b = pal.bg[2];
      for (let w = 0; w < pal.washes.length; w += 1) {
        const ws = pal.washes[w];
        const dist = Math.hypot(x - ws.cx, y - ws.cy) / ws.r;
        if (dist < 1) {
          const a = washOpacity(dist);
          r = r * (1 - a) + ws.rgb[0] * a;
          g = g * (1 - a) + ws.rgb[1] * a;
          b = b * (1 - a) + ws.rgb[2] * a;
        }
      }
      const gr = (grainAt(px, py) - 0.5) * 12;
      r = Math.max(0, Math.min(255, r + gr));
      g = Math.max(0, Math.min(255, g + gr));
      b = Math.max(0, Math.min(255, b + gr));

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

      const idx = (py * size + px) * 4;
      rgba[idx] = Math.round(r);
      rgba[idx + 1] = Math.round(g);
      rgba[idx + 2] = Math.round(b);
      rgba[idx + 3] = Math.round(shapeAlpha * 255);
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

// CLI entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  let shape,
    face,
    color,
    outPath,
    size = 256;
  if (args[0] === "--spec") {
    const parts = (args[1] || "").split("__");
    if (parts.length !== 3) {
      console.error("Invalid --spec format. Expected shape__face__color");
      process.exit(2);
    }
    [shape, face, color] = parts;
    outPath = args[2];
    size = args[3] ? Number(args[3]) : 256;
  } else if (args.length >= 4) {
    [shape, face, color, outPath] = args;
    size = args[4] ? Number(args[4]) : 256;
  } else {
    console.error("Usage: node render-bloom.mjs <shape> <face> <color> <out.png> [size]");
    console.error("   or: node render-bloom.mjs --spec <shape__face__color> <out.png> [size]");
    process.exit(2);
  }
  const png = renderBloomAvatarPng(shape, face, color, size);
  NodeFS.mkdirSync(NodePath.dirname(NodePath.resolve(outPath)), { recursive: true });
  NodeFS.writeFileSync(outPath, png);
  console.log(
    `Rendered ${shape}__${face}__${color} (${size}px, ${png.length} bytes) -> ${outPath}`,
  );
}
