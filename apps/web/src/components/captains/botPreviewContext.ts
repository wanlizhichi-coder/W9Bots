import type { PreviewSessionSnapshot, ScopedThreadRef } from "@t3tools/contracts";

import { previewRuntimeTabId } from "../../browser/previewRuntimeTabId";
import { readThreadPreviewState } from "../../previewStateStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import type { BotChatOpenBrowserContext, BotChatOutgoingImage } from "./botChatClient";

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
    const timer = window.setTimeout(() => resolve(fallback), ms);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      () => {
        window.clearTimeout(timer);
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

/**
 * Reads live context from T3 Code's open built-in Preview Browser panel beside the Bot chat:
 * - Instant DOM text, URL, title, selected text, and open tabs (~15ms, read-only)
 * - Optional transient viewport screenshot (~120ms) when the user asks about the open page/visuals
 *   or when the page has minimal text (image/meme/chart/PDF/app).
 */
export async function readLiveOpenBrowserContext(
  threadRef: ScopedThreadRef,
  userPromptText: string,
): Promise<{
  readonly openBrowser: BotChatOpenBrowserContext | undefined;
  readonly contextImages: ReadonlyArray<BotChatOutgoingImage>;
}> {
  if (typeof document === "undefined") {
    return { openBrowser: undefined, contextImages: [] };
  }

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

  if (!isPreviewVisible) {
    return { openBrowser: undefined, contextImages: [] };
  }

  // Locate visible webview either for this thread's active preview tab or the visible preview webview
  let runtimeTabId = activePreviewTabId
    ? previewRuntimeTabId(threadRef, previewState.serverEpoch, activePreviewTabId)
    : null;

  let webview: ElectronWebviewElement | null = null;
  if (runtimeTabId) {
    webview = document.querySelector<ElectronWebviewElement>(
      `webview[data-preview-tab="${CSS.escape(runtimeTabId)}"]`,
    );
  }
  if (!webview && visibleWebviewOnScreen) {
    webview = visibleWebviewOnScreen;
    runtimeTabId = visibleWebviewOnScreen.getAttribute("data-preview-tab");
  }

  const sessions = Object.values(previewState.sessions);
  const activeSnapshot = activePreviewTabId
    ? (previewState.sessions[activePreviewTabId] ?? null)
    : null;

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

  const activeMeta = snapshotUrlAndTitle(activeSnapshot);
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
    return { openBrowser: undefined, contextImages: [] };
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

  // Capture a transient live viewport screenshot when the user references the open page/visuals
  // or when DOM text is sparse (images, charts, PDFs, canvas, or server-rendered webview fallback).
  const needsVisual =
    Boolean(runtimeTabId) &&
    (text.length < 240 ||
      VISUAL_OR_PAGE_HINT_RE.test(userPromptText) ||
      userPromptText.trim().length <= 16);

  const contextImages: BotChatOutgoingImage[] = [];
  if (needsVisual && runtimeTabId) {
    const shot = await captureLiveBrowserScreenshot(runtimeTabId);
    if (shot) contextImages.push(shot);
  }

  return { openBrowser, contextImages };
}
