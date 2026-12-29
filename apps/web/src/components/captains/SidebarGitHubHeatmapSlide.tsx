/* oxlint-disable t3code/no-untranslated-copy -- W9 Chinese bot/captain UI copy kept out of stock 11-locale i18n catalogs */
import { memo, useEffect, useState, type FormEvent, type KeyboardEvent } from "react";

import { HeatmapGridBody } from "./ActivityHeatmapView";
import { HEATMAP_WEEKS, type HeatmapDay } from "./activityHeatmap.logic";
import {
  buildGitHubHeatmapModel,
  GITHUB_CACHE_STORAGE_KEY_PREFIX,
  GITHUB_CACHE_TTL_MS,
  GITHUB_USERNAME_STORAGE_KEY,
  githubDayTooltip,
  githubSummaryLabel,
  parseGitHubPayload,
  sanitizeGitHubUsername,
  type GitHubContributionEntry,
} from "./sidebarInsightCarousel.logic";

const PUBLIC_CONTRIBUTIONS_API = "https://github-contributions-api.jogruber.de/v4";
const FETCH_TIMEOUT_MS = 8_000;

interface CachedGitHubData {
  readonly savedAt: number;
  readonly entries: ReadonlyArray<GitHubContributionEntry>;
}

export interface SidebarGitHubDataState {
  readonly username: string | null;
  readonly entries: ReadonlyArray<GitHubContributionEntry> | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly source: "static" | "public-api" | "explicit" | null;
  readonly setUsername: (next: string) => boolean;
  readonly refresh: () => void;
}

function readStoredUsername(): string | null {
  try {
    if (typeof window === "undefined") return null;
    return sanitizeGitHubUsername(window.localStorage.getItem(GITHUB_USERNAME_STORAGE_KEY));
  } catch {
    return null;
  }
}

function writeStoredUsername(username: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (username === null) {
      window.localStorage.removeItem(GITHUB_USERNAME_STORAGE_KEY);
    } else {
      window.localStorage.setItem(GITHUB_USERNAME_STORAGE_KEY, username);
    }
  } catch {
    // Ignore storage unavailability (private browsing, quota).
  }
}

function readCachedEntries(username: string): ReadonlyArray<GitHubContributionEntry> | null {
  try {
    if (typeof window === "undefined") return null;
    const raw = window.localStorage.getItem(
      `${GITHUB_CACHE_STORAGE_KEY_PREFIX}${username.toLowerCase()}`,
    );
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedGitHubData>;
    if (typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > GITHUB_CACHE_TTL_MS) {
      return null;
    }
    const payload = parseGitHubPayload({ contributions: parsed.entries });
    return payload ? payload.entries : null;
  } catch {
    return null;
  }
}

function writeCachedEntries(
  username: string,
  entries: ReadonlyArray<GitHubContributionEntry>,
): void {
  try {
    if (typeof window === "undefined") return;
    const payload: CachedGitHubData = { savedAt: Date.now(), entries };
    window.localStorage.setItem(
      `${GITHUB_CACHE_STORAGE_KEY_PREFIX}${username.toLowerCase()}`,
      JSON.stringify(payload),
    );
  } catch {
    // Ignore quota failures.
  }
}

async function fetchJsonWithTimeout(url: string, signal: AbortSignal): Promise<unknown | null> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (!contentType.includes("json")) return null;
    return (await response.json()) as unknown;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Lazy GitHub contributions loader:
 * 1) Same-origin `/github-activity.json` when no explicit user override is set (zero CORS, zero Token).
 * 2) Public contributions API fallback with 1h localStorage caching when a username is configured.
 */
