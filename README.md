# Veil (`veil-mcp`)

A fast, general-purpose persistent headless browser MCP server built with **Bun**, **Rust (`bun:ffi`)**, **SQLite FTS5**, and **Chrome CDP**.

Works across **any website** (YouTube, TikTok, Instagram, Reddit, GitHub, forums, documentation, etc.) — headless by default for speed, with one-command visible Chrome tabs whenever you want to view a page or sign in, and automatic persistent multi-site session capture across restarts.

---

## Architecture

1. **3-Tier Adaptive Fetch Engine (`src/fetcher.ts`)**
   - **Tier 0 (Sub-ms Memory + Coalescing):** O(1) LRU HTML cache + parsed-object cache + global in-flight deduplication + conditional `ETag`/`If-Modified-Since` `304` revalidation.
   - **Tier 1 (Concurrent Cookie-Backed HTTP/2):** Direct Bun `fetch()` using your saved RFC 6265 Chrome cookies across up to 8–25 parallel workers.
   - **Tier 2 (Pooled Multi-Tab Headless Chrome):** Automatic escalation to a fair RWLock-synchronized `TabPool` when a site serves an empty SPA shell (`#root`, `#__next`, `ytd-app`, `shreddit-app`) or requires full browser rendering.
2. **Native Rust HTML-to-Markdown Extractor (`native/veil-parser`)**
   - Zero-dependency `cdylib` (`veil_parser.dll` / `libveil_parser.so` / `libveil_parser.dylib`) compiled with LTO and called via `bun:ffi`.
   - Extracts title, meta description, canonical URL, readable Markdown, headings, deduplicated resolved links, images, code blocks with language detection, SPA shell heuristics, and challenge/CAPTCHA detection — with an automatic Zero-DOM TypeScript fallback if the native library is unavailable.
3. **Automatic Multi-Site Session Persistence (`src/session-store.ts`, `src/browser-engine.ts`)**
   - Log into any site once in Veil's Chrome window (`window(action="show", url=...)`).
   - Veil automatically ticks common "Remember Me?" checkboxes, captures all cookies via CDP `Network.getAllCookies` (including `HttpOnly` and session cookies) plus per-origin `localStorage`/`sessionStorage`, and restores them automatically on every launch and every Tier-1 HTTP fetch.
   - Raw cookie values and tokens are **never** exposed in MCP tool responses.
