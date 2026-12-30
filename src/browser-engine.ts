import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { connect } from "puppeteer-real-browser";
import { getFreeDebugPort } from "./browser-port.js";
import { VEIL_DATA_DIR } from "./history-index.js";
import {
  loadSessionState,
  mergeSessionSnapshot,
  type OriginStorage,
  type StoredCookie,
} from "./session-store.js";
import { validateUrl } from "./url-safety.js";

// Minimal structural types covering puppeteer-real-browser's Page / Browser / CDPSession
export interface VeilCDPSession {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  detach?(): Promise<void>;
}

export interface VeilPage {
  goto(url: string, opts?: Record<string, unknown>): Promise<any>;
  content(): Promise<string>;
  url(): string;
  title(): Promise<string>;
  evaluate<T = any>(fn: ((...args: any[]) => T) | string, ...args: any[]): Promise<T>;
  waitForSelector(selector: string, opts?: { timeout?: number; visible?: boolean }): Promise<any>;
  click(selector: string, opts?: Record<string, unknown>): Promise<void>;
  hover(selector: string): Promise<void>;
  type(selector: string, text: string, opts?: { delay?: number }): Promise<void>;
  select(selector: string, ...values: string[]): Promise<string[]>;
  goBack(opts?: Record<string, unknown>): Promise<any>;
  reload(opts?: Record<string, unknown>): Promise<any>;
  screenshot(opts?: Record<string, unknown>): Promise<Uint8Array | Buffer | string>;
  setViewport(viewport: { width: number; height: number }): Promise<void>;
  bringToFront(): Promise<void>;
  close(): Promise<void>;
  isClosed(): boolean;
  on(event: string, listener: (...args: any[]) => void): void;
  setRequestInterception?(enabled: boolean): Promise<void>;
  createCDPSession(): Promise<VeilCDPSession>;
  keyboard: {
    press(key: string): Promise<void>;
    type(text: string): Promise<void>;
  };
}

export interface VeilBrowser {
  newPage(): Promise<VeilPage>;
  pages(): Promise<VeilPage[]>;
  close(): Promise<void>;
  isConnected?(): boolean;
  target(): { createCDPSession(): Promise<VeilCDPSession> };
}

export type HeadlessPolicy = "auto" | "always" | "never";
export type BrowserMode = "headless" | "visible";

export function getHeadlessPolicy(): HeadlessPolicy {
  const raw = (process.env.VEIL_HEADLESS ?? "auto").trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "always") return "always";
  if (raw === "0" || raw === "false" || raw === "never") return "never";
  return "auto";
}

export function getProfileDir(): string {
  return process.env.VEIL_PROFILE_DIR ?? path.join(VEIL_DATA_DIR, "chrome-profile");
}

export function getDownloadsDir(): string {
  return process.env.VEIL_DOWNLOAD_DIR ?? path.join(VEIL_DATA_DIR, "downloads");
}

export function isUnverifiedDownloadsAllowed(): boolean {
  return process.env.VEIL_UNVERIFIED_DOWNLOADS !== "0";
}

export function isResourceBlockingEnabled(): boolean {
  return process.env.VEIL_BLOCK_RESOURCES !== "0";
}

export function getTabPoolLimit(): number {
  const raw = Number(process.env.VEIL_TAB_POOL ?? "4");
  if (!Number.isFinite(raw)) return 4;
  return Math.max(1, Math.min(8, Math.floor(raw)));
}

/**
 * Configures Veil's isolated Chrome profile preferences so automated downloads save cleanly
 * without "Keep / Discard" or "Restore pages?" UI modals blocking the profile.
 * Scoped strictly to Veil's dedicated profile directory—never modifies the user's personal Chrome profile.
 */
