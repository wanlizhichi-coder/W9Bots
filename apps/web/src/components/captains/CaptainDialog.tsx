import { useAtomValue } from "@effect/atom-react";
import {
  clampManagedRuntimeMode,
  type EnvironmentId,
  type ModelSelection,
  type ProjectIconColor,
  resolveEnvironmentMachineKind,
  type ThreadId,
} from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { type KeyboardEvent, type ReactNode, useRef, useState } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { ThreadGroupIcon } from "../ProjectFavicon";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useScratchProject } from "../../hooks/useScratchProject";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { providerInstanceEntriesFor } from "../../providerInstances";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useManagedPolicy } from "../../state/managedPolicy";
import { providersIgnoringCheckedAtAtom } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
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
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { cn } from "~/lib/utils";
import { captainDefaultModel, isDisallowedBotModel } from "./defaultModel";
import {
  type Captain,
  cleanLabel,
  type CaptainLook,
  MAX_ROLE_LENGTH,
  MAX_SECTION_LENGTH,
  sectionKeyOf,
} from "./captains.logic";
import { PixelAvatar, spriteFor } from "./PixelAvatar";
import {
  isRoutineValid,
  LOCALIZED_DEFAULT_ROUTINE,
  RoutineFields,
  useScheduleLabel,
} from "./RoutineFields";
import { type RoutineDraft, routineSchedule } from "./routines";
import { BLOOM_COLOR_MAP, BLOOM_PICKER_COLORS, LOOK_COLORS, SPRITES } from "./sprites";
import { type Starter, STARTERS } from "./starters";
import { useCaptainActions } from "./useCaptainActions";

const NO_PROJECT = "none";
const PLACE_TILE = "tile";
const PLACE_ROW = "row";
const IN_SECTION = "section:";

function useImeFormGuard() {
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  return {
    isComposing: () => composingRef.current,
    formProps: {
      onCompositionStart: () => {
        composingRef.current = true;
      },
      onCompositionEnd: () => {
        composingRef.current = false;
        lastCompositionEndAtRef.current = Date.now();
      },
      onKeyDown: (event: KeyboardEvent<HTMLFormElement>) => {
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
      },
    },
  };
}

function Field(props: { label: string; htmlFor?: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={props.htmlFor}>{props.label}</Label>
      {props.children}
      {props.hint ? <p className="text-muted-foreground text-xs">{props.hint}</p> : null}
    </div>
  );
}

const COLORS = Object.entries(LOOK_COLORS) as ReadonlyArray<[ProjectIconColor, string]>;

const randomLook = (): CaptainLook => ({
  name: SPRITES[Math.floor(Math.random() * SPRITES.length)]!.icon,
  color: BLOOM_PICKER_COLORS[Math.floor(Math.random() * BLOOM_PICKER_COLORS.length)]!.color,
});

