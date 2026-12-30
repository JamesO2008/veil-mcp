import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildChromeLaunchArgs, configureProfileDownloadPrefs } from "../src/browser-engine.js";
import { extractPage, isNativeExtractorActive } from "../src/extractor.js";
import {
  clearFetchCache,
  fetchAndExtract,
  fetchAndExtractMany,
  getFetchMetrics,
  resetFetchMetrics,
  setRendererOverride,
} from "../src/fetcher.js";
import { HistoryIndex } from "../src/history-index.js";
import {
  buildCookieHeaderForUrl,
  clearDomainFromSession,
  cookieMatchesUrl,
  mergeSessionSnapshot,
  resetSessionCache,
  summarizeSessions,
} from "../src/session-store.js";
import { extractFilenameFromHeaders, sanitizeDownloadFilename } from "../src/tools/download.js";
import { getRegistrableDomain, normalizeUrl, validateUrl } from "../src/url-safety.js";

const TMP_ROOT = path.join(os.tmpdir(), `veil-test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

beforeAll(() => {
  mkdirSync(TMP_ROOT, { recursive: true });
});

afterAll(() => {
  setRendererOverride(null);
  clearFetchCache();
  resetSessionCache();
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup
  }
});

describe("URL safety & SSRF protection", () => {
  test("normalizes bare domains and validates public URLs", () => {
    expect(normalizeUrl("github.com/oven-sh/bun")).toBe("https://github.com/oven-sh/bun");
    expect(validateUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ").hostname).toBe("www.youtube.com");
    expect(getRegistrableDomain("sub.api.unknowncheats.me")).toBe("unknowncheats.me");
    expect(getRegistrableDomain("news.bbc.co.uk")).toBe("bbc.co.uk");
  });

  test("blocks dangerous schemes and private/metadata hosts when VEIL_ALLOW_LOCAL != 1", () => {
    const prev = process.env.VEIL_ALLOW_LOCAL;
    process.env.VEIL_ALLOW_LOCAL = "0";
    try {
      expect(() => validateUrl("file:///C:/Windows/System32/drivers/etc/hosts")).toThrow(/Blocked URL scheme/);
      expect(() => validateUrl("javascript:alert(1)")).toThrow(/Blocked URL scheme/);
      expect(() => validateUrl("http://169.254.169.254/latest/meta-data/")).toThrow(/Blocked private\/local host/);
      expect(() => validateUrl("http://127.0.0.1:8080/admin")).toThrow(/Blocked private\/local host/);
      expect(() => validateUrl("http://localhost:3000")).toThrow(/Blocked private\/local host/);
      expect(() => validateUrl("http://192.168.1.1/")).toThrow(/Blocked private\/local host/);
      expect(() => validateUrl("http://10.0.0.5/internal")).toThrow(/Blocked private\/local host/);
      expect(() => validateUrl("http://[::1]:8000/")).toThrow(/Blocked private\/local host/);
    } finally {
      if (prev === undefined) delete process.env.VEIL_ALLOW_LOCAL;
      else process.env.VEIL_ALLOW_LOCAL = prev;
    }
  });

  test("allows localhost explicitly when VEIL_ALLOW_LOCAL=1", () => {
    const prev = process.env.VEIL_ALLOW_LOCAL;
    process.env.VEIL_ALLOW_LOCAL = "1";
    try {
      expect(validateUrl("http://127.0.0.1:4321/test").port).toBe("4321");
    } finally {
      if (prev === undefined) delete process.env.VEIL_ALLOW_LOCAL;
      else process.env.VEIL_ALLOW_LOCAL = prev;
    }
  });
});

describe("HTML extractor (native Rust & TS fallback parity)", () => {
  const SAMPLE_HTML = `<!doctype html>
  <html lang="en">
    <head>
      <title>Veil Engine &amp; Architecture — Docs</title>
      <meta name="description" content="Ultra-fast &quot;zero-DOM&quot; browser extraction." />
      <link rel="canonical" href="https://veil.dev/docs/engine" />
      <style>body { color: #111; }</style>
      <script>const hidden = "never show this script";</script>
    </head>
    <body>
      <h1>Veil Overview</h1>
      <p>Read pages across <strong>any website</strong> at native speed.</p>
      <h2>Code Example</h2>
      <pre class="language-cpp"><code>#include &lt;iostream&gt;
int main() {
    std::cout &lt;&lt; "a &lt; b" &lt;&lt; std::endl;
    return 0;
}</code></pre>
      <ul>
        <li><a href="/guide/start">Getting Started</a></li>
        <li><a href="/guide/start">Duplicate Link</a></li>
        <li><a href="javascript:void(0)">Skip JS</a></li>
        <li><a href="https://github.com/veil-mcp/veil">GitHub Repo</a></li>
      </ul>
      <img src="/assets/hero.png" alt="Veil diagram" />
      <img src="/assets/1x1.gif" alt="pixel" />
    </body>
  </html>`;

  test("extracts title, meta, headings, deduped links, images, and preserves C++ << inside code", () => {
    const page = extractPage(SAMPLE_HTML, "https://veil.dev/docs/index.html");
    expect(page.title).toBe("Veil Engine & Architecture — Docs");
    expect(page.description).toBe('Ultra-fast "zero-DOM" browser extraction.');
    expect(page.canonicalUrl).toBe("https://veil.dev/docs/engine");
    expect(page.challengeDetected).toBe(false);
    expect(page.isLikelySpaShell).toBe(false);
    expect(page.markdown).toContain("Veil Overview");
    expect(page.markdown).toContain("Read pages across any website");
    expect(page.markdown).not.toContain("never show this script");
    expect(page.headings.length).toBeGreaterThanOrEqual(2);
    expect(page.headings[0]).toEqual({ level: 1, text: "Veil Overview" });
    expect(page.links.map((l) => l.url)).toEqual([
      "https://veil.dev/guide/start",
      "https://github.com/veil-mcp/veil",
    ]);
    expect(page.images).toEqual([{ alt: "Veil diagram", url: "https://veil.dev/assets/hero.png" }]);
    expect(page.codeBlocks.length).toBe(1);
    expect(page.codeBlocks[0].language).toBe("cpp");
    expect(page.codeBlocks[0].code).toContain('std::cout << "a < b" << std::endl;');
  });

  test("detects empty SPA shells and anti-bot challenge pages accurately", () => {
    const spaHtml = `<!doctype html><html><head><title>App</title></head><body><div id="__next"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>`;
    const spa = extractPage(spaHtml, "https://app.example.com/");
    expect(spa.isLikelySpaShell).toBe(true);
    expect(spa.challengeDetected).toBe(false);

    const cfHtml = `<!doctype html><html><head><title>Just a moment...</title></head><body><div class="cf-browser-verification">Checking your browser</div></body></html>`;
    const cf = extractPage(cfHtml, "https://protected.example.com/");
    expect(cf.challengeDetected).toBe(true);
    expect(cf.isLikelySpaShell).toBe(false);
  });

  test("reports native Rust extractor status matching VEIL_NATIVE_PARSER env", () => {
    if (process.env.VEIL_NATIVE_PARSER === "0") {
      expect(isNativeExtractorActive()).toBe(false);
    } else {
      expect(isNativeExtractorActive()).toBe(true);
    }
  });
});

describe("Multi-site session store & RFC 6265 cookie matching", () => {
  const sessionFile = path.join(TMP_ROOT, "session-state.json");

  test("merges cookies across multiple sites, builds accurate Cookie headers, and hides secrets in summary", async () => {
    const future = Math.floor(Date.now() / 1000) + 3600;
    const past = Math.floor(Date.now() / 1000) - 60;

    await mergeSessionSnapshot(
      [
        { name: "yt_sid", value: "SUPER_SECRET_YT_TOKEN", domain: ".youtube.com", path: "/", expires: future, httpOnly: true, secure: true },
        { name: "uc_bb", value: "SECRET_UC_COOKIE", domain: ".unknowncheats.me", path: "/forum", expires: -1, httpOnly: true, secure: true },
        { name: "host_only", value: "EXACT_HOST_ONLY", domain: "api.github.com", path: "/", expires: future, secure: true },
        { name: "expired_one", value: "GONE", domain: ".youtube.com", path: "/", expires: past, secure: true },
      ],
      {
        "https://www.youtube.com": { localStorage: { theme: "dark" }, sessionStorage: {} },
      },
      sessionFile,
    );

    // Domain cookie matches subdomains over https, never http when secure=true
    const ytHeader = await buildCookieHeaderForUrl("https://www.youtube.com/watch?v=1", sessionFile);
    expect(ytHeader).toBe("yt_sid=SUPER_SECRET_YT_TOKEN");
    expect(await buildCookieHeaderForUrl("http://www.youtube.com/watch?v=1", sessionFile)).toBeUndefined();

    // Path boundary check: /forum matches /forum/index.php, NOT /forums
    expect(await buildCookieHeaderForUrl("https://www.unknowncheats.me/forum/index.php", sessionFile)).toBe(
      "uc_bb=SECRET_UC_COOKIE",
    );
    expect(await buildCookieHeaderForUrl("https://www.unknowncheats.me/forums", sessionFile)).toBeUndefined();

    // Host-only cookie matches exact host, not unrelated subdomain
    expect(cookieMatchesUrl({ name: "h", value: "1", domain: "api.github.com", path: "/" }, new URL("https://api.github.com/user"))).toBe(true);
    expect(cookieMatchesUrl({ name: "h", value: "1", domain: "api.github.com", path: "/" }, new URL("https://evil.api.github.com/user"))).toBe(false);

    // Safe summary MUST NEVER leak raw cookie values or tokens
    const summary = await summarizeSessions(sessionFile);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("SUPER_SECRET_YT_TOKEN");
    expect(serialized).not.toContain("SECRET_UC_COOKIE");
    expect(serialized).not.toContain("EXACT_HOST_ONLY");
    expect(summary.totalDomains).toBe(3);
    expect(summary.totalCookies).toBe(3);

    // Clear a single domain cleanly
    const removed = await clearDomainFromSession("youtube.com", sessionFile);
    expect(removed).toBe(1);
    const afterSummary = await summarizeSessions(sessionFile);
    expect(afterSummary.domains.some((d) => d.domain === "youtube.com")).toBe(false);
    expect(afterSummary.domains.some((d) => d.domain === "unknowncheats.me")).toBe(true);
  });
});

describe("SQLite FTS5 HistoryIndex", () => {
  test("indexes, updates, searches globally & per-domain, and releases Windows file lock on close()", () => {
    const dbPath = path.join(TMP_ROOT, "history-test.sqlite");
    const idx = new HistoryIndex(dbPath);
    try {
      idx.recordPage({
        url: "https://github.com/oven-sh/bun",
        title: "Bun JavaScript Runtime",
        description: "Incredibly fast JS runtime, bundler, and package manager",
        content: "Bun implements native SQLite, FFI, and fast HTTP/2 fetching.",
        tier: "tier1-http",
      });
      idx.recordPage({
        url: "https://www.unknowncheats.me/forum/general-programming/12345.html",
        title: "Fast Pattern Scanner in Rust",
        description: "SIMD scanning techniques",
        content: "Using LLVM auto-vectorization and native FFI bindings for blazing speed.",
        tier: "tier1-http",
      });
      // Update existing URL without duplicating FTS row
      idx.recordPage({
        url: "https://github.com/oven-sh/bun",
        title: "Bun 1.3 Runtime",
        description: "Fast all-in-one toolkit",
        content: "Bun implements native SQLite, FFI, and fast HTTP/2 fetching with zero overhead.",
        tier: "tier0-304",
      });

      const allHits = idx.search("FFI");
      expect(allHits.length).toBe(2);

      const scoped = idx.search("FFI", "unknowncheats.me");
      expect(scoped.length).toBe(1);
      expect(scoped[0].domain).toBe("unknowncheats.me");
      expect(scoped[0].title).toContain("Rust");

      const stats = idx.stats();
      expect(stats.totalPages).toBe(2);
      expect(stats.uniqueDomains).toBe(2);
    } finally {
      idx.close();
    }

    // Reopen persistence check & clean Windows file deletion check
    const reopened = new HistoryIndex(dbPath);
    expect(reopened.search("vectorization").length).toBe(1);
    reopened.close();
    rmSync(dbPath, { force: true });
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("Isolated Chrome profile prefs & download filename safety", () => {
  test("writes download & safe-browsing prefs inside isolated profile only", () => {
    const profileDir = path.join(TMP_ROOT, "isolated-profile");
    const downloadDir = path.join(TMP_ROOT, "isolated-downloads");
    const prefsFile = configureProfileDownloadPrefs(profileDir, downloadDir, true);
    const prefs = JSON.parse(readFileSync(prefsFile, "utf8"));

    expect(prefs.download.prompt_for_download).toBe(false);
    expect(prefs.download.download_restrictions).toBe(0);
    expect(prefs.download.default_directory).toBe(path.resolve(downloadDir));
    expect(prefs.profile.default_content_setting_values.automatic_downloads).toBe(1);
    expect(prefs.safebrowsing.enabled).toBe(false);
    expect(prefs.safebrowsing.disable_download_protection).toBe(true);

    const args = buildChromeLaunchArgs(true);
    expect(args).toContain("--safebrowsing-disable-download-protection");
    expect(args.some((a) => a.includes("DownloadBubble"))).toBe(true);
  });

  test("sanitizes malicious Content-Disposition filenames against path traversal", () => {
    expect(sanitizeDownloadFilename("../../Windows/System32/evil.exe")).toBe("evil.exe");
    expect(extractFilenameFromHeaders('attachment; filename="../kevl@r.zip"', "https://site.test/dl?id=1")).toBe("kevl@r.zip");
    expect(extractFilenameFromHeaders("attachment; filename*=UTF-8''my%20archive.7z", "https://site.test/dl")).toBe("my archive.7z");
  });
});

describe("3-Tier Fetch Engine E2E against local HTTP server", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl = "";
  let prevAllowLocal: string | undefined;
  let prevSessionPath: string | undefined;
  let prevFreshMs: string | undefined;
  let hitCounter = 0;

  beforeAll(async () => {
    prevAllowLocal = process.env.VEIL_ALLOW_LOCAL;
    prevSessionPath = process.env.VEIL_SESSION_PATH;
    prevFreshMs = process.env.VEIL_FRESH_CACHE_MS;
    process.env.VEIL_ALLOW_LOCAL = "1";
    process.env.VEIL_FRESH_CACHE_MS = "15000";

    const mockSessionFile = path.join(TMP_ROOT, "e2e-session.json");
    process.env.VEIL_SESSION_PATH = mockSessionFile;
    resetSessionCache();
    await mergeSessionSnapshot(
      [{ name: "veil_auth", value: "logged_in_user_42", domain: "127.0.0.1", path: "/", expires: -1 }],
      {},
      mockSessionFile,
    );

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname.startsWith("/page/")) {
          const id = u.pathname.split("/").pop();
          const cookie = req.headers.get("cookie") ?? "none";
          return new Response(
            `<!doctype html><html><head><title>Article ${id}</title></head><body><h1>Article ${id}</h1><p>Cookie received: ${cookie}. Plenty of real readable article text so Tier 1 handles this immediately without launching Chrome.</p></body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (u.pathname === "/etag") {
          hitCounter++;
          if (req.headers.get("if-none-match") === '"v1"') {
            return new Response(null, { status: 304, headers: { etag: '"v1"' } });
          }
          return new Response(
            `<!doctype html><html><head><title>ETag Page</title></head><body><h1>ETag Demo</h1><p>Body content long enough to stay in Tier 1 and test conditional 304 revalidation cleanly.</p></body></html>`,
            { headers: { "content-type": "text/html", etag: '"v1"' } },
          );
        }
        if (u.pathname === "/spa") {
          return new Response(
            `<!doctype html><html><head><title>SPA Shell</title></head><body><div id="root"></div><script src="/bundle.js"></script><script src="/vendor.js"></script></body></html>`,
            { headers: { "content-type": "text/html" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    setRendererOverride(null);
    if (prevAllowLocal === undefined) delete process.env.VEIL_ALLOW_LOCAL;
    else process.env.VEIL_ALLOW_LOCAL = prevAllowLocal;
    if (prevSessionPath === undefined) delete process.env.VEIL_SESSION_PATH;
    else process.env.VEIL_SESSION_PATH = prevSessionPath;
    if (prevFreshMs === undefined) delete process.env.VEIL_FRESH_CACHE_MS;
    else process.env.VEIL_FRESH_CACHE_MS = prevFreshMs;
  });

  test("forwards saved login cookies on Tier-1, hits Tier-0 cache, and revalidates ETag 304", async () => {
    clearFetchCache();
    resetFetchMetrics();

    const first = await fetchAndExtract(`${baseUrl}/page/1`, { recordHistory: false });
    expect(first.tier).toBe("tier1-http");
    expect(first.page.title).toBe("Article 1");
    expect(first.page.markdown).toContain("veil_auth=logged_in_user_42");

    const second = await fetchAndExtract(`${baseUrl}/page/1`, { recordHistory: false });
    expect(second.tier).toBe("tier0-cache");
    expect(second.page.title).toBe("Article 1");

    // Test ETag 304 revalidation when fresh window expires
    process.env.VEIL_FRESH_CACHE_MS = "0";
    try {
      const e1 = await fetchAndExtract(`${baseUrl}/etag`, { recordHistory: false });
      expect(e1.tier).toBe("tier1-http");
      const e2 = await fetchAndExtract(`${baseUrl}/etag`, { recordHistory: false });
      expect(e2.tier).toBe("tier0-304");
      expect(e2.page.title).toBe("ETag Page");
      expect(hitCounter).toBe(2);
    } finally {
      process.env.VEIL_FRESH_CACHE_MS = "15000";
    }
  });

  test("reads 12 URLs simultaneously in parallel via read_many", async () => {
    clearFetchCache();
    const urls = Array.from({ length: 12 }, (_, i) => `${baseUrl}/page/${i + 10}`);
    const results = await fetchAndExtractMany(urls, { recordHistory: false, concurrency: 8 });
    expect(results.length).toBe(12);
    expect(results.every((r) => r.ok && r.result?.tier === "tier1-http")).toBe(true);
    expect(results[0].result?.page.title).toBe("Article 10");
    expect(results[11].result?.page.title).toBe("Article 21");
  });

  test("automatically escalates empty SPA shells from Tier-1 to Tier-2 browser renderer", async () => {
    clearFetchCache();
    let rendererCalls = 0;
    setRendererOverride(async (url) => {
      rendererCalls++;
      return {
        html: `<!doctype html><html><head><title>Hydrated SPA</title></head><body><h1>Hydrated Content</h1><p>Client-side JavaScript rendered this complete feed after Tier-2 escalation.</p></body></html>`,
        finalUrl: url,
        title: "Hydrated SPA",
        status: 200,
      };
    });

    try {
      const res = await fetchAndExtract(`${baseUrl}/spa`, { mode: "auto", recordHistory: false });
      expect(rendererCalls).toBe(1);
      expect(res.tier).toBe("tier2-browser");
      expect(res.page.title).toBe("Hydrated SPA");
      expect(res.page.markdown).toContain("Client-side JavaScript rendered");
      expect(getFetchMetrics().tier1EscalatedToTier2).toBeGreaterThanOrEqual(1);
    } finally {
      setRendererOverride(null);
    }
  });
});

describe("MCP stdio server handshake", () => {
  test("starts cleanly over stdio, advertises all 9 Veil tools, and responds to cache_stats & sessions", async () => {
    const bunBin = process.execPath;
    const historyFile = path.join(TMP_ROOT, "mcp-history.sqlite");
    const sessionFile = path.join(TMP_ROOT, "mcp-session.json");
    const transport = new StdioClientTransport({
      command: bunBin,
      args: ["run", path.resolve("src/index.ts")],
      env: {
        ...process.env,
        VEIL_HISTORY_PATH: historyFile,
        VEIL_SESSION_PATH: sessionFile,
      } as Record<string, string>,
    });

    const client = new Client({ name: "veil-test-client", version: "1.0.0" });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        "cache_stats",
        "download",
        "interact",
        "read_many",
        "read_page",
        "screenshot",
        "search_history",
        "sessions",
        "window",
      ]);

      const statsCall = await client.callTool({ name: "cache_stats", arguments: { action: "stats" } });
      const textBlock = (statsCall.content as Array<{ type: string; text?: string }>)[0];
      expect(textBlock.type).toBe("text");
      const parsed = JSON.parse(textBlock.text!);
      expect(parsed.fetchEngine).toBeDefined();
      expect(parsed.browser.policy).toBeDefined();

      const sessCall = await client.callTool({ name: "sessions", arguments: { action: "list" } });
      const sessText = (sessCall.content as Array<{ type: string; text?: string }>)[0].text!;
      expect(JSON.parse(sessText).totalDomains).toBe(0);
    } finally {
      await client.close();
    }
  }, 15_000);
});
