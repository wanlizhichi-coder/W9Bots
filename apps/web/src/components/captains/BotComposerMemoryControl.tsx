import { BrainIcon, PlusIcon, Trash2Icon, XIcon } from "lucide-react";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { toastManager } from "../ui/toast";
import type { BotDirectChatController } from "./useBotDirectChat";

export interface BotComposerMemoryControlProps {
  readonly directChat: BotDirectChatController;
}

interface PopoverCoords {
  readonly left: number;
  readonly bottom: number;
}

const POPOVER_WIDTH_PX = 320;
const VIEWPORT_MARGIN_PX = 12;

/**
 * Native-styled Bot Memory control mounted inside ChatComposer's footer bar.
 * Opens an upward-anchored popover right above the composer so users can view,
 * add, delete memories, or clear chat history without cluttering the top hero.
 */
export function BotComposerMemoryControl(props: BotComposerMemoryControlProps) {
  const { directChat } = props;
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [addingMemory, setAddingMemory] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearingHistory, setClearingHistory] = useState(false);

  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const memoryCount = directChat.memory.length;

  const updateCoords = useCallback(() => {
    const el = triggerRef.current;
    if (!el || typeof window === "undefined") return;
    const rect = el.getBoundingClientRect();
    const maxLeft = Math.max(
      VIEWPORT_MARGIN_PX,
      window.innerWidth - POPOVER_WIDTH_PX - VIEWPORT_MARGIN_PX,
    );
    const left = Math.max(VIEWPORT_MARGIN_PX, Math.min(rect.left, maxLeft));
    const bottom = Math.max(VIEWPORT_MARGIN_PX, window.innerHeight - rect.top + 8);
    setCoords({ left, bottom });
  }, []);

  // Reset transient state when switching Bots.
  useEffect(() => {
    setOpen(false);
    setMemoryDraft("");
    setConfirmClear(false);
  }, [directChat.botKey]);

  useLayoutEffect(() => {
    if (!open) return;
    updateCoords();
  }, [open, updateCoords, memoryCount]);

  useEffect(() => {
    if (!open) return;
    const onWindowChange = () => updateCoords();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) {
        return;
      }
      setOpen(false);
      setConfirmClear(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        setConfirmClear(false);
        triggerRef.current?.focus();
      }
    };
    window.addEventListener("resize", onWindowChange);
    window.addEventListener("scroll", onWindowChange, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("resize", onWindowChange);
      window.removeEventListener("scroll", onWindowChange, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open, updateCoords]);

  useEffect(() => {
    if (!open) return;
    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const handleToggle = useCallback(() => {
    setConfirmClear(false);
    setOpen((curr) => !curr);
  }, []);

  const handleAddMemory = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      const fact = memoryDraft.trim();
      if (!fact || addingMemory) return;
      setAddingMemory(true);
      try {
        await directChat.addMemoryFact(fact);
        setMemoryDraft("");
      } catch (err) {
        toastManager.add({
          type: "error",
          title: "添加记忆失败",
          description:
            err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
        });
      } finally {
        setAddingMemory(false);
      }
    },
    [addingMemory, directChat, memoryDraft],
  );

  const handleConfirmClearHistory = useCallback(async () => {
    if (clearingHistory) return;
    setClearingHistory(true);
    try {
      await directChat.clearHistory();
      setConfirmClear(false);
      setOpen(false);
    } catch (err) {
      toastManager.add({
        type: "error",
        title: "清空对话失败",
        description:
          err instanceof Error && err.message.trim() ? err.message.trim() : "对话服务已离线",
      });
    } finally {
      setClearingHistory(false);
    }
  }, [clearingHistory, directChat]);

  const popoverNode =
    open && coords && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popoverRef}
            role="dialog"
            aria-label="Bot 记忆"
            data-w9-memory-drawer="true"
            style={{
              left: `${coords.left}px`,
              bottom: `${coords.bottom}px`,
              width: `min(${POPOVER_WIDTH_PX}px, calc(100vw - ${VIEWPORT_MARGIN_PX * 2}px))`,
            }}
            className="fixed z-50 rounded-xl border border-border/80 bg-popover p-3 text-left text-popover-foreground shadow-lg select-text"
          >
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <BrainIcon className="size-3.5 text-muted-foreground" />
                <span className="font-medium text-xs text-foreground">记忆</span>
                {memoryCount > 0 ? (
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {memoryCount} 条
                  </span>
                ) : null}
              </div>
              <button
                type="button"
                aria-label="关闭记忆面板"
                onClick={() => {
                  setOpen(false);
                  setConfirmClear(false);
                }}
                className="inline-flex size-5 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <XIcon className="size-3.5" />
              </button>
            </div>

            <form
              onSubmit={(event) => void handleAddMemory(event)}
              className="mb-2 flex items-center gap-1.5"
            >
              <input
                ref={inputRef}
                type="text"
                value={memoryDraft}
                onChange={(event) => setMemoryDraft(event.target.value)}
                placeholder="添加一条记忆…"
                aria-label="新增记忆"
                className="h-7 min-w-0 flex-1 rounded-lg border border-border/70 bg-background px-2.5 text-xs text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-foreground/30"
              />
              <button
                type="submit"
                disabled={!memoryDraft.trim() || addingMemory}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-foreground px-2.5 font-medium text-background text-xs transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <PlusIcon className="size-3" />
                <span>{addingMemory ? "添加中…" : "添加"}</span>
              </button>
            </form>

            {memoryCount > 0 ? (
              <ul className="max-h-52 space-y-1 overflow-y-auto pr-0.5">
                {directChat.memory.map((fact, idx) => (
                  <li
                    key={`${idx}-${fact.slice(0, 20)}`}
                    className="group flex items-start justify-between gap-2 rounded-lg px-2 py-1 text-xs transition-colors hover:bg-accent/60"
                  >
                    <span className="min-w-0 flex-1 break-words text-foreground/90" dir="auto">
                      {fact}
                    </span>
                    <button
                      type="button"
                      aria-label="删除记忆"
                      title="删除这条记忆"
                      onClick={() => void directChat.removeMemoryFact(idx)}
                      className="mt-0.5 inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded text-muted-foreground/70 transition-colors hover:bg-destructive/10 hover:text-destructive"
                    >
                      <XIcon className="size-3" />
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="px-1 py-2 text-muted-foreground text-xs">还没有记忆</p>
            )}

            <div className="mt-2 flex items-center justify-end gap-2 border-border/60 border-t pt-2">
              {confirmClear ? (
                <div className="flex items-center gap-1.5 text-xs">
                  <span className="text-muted-foreground">确认清空全部对话？</span>
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => void handleConfirmClearHistory()}
                    className="h-6 cursor-pointer rounded-md bg-destructive px-2 font-medium text-destructive-foreground text-[11px] transition-opacity hover:opacity-90 disabled:opacity-50"
                  >
                    {clearingHistory ? "清空中…" : "确认清空"}
                  </button>
                  <button
                    type="button"
                    disabled={clearingHistory}
                    onClick={() => setConfirmClear(false)}
                    className="h-6 cursor-pointer rounded-md border border-border/70 px-2 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  data-w9-clear-history-trigger="true"
                  onClick={() => setConfirmClear(true)}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
                >
                  <Trash2Icon className="size-3" />
                  <span>清空对话</span>
                </button>
              )}
            </div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-w9-memory-toggle="true"
        data-w9-composer-memory-trigger="true"
        aria-expanded={open}
        aria-haspopup="dialog"
        title={memoryCount > 0 ? `Bot 记忆（${memoryCount} 条）` : "Bot 记忆"}
        onClick={handleToggle}
        className={cn(
          "relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-(--control-radius) border border-transparent px-1.75 font-normal text-sm outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:h-6 sm:text-xs",
          open
            ? "bg-accent text-foreground"
            : "text-foreground/70 dark:text-muted-foreground",
        )}
      >
        <BrainIcon className="size-3.5 shrink-0" />
        <span>记忆</span>
        {memoryCount > 0 ? (
          <span className="text-[11px] opacity-75 tabular-nums">{memoryCount}</span>
        ) : null}
      </button>
      {popoverNode}
    </>
  );
}
