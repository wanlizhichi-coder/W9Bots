import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { PreviewSessionSnapshot, ScopedThreadRef } from "@t3tools/contracts";

import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { readThreadPreviewState } from "../../previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import type { BotChatOpenBrowserContext, BotChatOutgoingImage } from "./botChatClient";

export const LIVE_BROWSER_CONTEXT_TTL_MS = 20_000;
const MAX_PREVIEW_CACHE_ENTRIES = 16;

export interface LiveOpenBrowserContextResult {
  readonly openBrowser: BotChatOpenBrowserContext | undefined;
  readonly contextImages: ReadonlyArray<BotChatOutgoingImage>;
}

const EMPTY_BROWSER_CONTEXT: LiveOpenBrowserContextResult = {
  openBrowser: undefined,
  contextImages: [],
};

export interface CachedLiveBrowserEntry {
  readonly openBrowser: BotChatOpenBrowserContext | undefined;
  readonly contextImages: ReadonlyArray<BotChatOutgoingImage>;
  readonly cachedAtMs: number;
  readonly imagesCachedAtMs: number | null;
  readonly runtimeTabId: string | null;
  readonly snapshotUrl: string;
  readonly screenshotAttempted: boolean;
}

interface InFlightReadEntry {
  readonly promise: Promise<LiveOpenBrowserContextResult>;
  readonly forceScreenshot: boolean | undefined;
  readonly promptNeedsVisualHint: boolean;
  readonly runtimeTabId: string | null;
  readonly snapshotUrl: string;
}

interface InFlightWarmEntry {
  readonly promise: Promise<LiveOpenBrowserContextResult>;
  readonly includeScreenshot: boolean;
  readonly runtimeTabId: string | null;
  readonly snapshotUrl: string;
}

const liveBrowserContextCache = new Map<string, CachedLiveBrowserEntry>();
const inFlightWarmByKey = new Map<string, InFlightWarmEntry>();
const inFlightReadByKey = new Map<string, InFlightReadEntry>();
const latestWriteSeqByKey = new Map<string, number>();

export function claimNextCacheWriteSeq(
  seqByKey: Map<string, number>,
  key: string,
): number {
  const next = (seqByKey.get(key) ?? 0) + 1;
  seqByKey.set(key, next);
  return next;
}

export function shouldCommitCacheWriteSeq(
  seqByKey: ReadonlyMap<string, number>,
  key: string,
  writeSeq: number,
): boolean {
  return seqByKey.get(key) === writeSeq;
}

function cacheKeyForThread(threadRef: ScopedThreadRef): string {
  return scopedThreadKey(threadRef);
}

function storeLiveBrowserCacheEntry(key: string, entry: CachedLiveBrowserEntry): void {
  if (liveBrowserContextCache.has(key)) {
    liveBrowserContextCache.delete(key);
  } else if (liveBrowserContextCache.size >= MAX_PREVIEW_CACHE_ENTRIES) {
    const oldest = liveBrowserContextCache.keys().next().value;
    if (oldest !== undefined) liveBrowserContextCache.delete(oldest);
  }
  liveBrowserContextCache.set(key, entry);
}

function snapshotUrlAndTitle(snapshot: PreviewSessionSnapshot | null): {
  readonly url: string;
  readonly title: string;
} {
  if (!snapshot) return { url: "", title: "" };
  const nav = snapshot.navStatus;
  const url = "url" in nav && typeof nav.url === "string" ? nav.url : "";
  const title = "title" in nav && typeof nav.title === "string" ? nav.title : "";
  return { url, title };
}

interface ElectronWebviewElement extends HTMLElement {
  executeJavaScript?: (code: string, userGesture?: boolean) => Promise<unknown>;
}

interface ExtractedPageData {
  readonly url?: string;
  readonly title?: string;
  readonly selection?: string;
  readonly text?: string;
  readonly imageAlts?: ReadonlyArray<string>;
}

