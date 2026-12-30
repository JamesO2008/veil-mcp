import { existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { clearFetchCache, fetchAndExtract, fetchAndExtractMany } from "../src/fetcher.js";
import { HistoryIndex } from "../src/history-index.js";

function generateRealisticHtml(sizeTargetBytes: number): string {
  const sections: string[] = [
    `<!doctype html><html lang="en"><head><title>High-Density Engineering Thread — Veil Bench</title>`,
    `<meta name="description" content="Benchmark page with nested markup, links, images, and code blocks." />`,
    `<style>.card{display:flex;gap:12px} .nav{position:sticky}</style>`,
    `<script>window.__INITIAL_STATE__ = {"items":[1,2,3,4,5],"tracking":"ignored"};</script></head><body>`,
    `<main><h1>Systems Performance Benchmark</h1>`,
  ];
  let idx = 0;
  while (sections.join("").length < sizeTargetBytes) {
    idx++;
    sections.push(
      `<article class="post"><h2>Section ${idx}: Kernel &amp; Browser Pipeline</h2>`,
      `<p>In iteration ${idx}, we measure HTML-to-Markdown throughput, entity decoding (&amp; &lt; &gt; &mdash;), and link resolution across realistic web pages.</p>`,
      `<pre class="language-rust"><code>pub fn scan_chunk_${idx}(buf: &amp;[u8]) -&gt; usize { buf.iter().filter(|&amp;&amp;b| b == b'&lt;').count() }</code></pre>`,
      `<ul><li><a href="/topic/${idx}">Topic ${idx}</a></li><li><a href="https://example.org/ref/${idx}">Reference ${idx}</a></li></ul>`,
      `<img src="/img/chart-${idx}.png" alt="Chart ${idx}" /></article>`,
    );
  }
  sections.push(`</main></body></html>`);
  return sections.join("\n");
}

async function benchExtractor(label: string, nativeFlag: "1" | "0", html: string, iterations: number): Promise<number> {
  const script = `
    import { extractPage, isNativeExtractorActive } from "./src/extractor.ts";
    const html = await Bun.file(${JSON.stringify(html)}).text();
    for (let i = 0; i < 10; i++) extractPage(html, "https://bench.veil.dev/page");
    const t0 = performance.now();
    for (let i = 0; i < ${iterations}; i++) {
      extractPage(html, "https://bench.veil.dev/page", { maxChars: 25000, maxLinks: 60 });
    }
    const elapsed = performance.now() - t0;
    console.log(JSON.stringify({ native: isNativeExtractorActive(), elapsed, perPageMs: elapsed / ${iterations} }));
  `;
  const proc = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: path.resolve("."),
    env: { ...process.env, VEIL_NATIVE_PARSER: nativeFlag },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`${label} failed: ${proc.stderr.toString("utf8")}`);
  }
  const out = JSON.parse(proc.stdout.toString("utf8").trim()) as {
    native: boolean;
    elapsed: number;
    perPageMs: number;
  };
  console.log(
    `  ${label.padEnd(28)} | native=${String(out.native).padEnd(5)} | ${out.perPageMs.toFixed(3)} ms/page | ${(1000 / out.perPageMs).toFixed(0)} pages/sec`,
  );
  return out.perPageMs;
}

async function main(): Promise<void> {
  const tmpDir = path.join(os.tmpdir(), `veil-bench-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  const htmlPath = path.join(tmpDir, "sample-80kb.html");
  const sampleHtml = generateRealisticHtml(80_000);
  await Bun.write(htmlPath, sampleHtml);

  console.log(`\n=== 1. HTML Extraction Throughput (${(sampleHtml.length / 1024).toFixed(1)} KB realistic page, 200 iterations) ===`);
  const rustMs = await benchExtractor("Rust native (bun:ffi)", "1", htmlPath, 200);
  const tsMs = await benchExtractor("Zero-DOM TS fallback", "0", htmlPath, 200);
  console.log(`  Speedup (Rust vs TS):        ${(tsMs / rustMs).toFixed(2)}x`);

  console.log(`\n=== 2. Parallel read_many vs Sequential (20 URLs with simulated 40ms network RTT each) ===`);
  process.env.VEIL_ALLOW_LOCAL = "1";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      await new Promise((r) => setTimeout(r, 40));
      const id = new URL(req.url).pathname.split("/").pop();
      return new Response(sampleHtml.replace("Systems Performance Benchmark", `Page ${id}`), {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    },
  });

  try {
    const urls = Array.from({ length: 20 }, (_, i) => `http://127.0.0.1:${server.port}/doc/${i + 1}`);

    clearFetchCache();
    const tSeq0 = performance.now();
    for (const u of urls) {
      await fetchAndExtract(u, { mode: "fast", recordHistory: false, bypassCache: true });
    }
    const seqMs = performance.now() - tSeq0;

    clearFetchCache();
    const tPar0 = performance.now();
    await fetchAndExtractMany(urls, { mode: "fast", recordHistory: false, bypassCache: true, concurrency: 10 });
    const parMs = performance.now() - tPar0;

    const tCache0 = performance.now();
    await fetchAndExtractMany(urls, { mode: "fast", recordHistory: false, concurrency: 10 });
    const cacheMs = performance.now() - tCache0;

    console.log(`  Sequential 20 pages:         ${seqMs.toFixed(1)} ms`);
    console.log(`  Parallel read_many (c=10):   ${parMs.toFixed(1)} ms (${(seqMs / parMs).toFixed(2)}x faster)`);
    console.log(`  Tier-0 L1 cache (20 pages):  ${cacheMs.toFixed(2)} ms (${(seqMs / Math.max(cacheMs, 0.01)).toFixed(0)}x faster)`);
  } finally {
    server.stop(true);
  }

  console.log(`\n=== 3. SQLite FTS5 History Index (500 indexed pages, 200 BM25 queries) ===`);
  const dbPath = path.join(tmpDir, "bench-history.sqlite");
  const idx = new HistoryIndex(dbPath);
  const tIns0 = performance.now();
  for (let i = 0; i < 500; i++) {
    const domain = i % 3 === 0 ? "github.com" : i % 3 === 1 ? "unknowncheats.me" : "youtube.com";
    idx.recordPage({
      url: `https://${domain}/item/${i}`,
      title: `Entry ${i} about ${i % 5 === 0 ? "Rust FFI" : "Browser Automation"}`,
      description: `Bench entry #${i}`,
      content: `Detailed notes on page ${i} covering HTTP/2 pooling, CDP sessions, and SQLite FTS5 indexing.`,
      tier: "tier1-http",
    });
  }
  const insMs = performance.now() - tIns0;

  const tQ0 = performance.now();
  let totalHits = 0;
  for (let i = 0; i < 200; i++) {
    totalHits += idx.search("Rust FFI", "github.com", 20).length;
  }
  const qMs = performance.now() - tQ0;
  idx.close();

  console.log(`  Insert 500 pages:            ${insMs.toFixed(1)} ms (${(insMs / 500).toFixed(2)} ms/page)`);
  console.log(`  200 domain-scoped FTS5:      ${qMs.toFixed(2)} ms (${(qMs / 200).toFixed(3)} ms/query, ${totalHits} hits)`);

  if (existsSync(tmpDir)) rmSync(tmpDir, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
