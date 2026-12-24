import { type CSSProperties, useMemo } from "react";

import { cn } from "~/lib/utils";
import {
  BLOOM_PALETTES,
  type BloomColorId,
  type BloomFaceId,
  type BloomShapeId,
  renderBloomDataUrl,
} from "./bloomRenderer";
import "./captains.css";
import type { CaptainLook } from "./captains.logic";
import { BLOOM_COLOR_MAP, type Sprite, SPRITES } from "./sprites";

const SPRITE_MAP = new Map<string, Sprite>(SPRITES.map((sprite) => [sprite.icon, sprite]));

/** The Bloom character for an icon name. Agents may store any Lucide name, so unknown ones hash to one. */
export function spriteFor(icon: string): string {
  if (SPRITE_MAP.has(icon)) return icon;
  let hash = 0;
  for (const char of icon) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return SPRITES[hash % SPRITES.length]!.icon;
}

export type Mood = "awake" | "working" | "attention" | "asleep";

/**
 * Resolves a captain's Lucide look + live mood into a Kanchuang Bloom (shape, face, palette).
 * Keeps the captain's signature face during awake/working/attention so identity stays unmistakable;
 * switches to `drowsy` when asleep (> 12h idle).
 */
export function bloomSpecFor(
  look: CaptainLook,
  mood?: Mood,
): { readonly shape: BloomShapeId; readonly face: BloomFaceId; readonly color: BloomColorId } {
  const sprite = SPRITE_MAP.get(spriteFor(look.name))!;
  const color = BLOOM_COLOR_MAP[look.color] ?? "aurora";
  const face: BloomFaceId = mood === "asleep" ? "drowsy" : sprite.face;
  return { shape: sprite.shape, face, color };
}

function inferRenderProfile(className?: string): { readonly size: number; readonly includeFace: boolean } {
  if (!className) return { size: 96, includeFace: true };
  // Always keep the Bloom face & hair even at small chat-avatar sizes (Retina 2x renders 64px razor-sharp).
  if (/\bsize-(?:4|4\.5|5|6|7|8)\b/u.test(className)) return { size: 64, includeFace: true };
  // Large hero preview (CaptainDialog size-18 / BotChatView empty hero size-16): crisp 128px
  if (/\bsize-(?:16|18|20)\b/u.test(className)) return { size: 128, includeFace: true };
  return { size: 96, includeFace: true };
}

export function PixelAvatar(props: {
  look: CaptainLook;
  className?: string;
  /** What the Bloom avatar acts out. Without one it stands completely still. */
  mood?: Mood | undefined;
}) {
  const { shape, face, color } = bloomSpecFor(props.look, props.mood);
  const { size, includeFace } = inferRenderProfile(props.className);
  const src = useMemo(
    () => renderBloomDataUrl(shape, face, color, size, includeFace),
    [shape, face, color, size, includeFace],
  );
  const delay = -((props.look.name.length * 7 + props.look.color.length * 11) % 60) / 10;

  if (!src) {
    return (
      <span
        aria-hidden
        data-mood={props.mood}
        className={cn("bloom-avatar inline-block size-8 shrink-0 rounded-full", props.className)}
        style={
          {
            "--captain-delay": `${delay}s`,
            background: BLOOM_PALETTES[color].swatch,
          } as CSSProperties
        }
      />
    );
  }

  return (
    <img
      aria-hidden
      alt=""
      draggable={false}
      src={src}
      data-mood={props.mood}
      className={cn(
        "bloom-avatar size-8 shrink-0 select-none object-contain drop-shadow-[0_1.5px_3.5px_rgba(0,0,0,0.18)] dark:drop-shadow-[0_2px_5px_rgba(0,0,0,0.55)]",
        props.className,
      )}
      style={{ "--captain-delay": `${delay}s` } as CSSProperties}
    />
  );
}