export function configureProfileDownloadPrefs(
  profileDir = getProfileDir(),
  downloadDir = getDownloadsDir(),
  allowUnverified = isUnverifiedDownloadsAllowed(),
): string {
  const defaultDir = path.join(profileDir, "Default");
  mkdirSync(defaultDir, { recursive: true });
  mkdirSync(downloadDir, { recursive: true });

  const prefsPath = path.join(defaultDir, "Preferences");
  let prefs: Record<string, any> = {};
  if (existsSync(prefsPath)) {
    try {
      prefs = JSON.parse(readFileSync(prefsPath, "utf8")) as Record<string, any>;
    } catch {
      prefs = {};
    }
  }

  const resolvedDownloadDir = path.resolve(downloadDir);
  prefs.download = {
    ...(prefs.download ?? {}),
    default_directory: resolvedDownloadDir,
    prompt_for_download: false,
    directory_upgrade: true,
    download_restrictions: 0,
    extensions_to_open: "",
  };

  prefs.profile = {
    ...(prefs.profile ?? {}),
    exit_type: "Normal",
    exited_cleanly: true,
    default_content_setting_values: {
      ...(prefs.profile?.default_content_setting_values ?? {}),
      automatic_downloads: 1,
      notifications: 2,
    },
  };

  if (allowUnverified) {
    prefs.safebrowsing = {
      ...(prefs.safebrowsing ?? {}),
      enabled: false,
      enhanced: false,
      disable_download_protection: true,
    };
  }

  writeFileSync(prefsPath, JSON.stringify(prefs, null, 2), "utf8");
  return prefsPath;
}

export function buildChromeLaunchArgs(allowUnverified = isUnverifiedDownloadsAllowed()): string[] {
  const args = [
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    "--disable-features=DownloadBubble,DownloadBubbleV2,TranslateUI",
    "--window-size=1400,920",
  ];
  if (allowUnverified) {
    args.push("--safebrowsing-disable-download-protection");
  }
  return args;
}

// ---------- Fair Reader-Writer Lock ----------
// Allows multiple concurrent headless TabPool readers while serializing exclusive browser mode switches / shutdowns.

class RWLock {
  private activeReaders = 0;
  private writerActive = false;
  private readonly queue: Array<{ type: "read" | "write"; grant: () => void }> = [];

  private pump(): void {
    while (this.queue.length > 0) {
      const head = this.queue[0];
      if (head.type === "read") {
        if (this.writerActive) return;
        this.queue.shift();
        this.activeReaders++;
        head.grant();
      } else {
        if (this.writerActive || this.activeReaders > 0) return;
        this.queue.shift();
        this.writerActive = true;
        head.grant();
        return;
      }
    }
  }

  async withReadLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.writerActive && this.queue.length === 0) {
      this.activeReaders++;
    } else {
      await new Promise<void>((resolve) => this.queue.push({ type: "read", grant: resolve }));
    }
    try {
      return await fn();
    } finally {
      this.activeReaders--;
      this.pump();
    }
  }

  async withExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.writerActive && this.activeReaders === 0 && this.queue.length === 0) {
      this.writerActive = true;
    } else {
      await new Promise<void>((resolve) => this.queue.push({ type: "write", grant: resolve }));
    }
    try {
      return await fn();
    } finally {
      this.writerActive = false;
      this.pump();
    }
  }
}

// ---------- Blocked ad/tracker patterns for fast headless rendering ----------
const TRACKER_URL_PATTERNS = [
  "*doubleclick.net*",
  "*googlesyndication.com*",
  "*googletagmanager.com*",
  "*google-analytics.com*",
  "*connect.facebook.net*",
  "*analytics.tiktok.com*",
  "*hotjar.com*",
  "*segment.io*",
  "*sentry.io*",
  "*adservice.google.*",
  "*amazon-adsystem.com*",
  "*scorecardresearch.com*",
  "*.woff",
  "*.woff2",
  "*.ttf",
  "*.otf",
  "*.mp4",
  "*.webm",
  "*.mp3",
];

