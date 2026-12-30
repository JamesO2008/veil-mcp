import { renderUrlInPool, type RenderResult } from "./browser-engine.js";
import { extractPage, isNativeExtractorActive, type ExtractedPage } from "./extractor.js";
import { getHistoryIndex } from "./history-index.js";
import { buildCookieHeaderForUrl } from "./session-store.js";
import { validateUrl } from "./url-safety.js";

export type ReadMode = "auto" | "fast" | "render";
export type FetchTier = "tier0-cache" | "tier0-304" | "tier1-http" | "tier2-browser";

interface HtmlCacheEntry {
  html: string;
  finalUrl: string;
  status: number;
  contentType: string;
  etag?: string;
  lastModified?: string;
  fetchedAt: number;
  originTier: "tier1-http" | "tier2-browser";
}

interface ParsedCacheEntry {
  fetchedAt: number;
  page: ExtractedPage;
}

export interface FetchPageOptions {
  mode?: ReadMode;
  maxChars?: number;
  maxLinks?: number;
  waitFor?: string;
  bypassCache?: boolean;
  recordHistory?: boolean;
}

export interface FetchPageResult {
  url: string;
  finalUrl: string;
  status: number;
  tier: FetchTier;
  elapsedMs: number;
  extractMs: number;
  page: ExtractedPage;
}

type RendererFn = (
  url: string,
  options?: { waitFor?: string; timeoutMs?: number; settleMs?: number },
) => Promise<RenderResult>;

let activeRenderer: RendererFn = renderUrlInPool;

export function setRendererOverride(fn: RendererFn | null): void {
  activeRenderer = fn ?? renderUrlInPool;
}

const MAX_CACHE_ENTRIES = 512;
const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";

function getFreshCacheMs(): number {
  const n = Number(process.env.VEIL_FRESH_CACHE_MS ?? "15000");
  return Number.isFinite(n) && n >= 0 ? n : 15_000;
}

function getCacheTtlMs(): number {
  const n = Number(process.env.VEIL_CACHE_TTL_MS ?? "300000");
  return Number.isFinite(n) && n >= 0 ? n : 300_000;
}

function getFetchTimeoutMs(): number {
  const n = Number(process.env.VEIL_FETCH_TIMEOUT_MS ?? "15000");
  return Number.isFinite(n) && n >= 1000 ? n : 15_000;
}

export function getConcurrencyLimit(): number {
  const n = Number(process.env.VEIL_CONCURRENCY ?? "8");
  return Number.isFinite(n) ? Math.max(1, Math.min(25, Math.floor(n))) : 8;
}

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const val = map.get(key);
  if (val !== undefined) {
    map.delete(key);
    map.set(key, val);
  }
  return val;
}