const PAGE_EXTRACT_SCRIPT = `(() => {
  try {
    const selection = (window.getSelection?.()?.toString() || "").trim().slice(0, 2000);
    const articles = Array.from(document.querySelectorAll("article"))
      .map((el) => (el.innerText || "").trim())
      .filter((t) => t.length > 0);
    const mainEl = document.querySelector("main") || document.querySelector("[role='main']");
    const mainText = mainEl ? (mainEl.innerText || "").trim() : "";
    const bodyText = (document.body?.innerText || "").trim();
    const articleJoined = articles.join("\\n\\n---\\n\\n");
    const primary =
      articleJoined.length >= 120
        ? articleJoined
        : mainText.length >= 120
          ? mainText
          : bodyText;
    const imageAlts = Array.from(document.querySelectorAll("article img[alt], main img[alt], img[alt]"))
      .map((img) => (img.getAttribute("alt") || "").trim())
      .filter((alt) => alt.length >= 4 && alt.toLowerCase() !== "image")
      .slice(0, 8);
    return {
      url: String(window.location.href || ""),
      title: String(document.title || ""),
      selection,
      text: primary.replace(/\\n{3,}/g, "\\n\\n").slice(0, 9000),
      imageAlts,
    };
  } catch {
    return null;
  }
})()`;

const VISUAL_OR_PAGE_HINT_RE =
  /图|截图|画面|界面|样式|布局|颜色|帖子|推文|文章|页面|网页|浏览器|左侧|右侧|左边|右边|这边|那边|这个|那个|看看|看一下|恶搞|长什么样|对比|预览|视频|封面|表情|配图|screenshot|page|tab|post|tweet|browser|left|right|look|see|image|photo/iu;

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = globalThis.setTimeout(() => resolve(fallback), ms);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      () => {
        globalThis.clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

async function compressPngBytesToJpegDataUrl(
  bytes: Uint8Array,
  mimeType: string,
): Promise<BotChatOutgoingImage | null> {
  try {
    const blob = new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeType || "image/png" });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const dataUrl = await new Promise<string | null>((resolve) => {
        const img = new Image();
        img.onload = () => {
          const maxDim = 1400;
          const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          if (!ctx) {
            resolve(null);
            return;
          }
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL("image/jpeg", 0.82));
        };
        img.onerror = () => resolve(null);
        img.src = objectUrl;
      });
      if (!dataUrl) return null;
      return {
        dataUrl,
        mimeType: "image/jpeg",
        name: "live-browser-preview.jpg",
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  } catch {
    return null;
  }
}

async function captureLiveBrowserScreenshot(
  runtimeTabId: string,
): Promise<BotChatOutgoingImage | null> {
  const preview = window.desktopBridge?.preview;
  if (!preview?.captureScreenshot || !preview?.readArtifact) return null;
  try {
    const artifact = await withTimeout(preview.captureScreenshot(runtimeTabId), 2200, null);
    if (!artifact || !("id" in artifact) || typeof artifact.id !== "string") return null;
    const maxBytes = 8 * 1024 * 1024;
    if (typeof artifact.sizeBytes === "number" && artifact.sizeBytes > maxBytes) return null;
    const bytes = await withTimeout(preview.readArtifact(artifact.id, maxBytes), 1800, null);
    if (!bytes || bytes.byteLength === 0) return null;
    return await compressPngBytesToJpegDataUrl(bytes, artifact.mimeType || "image/png");
  } catch {
    return null;
  }
}

interface VisiblePreviewInspection {
  readonly isPreviewVisible: boolean;
  readonly panelSide: string;
  readonly activePreviewTabId: string | null;
  readonly runtimeTabId: string | null;
  readonly webview: ElectronWebviewElement | null;
  readonly sessions: ReadonlyArray<PreviewSessionSnapshot>;
  readonly activeSnapshot: PreviewSessionSnapshot | null;
  readonly activeMeta: { readonly url: string; readonly title: string };
}