interface ManagedTab {
  id: string;
  page: VeilPage;
  createdAt: string;
  lastUsedAt: string;
  blockingEnabled: boolean;
}

interface PoolSlot {
  page: VeilPage;
  busy: boolean;
  blockingEnabled: boolean;
}

const rwLock = new RWLock();
let browserInstance: VeilBrowser | null = null;
let currentMode: BrowserMode | null = null;
let primaryPage: VeilPage | null = null;
const interactiveTabs = new Map<string, ManagedTab>();
let nextTabSeq = 1;
const poolSlots: PoolSlot[] = [];
const poolWaiters: Array<(slot: PoolSlot) => void> = [];
let hydratedOrigins = new Set<string>();
let captureTimer: ReturnType<typeof setTimeout> | null = null;
let captureInFlight: Promise<number> | null = null;
const pageAttachedListeners = new WeakSet<object>();

export function getBrowserStatus(): {
  running: boolean;
  mode: BrowserMode | null;
  policy: HeadlessPolicy;
  interactiveTabCount: number;
  poolSize: number;
  poolBusy: number;
  profileDir: string;
  downloadsDir: string;
} {
  return {
    running: isBrowserAlive(),
    mode: isBrowserAlive() ? currentMode : null,
    policy: getHeadlessPolicy(),
    interactiveTabCount: [...interactiveTabs.values()].filter((t) => !t.page.isClosed()).length,
    poolSize: poolSlots.length,
    poolBusy: poolSlots.filter((s) => s.busy).length,
    profileDir: getProfileDir(),
    downloadsDir: getDownloadsDir(),
  };
}

function isBrowserAlive(): boolean {
  if (!browserInstance) return false;
  if (typeof browserInstance.isConnected === "function") {
    return browserInstance.isConnected();
  }
  return true;
}

async function setPageResourceBlocking(page: VeilPage, enable: boolean): Promise<void> {
  try {
    const cdp = await page.createCDPSession();
    try {
      await cdp.send("Network.enable");
      await cdp.send("Network.setBlockedURLs", {
        urls: enable && isResourceBlockingEnabled() ? TRACKER_URL_PATTERNS : [],
      });
    } finally {
      await cdp.detach?.().catch(() => {});
    }
  } catch {
    // Non-fatal if CDP domain unavailable
  }
}

async function autoTickRememberMe(page: VeilPage): Promise<void> {
  try {
    await page.evaluate(() => {
      const selectors = [
        'input[type="checkbox"][name="cookieuser"]',
        'input[type="checkbox"][name*="remember" i]',
        'input[type="checkbox"][id*="remember" i]',
        'input[type="checkbox"][name*="keep" i]',
      ];
      for (const sel of selectors) {
        const nodes = document.querySelectorAll<HTMLInputElement>(sel);
        for (const el of nodes) {
          if (!el.checked && !el.disabled) {
            el.checked = true;
            el.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
      }
    });
  } catch {
    // Ignore cross-origin / navigation races
  }
}

function scheduleAutoCapture(): void {
  if (captureTimer) return;
  captureTimer = setTimeout(() => {
    captureTimer = null;
    void captureLiveSessionInternal().catch(() => {});
  }, 2500);
}

function attachPageSessionHooks(page: VeilPage): void {
  if (pageAttachedListeners.has(page)) return;
  pageAttachedListeners.add(page);
  page.on("load", () => {
    void autoTickRememberMe(page);
    scheduleAutoCapture();
  });
  page.on("framenavigated", () => {
    scheduleAutoCapture();
  });
}

async function configureBrowserDownloads(browser: VeilBrowser): Promise<void> {
  const downloadPath = path.resolve(getDownloadsDir());
  mkdirSync(downloadPath, { recursive: true });
  try {
    const cdp = await browser.target().createCDPSession();
    try {
      await cdp.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath,
        eventsEnabled: true,
      });
    } finally {
      await cdp.detach?.().catch(() => {});
    }
  } catch (err) {
    console.error("[veil] Browser.setDownloadBehavior warning:", err);
  }
}

