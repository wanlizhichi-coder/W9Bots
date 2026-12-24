import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { RefreshCwIcon } from "lucide-react";
import { useMemo } from "react";

import { lookOf, parseCaptainGroupName, threadPresence, urgentPresence } from "./captains.logic";
import { PixelAvatar } from "./PixelAvatar";
import { ApprovalBannerTray } from "./ApprovalBannerCard";
import type { BotDirectChatController } from "./useBotDirectChat";

type Thread = EnvironmentThreadShell;

/**
 * Permanently pinned ChatGPT-Bots-style centered Bloom Avatar Hero mounted at the top
 * of T3 Code's native ChatView when viewing a Bot home thread.
 */
export function BotThreadBanner(props: {
  readonly thread: Thread;
  readonly directChat: BotDirectChatController;
}) {
  const { thread, directChat } = props;

  const group = thread.group;
  const look = useMemo(
    () => (group ? lookOf(group) : { name: "compass", color: "indigo" as const }),
    [group],
  );
  const role = useMemo(() => (group ? parseCaptainGroupName(group.name).role : ""), [group]);

  const { workers } = directChat;
  const attentionWorkerCount = useMemo(
    () => workers.filter((w) => w.status === "attention").length,
    [workers],
  );

  const presence = urgentPresence([
    ...(attentionWorkerCount > 0 ? (["attention"] as const) : []),
    ...(directChat.isStreaming ? (["working"] as const) : []),
    ...workers
      .map((w) => threadPresence(w.thread, w.thread.lastVisitedAt ?? undefined))
      .filter((p) => p !== "unread"),
  ]);
  const mood = presence === "working" || presence === "attention" ? presence : "awake";

  return (
    <div
      data-w9-bot-banner="true"
      className="relative z-20 shrink-0 border-border/60 border-b bg-background/95 backdrop-blur-sm select-none"
    >
      <div className="relative mx-auto flex max-w-3xl flex-col items-center justify-center gap-1 px-4 pt-2 pb-3 text-center">
        <PixelAvatar look={look} mood={mood} className="size-14 shrink-0" />
        <div className="min-w-0 max-w-md space-y-0.5">
          <h2 className="truncate font-semibold text-base tracking-tight text-foreground" dir="auto">
            {thread.title}
          </h2>
          {role ? (
            <p className="truncate text-muted-foreground text-xs" dir="auto">
              {role}
            </p>
          ) : null}
        </div>

        {directChat.gatewayState === "offline" ? (
          <div className="absolute right-3 bottom-2.5 flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void directChat.reload()}
              title={directChat.gatewayError ?? "CLIProxyAPI 网关离线"}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-red-500/35 bg-red-500/10 px-2.5 text-[11px] font-medium text-red-600 transition-colors hover:bg-red-500/15 dark:text-red-400"
            >
              <RefreshCwIcon className="size-3" />
              <span>直连离线</span>
            </button>
          </div>
        ) : null}
      </div>
      <ApprovalBannerTray sessionKey={thread.id} className="mx-auto w-full max-w-3xl px-4 pb-2.5" />
    </div>
  );
}