function inspectVisiblePreview(threadRef: ScopedThreadRef): VisiblePreviewInspection {
  const panelState = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  const activeSurface = panelState.isOpen
    ? (panelState.surfaces.find((s) => s.id === panelState.activeSurfaceId) ?? null)
    : null;
  const previewState = readThreadPreviewState(threadRef);
  const panelSide =
    document.documentElement.dataset.t3PanelsSwapped === "true" ? "左侧" : "右侧";

  const activePreviewTabId =
    activeSurface?.kind === "preview"
      ? (activeSurface.resourceId ?? previewState.activeTabId)
      : null;

  // Also detect any visibly rendered T3 preview webview on screen in case rightPanelStore keys lag
  const visibleWebviewOnScreen = (() => {
    const el = document.querySelector<ElectronWebviewElement>(
      'webview[data-preview-tab]:not([aria-hidden="true"])',
    );
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    return rect.width > 80 && rect.height > 80 ? el : null;
  })();

  const isPreviewVisible =
    (panelState.isOpen && activeSurface?.kind === "preview") || visibleWebviewOnScreen !== null;

  let runtimeTabId = activePreviewTabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, activePreviewTabId)
    : null;

  let webview: ElectronWebviewElement | null = null;
  if (isPreviewVisible && runtimeTabId) {
    webview = document.querySelector<ElectronWebviewElement>(
      `webview[data-preview-tab="${CSS.escape(runtimeTabId)}"]`,
    );
  }
  if (isPreviewVisible && !webview && visibleWebviewOnScreen) {
    webview = visibleWebviewOnScreen;
    runtimeTabId = visibleWebviewOnScreen.getAttribute("data-preview-tab");
  }

  const sessions = Object.values(previewState.sessions);
  const activeSnapshot = activePreviewTabId
    ? (previewState.sessions[activePreviewTabId] ?? null)
    : null;
  const activeMeta = snapshotUrlAndTitle(activeSnapshot);

  return {
    isPreviewVisible,
    panelSide,
    activePreviewTabId,
    runtimeTabId,
    webview,
    sessions,
    activeSnapshot,
    activeMeta,
  };
}

export function shouldAttachVisualScreenshot(
  runtimeTabId: string | null,
  textLength: number,
  userPromptText: string,
): boolean {
  return (
    Boolean(runtimeTabId) &&
    (textLength < 240 ||
      VISUAL_OR_PAGE_HINT_RE.test(userPromptText) ||
      userPromptText.trim().length <= 16)
  );
}

/**
 * Tri-state visual screenshot decision:
 * - `forceScreenshot === false`: never capture a screenshot (explicitly disabled)
 * - `forceScreenshot === true`: capture whenever `runtimeTabId` is present
 * - `forceScreenshot === undefined`: auto-decide via text length & prompt hints
 */
export function resolveLiveScreenshotNeed(input: {
  readonly forceScreenshot?: boolean | undefined;
  readonly runtimeTabId: string | null;
  readonly textLength: number;
  readonly userPromptText: string;
}): boolean {
  if (!input.runtimeTabId) return false;
  if (input.forceScreenshot === false) return false;
  if (input.forceScreenshot === true) return true;
  return shouldAttachVisualScreenshot(
    input.runtimeTabId,
    input.textLength,
    input.userPromptText,
  );
}

/**
 * Reuses cached screenshots ONLY when they belong to the same tab/URL and their
 * original capture timestamp (`imagesCachedAtMs`) is still within TTL.
 * Preserves the original `imagesCachedAtMs` instead of re-stamping `Date.now()`.
 */
export function pickReusableCachedImages(
  prevEntry: CachedLiveBrowserEntry | undefined,
  input: {
    readonly runtimeTabId: string | null;
    readonly activeUrl: string;
    readonly nowMs: number;
    readonly ttlMs?: number | undefined;
  },
): {
  readonly contextImages: ReadonlyArray<BotChatOutgoingImage>;
  readonly imagesCachedAtMs: number | null;
  readonly screenshotAttempted: boolean;
} {
  if (!prevEntry) {
    return { contextImages: [], imagesCachedAtMs: null, screenshotAttempted: false };
  }
  const sameTab =
    prevEntry.runtimeTabId === input.runtimeTabId &&
    (!input.activeUrl || !prevEntry.snapshotUrl || input.activeUrl === prevEntry.snapshotUrl);
  if (!sameTab || prevEntry.contextImages.length === 0 || prevEntry.imagesCachedAtMs === null) {
    return { contextImages: [], imagesCachedAtMs: null, screenshotAttempted: false };
  }
  const effectiveTtl =
    input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
      ? Math.max(0, input.ttlMs)
      : LIVE_BROWSER_CONTEXT_TTL_MS;
  if (input.nowMs - prevEntry.imagesCachedAtMs > effectiveTtl) {
    return { contextImages: [], imagesCachedAtMs: null, screenshotAttempted: false };
  }
  return {
    contextImages: prevEntry.contextImages,
    imagesCachedAtMs: prevEntry.imagesCachedAtMs,
    screenshotAttempted: true,
  };
}