async function restoreSavedCookiesToPage(page: VeilPage): Promise<number> {
  const state = await loadSessionState();
  if (state.cookies.length === 0) return 0;
  const nowSec = Date.now() / 1000;
  const valid = state.cookies
    .filter((c) => !(typeof c.expires === "number" && c.expires > 0 && c.expires < nowSec))
    .map((c) => {
      const param: Record<string, unknown> = {
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        httpOnly: Boolean(c.httpOnly),
        secure: Boolean(c.secure),
      };
      if (typeof c.expires === "number" && c.expires > 0) param.expires = c.expires;
      if (c.sameSite) param.sameSite = c.sameSite;
      return param;
    });

  if (valid.length === 0) return 0;
  try {
    const cdp = await page.createCDPSession();
    try {
      await cdp.send("Network.setCookies", { cookies: valid });
      return valid.length;
    } finally {
      await cdp.detach?.().catch(() => {});
    }
  } catch (err) {
    console.error("[veil] Failed to restore cookies via CDP:", err);
    return 0;
  }
}

async function hydrateOriginStorageIfNeeded(page: VeilPage, targetUrl: string): Promise<void> {
  let origin: string;
  try {
    origin = new URL(targetUrl).origin;
  } catch {
    return;
  }
  if (!origin.startsWith("http") || hydratedOrigins.has(origin)) return;
  hydratedOrigins.add(origin);

  const state = await loadSessionState();
  const saved = state.origins[origin];
  if (!saved) return;
  const hasLocal = Object.keys(saved.localStorage).length > 0;
  const hasSession = Object.keys(saved.sessionStorage).length > 0;
  if (!hasLocal && !hasSession) return;

  try {
    await page.evaluate((payload: OriginStorage) => {
      for (const [k, v] of Object.entries(payload.localStorage)) {
        if (window.localStorage.getItem(k) === null) window.localStorage.setItem(k, v);
      }
      for (const [k, v] of Object.entries(payload.sessionStorage)) {
        if (window.sessionStorage.getItem(k) === null) window.sessionStorage.setItem(k, v);
      }
    }, saved);
  } catch {
    // Some pages disallow storage access (sandboxed/error pages)
  }
}

async function captureLiveSessionInternal(): Promise<number> {
  if (!isBrowserAlive() || !browserInstance) return 0;
  if (captureInFlight) return captureInFlight;

  captureInFlight = (async () => {
    try {
      const pages = (await browserInstance!.pages()).filter((p) => !p.isClosed());
      const anchor = pages[0];
      if (!anchor) return 0;

      let storedCookies: StoredCookie[] = [];
      const cdp = await anchor.createCDPSession();
      try {
        const res = (await cdp.send("Network.getAllCookies")) as { cookies?: any[] };
        storedCookies = (res.cookies ?? []).map((c) => ({
          name: String(c.name ?? ""),
          value: String(c.value ?? ""),
          domain: String(c.domain ?? ""),
          path: typeof c.path === "string" ? c.path : "/",
          expires: typeof c.expires === "number" ? c.expires : -1,
          httpOnly: Boolean(c.httpOnly),
          secure: Boolean(c.secure),
          sameSite: c.sameSite === "Strict" || c.sameSite === "Lax" || c.sameSite === "None" ? c.sameSite : undefined,
        }));
      } finally {
        await cdp.detach?.().catch(() => {});
      }

      const origins: Record<string, OriginStorage> = {};
      for (const p of pages) {
        const u = p.url();
        if (!u.startsWith("http://") && !u.startsWith("https://")) continue;
        try {
          const origin = new URL(u).origin;
          const snap = await p.evaluate(() => {
            const ls: Record<string, string> = {};
            const ss: Record<string, string> = {};
            try {
              for (let i = 0; i < window.localStorage.length && i < 200; i++) {
                const k = window.localStorage.key(i);
                if (k !== null) {
                  const v = window.localStorage.getItem(k);
                  if (v !== null && v.length <= 16_384) ls[k] = v;
                }
              }
            } catch {}
            try {
              for (let i = 0; i < window.sessionStorage.length && i < 200; i++) {
                const k = window.sessionStorage.key(i);
                if (k !== null) {
                  const v = window.sessionStorage.getItem(k);
                  if (v !== null && v.length <= 16_384) ss[k] = v;
                }
              }
            } catch {}
            return { localStorage: ls, sessionStorage: ss };
          });
          if (Object.keys(snap.localStorage).length > 0 || Object.keys(snap.sessionStorage).length > 0) {
            origins[origin] = snap;
          }
        } catch {
          // Ignore navigating or restricted tabs
        }
      }

      await mergeSessionSnapshot(storedCookies, origins);
      return storedCookies.length;
    } finally {
      captureInFlight = null;
    }
  })();

  return captureInFlight;
}

