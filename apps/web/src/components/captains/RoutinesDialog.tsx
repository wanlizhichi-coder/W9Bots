/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import { PauseIcon, PlayIcon, SkipForwardIcon, Trash2Icon } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import { ScheduledRelativeLabel } from "../settings/ScheduledRelativeLabel";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import type { Captain } from "./captains.logic";
import { PixelAvatar } from "./PixelAvatar";
import {
  isRoutineValid,
  LOCALIZED_DEFAULT_ROUTINE,
  RoutineFields,
  useScheduleLabel,
} from "./RoutineFields";
import { isLive, type Routine, type RoutineDraft, routinesOf, useRoutines } from "./routines";
import { useCaptainActions } from "./useCaptainActions";

/** When a routine runs, and when next. */
function RoutineTiming({ routine }: { routine: Routine }) {
  const labelOf = useScheduleLabel();
  const { task, timeZone } = routine;
  return (
    <>
      {labelOf(task.schedule, timeZone, task.nextRunAt)}
      {!isLive(task) ? (
        ` · ${task.blockedByPolicy ?? "已暂停"}`
      ) : task.nextRunAt === null ? null : (
        <>
          {" · "}
          <ScheduledRelativeLabel value={task.nextRunAt} />
        </>
      )}
    </>
  );
}

/** A captain's schedule: what it does without being asked. */
export function RoutinesDialog(props: { readonly captain: Captain; readonly onClose: () => void }) {
  const { thread, look } = props.captain;
  const routines = routinesOf(useRoutines([thread.environmentId]), thread);
  const { addRoutine, runRoutine, toggleRoutine, deleteRoutine } = useCaptainActions();
  const [draft, setDraft] = useState<RoutineDraft>(LOCALIZED_DEFAULT_ROUTINE);
  const [busy, setBusy] = useState(false);
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const act = async (work: Promise<boolean>) => {
    setBusy(true);
    const done = await work;
    setBusy(false);
    return done;
  };
  const control = (label: string, icon: ReactNode, go: () => void) => (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      title={label}
      aria-label={label}
      disabled={busy}
      onClick={go}
    >
      {icon}
    </Button>
  );
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2.5">
              <PixelAvatar look={look} className="size-7" />
              {thread.title}
            </span>
          </DialogTitle>
          <DialogDescription>
            定时任务会在这个 Bot 的会话中运行，因此它能记住上次做过什么。
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ul className="grid grid-cols-1 gap-1">
            {routines.map((routine) => {
              const { task } = routine;
              return (
                <li key={task.id} className="flex items-center gap-1 rounded-lg border px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm" dir="auto">
                      {task.prompt}
                    </p>
                    <p className="truncate text-muted-foreground text-xs">
                      <RoutineTiming routine={routine} />
                    </p>
                  </div>
                  {control(
                    "立即运行",
                    <SkipForwardIcon className="size-3.5" />,
                    () => void act(runRoutine(routine)),
                  )}
                  {control(
                    task.enabled ? "暂停" : "继续",
                    task.enabled ? (
                      <PauseIcon className="size-3.5" />
                    ) : (
                      <PlayIcon className="size-3.5" />
                    ),
                    () => void act(toggleRoutine(routine)),
                  )}
                  {control(
                    "删除定时任务",
                    <Trash2Icon className="size-3.5" />,
                    () => void act(deleteRoutine(routine)),
                  )}
                </li>
              );
            })}
            {routines.length === 0 ? (
              <li className="py-2 text-muted-foreground text-sm">暂无定时任务。</li>
            ) : null}
          </ul>
          <form
            id="new-routine"
            className="mt-4 grid grid-cols-1 gap-2 border-t pt-4"
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
            }}
            onKeyDown={(event: KeyboardEvent<HTMLFormElement>) => {
              if (event.target instanceof HTMLTextAreaElement) return;
              if (
                event.key === "Enter" &&
                (composingRef.current ||
                  event.nativeEvent.isComposing ||
                  event.keyCode === 229 ||
                  Date.now() - lastCompositionEndAtRef.current < 50)
              ) {
                event.preventDefault();
              }
            }}
            onSubmit={(event) => {
              event.preventDefault();
              if (composingRef.current || busy || !isRoutineValid(draft)) return;
              void act(addRoutine(thread, { ...draft, prompt: draft.prompt.trim() }));
            }}
          >
            <p className="font-medium text-sm">新建定时任务</p>
            <RoutineFields
              id="routine-cadence"
              none={false}
              value={draft}
              fallback={LOCALIZED_DEFAULT_ROUTINE}
              onChange={(next) => next && setDraft(next)}
            />
            <p className="text-muted-foreground text-xs">
              也可以直接在对话中告诉 {thread.title} 何时运行。
            </p>
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={props.onClose}>
            完成
          </Button>
          <Button type="submit" form="new-routine" disabled={busy || !isRoutineValid(draft)}>
            添加定时任务
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
