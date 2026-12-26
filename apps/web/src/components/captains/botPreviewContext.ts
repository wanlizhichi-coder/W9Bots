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

interface CachedLiveBrowserEntry {
  readonly openBrowser: BotChatOpenBrowserContext | undefined;
  readonly contextImages: ReadonlyArray<BotChatOutgoingImage>;
  readonly cachedAtMs: number;
  readonly runtimeTabId: string | null;
  readonly snapshotUrl: string;
  readonly screenshotAttempted: boolean;
}

const liveBrowserContextCache = new Map<string, CachedLiveBrowserEntry>();
const inFlightWarmByKey = new Map<string, Promise<LiveOpenBrowserContextResult>>();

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

function shouldAttachVisualScreenshot(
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
 * Zero-latency synchronous reader for the cached live browser context snapshot (default TTL 20s).
 * Returns an empty result immediately when no preview browser is visibly open, the fresh cached
 * snapshot on hit, or `null` on a cache miss / tab change so callers can decide whether to fetch.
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

  const effectiveTtl = Number.isFinite(ttlMs) ? Math.max(0, ttlMs) : LIVE_BROWSER_CONTEXT_TTL_MS;
  if (Date.now() - entry.cachedAtMs > effectiveTtl) {
    return null;
  }
  if (entry.runtimeTabId !== info.runtimeTabId) {
    return null;
  }
  if (info.activeMeta.url && entry.snapshotUrl && info.activeMeta.url !== entry.snapshotUrl) {
    return null;
  }

  const textLen = entry.openBrowser?.text?.length ?? 0;
  const needsVisual = shouldAttachVisualScreenshot(info.runtimeTabId, textLen, userPromptText);
  return {
    openBrowser: entry.openBrowser,
    contextImages: needsVisual ? entry.contextImages : [],
  };
}

async function readAndCacheLiveBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText: string,
  options?: { readonly forceScreenshot?: boolean },
): Promise<LiveOpenBrowserContextResult> {
  if (typeof document === "undefined") {
    return EMPTY_BROWSER_CONTEXT;
  }

  const key = cacheKeyForThread(threadRef);
  const info = inspectVisiblePreview(threadRef);
  if (!info.isPreviewVisible) {
    storeLiveBrowserCacheEntry(key, {
      openBrowser: undefined,
      contextImages: [],
      cachedAtMs: Date.now(),
      runtimeTabId: null,
      snapshotUrl: "",
      screenshotAttempted: true,
    });
    return EMPTY_BROWSER_CONTEXT;
  }

  const { panelSide, activePreviewTabId, runtimeTabId, webview, sessions, activeMeta } = info;
  const prevEntry = liveBrowserContextCache.get(key);
  const sameTabPrevImages =
    prevEntry &&
    prevEntry.runtimeTabId === runtimeTabId &&
    (!activeMeta.url || !prevEntry.snapshotUrl || activeMeta.url === prevEntry.snapshotUrl) &&
    Date.now() - prevEntry.cachedAtMs <= LIVE_BROWSER_CONTEXT_TTL_MS
      ? prevEntry.contextImages
      : [];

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
    storeLiveBrowserCacheEntry(key, {
      openBrowser: undefined,
      contextImages: [],
      cachedAtMs: Date.now(),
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
  // can already pick up the fresh DOM context even if screenshot capture finishes later.
  storeLiveBrowserCacheEntry(key, {
    openBrowser,
    contextImages: sameTabPrevImages,
    cachedAtMs: Date.now(),
    runtimeTabId,
    snapshotUrl: activeMeta.url || url,
    screenshotAttempted: sameTabPrevImages.length > 0,
  });

  // Capture a transient live viewport screenshot when warming or when the user references
  // the open page/visuals or DOM text is sparse (images, charts, PDFs, canvas, etc.).
  const needsVisual =
    options?.forceScreenshot === true
      ? Boolean(runtimeTabId)
      : shouldAttachVisualScreenshot(runtimeTabId, text.length, userPromptText);

  const contextImages: BotChatOutgoingImage[] = [];
  if (needsVisual && runtimeTabId) {
    const shot = await captureLiveBrowserScreenshot(runtimeTabId);
    if (shot) contextImages.push(shot);
    storeLiveBrowserCacheEntry(key, {
      openBrowser,
      contextImages,
      cachedAtMs: Date.now(),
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

  if (!force) {
    const existing = liveBrowserContextCache.get(key);
    if (
      existing &&
      Date.now() - existing.cachedAtMs <= LIVE_BROWSER_CONTEXT_TTL_MS &&
      existing.runtimeTabId === info.runtimeTabId &&
      (!info.activeMeta.url || !existing.snapshotUrl || info.activeMeta.url === existing.snapshotUrl) &&
      (!includeScreenshot || existing.screenshotAttempted)
    ) {
      return Promise.resolve({
        openBrowser: existing.openBrowser,
        contextImages: existing.contextImages,
      });
    }
  }

  const existingInFlight = inFlightWarmByKey.get(key);
  if (existingInFlight) return existingInFlight;

  const task = readAndCacheLiveBrowserContext(threadRef, "", {
    forceScreenshot: includeScreenshot,
  })
    .catch(() => EMPTY_BROWSER_CONTEXT)
    .finally(() => {
      if (inFlightWarmByKey.get(key) === task) {
        inFlightWarmByKey.delete(key);
      }
    });
  inFlightWarmByKey.set(key, task);
  return task;
}

/**
 * Reads live context from T3 Code's open built-in Preview Browser panel beside the Bot chat:
 * - Instant DOM text, URL, title, selected text, and open tabs (~15ms, read-only)
 * - Optional transient viewport screenshot (~120ms) when the user asks about the open page/visuals
 *   or when the page has minimal text (image/meme/chart/PDF/app).
 * Always refreshes the 20s module cache for subsequent 0ms reads.
 */
export async function readLiveOpenBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText: string,
): Promise<LiveOpenBrowserContextResult> {
  return readAndCacheLiveBrowserContext(threadRef, userPromptText);
}
