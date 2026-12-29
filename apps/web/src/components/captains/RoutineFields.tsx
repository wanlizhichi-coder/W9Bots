/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import type { ScheduledTaskSchedule } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { scheduleLabel } from "../settings/scheduledTasksSettings.logic";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { type Cadence, DEFAULT_ROUTINE, type RoutineDraft } from "./routines";

export const LOCALIZED_DEFAULT_ROUTINE: RoutineDraft = {
  ...DEFAULT_ROUTINE,
  prompt: "例行巡检：查看记录与相关线程，推进当前任务，只汇报有变化或需要我处理的事项。",
};

const WEEKDAY_LABELS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;
const weekdayLabel = (day: number): string => WEEKDAY_LABELS[day] ?? String(day);

const CADENCES: ReadonlyArray<{ readonly value: Cadence; readonly label: string }> = [
  { value: "weekdays", label: "每个工作日" },
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "hourly", label: "每隔几小时" },
];

/** "Weekdays at 9:00 AM", or "Every 4 hours" where the stock label counts minutes. */
export function useScheduleLabel() {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const m = useMessages();
  return (schedule: ScheduledTaskSchedule, timeZone?: string, runAt?: string | null): string => {
    const hours = schedule.type === "interval" ? schedule.everyMs / 3_600_000 : 0;
    if (hours >= 1 && Number.isInteger(hours)) return hours === 1 ? "每小时" : `每 ${hours} 小时`;
    return scheduleLabel(schedule, timestampFormat, timeZone, runAt, m);
  };
}

/** `none` adds a "No routine" choice, which `value: null` stands for. */
export function RoutineFields(props: {
  readonly id: string;
  readonly value: RoutineDraft | null;
  readonly fallback: RoutineDraft;
  readonly none: boolean;
  readonly onChange: (next: RoutineDraft | null) => void;
}) {
  const { id, value, onChange } = props;
  const [hoursText, setHoursText] = useState<string>(() =>
    String((value ?? props.fallback).everyHours),
  );
  const lastPushedHoursRef = useRef<number | null>(null);
  const currentHours = value?.everyHours;
  const isCleared = value === null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes controlled hours input with parent draft callback
  useEffect(() => {
    if (isCleared || currentHours === undefined) return;
    if (lastPushedHoursRef.current === currentHours) {
      lastPushedHoursRef.current = null;
      return;
    }
    setHoursText(currentHours >= 1 ? String(currentHours) : "");
  }, [currentHours, isCleared]);

  const patch = (change: Partial<RoutineDraft>) =>
    onChange({ ...(value ?? props.fallback), ...change });
  return (
    <div className="grid gap-2">
      <div className="flex gap-2">
        <Select
          value={value?.cadence ?? "none"}
          onValueChange={(next) =>
            next === "none" ? onChange(null) : patch({ cadence: next as Cadence })
          }
        >
          <SelectTrigger id={id} className="flex-1">
            <SelectValue>
              {CADENCES.find((cadence) => cadence.value === value?.cadence)?.label ??
                "不设置定时任务"}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {props.none ? <SelectItem value="none">不设置定时任务</SelectItem> : null}
            {CADENCES.map((cadence) => (
              <SelectItem key={cadence.value} value={cadence.value}>
                {cadence.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {value?.cadence === "weekly" ? (
          <Select
            value={String(value.weekday)}
            onValueChange={(next) => patch({ weekday: Number(next) })}
          >
            <SelectTrigger aria-label="星期" className="w-24">
              <SelectValue>{weekdayLabel(value.weekday)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {[1, 2, 3, 4, 5, 6, 0].map((day) => (
                <SelectItem key={day} value={String(day)}>
                  {weekdayLabel(day)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : null}
        {value === null ? null : value.cadence === "hourly" ? (
          <Input
            type="number"
            aria-label="执行间隔小时数"
            min={1}
            max={168}
            className="w-24"
            value={hoursText}
            onChange={(event) => {
              const raw = event.target.value;
              setHoursText(raw);
              const trimmed = raw.trim();
              if (!trimmed) {
                lastPushedHoursRef.current = 0;
                patch({ everyHours: 0 });
                return;
              }
              const parsed = Number(trimmed);
              const nextHours =
                Number.isFinite(parsed) && parsed >= 1 && parsed <= 168 ? parsed : 0;
              lastPushedHoursRef.current = nextHours;
              patch({ everyHours: nextHours });
            }}
          />
        ) : (
          <Input
            type="time"
            aria-label="执行时间"
            className="w-32"
            value={value.timeOfDay}
            onChange={(event) => patch({ timeOfDay: event.target.value })}
          />
        )}
      </div>
      {value === null ? null : (
        <Textarea
          aria-label="每次执行的内容"
          placeholder="填写每次定时运行时要让 Bot 执行的内容"
          dir="auto"
          rows={2}
          value={value.prompt}
          onChange={(event) => patch({ prompt: event.target.value })}
        />
      )}
    </div>
  );
}

export const isRoutineValid = (draft: RoutineDraft) =>
  draft.prompt.trim().length > 0 &&
  (draft.cadence === "hourly"
    ? Number.isFinite(draft.everyHours) && draft.everyHours >= 1 && draft.everyHours <= 168
    : /^\d{2}:\d{2}$/u.test(draft.timeOfDay));
