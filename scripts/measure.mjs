#!/usr/bin/env node
/**
 * Reproducible 9-vendor web analytics script payload, network & runtime benchmark.
 * Requires: Node.js >= 22, curl, gzip, Google Chrome / Chromium, and Lighthouse CLI.
 */

import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

const execFileAsync = promisify(execFile);

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const VENDORS_PATH = path.join(ROOT, "vendors.json");
const DATA_DIR = path.join(ROOT, "data");

const NET_RUNS = Number(process.env.NET_RUNS || 20);
const LH_RUNS = Number(process.env.LH_RUNS || 5);
const CHROME_PATH = process.env.CHROME_PATH || findChrome();
const LIGHTHOUSE_BIN = process.env.LIGHTHOUSE_BIN || "lighthouse";
const RUN_DATE = process.env.RUN_DATE || new Date().toISOString().slice(0, 10);

function findChrome() {
  for (const p of [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/opt/google/chrome/chrome",
  ]) {
    if (fs.existsSync(p)) return p;
  }
  return "google-chrome";
}

function round(n, digits = 2) {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function median(values) {
  return percentile(values, 50);
}

function csvEscape(val) {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function renderHtml(embedHtml = "") {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Analytics Script Benchmark</title>
  ${embedHtml}
</head>
<body>
  <main>
    <h1>Analytics Script Benchmark</h1>
    <p>Minimal static HTML test page for measuring third-party analytics script impact.</p>
  </main>
</body>
</html>`;
}

async function getVantage() {
  try {
    const res = await fetch("https://ipinfo.io/json", { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    return {
      city: j.city || "unknown",
      region: j.region || "unknown",
      country: j.country || "unknown",
      asn_org: j.org || "unknown",
      timezone: j.timezone || "unknown",
    };
  } catch {
    return { city: "unknown", region: "unknown", country: "unknown", asn_org: "unknown", timezone: "unknown" };
  }
}

function getToolVersions() {
  const safe = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8" }).trim().split("\n")[0];
    } catch {
      return "unknown";
    }
  };
  return {
    node: process.version,
    curl: safe("curl", ["--version"]),
    chrome: safe(CHROME_PATH, ["--version"]),
    lighthouse: safe(LIGHTHOUSE_BIN, ["--version"]),
  };
}

async function measurePayload(scriptUrl) {
  // Fetch uncompressed body via curl --compressed (supports br/gzip/deflate)
  const { stdout: rawBuf } = await execFileAsync(
    "curl",
    ["-sS", "-L", "--compressed", "--max-time", "20", scriptUrl],
    { encoding: "buffer", maxBuffer: 15 * 1024 * 1024 }
  );

  // Exact gzip -9 -n
  const gzipBuf = execFileSync("gzip", ["-9", "-n"], { input: rawBuf, maxBuffer: 15 * 1024 * 1024 });

  // Exact Brotli quality 11
  const brotliBuf = zlib.brotliCompressSync(rawBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
  });

  // Check Content-Encoding and wire bytes with Accept-Encoding: br, gzip
  const tmpHeaders = path.join(os.tmpdir(), `bench-hdr-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  try {
    const { stdout: meta } = await execFileAsync("curl", [
      "-sS",
      "-L",
      "-o",
      "/dev/null",
      "-D",
      tmpHeaders,
      "--max-time",
      "20",
      "-H",
      "Accept-Encoding: br, gzip",
      "-w",
      "%{http_code} %{size_download} %{url_effective}",
      scriptUrl,
    ]);
    const [httpCodeStr, wireBytesStr, effectiveUrl] = meta.trim().split(" ");
    const hdrText = fs.readFileSync(tmpHeaders, "utf8");
    // Last HTTP response block (in case of redirects)
    const blocks = hdrText.trim().split(/\r?\n\r?\n/);
    const lastBlock = blocks[blocks.length - 1] || "";
    const encMatch = lastBlock.match(/^content-encoding:\s*(.+)$/im);
    const contentEncoding = encMatch ? encMatch[1].trim().toLowerCase() : "identity";

    return {
      http_status: Number(httpCodeStr),
      effective_url: effectiveUrl,
      raw_bytes: rawBuf.length,
      gzip_9_n_bytes: gzipBuf.length,
      brotli_11_bytes: brotliBuf.length,
      content_encoding_served: contentEncoding,
      wire_transfer_bytes: Number(wireBytesStr),
    };
  } finally {
    fs.rmSync(tmpHeaders, { force: true });
  }
}

async function measureNetwork(scriptUrl, runs) {
  const dns = [];
  const tls = [];
  const dnsTls = [];
  const ttfb = [];
  const total = [];

  for (let i = 0; i < runs; i++) {
    const { stdout } = await execFileAsync("curl", [
      "-sS",
      "-L",
      "-o",
      "/dev/null",
      "--no-keepalive",
      "--max-time",
      "20",
      "-H",
      "Accept-Encoding: br, gzip",
      "-w",
      "%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{http_code}",
      scriptUrl,
    ]);
    const parts = stdout.trim().split(/\s+/).map(Number);
    const [tDns, tConn, tApp, tTtfb, tTotal, code] = parts;
    if (code < 200 || code >= 400) {
      throw new Error(`Network run ${i + 1} for ${scriptUrl} returned HTTP ${code}`);
    }
    const dnsMs = tDns * 1000;
    const tlsMs = tApp > tConn ? (tApp - tConn) * 1000 : 0;
    const dnsTlsMs = (tApp > 0 ? tApp : tConn) * 1000;
    dns.push(dnsMs);
    tls.push(tlsMs);
    dnsTls.push(dnsTlsMs);
    ttfb.push(tTtfb * 1000);
    total.push(tTotal * 1000);
  }

  return {
    runs,
    dns_ms: round(median(dns), 2),
    dns_p95_ms: round(percentile(dns, 95), 2),
    tls_ms: round(median(tls), 2),
    tls_p95_ms: round(percentile(tls, 95), 2),
    dns_tls_ms: round(median(dnsTls), 2),
    dns_tls_p95_ms: round(percentile(dnsTls, 95), 2),
    ttfb_ms: round(median(ttfb), 2),
    ttfb_p95_ms: round(percentile(ttfb, 95), 2),
    total_fetch_ms: round(median(total), 2),
    total_fetch_p95_ms: round(percentile(total, 95), 2),
  };
}

async function measureBrowserCdp(pageUrl) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bench-chrome-"));
  const debugPort = 19222 + Math.floor(Math.random() * 10000);

  const chrome = spawn(
    CHROME_PATH,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${userDataDir}`,
      `--remote-debugging-port=${debugPort}`,
      "--remote-debugging-address=127.0.0.1",
      "about:blank",
    ],
    { stdio: "ignore" }
  );

  try {
    // Wait for CDP endpoint
    let wsUrl = null;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        if (res.ok) {
          const targets = await res.json();
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    if (!wsUrl) throw new Error("Timed out waiting for headless Chrome CDP");

    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });

    let nextId = 1;
    const pending = new Map();
    const requests = new Map();
    let loadFired = false;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
        return;
      }
      const { method, params } = msg;
      if (method === "Network.requestWillBeSent") {
        const url = params.request?.url || "";
        if (!requests.has(params.requestId)) {
          requests.set(params.requestId, {
            url,
            method: params.request?.method || "GET",
            resourceType: params.type || "Other",
            status: null,
            transferBytes: 0,
            failed: false,
          });
        } else {
          // Redirect chain updates URL
          requests.get(params.requestId).url = url;
        }
      } else if (method === "Network.responseReceived") {
        const rec = requests.get(params.requestId);
        if (rec) {
          rec.status = params.response?.status ?? null;
          if (params.response?.encodedDataLength) {
            rec.transferBytes += params.response.encodedDataLength;
          }
        }
      } else if (method === "Network.loadingFinished") {
        const rec = requests.get(params.requestId);
        if (rec && typeof params.encodedDataLength === "number") {
          rec.transferBytes = Math.max(rec.transferBytes, params.encodedDataLength);
        }
      } else if (method === "Network.loadingFailed") {
        const rec = requests.get(params.requestId);
        if (rec) rec.failed = true;
      } else if (method === "Page.loadEventFired") {
        loadFired = true;
      }
    });

    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send("Page.enable");
    await send("Network.enable");
    await send("Network.setCacheDisabled", { cacheDisabled: true });
    await send("Page.navigate", { url: pageUrl });

    // Wait for load event (up to 15s) then settle 3.5s for async/defer sub-scripts & beacons
    const start = Date.now();
    while (!loadFired && Date.now() - start < 15000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    await new Promise((r) => setTimeout(r, 3500));

    const { cookies } = await send("Network.getAllCookies");
    ws.close();

    const vendorReqs = [...requests.values()].filter(
      (r) => r.url.startsWith("http") && !r.url.startsWith("http://127.0.0.1") && !r.url.startsWith("http://localhost")
    );
    const totalTransfer = vendorReqs.reduce((acc, r) => acc + (r.transferBytes || 0), 0);

    return {
      request_count: vendorReqs.length,
      total_page_transfer_bytes: Math.round(totalTransfer),
      cookies_set: cookies.length,
      cookie_names: cookies.map((c) => c.name),
      requests: vendorReqs,
    };
  } finally {
    chrome.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function measureLighthouseTbt(pageUrl, runs) {
  const tbts = [];
  const evals = [];

  for (let i = 0; i < runs; i++) {
    const { stdout } = await execFileAsync(
      LIGHTHOUSE_BIN,
      [
        pageUrl,
        "--output=json",
        "--only-categories=performance",
        "--only-audits=total-blocking-time,bootup-time",
        "--chrome-flags=--headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage",
        "--quiet",
      ],
      {
        env: { ...process.env, CHROME_PATH },
        maxBuffer: 25 * 1024 * 1024,
      }
    );
    const report = JSON.parse(stdout);
    const tbt = report.audits["total-blocking-time"]?.numericValue ?? 0;
    tbts.push(tbt);

    const bootItems = report.audits["bootup-time"]?.details?.items || [];
    const vendorEval = bootItems
      .filter((item) => item.url && !item.url.startsWith("http://127.0.0.1") && item.url !== "Unattributable")
      .reduce((sum, item) => sum + (item.scripting || 0), 0);
    evals.push(vendorEval);
  }

  return {
    runs,
    tbt_ms: round(median(tbts), 2),
    tbt_runs_ms: tbts.map((v) => round(v, 2)),
    script_eval_ms: round(median(evals), 2),
  };
}

async function main() {
  const vendors = JSON.parse(fs.readFileSync(VENDORS_PATH, "utf8"));
  const vantage = await getVantage();
  const versions = getToolVersions();

  console.log(`Benchmark date: ${RUN_DATE}`);
  console.log(`Vantage: ${vantage.city}, ${vantage.region}, ${vantage.country} (${vantage.asn_org})`);
  console.log(`Tools: Node ${versions.node} | ${versions.chrome} | Lighthouse ${versions.lighthouse}`);

  // Start local static HTTP server for blank baseline + each vendor test page
  const pageMap = new Map();
  pageMap.set("/baseline.html", renderHtml(""));
  for (const v of vendors) {
    pageMap.set(`/${v.id}.html`, renderHtml(v.embedHtml));
  }

  const server = http.createServer((req, res) => {
    const pathname = (req.url || "/").split("?")[0];
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    const html = pageMap.get(pathname);
    if (!html) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    console.log(`\nMeasuring Lighthouse baseline (${LH_RUNS} runs)...`);
    const baselineLh = await measureLighthouseTbt(`${baseUrl}/baseline.html`, LH_RUNS);
    console.log(`  Baseline median TBT: ${baselineLh.tbt_ms} ms (runs: ${baselineLh.tbt_runs_ms.join(", ")})`);

    // Also measure /cf-engagement.js standalone for full transparency in metadata
    const cfEngagementPayload = await measurePayload("https://www.cookiefreeanalytics.com/cf-engagement.js");

    const results = [];

    for (const v of vendors) {
      console.log(`\n=== ${v.name} (${v.scriptUrl}) ===`);
      const payload = await measurePayload(v.scriptUrl);
      console.log(
        `  Payload: raw=${payload.raw_bytes} B, gzip-9-n=${payload.gzip_9_n_bytes} B, br-11=${payload.brotli_11_bytes} B, served=${payload.content_encoding_served}, wire=${payload.wire_transfer_bytes} B`
      );

      const net = await measureNetwork(v.scriptUrl, NET_RUNS);
      console.log(
        `  Network (${NET_RUNS}x): dns=${net.dns_ms}ms, tls=${net.tls_ms}ms, dns+tls=${net.dns_tls_ms}ms (p95 ${net.dns_tls_p95_ms}ms), ttfb=${net.ttfb_ms}ms, total=${net.total_fetch_ms}ms`
      );

      const pageUrl = `${baseUrl}/${v.id}.html`;
      const browser = await measureBrowserCdp(pageUrl);
      console.log(
        `  Browser: requests=${browser.request_count}, total_transfer=${browser.total_page_transfer_bytes} B, cookies=${browser.cookies_set}`
      );

      const lh = await measureLighthouseTbt(pageUrl, LH_RUNS);
      const tbtDelta = round(lh.tbt_ms - baselineLh.tbt_ms, 2);
      console.log(
        `  Lighthouse (${LH_RUNS}x): tbt=${lh.tbt_ms}ms (delta=${tbtDelta}ms), script_eval=${lh.script_eval_ms}ms`
      );

      results.push({
        date: RUN_DATE,
        vendor_id: v.id,
        vendor: v.name,
        script_url: v.scriptUrl,
        http_status: payload.http_status,
        raw_bytes: payload.raw_bytes,
        gzip_9_n_bytes: payload.gzip_9_n_bytes,
        brotli_11_bytes: payload.brotli_11_bytes,
        content_encoding_served: payload.content_encoding_served,
        wire_transfer_bytes: payload.wire_transfer_bytes,
        total_page_transfer_bytes: browser.total_page_transfer_bytes,
        request_count: browser.request_count,
        cookies_set: browser.cookies_set,
        dns_ms: net.dns_ms,
        dns_p95_ms: net.dns_p95_ms,
        tls_ms: net.tls_ms,
        tls_p95_ms: net.tls_p95_ms,
        dns_tls_ms: net.dns_tls_ms,
        dns_tls_p95_ms: net.dns_tls_p95_ms,
        ttfb_ms: net.ttfb_ms,
        ttfb_p95_ms: net.ttfb_p95_ms,
        total_fetch_ms: net.total_fetch_ms,
        total_fetch_p95_ms: net.total_fetch_p95_ms,
        tbt_baseline_ms: baselineLh.tbt_ms,
        tbt_vendor_ms: lh.tbt_ms,
        tbt_delta_ms: tbtDelta,
        script_eval_ms: lh.script_eval_ms,
        notes: v.notes,
        _detail: {
          effective_url: payload.effective_url,
          cookie_names: browser.cookie_names,
          requests: browser.requests,
          tbt_runs_ms: lh.tbt_runs_ms,
        },
      });
    }

    // Sort by gzip_9_n_bytes ascending
    results.sort((a, b) => a.gzip_9_n_bytes - b.gzip_9_n_bytes);

    fs.mkdirSync(DATA_DIR, { recursive: true });

    const csvColumns = [
      "date",
      "vendor_id",
      "vendor",
      "script_url",
      "http_status",
      "raw_bytes",
      "gzip_9_n_bytes",
      "brotli_11_bytes",
      "content_encoding_served",
      "wire_transfer_bytes",
      "total_page_transfer_bytes",
      "request_count",
      "cookies_set",
      "dns_ms",
      "dns_p95_ms",
      "tls_ms",
      "tls_p95_ms",
      "dns_tls_ms",
      "dns_tls_p95_ms",
      "ttfb_ms",
      "ttfb_p95_ms",
      "total_fetch_ms",
      "total_fetch_p95_ms",
      "tbt_baseline_ms",
      "tbt_vendor_ms",
      "tbt_delta_ms",
      "script_eval_ms",
      "notes",
    ];

    const csvLines = [
      csvColumns.join(","),
      ...results.map((r) => csvColumns.map((c) => csvEscape(r[c])).join(",")),
    ];
    const csvContent = csvLines.join("\n") + "\n";

    const datedCsvPath = path.join(DATA_DIR, `${RUN_DATE}.csv`);
    const latestCsvPath = path.join(DATA_DIR, "latest.csv");
    const datedJsonPath = path.join(DATA_DIR, `${RUN_DATE}.json`);

    fs.writeFileSync(datedCsvPath, csvContent, "utf8");
    fs.writeFileSync(latestCsvPath, csvContent, "utf8");

    const fullJson = {
      schema_version: "1.0",
      date: RUN_DATE,
      generated_at_utc: new Date().toISOString(),
      vantage,
      tools: versions,
      config: {
        network_runs_per_vendor: NET_RUNS,
        lighthouse_runs_per_vendor: LH_RUNS,
      },
      baseline_lighthouse: baselineLh,
      transparency: {
        cfa_cf_engagement_js: {
          url: "https://www.cookiefreeanalytics.com/cf-engagement.js",
          raw_bytes: cfEngagementPayload.raw_bytes,
          gzip_9_n_bytes: cfEngagementPayload.gzip_9_n_bytes,
          brotli_11_bytes: cfEngagementPayload.brotli_11_bytes,
          content_encoding_served: cfEngagementPayload.content_encoding_served,
          wire_transfer_bytes: cfEngagementPayload.wire_transfer_bytes,
        },
      },
      results,
    };

    fs.writeFileSync(datedJsonPath, JSON.stringify(fullJson, null, 2) + "\n", "utf8");
    console.log(`\nWrote:
  ${datedCsvPath}
  ${latestCsvPath}
  ${datedJsonPath}`);
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