export function isCachedLiveBrowserEntryFresh(
  entry: CachedLiveBrowserEntry,
  input: {
    readonly runtimeTabId: string | null;
    readonly activeUrl: string;
    readonly userPromptText?: string | undefined;
    readonly nowMs: number;
    readonly ttlMs?: number | undefined;
  },
): { readonly fresh: boolean; readonly needsVisual: boolean } {
  const effectiveTtl =
    input.ttlMs !== undefined && Number.isFinite(input.ttlMs)
      ? Math.max(0, input.ttlMs)
      : LIVE_BROWSER_CONTEXT_TTL_MS;
  if (input.nowMs - entry.cachedAtMs > effectiveTtl) {
    return { fresh: false, needsVisual: false };
  }
  if (entry.runtimeTabId !== input.runtimeTabId) {
    return { fresh: false, needsVisual: false };
  }
  if (input.activeUrl && entry.snapshotUrl && input.activeUrl !== entry.snapshotUrl) {
    return { fresh: false, needsVisual: false };
  }
  const textLen = entry.openBrowser?.text?.length ?? 0;
  const needsVisual = shouldAttachVisualScreenshot(
    input.runtimeTabId,
    textLen,
    input.userPromptText ?? "",
  );
  if (needsVisual) {
    if (!entry.screenshotAttempted) {
      return { fresh: false, needsVisual: true };
    }
    if (
      entry.contextImages.length > 0 &&
      (entry.imagesCachedAtMs === null || input.nowMs - entry.imagesCachedAtMs > effectiveTtl)
    ) {
      return { fresh: false, needsVisual: true };
    }
  }
  return { fresh: true, needsVisual };
}

export function canReuseInFlightBrowserRead(
  existing: Pick<
    InFlightReadEntry,
    "runtimeTabId" | "snapshotUrl" | "promptNeedsVisualHint" | "forceScreenshot"
  >,
  next: {
    readonly runtimeTabId: string | null;
    readonly snapshotUrl: string;
    readonly promptNeedsVisualHint: boolean;
  },
): boolean {
  if (existing.runtimeTabId !== next.runtimeTabId) return false;
  if (next.snapshotUrl && existing.snapshotUrl && next.snapshotUrl !== existing.snapshotUrl) {
    return false;
  }
  if (
    next.promptNeedsVisualHint &&
    !existing.promptNeedsVisualHint &&
    existing.forceScreenshot !== true
  ) {
    return false;
  }
  return true;
}

/**
 * Zero-latency synchronous reader for the cached live browser context snapshot (default TTL 20s).
 * Returns an empty result immediately when no preview browser is visibly open, the fresh cached
 * snapshot on hit, or `null` on a cache miss / tab change / expired screenshot so callers can fetch.
 */
export function getCachedLiveBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText = "",
  ttlMs: number = LIVE_BROWSER_CONTEXT_TTL_MS,
): LiveOpenBrowserContextResult | null {
  if (typeof document === "undefined") {
    return EMPTY_BROWSER_CONTEXT;
  }

  const info = inspectVisiblePreview(threadRef);
  if (!info.isPreviewVisible) {
    return EMPTY_BROWSER_CONTEXT;
  }

  const key = cacheKeyForThread(threadRef);
  const entry = liveBrowserContextCache.get(key);
  if (!entry) return null;

  const { fresh, needsVisual } = isCachedLiveBrowserEntryFresh(entry, {
    runtimeTabId: info.runtimeTabId,
    activeUrl: info.activeMeta.url,
    userPromptText,
    nowMs: Date.now(),
    ttlMs,
  });
  if (!fresh) {
    return null;
  }

  return {
    openBrowser: entry.openBrowser,
    contextImages: needsVisual ? entry.contextImages : [],
  };
}