export function useGitHubContributions(options: {
  readonly enabled: boolean;
  readonly explicitEntries?: ReadonlyArray<GitHubContributionEntry> | undefined;
  readonly explicitUsername?: string | undefined;
}): SidebarGitHubDataState {
  const { enabled, explicitEntries, explicitUsername } = options;
  const [storedUsername, setStoredUsername] = useState<string | null>(readStoredUsername);
  const [staticUsername, setStaticUsername] = useState<string | null>(null);
  const [entries, setEntries] = useState<ReadonlyArray<GitHubContributionEntry> | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [source, setSource] = useState<"static" | "public-api" | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const setUsername = (raw: string): boolean => {
    const cleaned = sanitizeGitHubUsername(raw);
    if (cleaned === null) return false;
    setStoredUsername(cleaned);
    writeStoredUsername(cleaned);
    setError(null);
    return true;
  };

  const refresh = () => {
    if (storedUsername !== null) {
      try {
        window.localStorage.removeItem(
          `${GITHUB_CACHE_STORAGE_KEY_PREFIX}${storedUsername.toLowerCase()}`,
        );
      } catch {
        // Ignore storage error.
      }
    }
    setReloadNonce((n) => n + 1);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches GitHub contribution heatmap with AbortController cleanup
  useEffect(() => {
    if (!enabled || explicitEntries !== undefined) return;
    const controller = new AbortController();
    let active = true;

    const load = async () => {
      setLoading(true);
      setError(null);

      // Prefer same-origin static JSON unless user explicitly overrode the username.
      if (storedUsername === null) {
        const staticRaw = await fetchJsonWithTimeout("/github-activity.json", controller.signal);
        if (!active) return;
        const staticParsed = parseGitHubPayload(staticRaw);
        if (staticParsed !== null && staticParsed.entries.length > 0) {
          setStaticUsername(staticParsed.username);
          setEntries(staticParsed.entries);
          setSource("static");
          setLoading(false);
          return;
        }
        setEntries(null);
        setSource(null);
        setLoading(false);
        return;
      }

      const cached = reloadNonce === 0 ? readCachedEntries(storedUsername) : null;
      if (cached !== null) {
        setEntries(cached);
        setSource("public-api");
        setLoading(false);
        return;
      }

      const url = `${PUBLIC_CONTRIBUTIONS_API}/${encodeURIComponent(storedUsername)}?y=last`;
      const apiRaw = await fetchJsonWithTimeout(url, controller.signal);
      if (!active) return;
      const parsed = parseGitHubPayload(apiRaw);
      if (parsed !== null) {
        writeCachedEntries(storedUsername, parsed.entries);
        setEntries(parsed.entries);
        setSource("public-api");
        setError(null);
      } else {
        setEntries(null);
        setSource(null);
        setError("无法获取 GitHub 贡献记录");
      }
      setLoading(false);
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [enabled, explicitEntries, storedUsername, reloadNonce]);

  if (explicitEntries !== undefined) {
    return {
      username: explicitUsername ?? null,
      entries: explicitEntries,
      loading: false,
      error: null,
      source: "explicit",
      setUsername,
      refresh,
    };
  }

  return {
    username: storedUsername ?? staticUsername,
    entries,
    loading,
    error,
    source,
    setUsername,
    refresh,
  };
}

export interface SidebarGitHubSlideProps {
  readonly data: SidebarGitHubDataState;
  readonly anchor: Date;
  readonly todayKey: string;
  readonly isActive: boolean;
  readonly onShowTooltip: (text: string, cell: HTMLElement) => void;
  readonly onHideTooltip: () => void;
}

export function buildGitHubSlideSummary(
  data: SidebarGitHubDataState,
  anchor: Date,
): {
  readonly model: ReturnType<typeof buildGitHubHeatmapModel>;
  readonly metaLabel: string;
} {
  const model = buildGitHubHeatmapModel(data.entries ?? [], anchor);
  const metaLabel =
    data.entries !== null
      ? githubSummaryLabel(model.totalContributions)
      : data.loading
        ? "Loading…"
        : data.username
          ? `@${data.username}`
          : "Not set";
  return { model, metaLabel };
}

export const SidebarGitHubHeatmapSlide = memo(function SidebarGitHubHeatmapSlide({
  data,
  model,
  todayKey,
  isActive,
  editing: controlledEditing,
  onEditingChange,
  onShowTooltip,
  onHideTooltip,
}: Omit<SidebarGitHubSlideProps, "anchor"> & {
  readonly model: ReturnType<typeof buildGitHubHeatmapModel>;
  readonly editing?: boolean | undefined;
  readonly onEditingChange?: ((next: boolean) => void) | undefined;
}) {
  const [uncontrolledEditing, setUncontrolledEditing] = useState(false);
  const editing = controlledEditing ?? uncontrolledEditing;
  const setEditing = (next: boolean) => {
    if (onEditingChange !== undefined) {
      onEditingChange(next);
    } else {
      setUncontrolledEditing(next);
    }
  };
  const [draft, setDraft] = useState(data.username ?? "");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [prevEditSyncKey, setPrevEditSyncKey] = useState(`${editing}:${data.username ?? ""}`);
  const editSyncKey = `${editing}:${data.username ?? ""}`;
  if (editSyncKey !== prevEditSyncKey) {
    setPrevEditSyncKey(editSyncKey);
    if (editing) {
      setDraft(data.username ?? "");
      setValidationError(null);
    }
  }

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dismisses floating tooltip overlay when entering username edit mode
  useEffect(() => {
    if (editing) {
      onHideTooltip();
    }
  }, [editing, onHideTooltip]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!data.setUsername(draft)) {
      setValidationError("用户名格式无效");
      return;
    }
    setValidationError(null);
    setEditing(false);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.stopPropagation();
    } else if (event.key === "Escape" && editing) {
      event.stopPropagation();
      setEditing(false);
      setValidationError(null);
    }
  };

  const showSetup = editing || (data.entries === null && !data.loading);

  if (showSetup) {
    return (
      <div className="ah-gh-setup" data-github-setup="true">
        <form className="ah-gh-form" onSubmit={handleSubmit}>
          <input
            type="text"
            className="ah-gh-input"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              if (validationError !== null) setValidationError(null);
            }}
            onKeyDown={handleInputKeyDown}
            placeholder="GitHub 用户名"
            aria-label="GitHub 用户名"
            autoComplete="off"
            spellCheck={false}
            tabIndex={isActive ? 0 : -1}
          />
          <button type="submit" className="ah-gh-submit" tabIndex={isActive ? 0 : -1}>
            查看
          </button>
          {editing ? (
            <button
              type="button"
              className="ah-gh-cancel"
              tabIndex={isActive ? 0 : -1}
              onClick={() => {
                setEditing(false);
                setValidationError(null);
              }}
            >
              取消
            </button>
          ) : null}
        </form>
        {validationError || data.error ? (
          <div className="ah-gh-status ah-gh-status--error" role="alert">
            <span>{validationError ?? data.error}</span>
            {data.error && !editing ? (
              <button
                type="button"
                className="ah-gh-link"
                tabIndex={isActive ? 0 : -1}
                onClick={data.refresh}
              >
                重试
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <HeatmapGridBody
      days={model.days}
      todayKey={todayKey}
      gridAriaLabel={`GitHub contributions per day over the last ${HEATMAP_WEEKS} weeks, ${githubSummaryLabel(model.totalContributions)}`}
      tooltipForDay={(day: HeatmapDay) => githubDayTooltip(day)}
      isActive={isActive}
      onShowTooltip={onShowTooltip}
      onHideTooltip={onHideTooltip}
    />
  );
});
