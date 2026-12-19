# Analytics Script Payload & Network Benchmark

An open, reproducible benchmark comparing the script weight, network transfer, cookie behavior, connection timing, and Lighthouse Total Blocking Time (TBT) of **9 widely used web analytics scripts**.

- **Last measured:** `2026-12-19`
- **Test vantage:** Dinkelsbühl, Bavaria, Germany (`DE`, `AS3320 Deutsche Telekom AG`)
- **Runtime environment:** Node `v24.24.0`, `curl 8.14.1`, Google Chrome `157.0.8103.78`, Lighthouse `13.6.0`
- **Raw data:** [`data/latest.csv`](data/latest.csv) · [`data/2026-12-19.csv`](data/2026-12-19.csv) · [`data/2026-12-19.json`](data/2026-12-19.json)

## Summary (2026-12-19)

Sorted by primary script `gzip -9 -n` size (ascending). All byte figures are exact; network timings are the median of 20 fresh connections (`--no-keepalive`); Lighthouse TBT deltas are the median of 5 runs against a blank static HTML baseline (`0 ms` baseline TBT).

| Vendor | Script URL | Raw (B) | `gzip -9 -n` (B) | Brotli-11 (B) | Served Enc. | Wire Transfer (B) | Total Page Transfer (B) | Reqs | Cookies | Median DNS+TLS (ms) | TBT Delta (ms) |
|---|---|---:|---:|---:|:---:|---:|---:|---:|---:|---:|---:|
| **Cookie Free Analytics*** | `www.cookiefreeanalytics.com/cf.js` | 1,940 | 1,191 | 974 | `br` | 1,274 | 3,659 | 3 | 0 | 318.48 | 0 |
| **Plausible** | `plausible.io/js/script.js` | 2,841 | 1,285 | 1,122 | `br` | 1,271 | 1,921 | 1 | 0 | 22.62 | 0 |
| **Fathom** | `cdn.usefathom.com/script.js` | 6,981 | 2,086 | 1,793 | `br` | 2,100 | 3,213 | 2 | 0 | 22.57 | 0 |
| **Pirsch** | `api.pirsch.io/pa.js` | 11,847 | 3,473 | 3,025 | `gzip` | 3,531 | 3,963 | 1 | 0 | 228.02 | 0 |
| **OpenPanel** | `openpanel.dev/op1.js` | 10,702 | 3,676 | 3,277 | `br` | 3,777 | 6,227 | 3 | 0 | 24.06 | 0 |
| **Umami** | `cloud.umami.is/script.js` | 9,490 | 4,226 | 3,829 | `br` | 4,421 | 6,365 | 3 | 0 | 25.60 | 0 |
| **Simple Analytics** | `scripts.simpleanalyticscdn.com/latest.js` | 9,627 | 4,800 | 4,304 | `br` | 4,948 | 6,245 | 2 | 0 | 25.23 | 0 |
| **Matomo** | `cdn.matomo.cloud/matomo.js` | 86,661 | 28,640 | 24,936 | `br` | 27,769 | 28,798 | 2 | 2 | 25.77 | 0 |
| **Google Analytics 4** | `googletagmanager.com/gtag/js?id=G-XXXXXXXXXX` | 452,160 | 157,975 | 131,495 | `br` | 156,726 | 160,737 | 2 | 2 | 23.70 | +67 |

### *Transparency note on Cookie Free Analytics (`cf.js` + `cf-engagement.js`)

This repository is maintained by Prestons Creek Capital (the maker of Cookie Free Analytics). To keep the comparison fair and peer-reviewable:

- **Primary script (`/cf.js`):** `1,940 B` raw, `1,191 B` `gzip -9 -n`, `974 B` Brotli-11, `1,274 B` wire transfer (`br`).
- **Auto-loaded engagement script (`/cf-engagement.js`):** When `data-site` is present, `cf.js` dynamically loads `https://www.cookiefreeanalytics.com/cf-engagement.js` (`3,247 B` raw, `1,439 B` `gzip -9 -n`, `1,272 B` Brotli-11, `1,558 B` wire transfer).
- **Full pageview load in Chromium:** Both scripts plus the `/p` pageview beacon are included in the **Total Page Transfer** (`3,659 B`, including HTTP headers) and **Reqs** (`3`) columns above.