export async function captureLiveSession(): Promise<number> {
  return rwLock.withReadLock(() => captureLiveSessionInternal());
}

async function launchBrowserInternal(mode: BrowserMode): Promise<VeilBrowser> {
  const profileDir = getProfileDir();
  const downloadDir = getDownloadsDir();
  configureProfileDownloadPrefs(profileDir, downloadDir, isUnverifiedDownloadsAllowed());

  const port = await getFreeDebugPort();
  const customConfig: Record<string, unknown> = {
    userDataDir: profileDir,
    port,
    chromeFlags: buildChromeLaunchArgs(isUnverifiedDownloadsAllowed()),
  };
  if (process.env.VEIL_CHROME_PATH) {
    customConfig.chromePath = process.env.VEIL_CHROME_PATH;
  }

  // IMPORTANT: turnstile MUST remain false — Veil never bypasses CAPTCHAs or anti-bot gates.
  const conn = await connect({
    headless: mode === "headless",
    turnstile: false,
    args: buildChromeLaunchArgs(isUnverifiedDownloadsAllowed()),
    customConfig,
    connectOption: { defaultViewport: { width: 1366, height: 860 } },
    disableXvfb: true,
  } as any);

  browserInstance = conn.browser as unknown as VeilBrowser;
  primaryPage = conn.page as unknown as VeilPage;
  currentMode = mode;
  hydratedOrigins = new Set<string>();
  poolSlots.length = 0;
  interactiveTabs.clear();

  await configureBrowserDownloads(browserInstance);
  await restoreSavedCookiesToPage(primaryPage);
  attachPageSessionHooks(primaryPage);
  await setPageResourceBlocking(primaryPage, mode === "headless");

  const defaultId = `tab_${nextTabSeq++}`;
  const now = new Date().toISOString();
  interactiveTabs.set(defaultId, {
    id: defaultId,
    page: primaryPage,
    createdAt: now,
    lastUsedAt: now,
    blockingEnabled: mode === "headless",
  });

  console.error(`[veil] Browser launched (${mode}) on debug port ${port} with profile ${profileDir}`);
  return browserInstance;
}

async function closeBrowserInternal(): Promise<void> {
  if (captureTimer) {
    clearTimeout(captureTimer);
    captureTimer = null;
  }
  if (isBrowserAlive()) {
    await captureLiveSessionInternal().catch(() => {});
    try {
      await browserInstance!.close();
    } catch {
      // Ignore already-closed errors
    }
  }
  browserInstance = null;
  primaryPage = null;
  currentMode = null;
  poolSlots.length = 0;
  interactiveTabs.clear();
  hydratedOrigins = new Set<string>();
}

export async function closeBrowser(): Promise<void> {
  await rwLock.withExclusiveLock(() => closeBrowserInternal());
}