function LookPicker(props: { look: CaptainLook; onChange: (look: CaptainLook) => void }) {
  const { look, onChange } = props;
  const chosen = spriteFor(look.name);
  const chosenPalette = BLOOM_COLOR_MAP[look.color] ?? "aurora";
  return (
    <div className="flex items-center gap-4">
      <PixelAvatar look={look} className="size-18" />
      <div className="grid min-w-0 gap-2.5">
        <div role="group" aria-label="头像样式" className="flex flex-wrap gap-0.5">
          {SPRITES.map(({ icon }, index) => (
            <button
              key={icon}
              type="button"
              title={`头像 ${index + 1}`}
              aria-label={`头像 ${index + 1}`}
              aria-pressed={chosen === icon}
              onClick={() => onChange({ ...look, name: icon })}
              className="cursor-pointer rounded-lg p-1 hover:bg-accent aria-pressed:bg-accent aria-pressed:ring-1 aria-pressed:ring-foreground/30"
            >
              <PixelAvatar look={{ name: icon, color: look.color }} className="size-7" />
            </button>
          ))}
        </div>
        <div role="group" aria-label="头像配色" className="flex flex-wrap gap-1.5 px-1">
          {BLOOM_PICKER_COLORS.map(({ color, palette, swatch }, index) => (
            <button
              key={color}
              type="button"
              title={`配色 ${index + 1}`}
              aria-label={`配色 ${index + 1}`}
              aria-pressed={chosenPalette === palette}
              onClick={() => onChange({ ...look, color })}
              className="group/swatch size-5 cursor-pointer rounded-full border border-transparent p-0.5 aria-pressed:border-foreground"
            >
              <span className="block size-full rounded-full" style={{ background: swatch }} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Creates a captain, edits `captain`, or makes a captain of `promote`. */
export function CaptainDialog(props: {
  readonly captain: Captain | null;
  /** An ordinary thread that becomes a captain. */
  readonly promote: EnvironmentThreadShell | null;
  readonly section: string | null;
  readonly sections: ReadonlyArray<string>;
  readonly tileCount: number;
  /** When mounted in the compact BloomBotDock, keep every bot as a top tile without section controls. */
  readonly dockOnly?: boolean;
  readonly initialEnvironmentId: EnvironmentId | null;
  readonly onClose: () => void;
  readonly onCreated: (environmentId: EnvironmentId, threadId: ThreadId) => void;
}) {
  const { captain, promote: promoted } = props;
  const isNew = captain === null && promoted === null;
  const { create, edit, promote } = useCaptainActions();
  const environments = useEnvironments().environments.filter(
    (entry) => entry.connection.phase === "connected" && entry.serverConfig !== null,
  );
  const [environmentId, setEnvironmentId] = useState(props.initialEnvironmentId);
  const environment =
    environments.find((entry) => entry.environmentId === environmentId) ?? environments[0];

  const [name, setName] = useState((captain?.thread ?? promoted)?.title ?? "");
  const [role, setRole] = useState(captain?.role ?? "");
  const [job, setJob] = useState("");
  const [look, setLook] = useState<CaptainLook>(() => captain?.look ?? randomLook());
  const [routine, setRoutine] = useState<RoutineDraft | null>(null);
  const labelOf = useScheduleLabel();
  const initialSection = captain ? captain.section : props.section;
  const [place, setPlace] = useState(
    props.dockOnly
      ? PLACE_TILE
      : initialSection !== null
        ? `${IN_SECTION}${initialSection}`
        : (captain ? captain.tile : props.tileCount < 3)
          ? PLACE_TILE
          : PLACE_ROW,
  );
  const [projectId, setProjectId] = useState(NO_PROJECT);
  const [picked, setPicked] = useState<ModelSelection | null>(null);
  const [busy, setBusy] = useState(false);
  const ime = useImeFormGuard();

  const { scratchWorkspaceRootFor } = useScratchProject();
  const canSkipProject =
    environment !== undefined && scratchWorkspaceRootFor(environment.environmentId) !== null;
  const allProjects = useProjects();
  const projects = allProjects.filter(
    (project) =>
      project.environmentId === environment?.environmentId &&
      !project.isScratch &&
      project.archivedAt == null,
  );
  const project = projects.find((candidate) => candidate.id === projectId) ?? null;

  const settingsId = environment?.environmentId ?? ("" as EnvironmentId);
  const settings = useEnvironmentSettings(settingsId);
  const providers = useAtomValue(providersIgnoringCheckedAtAtom(settingsId));
  const policy = useManagedPolicy(settingsId);
  const rawEntries = providerInstanceEntriesFor(providers, settings, project?.id ?? null);
  const entries = rawEntries.map((entry) => ({
    ...entry,
    models: entry.models.filter((model) => !isDisallowedBotModel(model.slug)),
  }));
  const selection =
    picked &&
    !isDisallowedBotModel(picked.model) &&
    entries.some(
      (entry) =>
        entry.instanceId === picked.instanceId &&
        entry.enabled &&
        entry.models.some((model) => model.slug === picked.model),
    )
      ? picked
      : captainDefaultModel(settings, project, entries);

  const startFrom = (starter: Starter) => {
    setName(starter.name);
    setRole(starter.role);
    setLook(starter.look);
    setJob(starter.job);
    setRoutine(starter.routine);
  };

  const cleanName = cleanLabel(name, 80);
  const ready =
    !busy &&
    cleanName !== null &&
    (!isNew ||
      (environment !== undefined &&
        selection !== null &&
        job.trim().length > 0 &&
        (routine === null || isRoutineValid(routine)) &&
        (project !== null || canSkipProject)));

  const submit = async () => {
    if (!ready || cleanName === null) return;
    const traits = {
      name: cleanName,
      role: role.trim(),
      look,
      tile: place === PLACE_TILE,
      section: place.startsWith(IN_SECTION) ? place.slice(IN_SECTION.length) : null,
    };
    setBusy(true);
    if (captain) {
      if (await edit(captain, traits)) props.onClose();
      else setBusy(false);
      return;
    }
    if (promoted) {
      const home = environments.find((entry) => entry.environmentId === promoted.environmentId);
      const place = allProjects.find(
        (candidate) =>
          candidate.id === promoted.projectId && candidate.environmentId === promoted.environmentId,
      );
      const made = await promote(promoted, traits, {
        job: job.trim(),
        machine: home?.label ?? "本机",
        project: place && !place.isScratch ? place.title : null,
      });
      if (made) props.onClose();
      else setBusy(false);
      return;
    }
    if (!environment || !selection) return;
    const threadId = await create({
      ...traits,
      job: job.trim(),
      environmentId: environment.environmentId,
      machine: environment.label,
      project,
      modelSelection: selection,
      routine: routine && { draft: routine, label: labelOf(routineSchedule(routine)) },
      runtimeMode:
        clampManagedRuntimeMode(policy, settings.defaultRuntimeMode) ?? settings.defaultRuntimeMode,
    });
    if (threadId === null) {
      setBusy(false);
      return;
    }
    props.onClose();
    props.onCreated(environment.environmentId, threadId);
  };

  const placeLabel = (value: string) =>
    value === PLACE_TILE
      ? "顶部大卡片"
      : value === PLACE_ROW
        ? "顶部列表"
        : value.slice(IN_SECTION.length);

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) props.onClose();
      }}
    >
      <DialogPopup className="sm:max-w-lg">
        <form
          className="flex min-h-0 flex-col"
          {...ime.formProps}
          onSubmit={(event) => {
            event.preventDefault();
            if (ime.isComposing()) return;
            void submit();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.dockOnly
                ? captain
                  ? "编辑 Bot"
                  : "新建 Bot"
                : captain
                  ? "编辑 Bot"
                  : promoted
                    ? "将此会话设为 Bot"
                    : "新建 Bot"}
            </DialogTitle>
            {captain ? null : (
              <DialogDescription>
                {props.dockOnly
                  ? "选择运行机器、项目、模型与 Bloom 头像，创建一个常驻 Bot。"
                  : "这是一个有明确职责的常驻 Bot，会自行创建并管理相关会话。"}
              </DialogDescription>
            )}
          </DialogHeader>
          <DialogPanel>
            <fieldset disabled={busy} className="grid min-w-0 gap-4">
              {isNew ? (
                <div role="group" aria-label="从模板开始" className="flex flex-wrap gap-1.5">
                  {STARTERS.map((starter) => (
                    <button
                      key={starter.name}
                      type="button"
                      aria-pressed={job === starter.job}
                      onClick={() => startFrom(starter)}
                      className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-border py-1 ps-1.5 pe-2.5 text-xs outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring aria-pressed:border-foreground/40 aria-pressed:bg-accent"
                    >
                      <PixelAvatar look={starter.look} className="size-5" />
                      {starter.label}
                    </button>
                  ))}
                </div>
              ) : null}
              <LookPicker look={look} onChange={setLook} />
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="名称" htmlFor="captain-name">
                  <Input
                    id="captain-name"
                    dir="auto"
                    autoFocus
                    maxLength={80}
                    placeholder="例如：市场运营"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                  />
                </Field>
                <Field label="角色职责" htmlFor="captain-role">
                  <Input
                    id="captain-role"
                    dir="auto"
                    maxLength={MAX_ROLE_LENGTH}
                    placeholder="例如：活动与发布"
                    value={role}
                    onChange={(event) => setRole(event.target.value)}
                  />
                </Field>
              </div>
              {captain ? null : (
                <Field label={isNew ? "工作目标" : "工作目标（可选）"} htmlFor="captain-job">
                  <Textarea
                    id="captain-job"
                    dir="auto"
                    rows={4}
                    placeholder="这个 Bot 负责什么，以及怎样算做好。"
                    value={job}
                    onChange={(event) => setJob(event.target.value)}
                  />
                  {promoted ? (
                    <p className="text-muted-foreground text-xs">
                      填写工作目标后，这个会话会了解如何管理成员、定时任务和侧边栏。
                    </p>
                  ) : null}
                </Field>
              )}
              {isNew ? (
                <>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label="运行机器" htmlFor="captain-machine">
                      <Select
                        value={environment?.environmentId ?? ""}
                        onValueChange={(next) => {
                          setEnvironmentId(next as EnvironmentId);
                          setProjectId(NO_PROJECT);
                          setPicked(null);
                        }}
                      >
                        <SelectTrigger id="captain-machine">
                          <SelectValue>{environment?.label ?? "未连接机器"}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          {environments.map((entry) => (
                            <SelectItem
                              key={entry.environmentId}
                              value={entry.environmentId}
                              label={entry.label}
                            >
                              <span className="flex items-center gap-2">
                                <EnvironmentMachineIcon
                                  kind={resolveEnvironmentMachineKind(entry.serverConfig)}
                                  className="size-4"
                                />
                                {entry.label}
                              </span>
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>
                    <Field
                      label="项目"
                      htmlFor="captain-project"
                      {...(project === null &&
                      STARTERS.some((starter) => starter.needsProject && starter.job === job)
                        ? { hint: "选择它负责的项目。" }
                        : {})}
                    >
                      <Select
                        value={project?.id ?? NO_PROJECT}
                        onValueChange={(next) => setProjectId(next ?? NO_PROJECT)}
                      >
                        <SelectTrigger id="captain-project">
                          <SelectValue>{project?.title ?? "不绑定项目，使用独立文件夹"}</SelectValue>
                        </SelectTrigger>
                        <SelectPopup>
                          <SelectItem value={NO_PROJECT} disabled={!canSkipProject}>
                            不绑定项目，使用独立文件夹
                          </SelectItem>
                          {projects.map((candidate) => (
                            <SelectItem key={candidate.id} value={candidate.id}>
                              {candidate.title}
                            </SelectItem>
                          ))}
                        </SelectPopup>
                      </Select>
                    </Field>
                  </div>
                  <Field label="模型">
                    {environment && selection ? (
                      <div className="flex">
                        <ProviderModelPicker
                          environmentId={environment.environmentId}
                          disabled={busy}
                          activeInstanceId={selection.instanceId}
                          model={selection.model}
                          lockedProvider={null}
                          instanceEntries={entries}
                          modelOptionsByInstance={
                            new Map(
                              [
                                ...getCustomModelOptionsByInstance(
                                  settings,
                                  providers,
                                  selection.instanceId,
                                  selection.model,
                                ),
                              ].map(([id, options]) => [
                                id,
                                options.filter((opt) => !isDisallowedBotModel(opt.slug)),
                              ]),
                            )
                          }
                          isComposerOwned={false}
                          onInstanceModelChange={(instanceId, model) => {
                            if (!isDisallowedBotModel(model))
                              setPicked(createModelSelection(instanceId, model));
                          }}
                        />
                      </div>
                    ) : (
                      <p className="text-destructive text-sm">
                        这台机器暂无已登录的模型服务。
                      </p>
                    )}
                  </Field>
                  <Field label="定时任务" htmlFor="captain-routine">
                    <RoutineFields
                      id="captain-routine"
                      none
                      value={routine}
                      fallback={LOCALIZED_DEFAULT_ROUTINE}
                      onChange={setRoutine}
                    />
                  </Field>
                </>
              ) : null}
              {props.dockOnly ? null : (
                <Field label="显示位置" htmlFor="captain-place">
                  <Select value={place} onValueChange={(next) => next && setPlace(next)}>
                    <SelectTrigger id="captain-place">
                      <SelectValue>{placeLabel(place)}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      {[
                        PLACE_TILE,
                        PLACE_ROW,
                        ...props.sections.map((name) => `${IN_SECTION}${name}`),
                      ].map((value) => (
                        <SelectItem key={value} value={value}>
                          {placeLabel(value)}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </Field>
              )}
              {captain ? (
                <p className="text-muted-foreground text-xs">
                  如需修改 Bot 的工作目标，请直接在对话中告诉它。
                </p>
              ) : isNew && environment && !settings.threadGroupsEnabled ? (
                <p className="text-muted-foreground text-xs">
                  这会在 {environment.label} 开启线程分组（设置 → 实验功能），让 Bot 的会话归在一起。
                </p>
              ) : null}
            </fieldset>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" disabled={busy} onClick={props.onClose}>
              取消
            </Button>
            <Button type="submit" disabled={!ready}>
              {captain ? "保存" : busy ? "处理中…" : promoted ? "设为 Bot" : "新建 Bot"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

const SECTION_ICONS = [
  "rocket",
  "telescope",
  "handshake",
  "flask-conical",
  "megaphone",
  "clapperboard",
  "palette",
  "code",
  "bug",
  "wrench",
  "chart-column",
  "wallet",
  "graduation-cap",
  "heart",
  "house",
  "star",
  "zap",
];

/** Creates a section, or edits the name, icon and color of `current`. */
export function SectionDialog(props: {
  readonly current: { readonly name: string; readonly icon: CaptainLook | undefined } | null;
  readonly taken: ReadonlyArray<string>;
  readonly onSubmit: (name: string, icon: CaptainLook | undefined) => void;
  readonly onClose: () => void;
}) {
  const { current } = props;
  const [name, setName] = useState(current?.name ?? "");
  const [icon, setIcon] = useState(current?.icon);
  const ime = useImeFormGuard();
  const color = icon?.color ?? "blue";
  const clean = cleanLabel(name, MAX_SECTION_LENGTH);
  const duplicate =
    clean !== null &&
    sectionKeyOf(clean) !== sectionKeyOf(current?.name ?? "") &&
    props.taken.some((name) => sectionKeyOf(name) === sectionKeyOf(clean));
  const icons =
    icon && !SECTION_ICONS.includes(icon.name) ? [icon.name, ...SECTION_ICONS] : SECTION_ICONS;
  const swatch =
    "cursor-pointer rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring";
  return (
    <Dialog open onOpenChange={(open) => !open && props.onClose()}>
      <DialogPopup className="sm:max-w-sm">
        <form
          className="flex min-h-0 flex-col"
          {...ime.formProps}
          onSubmit={(event) => {
            event.preventDefault();
            if (ime.isComposing() || clean === null || duplicate) return;
            props.onSubmit(clean, icon);
            props.onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle>{current === null ? "新建分组" : "编辑分组"}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div
              className="mb-4 flex h-8 items-center gap-2"
              style={{ color: icon ? LOOK_COLORS[color] : undefined }}
            >
              {icon ? (
                <ThreadGroupIcon icon={{ kind: "lucide", ...icon }} className="size-4 shrink-0" />
              ) : null}
              <span className="truncate font-semibold text-xs uppercase tracking-widest" dir="auto">
                {clean ?? "分组"}
              </span>
              <span className="h-px flex-1 bg-current opacity-30" />
            </div>
            <Input
              aria-label="分组名称"
              dir="auto"
              autoFocus
              maxLength={MAX_SECTION_LENGTH}
              placeholder="例如：增长"
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
            {duplicate ? (
              <p className="text-destructive text-xs">该分组已存在。</p>
            ) : null}
            <div role="group" aria-label="图标" className="grid grid-cols-9 gap-1">
              <button
                type="button"
                aria-pressed={icon === undefined}
                aria-label="无图标"
                onClick={() => setIcon(undefined)}
                className={cn(swatch, "h-8 text-xs aria-pressed:bg-accent hover:bg-accent")}
              >
                无
              </button>
              {icons.map((entry, index) => (
                <button
                  key={entry}
                  type="button"
                  aria-label={`图标 ${index + 1}`}
                  aria-pressed={icon?.name === entry}
                  onClick={() => setIcon({ name: entry, color })}
                  className={cn(
                    swatch,
                    "flex h-8 items-center justify-center aria-pressed:bg-accent hover:bg-accent",
                  )}
                >
                  <ThreadGroupIcon
                    icon={{ kind: "lucide", name: entry, color }}
                    className="size-4"
                  />
                </button>
              ))}
            </div>
            <div role="group" aria-label="颜色" className="flex flex-wrap gap-1.5">
              {COLORS.map(([entry, hex], index) => (
                <button
                  key={entry}
                  type="button"
                  aria-label={`颜色 ${index + 1}`}
                  aria-pressed={icon?.color === entry}
                  onClick={() => setIcon({ name: icon?.name ?? SECTION_ICONS[0]!, color: entry })}
                  className="size-4.5 cursor-pointer rounded-full p-0.5 outline-none ring-foreground focus-visible:ring-2 aria-pressed:ring-1"
                >
                  <span className="block size-full rounded-full" style={{ backgroundColor: hex }} />
                </button>
              ))}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={props.onClose}>
              取消
            </Button>
            <Button type="submit" disabled={clean === null || duplicate}>
              {current === null ? "新建分组" : "保存"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