4. **Frictionless Isolated Downloads (`src/tools/download.ts`)**
   - Direct cookie-backed HTTP fetch -> in-browser `fetch()` (up to 25 MB, zero Chrome download UI) -> browser-target CDP `Browser.setDownloadBehavior({ behavior: "allow" })` + Veil-isolated Chrome profile download preferences (eliminating "Keep / Discard" prompts inside Veil's isolated profile without touching your personal Chrome profile).
   - Automatic archive extraction (`.zip`, `.tar.gz`, `.tgz`, `.7z`, `.rar`) and source/text file preview.
5. **Offline Browsing Memory (`src/history-index.ts`)**
   - External-content SQLite FTS5 + BM25 index (`history.sqlite`, WAL mode, domain tags) indexing every read page for instant offline full-text search.

---

## Quick Start

### 1. Clone, Build Native Rust Extractor & Install Dependencies
```bash
git clone https://github.com/JamesO2008/veil-mcp.git
cd veil-mcp
bun run build:native
bun install
```

### 2. Add Veil to Your MCP Client

**Claude Desktop / Cursor / Windsurf / Antigravity (`mcpServers` JSON):**
```json
{
  "mcpServers": {
    "veil": {
      "command": "bun",
      "args": ["run", "/path/to/veil-mcp/src/index.ts"]
    }
  }
}
```

**Claude Code CLI:**
```bash
claude mcp add veil -- bun run /path/to/veil-mcp/src/index.ts
```

**Codex (`~/.codex/config.toml`):**
```toml
[mcp_servers.veil]
command = "bun"
args = ["run", "/path/to/veil-mcp/src/index.ts"]
```

---

## MCP Tools (9)

| Tool | Purpose |
|---|---|
| `read_page` | Read any URL at max speed (`auto` / `fast` / `render`) with Rust Markdown extraction and saved logins. |
| `read_many` | Read up to **25 URLs simultaneously** in parallel across Tier-0/1/2. |
| `interact` | Stateful browser control (`click`, `type`, `press`, `scroll`, `hover`, `select`, `wait_for`, `go_back`, `reload`) on persistent tabs. |
| `window` | `show` a real visible Chrome tab to read/watch/log in; `hide` to snapshot all sessions & return to silent headless; `tabs`, `close_tab`, `status`. |
| `screenshot` | Capture viewport or `full_page` JPEG/PNG with full media/CSS enabled and return as an inline MCP image. |
| `download` | Authenticated file download with zero "Keep / Discard" modal, plus optional archive extraction & code/text preview. |
| `search_history` | Instant offline SQLite FTS5 + BM25 search across previously read pages (optionally filtered by domain). |
| `sessions` | List remembered login domains & cookie counts (never leaks values), snapshot live cookies, or clear a single domain. |
| `cache_stats` | Inspect Tier-0/1/2 metrics, native Rust parser latency, active browser pool state, or clear L1 cache. |

---

## Configuration Environment Variables

| Variable | Default | Description |
|---|---|---|
| `VEIL_HEADLESS` | `auto` | `auto` (headless-first, `window(show)` on demand), `1` (always headless), `0` (always visible). |
| `VEIL_TAB_POOL` | `4` | Max concurrent pooled headless Chrome tabs (`1`–`8`). |
| `VEIL_CONCURRENCY` | `8` | Max concurrent HTTP/2 workers for `read_many` (`1`–`25`). |
| `VEIL_BLOCK_RESOURCES` | `1` | Block ads, trackers, fonts, and heavy media in headless mode (automatically disabled for `window(show)` and `screenshot`). |
| `VEIL_UNVERIFIED_DOWNLOADS` | `1` | Suppress Chrome download prompts strictly inside Veil's isolated profile (`0` to re-enable Safe Browsing prompts). |
| `VEIL_ALLOW_LOCAL` | `0` | Set `1` to allow fetching `localhost` / private RFC 1918 networks (blocked by default for SSRF safety). |
| `VEIL_NATIVE_PARSER` | `1` | Set `0` to force the Zero-DOM TypeScript extractor fallback instead of `veil_parser.dll`. |
| `VEIL_FRESH_CACHE_MS` | `15000` | Fresh L1 memory cache window (ms). |
| `VEIL_CACHE_TTL_MS` | `300000` | Conditional ETag/304 revalidation window (ms). |
| `VEIL_PROFILE_DIR` | `%LOCALAPPDATA%\veil\chrome-profile` | Isolated Chrome user data directory. |
| `VEIL_DOWNLOAD_DIR` | `%LOCALAPPDATA%\veil\downloads` | Default download & extraction directory. |
| `VEIL_HISTORY_PATH` | `%LOCALAPPDATA%\veil\history.sqlite` | SQLite FTS5 browsing history database path. |
| `VEIL_SESSION_PATH` | `%LOCALAPPDATA%\veil\session-state.json` | Persisted multi-site cookies & origin storage path. |
| `VEIL_CHROME_PATH` | auto-detected | Optional explicit Chrome/Chromium executable path. |

---

## Development & Verification

```bash
bun run build:native   # Compile native Rust HTML extractor (release + LTO)
bun run typecheck      # Strict TypeScript check
bun run test           # Full unit, E2E HTTP, SQLite FTS5, and MCP stdio suite
bun run build          # Production Bun bundle
bun run scripts/benchmark.ts  # Rust vs TS extractor, FTS5, and parallel read_many benchmarks
```