async function ensureBrowserReady(preferredMode?: BrowserMode): Promise<VeilBrowser> {
  if (isBrowserAlive() && browserInstance) return browserInstance;
  const policy = getHeadlessPolicy();
  const mode: BrowserMode = preferredMode ?? (policy === "never" ? "visible" : "headless");
  return rwLock.withExclusiveLock(async () => {
    if (isBrowserAlive() && browserInstance) return browserInstance;
    return launchBrowserInternal(mode);
  });
}

// ---------- Multi-Tab Pool for Concurrent Headless Rendering ----------

async function acquirePoolSlot(): Promise<PoolSlot> {
  const browser = await ensureBrowserReady();

  // Prune any crashed/closed slots
  for (let i = poolSlots.length - 1; i >= 0; i--) {
    if (poolSlots[i].page.isClosed()) poolSlots.splice(i, 1);
  }

  const idle = poolSlots.find((s) => !s.busy);
  if (idle) {
    idle.busy = true;
    return idle;
  }

  const limit = getTabPoolLimit();
  if (poolSlots.length < limit) {
    const page = await browser.newPage();
    attachPageSessionHooks(page);
    const shouldBlock = currentMode === "headless";
    await setPageResourceBlocking(page, shouldBlock);
    const slot: PoolSlot = { page, busy: true, blockingEnabled: shouldBlock };
    poolSlots.push(slot);
    return slot;
  }

  return new Promise<PoolSlot>((resolve) => {
    poolWaiters.push(resolve);
  });
}

function releasePoolSlot(slot: PoolSlot): void {
  if (slot.page.isClosed()) {
    const idx = poolSlots.indexOf(slot);
    if (idx !== -1) poolSlots.splice(idx, 1);
    return;
  }
  const waiter = poolWaiters.shift();
  if (waiter) {
    waiter(slot);
  } else {
    slot.busy = false;
  }
}

export interface RenderResult {
  html: string;
  finalUrl: string;
  title: string;
  status: number;
}

/**
 * Renders a URL in a pooled browser tab under a shared Read Lock, allowing up to VEIL_TAB_POOL
 * concurrent page renders in parallel.
 */
export async function renderUrlInPool(
  rawUrl: string,
  options?: { waitFor?: string; timeoutMs?: number; settleMs?: number },
): Promise<RenderResult> {
  const validated = validateUrl(rawUrl);
  const timeoutMs = options?.timeoutMs ?? Number(process.env.VEIL_RENDER_TIMEOUT_MS ?? "25000");
  const settleMs = options?.settleMs ?? 350;

  await ensureBrowserReady();

  return rwLock.withReadLock(async () => {
    const slot = await acquirePoolSlot();
    try {
      const response = await slot.page.goto(validated.toString(), {
        waitUntil: "domcontentloaded",
        timeout: timeoutMs,
      });
      await hydrateOriginStorageIfNeeded(slot.page, slot.page.url());
      if (options?.waitFor) {
        await slot.page.waitForSelector(options.waitFor, { timeout: Math.min(timeoutMs, 10_000) }).catch(() => {});
      } else if (settleMs > 0) {
        await new Promise((r) => setTimeout(r, settleMs));
      }

      const finalUrl = slot.page.url();
      validateUrl(finalUrl); // Guard against redirect into private/metadata IP

      const [html, title] = await Promise.all([
        slot.page.content(),
        slot.page.title().catch(() => ""),
      ]);
      const status = typeof response?.status === "function" ? Number(response.status()) : 200;
      return { html, finalUrl, title, status };
    } finally {
      releasePoolSlot(slot);
    }
  });
}

// ---------- Interactive Tabs & Visible Window Controls ----------

export interface TabInfo {
  tabId: string;
  url: string;
  title: string;
  createdAt: string;
  lastUsedAt: string;
}