async function readAndCacheLiveBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText: string,
  options?: { readonly forceScreenshot?: boolean | undefined },
): Promise<LiveOpenBrowserContextResult> {
  if (typeof document === "undefined") {
    return EMPTY_BROWSER_CONTEXT;
  }

  const key = cacheKeyForThread(threadRef);
  const writeSeq = claimNextCacheWriteSeq(latestWriteSeqByKey, key);
  const commitEntry = (entry: CachedLiveBrowserEntry) => {
    if (shouldCommitCacheWriteSeq(latestWriteSeqByKey, key, writeSeq)) {
      storeLiveBrowserCacheEntry(key, entry);
    }
  };

  const info = inspectVisiblePreview(threadRef);
  if (!info.isPreviewVisible) {
    commitEntry({
      openBrowser: undefined,
      contextImages: [],
      cachedAtMs: Date.now(),
      imagesCachedAtMs: null,
      runtimeTabId: null,
      snapshotUrl: "",
      screenshotAttempted: true,
    });
    return EMPTY_BROWSER_CONTEXT;
  }

  const { panelSide, activePreviewTabId, runtimeTabId, webview, sessions, activeMeta } = info;
  const prevEntry = liveBrowserContextCache.get(key);
  const reusedImages = pickReusableCachedImages(prevEntry, {
    runtimeTabId,
    activeUrl: activeMeta.url,
    nowMs: Date.now(),
  });

  let extracted: ExtractedPageData | null = null;
  if (webview && typeof webview.executeJavaScript === "function") {
    const raw = await withTimeout(
      webview.executeJavaScript(PAGE_EXTRACT_SCRIPT, false).catch(() => null),
      1200,
      null,
    );
    if (raw && typeof raw === "object") {
      extracted = raw as ExtractedPageData;
    }
  }

  const url = (extracted?.url || activeMeta.url).trim();
  const title = (extracted?.title || activeMeta.title).trim();
  const selection = (extracted?.selection || "").trim();
  const text = (extracted?.text || "").trim();
  const imageAlts = Array.isArray(extracted?.imageAlts) ? extracted.imageAlts : [];

  const openTabs = sessions
    .map((s) => ({
      tabId: s.tabId,
      ...snapshotUrlAndTitle(s),
    }))
    .filter((s) => Boolean(s.url || s.title))
    .slice(0, 8)
    .map((s) => ({
      title: (s.title || s.url || "新标签页").slice(0, 120),
      url: s.url.slice(0, 400),
      active: s.tabId === activePreviewTabId,
    }));

  if (!url && !title && !text && openTabs.length === 0) {
    commitEntry({
      openBrowser: undefined,
      contextImages: [],
      cachedAtMs: Date.now(),
      imagesCachedAtMs: null,
      runtimeTabId,
      snapshotUrl: activeMeta.url,
      screenshotAttempted: true,
    });
    return EMPTY_BROWSER_CONTEXT;
  }

  const openBrowser: BotChatOpenBrowserContext = {
    panelSide,
    url: url.slice(0, 600),
    title: title.slice(0, 240),
    ...(selection ? { selection } : {}),
    ...(text ? { text } : {}),
    ...(imageAlts.length > 0 ? { imageAlts } : {}),
    ...(openTabs.length > 0 ? { openTabs } : {}),
  };

  // Persist DOM snapshot immediately (~15ms) so a send racing a tight preflight budget
  // can already pick up the fresh DOM context while preserving any reused screenshot's
  // original capture timestamp (never re-stamping stale screenshots with Date.now()).
  commitEntry({
    openBrowser,
    contextImages: reusedImages.contextImages,
    cachedAtMs: Date.now(),
    imagesCachedAtMs: reusedImages.imagesCachedAtMs,
    runtimeTabId,
    snapshotUrl: activeMeta.url || url,
    screenshotAttempted: reusedImages.screenshotAttempted,
  });

  // Capture a transient live viewport screenshot when warming (unless explicitly disabled)
  // or when the user references the open page/visuals or DOM text is sparse.
  const needsVisual = resolveLiveScreenshotNeed({
    forceScreenshot: options?.forceScreenshot,
    runtimeTabId,
    textLength: text.length,
    userPromptText,
  });

  const contextImages: BotChatOutgoingImage[] = [];
  if (needsVisual && runtimeTabId) {
    const shot = await captureLiveBrowserScreenshot(runtimeTabId);
    if (shot) contextImages.push(shot);
    const shotCapturedAtMs = shot ? Date.now() : null;
    commitEntry({
      openBrowser,
      contextImages,
      cachedAtMs: Date.now(),
      imagesCachedAtMs: shotCapturedAtMs,
      runtimeTabId,
      snapshotUrl: activeMeta.url || url,
      screenshotAttempted: true,
    });
  }

  return { openBrowser, contextImages };
}

/**
 * Non-blocking background warmer for the live Preview Browser context cache (TTL 20s).
 * Deduplicates concurrent warmups per thread and quietly stores DOM + optional screenshot
 * so subsequent user sends hit cache in 0ms.
 */