function lruSet<K, V>(map: Map<K, V>, key: K, val: V, maxSize = MAX_CACHE_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const htmlCache = new Map<string, HtmlCacheEntry>();
const parsedCache = new Map<string, ParsedCacheEntry>();
const inflightRequests = new Map<
  string,
  Promise<{ entry: HtmlCacheEntry; tier: FetchTier; preExtracted?: { page: ExtractedPage; extractMs: number; key: string } }>
>();

const metrics = {
  tier0FreshHits: 0,
  tier0Revalidated304: 0,
  inflightCoalesced: 0,
  tier1Success: 0,
  tier1EscalatedToTier2: 0,
  tier2Success: 0,
  errors: 0,
  extractCount: 0,
  totalExtractMs: 0,
};

export function clearFetchCache(): void {
  htmlCache.clear();
  parsedCache.clear();
}

export function resetFetchMetrics(): void {
  metrics.tier0FreshHits = 0;
  metrics.tier0Revalidated304 = 0;
  metrics.inflightCoalesced = 0;
  metrics.tier1Success = 0;
  metrics.tier1EscalatedToTier2 = 0;
  metrics.tier2Success = 0;
  metrics.errors = 0;
  metrics.extractCount = 0;
  metrics.totalExtractMs = 0;
}

export function getFetchMetrics() {
  return {
    ...metrics,
    avgExtractMs: metrics.extractCount > 0 ? Number((metrics.totalExtractMs / metrics.extractCount).toFixed(3)) : 0,
    nativeParserActive: isNativeExtractorActive(),
    htmlCacheEntries: htmlCache.size,
    parsedCacheEntries: parsedCache.size,
    inflightCount: inflightRequests.size,
    concurrencyLimit: getConcurrencyLimit(),
  };
}

function extractTimed(html: string, baseUrl: string, maxChars: number, maxLinks: number): {
  page: ExtractedPage;
  extractMs: number;
} {
  const t0 = performance.now();
  const page = extractPage(html, baseUrl, { maxChars, maxLinks });
  const extractMs = performance.now() - t0;
  metrics.extractCount++;
  metrics.totalExtractMs += extractMs;
  return { page, extractMs };
}

function isPlainTextOrJson(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  return (
    lower.includes("application/json") ||
    lower.includes("text/plain") ||
    lower.includes("text/markdown") ||
    lower.includes("application/xml") ||
    lower.includes("text/xml")
  );
}

function wrapRawTextAsPage(rawText: string, finalUrl: string, maxChars: number): ExtractedPage {
  const truncated = rawText.length > maxChars;
  const markdown = truncated ? rawText.slice(0, maxChars) : rawText;
  return {
    title: new URL(finalUrl).pathname.split("/").filter(Boolean).pop() ?? finalUrl,
    description: "",
    canonicalUrl: finalUrl,
    markdown,
    textLength: markdown.length,
    truncated,
    isLikelySpaShell: false,
    challengeDetected: false,
    headings: [],
    links: [],
    images: [],
    codeBlocks: [],
  };
}

async function fetchTier1Http(
  url: string,
  cached?: HtmlCacheEntry,
): Promise<
  | { kind: "not-modified" }
  | { kind: "ok"; entry: HtmlCacheEntry }
  | { kind: "escalate"; status: number; entry?: HtmlCacheEntry; reason: string }
> {
  const cookieHeader = await buildCookieHeaderForUrl(url);
  const headers: Record<string, string> = {
    "User-Agent": DEFAULT_USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": "en-US,en;q=0.9",
  };
  if (cookieHeader) headers.Cookie = cookieHeader;
  if (cached?.etag) headers["If-None-Match"] = cached.etag;
  if (cached?.lastModified) headers["If-Modified-Since"] = cached.lastModified;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), getFetchTimeoutMs());

  try {
    const resp = await fetch(url, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: controller.signal,
    });

    const finalUrl = resp.url || url;
    validateUrl(finalUrl); // Guard against redirects into blocked private/metadata hosts

    if (resp.status === 304 && cached) {
      return { kind: "not-modified" };
    }

    const contentType = resp.headers.get("content-type") ?? "text/html";
    const html = await resp.text();
    const entry: HtmlCacheEntry = {
      html,
      finalUrl,
      status: resp.status,
      contentType,
      etag: resp.headers.get("etag") ?? undefined,
      lastModified: resp.headers.get("last-modified") ?? undefined,
      fetchedAt: Date.now(),
      originTier: "tier1-http",
    };

    if (resp.status === 401 || resp.status === 403 || resp.status === 429 || resp.status === 503) {
      return { kind: "escalate", status: resp.status, entry, reason: `HTTP ${resp.status}` };
    }
    return { kind: "ok", entry };
  } catch (err) {
    return {
      kind: "escalate",
      status: 0,
      reason: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchHtmlCoalesced(
  url: string,
  mode: ReadMode,
  maxChars: number,
  maxLinks: number,
  waitFor?: string,
  bypassCache = false,
): Promise<{
  entry: HtmlCacheEntry;
  tier: FetchTier;
  preExtracted?: { page: ExtractedPage; extractMs: number; key: string };
}> {
  const now = Date.now();
  const cached = !bypassCache ? lruGet(htmlCache, url) : undefined;

  // Tier 0: Fresh L1 cache hit (zero network)
  const freshMs = getFreshCacheMs();
  if (cached && freshMs > 0 && now - cached.fetchedAt <= freshMs) {
    if (mode !== "render" || cached.originTier === "tier2-browser") {
      metrics.tier0FreshHits++;
      return { entry: cached, tier: "tier0-cache" };
    }
  }

  // Coalesce identical concurrent in-flight requests
  const inflightKey = `${mode}\0${waitFor ?? ""}\0${url}`;
  const existing = inflightRequests.get(inflightKey);
  if (existing) {
    metrics.inflightCoalesced++;
    return existing;
  }

  const work = (async () => {
    // Explicit Tier 2 browser render requested
    if (mode === "render" || waitFor) {
      const rendered = await activeRenderer(url, { waitFor });
      const entry: HtmlCacheEntry = {
        html: rendered.html,
        finalUrl: rendered.finalUrl,
        status: rendered.status,
        contentType: "text/html",
        fetchedAt: Date.now(),
        originTier: "tier2-browser",
      };
      lruSet(htmlCache, url, entry);
      metrics.tier2Success++;
      return { entry, tier: "tier2-browser" as FetchTier };
    }

    // Tier 1: Fast HTTP/2 fetch with cookies & conditional ETag/304
    const revalidatable = cached && now - cached.fetchedAt <= getCacheTtlMs() ? cached : undefined;
    const t1 = await fetchTier1Http(url, revalidatable);

    if (t1.kind === "not-modified") {
      if (revalidatable) {
        revalidatable.fetchedAt = Date.now();
        lruSet(htmlCache, url, revalidatable);
        metrics.tier0Revalidated304++;
        return { entry: revalidatable, tier: "tier0-304" as FetchTier };
      }
      throw new Error(`Unexpected 304 Not Modified without cached entry for ${url}`);
    }

    if (t1.kind === "ok") {
      const entry = t1.entry;
      if (mode === "auto" && !isPlainTextOrJson(entry.contentType)) {
        // Single-pass extraction: serves both SPA shell detection and final output without parsing twice
        const extracted = extractTimed(entry.html, entry.finalUrl, maxChars, maxLinks);
        if (extracted.page.isLikelySpaShell) {
          metrics.tier1EscalatedToTier2++;
          const rendered = await activeRenderer(url);
          const t2Entry: HtmlCacheEntry = {
            html: rendered.html,
            finalUrl: rendered.finalUrl,
            status: rendered.status,
            contentType: "text/html",
            fetchedAt: Date.now(),
            originTier: "tier2-browser",
          };
          lruSet(htmlCache, url, t2Entry);
          metrics.tier2Success++;
          return { entry: t2Entry, tier: "tier2-browser" as FetchTier };
        }
        lruSet(htmlCache, url, entry);
        metrics.tier1Success++;
        const parsedKey = `${entry.finalUrl}\0${maxChars}\0${maxLinks}`;
        lruSet(parsedCache, parsedKey, { fetchedAt: entry.fetchedAt, page: extracted.page });
        return {
          entry,
          tier: "tier1-http" as FetchTier,
          preExtracted: { page: extracted.page, extractMs: extracted.extractMs, key: parsedKey },
        };
      }
      lruSet(htmlCache, url, entry);
      metrics.tier1Success++;
      return { entry, tier: "tier1-http" as FetchTier };
    }

    // Escalation path from Tier 1 -> Tier 2 (unless mode === "fast")
    if (mode === "fast") {
      if (t1.entry) {
        lruSet(htmlCache, url, t1.entry);
        metrics.tier1Success++;
        return { entry: t1.entry, tier: "tier1-http" as FetchTier };
      }
      throw new Error(`Fast HTTP fetch failed for ${url}: ${t1.reason}`);
    }

    metrics.tier1EscalatedToTier2++;
    try {
      const rendered = await activeRenderer(url);
      const t2Entry: HtmlCacheEntry = {
        html: rendered.html,
        finalUrl: rendered.finalUrl,
        status: rendered.status,
        contentType: "text/html",
        fetchedAt: Date.now(),
        originTier: "tier2-browser",
      };
      lruSet(htmlCache, url, t2Entry);
      metrics.tier2Success++;
      return { entry: t2Entry, tier: "tier2-browser" as FetchTier };
    } catch (renderErr) {
      if (t1.entry) {
        return { entry: t1.entry, tier: "tier1-http" as FetchTier };
      }
      throw renderErr;
    }
  })();

  inflightRequests.set(inflightKey, work);
  try {
    return await work;
  } catch (err) {
    metrics.errors++;
    throw err;
  } finally {
    inflightRequests.delete(inflightKey);
  }
}

export async function fetchAndExtract(
  rawUrl: string,
  options?: FetchPageOptions,
): Promise<FetchPageResult> {
  const t0 = performance.now();
  const normalizedUrl = validateUrl(rawUrl).toString();
  const mode: ReadMode = options?.mode ?? "auto";
  const maxChars = Math.max(500, Math.min(200_000, options?.maxChars ?? 25_000));
  const maxLinks = Math.max(0, Math.min(200, options?.maxLinks ?? 60));

  const { entry, tier, preExtracted } = await fetchHtmlCoalesced(
    normalizedUrl,
    mode,
    maxChars,
    maxLinks,
    options?.waitFor,
    Boolean(options?.bypassCache),
  );

  const parsedKey = `${entry.finalUrl}\0${maxChars}\0${maxLinks}`;
  let page: ExtractedPage;
  let extractMs = 0;

  if (preExtracted && preExtracted.key === parsedKey) {
    page = preExtracted.page;
    extractMs = preExtracted.extractMs;
  } else {
    const cachedParsed = lruGet(parsedCache, parsedKey);
    if (cachedParsed && cachedParsed.fetchedAt === entry.fetchedAt) {
      page = cachedParsed.page;
    } else if (isPlainTextOrJson(entry.contentType)) {
      page = wrapRawTextAsPage(entry.html, entry.finalUrl, maxChars);
      lruSet(parsedCache, parsedKey, { fetchedAt: entry.fetchedAt, page });
    } else {
      const res = extractTimed(entry.html, entry.finalUrl, maxChars, maxLinks);
      page = res.page;
      extractMs = res.extractMs;
      lruSet(parsedCache, parsedKey, { fetchedAt: entry.fetchedAt, page });
    }
  }

  if (options?.recordHistory !== false && !page.challengeDetected && page.textLength > 0) {
    try {
      getHistoryIndex().recordPage({
        url: entry.finalUrl,
        title: page.title || entry.finalUrl,
        description: page.description,
        content: page.markdown,
        tier,
      });
    } catch {
      // History write failure should never break page reading
    }
  }

  return {
    url: normalizedUrl,
    finalUrl: entry.finalUrl,
    status: entry.status,
    tier,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    extractMs: Number(extractMs.toFixed(3)),
    page,
  };
}

export interface BatchReadItem {
  url: string;
  ok: boolean;
  result?: FetchPageResult;
  error?: string;
}

/**
 * Concurrently reads up to 25 URLs in parallel using bounded worker concurrency across Tier-0/1/2.
 */
export async function fetchAndExtractMany(
  urls: string[],
  options?: FetchPageOptions & { concurrency?: number },
): Promise<BatchReadItem[]> {
  const limit = Math.max(1, Math.min(options?.concurrency ?? getConcurrencyLimit(), urls.length || 1));
  const results = new Array<BatchReadItem>(urls.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;
      if (idx >= urls.length) return;
      const target = urls[idx];
      try {
        const result = await fetchAndExtract(target, options);
        results[idx] = { url: target, ok: true, result };
      } catch (err) {
        results[idx] = {
          url: target,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