export async function listInteractiveTabs(): Promise<TabInfo[]> {
  if (!isBrowserAlive()) return [];
  const results: TabInfo[] = [];
  for (const [id, tab] of interactiveTabs) {
    if (tab.page.isClosed()) {
      interactiveTabs.delete(id);
      continue;
    }
    results.push({
      tabId: id,
      url: tab.page.url(),
      title: await tab.page.title().catch(() => ""),
      createdAt: tab.createdAt,
      lastUsedAt: tab.lastUsedAt,
    });
  }
  return results;
}

async function getOrCreateInteractiveTabInternal(tabId?: string): Promise<ManagedTab> {
  if (!browserInstance) throw new Error("Browser not initialized");

  if (tabId && interactiveTabs.has(tabId)) {
    const existing = interactiveTabs.get(tabId)!;
    if (!existing.page.isClosed()) {
      existing.lastUsedAt = new Date().toISOString();
      return existing;
    }
    interactiveTabs.delete(tabId);
  }

  if (!tabId) {
    for (const tab of interactiveTabs.values()) {
      if (!tab.page.isClosed()) {
        tab.lastUsedAt = new Date().toISOString();
        return tab;
      }
    }
  }

  const page = await browserInstance.newPage();
  attachPageSessionHooks(page);
  const shouldBlock = currentMode === "headless";
  await setPageResourceBlocking(page, shouldBlock);
  const id = tabId ?? `tab_${nextTabSeq++}`;
  const now = new Date().toISOString();
  const managed: ManagedTab = { id, page, createdAt: now, lastUsedAt: now, blockingEnabled: shouldBlock };
  interactiveTabs.set(id, managed);
  return managed;
}

