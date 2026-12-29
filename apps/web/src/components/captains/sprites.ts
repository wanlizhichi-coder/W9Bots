/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import type { ProjectIconColor } from "@t3tools/contracts";

import {
  BLOOM_PALETTES,
  type BloomColorId,
  type BloomFaceId,
  type BloomShapeId,
} from "./bloomRenderer";

export interface Sprite {
  /** The Lucide icon stored on the captain's group: stock T3 clients draw that icon. */
  readonly icon: string;
  readonly label: string;
  /** Bloom procedural avatar shape & signature face (Kanchuang MiniProgram avatar pack). */
  readonly shape: BloomShapeId;
  readonly face: BloomFaceId;
}

/** 18 curated Bloom characters covering all 8 Bloom shapes and all 12 expressions. */
export const SPRITES: ReadonlyArray<Sprite> = [
  { icon: "compass", label: "Starry Cloud", shape: "cloud", face: "starry" },
  { icon: "shield", label: "Cool Squircle", shape: "squircle", face: "cool" },
  { icon: "sun", label: "Wink Pebble", shape: "pebble", face: "wink" },
  { icon: "activity", label: "Smirk Circle", shape: "circle", face: "smirk" },
  { icon: "bot", label: "Giddy Squircle", shape: "squircle", face: "giddy" },
  { icon: "cat", label: "Blush Cloud", shape: "cloud", face: "blush" },
  { icon: "rocket", label: "Starry Egg", shape: "egg", face: "starry" },
  { icon: "flask-conical", label: "Chuckle Pebble", shape: "pebble", face: "chuckle" },
  { icon: "bug", label: "Cheeky Bean", shape: "bean", face: "cheeky" },
  { icon: "coffee", label: "Drowsy Pill", shape: "pill-h", face: "drowsy" },
  { icon: "megaphone", label: "Giddy Circle", shape: "circle", face: "giddy" },
  { icon: "mail", label: "Peeking Capsule", shape: "pill-v", face: "peeking" },
  { icon: "chart-column", label: "Wink Squircle", shape: "squircle", face: "wink" },
  { icon: "graduation-cap", label: "Smirk Egg", shape: "egg", face: "smirk" },
  { icon: "handshake", label: "Blush Bean", shape: "bean", face: "blush" },
  { icon: "hard-hat", label: "Cool Pill", shape: "pill-h", face: "cool" },
  { icon: "ghost", label: "Oops Capsule", shape: "pill-v", face: "oops" },
  { icon: "clapperboard", label: "Pout Cloud", shape: "cloud", face: "pout" },
];

/** Maps every T3 ProjectIconColor to one of Kanchuang's 12 Bloom watercolor palettes. */
export const BLOOM_COLOR_MAP: Readonly<Record<ProjectIconColor, BloomColorId>> = {
  indigo: "aurora",
  cyan: "ocean",
  blue: "ocean",
  sky: "sky",
  teal: "mint",
  emerald: "mint",
  green: "matcha",
  lime: "matcha",
  yellow: "mango",
  amber: "mango",
  orange: "citrus",
  rose: "peach",
  red: "coral",
  pink: "sakura",
  fuchsia: "berry",
  purple: "berry",
  violet: "lavender",
  gray: "lavender",
};

/** 12 unique Bloom palette swatches shown in the captain LookPicker (1-to-1 with Bloom palettes). */
export const BLOOM_PICKER_COLORS: ReadonlyArray<{
  readonly color: ProjectIconColor;
  readonly palette: BloomColorId;
  readonly label: string;
  readonly swatch: string;
}> = (
  [
    ["indigo", "aurora", "Aurora"],
    ["cyan", "ocean", "Ocean"],
    ["sky", "sky", "Sky"],
    ["teal", "mint", "Mint"],
    ["green", "matcha", "Matcha"],
    ["amber", "mango", "Mango"],
    ["orange", "citrus", "Citrus"],
    ["rose", "peach", "Peach"],
    ["red", "coral", "Coral"],
    ["pink", "sakura", "Sakura"],
    ["fuchsia", "berry", "Berry"],
    ["violet", "lavender", "Lavender"],
  ] as const
).map(([color, palette, label]) => ({
  color,
  palette,
  label,
  swatch: BLOOM_PALETTES[palette].swatch,
}));

/** T3 Code's icon colors aligned with each mapped Bloom palette's dominant watercolor hue. */
export const LOOK_COLORS: Readonly<Record<ProjectIconColor, string>> = {
  violet: BLOOM_PALETTES.lavender.accentHex,
  indigo: BLOOM_PALETTES.aurora.accentHex,
  blue: BLOOM_PALETTES.ocean.accentHex,
  sky: BLOOM_PALETTES.sky.accentHex,
  cyan: BLOOM_PALETTES.ocean.accentHex,
  teal: BLOOM_PALETTES.mint.accentHex,
  emerald: BLOOM_PALETTES.mint.accentHex,
  green: BLOOM_PALETTES.matcha.accentHex,
  lime: BLOOM_PALETTES.matcha.accentHex,
  yellow: BLOOM_PALETTES.mango.accentHex,
  amber: BLOOM_PALETTES.mango.accentHex,
  orange: BLOOM_PALETTES.citrus.accentHex,
  red: BLOOM_PALETTES.coral.accentHex,
  rose: BLOOM_PALETTES.peach.accentHex,
  pink: BLOOM_PALETTES.sakura.accentHex,
  fuchsia: BLOOM_PALETTES.berry.accentHex,
  purple: BLOOM_PALETTES.berry.accentHex,
  gray: "#94A0B8",
};