## Methodology

Each run executes `scripts/measure.mjs` against the canonical vendor list in `vendors.json`:

1. **Payload sizes (primary script):**
   - `raw_bytes`: exact uncompressed byte length fetched with `curl -sS -L --compressed`.
   - `gzip_9_n_bytes`: exact byte length of `gzip -9 -n` (maximum compression, no filename/timestamp in header).
   - `brotli_11_bytes`: exact byte length of Node's `zlib.brotliCompressSync` at quality `11`.
   - `content_encoding_served` and `wire_transfer_bytes`: actual `Content-Encoding` header and `size_download` served by the vendor CDN to `Accept-Encoding: br, gzip`.
2. **Network timing (20 fresh connections per vendor):**
   - 20 sequential `curl --no-keepalive` requests per script URL so every run performs a fresh connection setup.
   - `dns_ms` = `time_namelookup`, `tls_ms` = `time_appconnect - time_connect`, `dns_tls_ms` = `time_appconnect` (full DNS + TCP + TLS setup), `ttfb_ms` = `time_starttransfer`, `total_fetch_ms` = `time_total`. Both median and p95 are recorded in the CSV and JSON.
   - Network timings depend heavily on the measurement vantage, ISP routing, and CDN PoP selection; re-running from another region will produce different latencies while payload sizes remain identical.
3. **Browser network & cookie inspection (headless Chrome CDP):**
   - Each vendor's standard snippet is embedded in an identical minimal static HTML page served on `http://127.0.0.1`.
   - A clean temporary Chrome profile with cache disabled loads the page and waits 3.5 s after `load`.
   - `request_count`, `total_page_transfer_bytes` (sum of Chrome CDP `encodedDataLength` for all external vendor requests, including response headers), and `cookies_set` (`Network.getAllCookies`) are recorded.
   - *Localhost beacon note:* Plausible (`/js/script.js`) and Pirsch (`/pa.js`) intentionally skip sending pageview beacons on `localhost` / `127.0.0.1`, so their browser `request_count` is `1` on the local test harness. All other vendors initiated their pageview requests as recorded in `data/2026-12-19.json`.
4. **Lighthouse Total Blocking Time (TBT):**
   - 5 Lighthouse CLI runs on the blank baseline page (`/baseline.html`) and 5 runs on each vendor page, using the same headless Chrome binary.
   - `tbt_delta_ms` = `median(vendor TBT) - median(baseline TBT)`.
   - On 2026-12-19, GA4 (`gtag.js`) was the only script that produced measurable TBT on the blank page (`+67 ms` median across runs `[57, 60, 68, 73, 67]`, with `133.64 ms` median script evaluation time).
5. **Vendor URL notes:**
   - **GA4:** Uses canonical placeholder container `G-XXXXXXXXXX`. Production GA4 containers linked to Google Ads, Floodlight, or GTM tags can be significantly larger.
   - **Matomo:** Uses Matomo Cloud's standard core `https://cdn.matomo.cloud/matomo.js` rather than demo instances bundled with optional plugins.
   - **Plausible:** Uses the canonical `https://plausible.io/js/script.js` endpoint; newer per-site script URLs may vary.

## Reproduce locally

Requires Node.js >= 22, `curl`, `gzip`, Google Chrome (or Chromium), and the `lighthouse` CLI:

```bash
npm install -g lighthouse
node scripts/measure.mjs
```

Optional environment variables:

- `NET_RUNS=20` — number of fresh `curl` network timing runs per vendor
- `LH_RUNS=5` — number of Lighthouse runs per page
- `CHROME_PATH=/usr/bin/google-chrome` — explicit Chrome/Chromium binary path
- `RUN_DATE=YYYY-MM-DD` — override output filename date

## Automated quarterly updates

`docs/github-action-measure.yml` provides a ready-to-enable GitHub Action workflow (copy to `.github/workflows/measure.yml`) that runs quarterly (1 Jan, 1 Apr, 1 Jul, 1 Oct) and on `workflow_dispatch`, opening a pull request with fresh `data/YYYY-MM-DD.csv`, `data/latest.csv`, and `data/YYYY-MM-DD.json` files.

## License

MIT — Copyright (c) 2026 Prestons Creek Capital.