export async function showWindow(options?: { url?: string; tabId?: string }): Promise<{
  mode: BrowserMode;
  tabId: string;
  url: string;
  title: string;
}> {
  const validatedUrl = options?.url ? validateUrl(options.url).toString() : undefined;

  return rwLock.withExclusiveLock(async () => {
    let restoreUrl = validatedUrl;
    if (isBrowserAlive() && currentMode === "headless") {
      // Remember current active tab URL if caller didn't provide one
      if (!restoreUrl) {
        const existing = options?.tabId ? interactiveTabs.get(options.tabId) : [...interactiveTabs.values()][0];
        const prevUrl = existing && !existing.page.isClosed() ? existing.page.url() : "";
        if (prevUrl.startsWith("http://") || prevUrl.startsWith("https://")) restoreUrl = prevUrl;
      }
      await closeBrowserInternal();
    }

    if (!isBrowserAlive()) {
      await launchBrowserInternal("visible");
    }

    const tab = await getOrCreateInteractiveTabInternal(options?.tabId);
    if (tab.blockingEnabled) {
      await setPageResourceBlocking(tab.page, false);
      tab.blockingEnabled = false;
    }
    if (restoreUrl) {
      await tab.page.goto(restoreUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await hydrateOriginStorageIfNeeded(tab.page, tab.page.url());
    }
    await tab.page.bringToFront().catch(() => {});
    const title = await tab.page.title().catch(() => "");
    return {
      mode: "visible",
      tabId: tab.id,
      url: tab.page.url(),
      title,
    };
  });
}

export async function hideWindow(): Promise<{
  mode: "headless";
  capturedCookies: number;
  message: string;
}> {
  return rwLock.withExclusiveLock(async () => {
    const capturedCookies = isBrowserAlive() ? await captureLiveSessionInternal() : 0;
    if (isBrowserAlive() && currentMode === "visible") {
      await closeBrowserInternal();
    }
    return {
      mode: "headless",
      capturedCookies,
      message:
        `Captured ${capturedCookies} cookies and origin storage into Veil's persistent session store; ` +
        `visible window closed (next browse runs silently headless).`,
    };
  });
}

export async function closeInteractiveTab(tabId: string): Promise<boolean> {
  return rwLock.withExclusiveLock(async () => {
    const tab = interactiveTabs.get(tabId);
    if (!tab) return false;
    interactiveTabs.delete(tabId);
    if (!tab.page.isClosed()) {
      await tab.page.close().catch(() => {});
    }
    return true;
  });
}

/**
 * Runs an interactive callback against a named/persistent tab (for interact, screenshot, and in-browser downloads).
 */
export async function withInteractiveTab<T>(
  options: { tabId?: string; url?: string; disableResourceBlocking?: boolean },
  fn: (tab: ManagedTab) => Promise<T>,
): Promise<T> {
  const validatedUrl = options.url ? validateUrl(options.url).toString() : undefined;
  await ensureBrowserReady();

  return rwLock.withReadLock(async () => {
    const tab = await getOrCreateInteractiveTabInternal(options.tabId);
    if (options.disableResourceBlocking && tab.blockingEnabled) {
      await setPageResourceBlocking(tab.page, false);
      tab.blockingEnabled = false;
    }
    if (validatedUrl && tab.page.url() !== validatedUrl) {
      await tab.page.goto(validatedUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await hydrateOriginStorageIfNeeded(tab.page, tab.page.url());
    }
    tab.lastUsedAt = new Date().toISOString();
    return fn(tab);
  });
}

/**
 * Direct in-browser fetch() helper for authenticated downloads up to maxBytes (default 25 MB),
 * bypassing Chrome's download UI & "Keep/Discard" prompts completely while using Chrome's full TLS + cookie jar.
 */
export async function fetchBinaryInBrowser(
  rawUrl: string,
  maxBytes = 25 * 1024 * 1024,
): Promise<{
  ok: boolean;
  status: number;
  contentType: string;
  contentDisposition: string;
  finalUrl: string;
  bytes?: Uint8Array;
  tooLarge?: boolean;
}> {
  const validated = validateUrl(rawUrl);
  await ensureBrowserReady();

  return rwLock.withReadLock(async () => {
    const slot = await acquirePoolSlot();
    try {
      // Navigate to the target's origin first if the slot isn't already on it so credentials/SameSite cookies apply
      const targetOrigin = validated.origin;
      if (!slot.page.url().startsWith(targetOrigin)) {
        await slot.page.goto(targetOrigin, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
      }

      const res = await slot.page.evaluate(
        async (url: string, limit: number) => {
          const resp = await fetch(url, { credentials: "include", redirect: "follow" });
          const contentType = resp.headers.get("content-type") ?? "";
          const contentDisposition = resp.headers.get("content-disposition") ?? "";
          const contentLength = Number(resp.headers.get("content-length") ?? "0");
          if (contentLength > limit) {
            return {
              ok: false,
              status: resp.status,
              contentType,
              contentDisposition,
              finalUrl: resp.url || url,
              tooLarge: true,
              base64: "",
            };
          }
          const buf = await resp.arrayBuffer();
          if (buf.byteLength > limit) {
            return {
              ok: false,
              status: resp.status,
              contentType,
              contentDisposition,
              finalUrl: resp.url || url,
              tooLarge: true,
              base64: "",
            };
          }
          const bytes = new Uint8Array(buf);
          let binary = "";
          const chunk = 0x8000;
          for (let i = 0; i < bytes.length; i += chunk) {
            binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
          }
          return {
            ok: resp.ok,
            status: resp.status,
            contentType,
            contentDisposition,
            finalUrl: resp.url || url,
            tooLarge: false,
            base64: btoa(binary),
          };
        },
        validated.toString(),
        maxBytes,
      );

      return {
        ok: res.ok,
        status: res.status,
        contentType: res.contentType,
        contentDisposition: res.contentDisposition,
        finalUrl: res.finalUrl,
        tooLarge: res.tooLarge,
        bytes: res.base64 ? Buffer.from(res.base64, "base64") : undefined,
      };
    } finally {
      releasePoolSlot(slot);
    }
  });
}