export function warmLiveBrowserContextCache(
  threadRef: ScopedThreadRef,
  options?: { readonly force?: boolean; readonly includeScreenshot?: boolean },
): Promise<LiveOpenBrowserContextResult> {
  if (typeof document === "undefined") {
    return Promise.resolve(EMPTY_BROWSER_CONTEXT);
  }
  const info = inspectVisiblePreview(threadRef);
  if (!info.isPreviewVisible) {
    return Promise.resolve(EMPTY_BROWSER_CONTEXT);
  }

  const key = cacheKeyForThread(threadRef);
  const force = options?.force === true;
  const includeScreenshot = options?.includeScreenshot !== false;
  const nowMs = Date.now();

  if (!force) {
    const existing = liveBrowserContextCache.get(key);
    if (existing) {
      const domFresh = nowMs - existing.cachedAtMs <= LIVE_BROWSER_CONTEXT_TTL_MS;
      const sameTab =
        existing.runtimeTabId === info.runtimeTabId &&
        (!info.activeMeta.url ||
          !existing.snapshotUrl ||
          info.activeMeta.url === existing.snapshotUrl);
      const imagesFresh =
        !includeScreenshot ||
        (existing.screenshotAttempted &&
          (existing.contextImages.length === 0 ||
            (existing.imagesCachedAtMs !== null &&
              nowMs - existing.imagesCachedAtMs <= LIVE_BROWSER_CONTEXT_TTL_MS)));
      if (domFresh && sameTab && imagesFresh) {
        return Promise.resolve({
          openBrowser: existing.openBrowser,
          contextImages: existing.contextImages,
        });
      }
    }

    const existingInFlight = inFlightWarmByKey.get(key);
    if (
      existingInFlight &&
      (!includeScreenshot || existingInFlight.includeScreenshot) &&
      existingInFlight.runtimeTabId === info.runtimeTabId &&
      (!info.activeMeta.url ||
        !existingInFlight.snapshotUrl ||
        info.activeMeta.url === existingInFlight.snapshotUrl)
    ) {
      return existingInFlight.promise;
    }
  }

  const task = readAndCacheLiveBrowserContext(threadRef, "", {
    forceScreenshot: includeScreenshot,
  })
    .catch(() => EMPTY_BROWSER_CONTEXT)
    .finally(() => {
      if (inFlightWarmByKey.get(key)?.promise === task) {
        inFlightWarmByKey.delete(key);
      }
    });
  inFlightWarmByKey.set(key, {
    promise: task,
    includeScreenshot,
    runtimeTabId: info.runtimeTabId,
    snapshotUrl: info.activeMeta.url,
  });
  return task;
}

/**
 * Reads live context from T3 Code's open built-in Preview Browser panel beside the Bot chat:
 * - Instant DOM text, URL, title, selected text, and open tabs (~15ms, read-only)
 * - Optional transient viewport screenshot (~120ms) when the user asks about the open page/visuals
 *   or when the page has minimal text (image/meme/chart/PDF/app).
 * Deduplicates concurrent reads per thread and guards cache write-backs with sequence numbers.
 */
export function readLiveOpenBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText: string,
): Promise<LiveOpenBrowserContextResult> {
  if (typeof document === "undefined") {
    return Promise.resolve(EMPTY_BROWSER_CONTEXT);
  }
  const key = cacheKeyForThread(threadRef);
  const info = inspectVisiblePreview(threadRef);
  const promptNeedsVisualHint =
    VISUAL_OR_PAGE_HINT_RE.test(userPromptText) || userPromptText.trim().length <= 16;

  const existing = inFlightReadByKey.get(key);
  if (
    existing &&
    canReuseInFlightBrowserRead(existing, {
      runtimeTabId: info.runtimeTabId,
      snapshotUrl: info.activeMeta.url,
      promptNeedsVisualHint,
    })
  ) {
    return existing.promise;
  }

  const task = readAndCacheLiveBrowserContext(threadRef, userPromptText).finally(() => {
    if (inFlightReadByKey.get(key)?.promise === task) {
      inFlightReadByKey.delete(key);
    }
  });
  inFlightReadByKey.set(key, {
    promise: task,
    forceScreenshot: undefined,
    promptNeedsVisualHint,
    runtimeTabId: info.runtimeTabId,
    snapshotUrl: info.activeMeta.url,
  });
  return task;
}
