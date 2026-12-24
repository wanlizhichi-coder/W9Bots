import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  BLOOM_BOT_ORDER_STORAGE_KEY,
  BotOrderSchema,
  moveBloomBotByStep,
  normalizeBotOrder,
  orderBloomBots,
  reorderBloomBotKeys,
} from "./bloomBotOrder.logic";

interface FakeBot {
  readonly key: string;
  readonly createdAt: string;
}

const bot = (key: string, createdAt: string): FakeBot => ({ key, createdAt });
const keysOf = (bots: ReadonlyArray<FakeBot>) => bots.map((entry) => entry.key);

describe("bloomBotOrder", () => {
  const sampleBots: ReadonlyArray<FakeBot> = [
    bot("client:tibo", "2026-12-23T08:04:00.000Z"),
    bot("server:musk", "2026-12-23T08:00:00.000Z"),
    bot("client:kitty", "2026-12-23T08:03:00.000Z"),
    bot("client:poteto", "2026-12-23T08:01:00.000Z"),
    bot("macbook:linxiao", "2026-12-23T08:02:00.000Z"),
  ];

  it("falls back to chronological order when no persisted order exists", () => {
    const ordered = orderBloomBots(sampleBots, [], (b) => b.key, (b) => b.createdAt);
    expect(keysOf(ordered)).toEqual([
      "server:musk",
      "client:poteto",
      "macbook:linxiao",
      "client:kitty",
      "client:tibo",
    ]);
  });

  it("breaks createdAt ties deterministically by bot key", () => {
    const tied = [
      bot("server:zeta", "2026-12-23T08:00:00.000Z"),
      bot("server:alpha", "2026-12-23T08:00:00.000Z"),
    ];
    const ordered = orderBloomBots(tied, [], (b) => b.key, (b) => b.createdAt);
    expect(keysOf(ordered)).toEqual(["server:alpha", "server:zeta"]);
  });

  it("places saved bots in user order and appends newly discovered bots chronologically", () => {
    const saved = ["client:tibo", "server:musk", "stale:removed"];
    const ordered = orderBloomBots(sampleBots, saved, (b) => b.key, (b) => b.createdAt);
    expect(keysOf(ordered)).toEqual([
      "client:tibo",
      "server:musk",
      "client:poteto",
      "macbook:linxiao",
      "client:kitty",
    ]);
  });

  it("deduplicates and strips blank entries in saved order", () => {
    expect(normalizeBotOrder(["", "  ", "server:musk", "client:tibo", "server:musk"])).toEqual([
      "server:musk",
      "client:tibo",
    ]);
    const ordered = orderBloomBots(
      sampleBots,
      ["", "client:kitty", "client:kitty", "server:musk"],
      (b) => b.key,
      (b) => b.createdAt,
    );
    expect(keysOf(ordered).slice(0, 2)).toEqual(["client:kitty", "server:musk"]);
  });

  it("reorders forward and backward across multi-row grid positions", () => {
    const visible = [
      "server:musk",
      "client:poteto",
      "macbook:linxiao",
      "client:kitty",
      "client:tibo",
    ];
    // Move second-row first card (Tibo) to first slot (Musk)
    const promoted = reorderBloomBotKeys(visible, [], "client:tibo", "server:musk");
    expect(promoted).toEqual([
      "client:tibo",
      "server:musk",
      "client:poteto",
      "macbook:linxiao",
      "client:kitty",
    ]);

    // Move first card (Tibo) to fourth slot (LinXiao)
    const demoted = reorderBloomBotKeys(promoted!, promoted!, "client:tibo", "macbook:linxiao");
    expect(demoted).toEqual([
      "server:musk",
      "client:poteto",
      "macbook:linxiao",
      "client:tibo",
      "client:kitty",
    ]);
  });

  it("preserves relative slots of temporarily offline bots when reordering visible bots", () => {
    const saved = [
      "server:musk",
      "macbook:linxiao",
      "client:poteto",
      "client:kitty",
      "client:tibo",
    ];
    // MacBook temporarily offline, so LinXiao is not in visibleKeys
    const visible = ["server:musk", "client:poteto", "client:kitty", "client:tibo"];
    const next = reorderBloomBotKeys(visible, saved, "client:tibo", "client:poteto");
    expect(next).toEqual([
      "server:musk",
      "macbook:linxiao",
      "client:tibo",
      "client:poteto",
      "client:kitty",
    ]);

    // When MacBook reconnects, LinXiao stays in its slot and the drag result persists
    const restored = orderBloomBots(sampleBots, next!, (b) => b.key, (b) => b.createdAt);
    expect(keysOf(restored)).toEqual([
      "server:musk",
      "macbook:linxiao",
      "client:tibo",
      "client:poteto",
      "client:kitty",
    ]);
  });

  it("merges newly added bots cleanly when offline bots also exist in saved order", () => {
    const saved = ["server:musk", "macbook:linxiao", "client:poteto"];
    const visible = ["server:musk", "client:poteto", "client:tibo"];
    const next = reorderBloomBotKeys(visible, saved, "client:tibo", "server:musk");
    expect(next).toEqual(["client:tibo", "macbook:linxiao", "server:musk", "client:poteto"]);
  });

  it("returns null for no-op or unknown drag keys", () => {
    const visible = ["server:musk", "client:poteto"];
    expect(reorderBloomBotKeys(visible, visible, "server:musk", "server:musk")).toBeNull();
    expect(reorderBloomBotKeys(visible, visible, "unknown", "client:poteto")).toBeNull();
    expect(reorderBloomBotKeys(visible, visible, "server:musk", "unknown")).toBeNull();
  });

  it("supports keyboard step reordering and clamps at list boundaries", () => {
    const visible = ["server:musk", "client:poteto", "client:tibo"];
    expect(moveBloomBotByStep(visible, visible, "server:musk", -1)).toBeNull();
    expect(moveBloomBotByStep(visible, visible, "client:tibo", 1)).toBeNull();
    expect(moveBloomBotByStep(visible, visible, "unknown", 1)).toBeNull();

    const movedRight = moveBloomBotByStep(visible, visible, "server:musk", 1);
    expect(movedRight).toEqual(["client:poteto", "server:musk", "client:tibo"]);

    const movedLeft = moveBloomBotByStep(movedRight!, movedRight!, "client:tibo", -1);
    expect(movedLeft).toEqual(["client:poteto", "client:tibo", "server:musk"]);
  });

  it("encodes and decodes persisted order cleanly with BotOrderSchema", () => {
    expect(BLOOM_BOT_ORDER_STORAGE_KEY).toBe("t3code:captains:captain-order:v1");
    const encoded = Schema.encodeSync(Schema.fromJsonString(BotOrderSchema))([
      "server:musk",
      "client:tibo",
    ]);
    const decoded = Schema.decodeSync(Schema.fromJsonString(BotOrderSchema))(encoded);
    expect(decoded).toEqual(["server:musk", "client:tibo"]);
  });
});
