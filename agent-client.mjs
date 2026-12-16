#!/usr/bin/env node
import { open, readFile, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

export const CLIENT_VERSION = "0.18.0";

const PRODUCTS = {
  resolve: { path: "/api/resolve", maxUrls: 1, price: "0.002" },
  diff: { path: "/api/diff", maxUrls: 1, price: "0.004" },
  "pricing-snapshot": { path: "/api/pricing-snapshot", maxUrls: 5, price: "0.02" },
  "page-watch-30d": { path: "/api/page-watch-30d", maxUrls: 5, price: "0.50" },
  "x402-scout": { path: "/api/x402-scout", maxUrls: 0, price: "0.05" },
  "x402-market": { path: "/api/x402-market", maxUrls: 0, price: "0.50" },
  weather: { path: "/api/weather", maxUrls: 0, price: "0.005" },
  "gpu-prices": { path: "/api/gpu-prices", maxUrls: 0, price: "0.02" },
  "gpu-history": { path: "/api/gpu-history", maxUrls: 0, price: "2.00" },
  "gpu-series": { path: "/api/gpu-series", maxUrls: 0, price: "0.05" },
  "data-qa": { path: "/api/data-qa", method: "POST", price: "0.10" },
};
export const prices = Object.freeze(Object.fromEntries(Object.entries(PRODUCTS).map(([name, p]) => [name, p.price])));
const USDC = {
  "eip155:8453": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "eip155:84532": "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
};
const BASE_RECEIVER = "0x788aa4a08da3025c5b5a68be80752ca244e73158";
const isService = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,159}$/.test(value);

function validateBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password) {
    throw new Error("API_BASE_URL must use HTTPS (HTTP is allowed for localhost).");
  }
  return url;
}

export function buildEndpoint(baseUrl, action, urls = []) {
  const product = PRODUCTS[action];
  if (!Object.hasOwn(PRODUCTS, action)) throw new Error(`Unknown action: ${action}`);
  const endpoint = new URL(product.path, validateBaseUrl(baseUrl));
  if (action === "data-qa") {
    if (!Array.isArray(urls) || urls.length) throw new Error("Send data-qa records as JSON, never URL parameters.");
    return endpoint;
  }
  if (action.startsWith("gpu-")) {
    if (!Array.isArray(urls) || urls.length % 2) throw new Error("GPU actions accept named options only.");
    for (let i = 0; i < urls.length; i += 2) {
      const key = urls[i].slice(2);
      const value = String(urls[i + 1]);
      const valid = key === "edition" ? /^[a-f0-9]{64}$/.test(value) :
        key === "model" ? action !== "gpu-history" && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(value) : action === "gpu-prices" && (
        (key === "market" && ["spot", "on_demand"].includes(value)) ||
        (key === "placement" && ["any", "single_node"].includes(value)) ||
        (["gpus", "minVram", "hours"].includes(key) && /^[1-9]\d{0,3}$/.test(value) &&
          Number(value) <= (key === "hours" ? 8760 : 1024)));
      if (!urls[i].startsWith("--") || !valid || endpoint.searchParams.has(key)) throw new Error("Invalid or repeated GPU option.");
      endpoint.searchParams.set(key, value);
    }
    return endpoint;
  }
  if (action === "weather") {
    const allowed = ["city", "country", "lat", "lon", "station", "maxPrecipPct", "maxWindKph", "minTempC", "maxTempC", "durationHours", "requireWindow", "edition"];
    if (!Array.isArray(urls) || urls.length % 2) throw new Error("Weather requires named options.");
    const q = endpoint.searchParams;
    for (let i = 0; i < urls.length; i += 2) {
      const key = urls[i].slice(2);
      if (!urls[i].startsWith("--") || !allowed.includes(key) || q.has(key) || !String(urls[i + 1]).trim() ||
          (key === "edition" && !isHash(urls[i + 1])) || (key === "requireWindow" && String(urls[i + 1]) !== "1")) {
        throw new Error("Invalid or repeated weather option.");
      }
      q.set(key, urls[i + 1]);
    }
    if (q.has("lat") !== q.has("lon") || Number(q.has("city")) + Number(q.has("lat")) + Number(q.has("station")) !== 1 ||
        (q.has("country") && !q.has("city"))) {
      throw new Error("Use --city [--country], --lat with --lon, or --station.");
    }
    return endpoint;
  }
  if (product.maxUrls === 0) {
    if (!Array.isArray(urls) || urls.length % 2) throw new Error("Market actions accept named options only.");
    for (let i = 0; i < urls.length; i += 2) {
      const flag = urls[i];
      const value = urls[i + 1];
      const category = flag === "--category" && action === "x402-scout" && ["All", "AI", "Blockchain", "Compute", "Content", "Data", "Finance", "Other", "Verification"].includes(value);
      const service = flag === "--service" && action === "x402-scout" && isService(value);
      const edition = flag === "--edition" && isHash(value);
      if (!(category || edition || service) || endpoint.searchParams.has(flag.slice(2))) throw new Error("Invalid or repeated market option.");
      endpoint.searchParams.set(flag.slice(2), value);
    }
    if (endpoint.searchParams.has("service") && (endpoint.searchParams.get("category") ?? "All") !== "All") {
      throw new Error("A service selects its own category.");
    }
    return endpoint;
  }
  if (action === "resolve" && Array.isArray(urls) && urls.length > 1) {
    for (let i = 1; i < urls.length; i += 2) {
      const field = urls[i] === "--table-sha256" ? "tableSha256" : urls[i] === "--markdown-sha256" ? "markdownSha256" : null;
      if (!field || endpoint.searchParams.has(field) || !isHash(urls[i + 1])) {
        throw new Error("Resolve needs 1 URL and optional unique table or Markdown SHA-256 pins from the free preview.");
      }
      endpoint.searchParams.set(field, urls[i + 1]);
    }
    urls = urls.slice(0, 1);
  }
  if (!Array.isArray(urls) || !urls.length || urls.length > product.maxUrls) {
    throw new Error(`${action} needs 1${product.maxUrls > 1 ? ` to ${product.maxUrls}` : ""} URL(s).`);
  }
  for (const value of urls) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Targets must be public HTTP(S) URLs without credentials.");
    }
    url.hash = "";
    endpoint.searchParams.append("url", url.toString());
  }
  return endpoint;
}

function decodeHeader(value) {
  return value ? JSON.parse(Buffer.from(value, "base64url").toString("utf8")) : null;
}

async function readJsonResponse(response) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { throw new Error(`Expected JSON; received HTTP ${response.status}.`); }
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${body.error || body.message || "Request failed"}`);
  return body;
}

export async function discoverServices(baseUrl = "https://fetchdelta.com", fetchImpl = fetch) {
  const base = validateBaseUrl(baseUrl);
  const getJson = async (url) => readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
  const manifest = await getJson(new URL("/manifest", base));
  if (!Array.isArray(manifest.products)) throw new Error("The API manifest has no product list.");
  const search = new URL("https://api.cdp.coinbase.com/platform/v2/x402/discovery/search");
  search.search = new URLSearchParams({ urlSubstring: base.origin, curatedOnly: "false", limit: "20" }).toString();
  let resources = [];
  let catalog = { status: "available", url: search.href };
  try {
    const result = await getJson(search);
    if (!Array.isArray(result.resources)) throw new Error("The catalog returned no resource list.");
    resources = result.resources;
    if (result.partialResults) catalog.status = "partial";
  } catch (error) {
    catalog = { ...catalog, status: "unavailable", error: error.message };
  }
  const products = [], postProducts = [];
  for (const [name, product] of Object.entries(PRODUCTS)) {
    const endpoint = new URL(product.path, base).href;
    const method = product.method || "GET";
    if (method === "POST" && !manifest.postProducts) continue;
    const entries = method === "POST" ? manifest.postProducts : manifest.products;
    const entry = entries.find((item) => item.name === name && item.url === endpoint && item.method === method);
    if (!entry) throw new Error(`The API manifest is missing the expected ${name} endpoint.`);
    const indexed = resources.find((item) => item.resource === endpoint && item.type === "http");
    const output = method === "POST" ? postProducts : products;
    output.push({
      name, method, url: endpoint, price: entry.price,
      ...(method === "POST" ? { preview: endpoint + "/preview", unit: "record" } : { maxUrls: product.maxUrls }),
      listedInBazaar: indexed ? true : catalog.status === "available" ? false : null,
      catalogUpdatedAt: indexed?.lastUpdated || null,
    });
  }
  return {
    api: base.origin, catalog, products, postProducts,
    note: "Catalog presence is separate from availability. Inspect the endpoint for its current payment requirements; discovery cannot pay.",
  };
}

export async function previewPage(baseUrl, targetUrl, fetchImpl = fetch) {
  const endpoint = buildEndpoint(baseUrl, "resolve", [targetUrl]);
  endpoint.pathname = "/api/resolve/preview";
  return readJsonResponse(await fetchImpl(endpoint, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

export async function previewMarket(baseUrl, fetchImpl = fetch, service = null) {
  const url = new URL("/api/x402-market/preview", validateBaseUrl(baseUrl));
  if (service !== null) {
    if (!isService(service)) throw new Error("Invalid service slug.");
    url.searchParams.set("service", service);
  }
  return readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

export async function previewGpu(endpoint, fetchImpl = fetch) {
  const url = new URL("/api/gpu-prices/preview", validateBaseUrl(endpoint));
  url.search = new URL(endpoint).search;
  return readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

function matchesGpuWorkload(endpoint, result, rows) {
  const params = endpoint.searchParams;
  const q = result.query;
  const placement = params.get("placement") ?? "any";
  return q?.model === (params.get("model") ?? "h100").toLowerCase() &&
    q.gpus === Number(params.get("gpus") ?? 1) && q.hours === Number(params.get("hours") ?? 24) &&
    q.market === (params.get("market") ?? "on_demand") &&
    q.minVram === (params.has("minVram") ? Number(params.get("minVram")) : null) &&
    q.placement === placement && Array.isArray(rows) && rows.length > 0 &&
    rows.every(row => row?.market === q.market && row.vramGb >= (q.minVram ?? 0) &&
      Number.isInteger(row.unitGpus) && row.unitGpus > 0 && row.units === Math.ceil(q.gpus / row.unitGpus) &&
      (placement !== "single_node" || row.units === 1));
}

export function checkGpuPreview(endpoint, preview) {
  const pinned = endpoint.searchParams.get("edition");
  if (!/^[a-f0-9]{64}$/.test(preview?.edition) || (pinned && pinned !== preview.edition)) {
    throw new Error("Missing or changed GPU edition. Inspect the free preview before paying.");
  }
  if (endpoint.pathname === "/api/gpu-prices" && (preview.comparisonAvailable !== true || !(preview.providers >= 2))) {
    throw new Error("Fewer than two matching GPU providers.");
  }
  if (endpoint.pathname === "/api/gpu-prices" && !matchesGpuWorkload(endpoint, preview, preview.sample)) {
    throw new Error("GPU preview does not match the requested workload.");
  }
  if (endpoint.pathname === "/api/gpu-prices" && !/^[a-f0-9]{64}$/.test(preview.comparisonSha256)) {
    throw new Error("GPU comparison checksum unavailable.");
  }
  if (endpoint.pathname === "/api/gpu-history" && (preview.archive?.format !== "fetchdelta.gpu.v1" ||
      !/^[a-f0-9]{64}$/.test(preview.archive?.sha256) || !(preview.coverage?.weeklyRows > 0))) {
    throw new Error("GPU history unavailable.");
  }
  if (endpoint.pathname === "/api/gpu-series") {
    const h = preview.history;
    const model = (endpoint.searchParams.get("model") || "h100").toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(h?.model || "") || ![h.model, h.family].includes(model) ||
        !/^[a-f0-9]{64}$/.test(h.seriesSha256) || !h.series?.some(s => s.weeksWith3Providers >= 2)) {
      throw new Error("No matching weekly GPU series with enough providers.");
    }
    endpoint.searchParams.set("model", h.model);
  }
  endpoint.searchParams.set("edition", preview.edition);
  if (endpoint.pathname === "/api/gpu-series") return preview.history.seriesSha256;
  if (endpoint.pathname === "/api/gpu-prices") return preview.comparisonSha256;
}

const sha256 = input => createHash("sha256").update(input).digest("hex");

const isHash = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// Project only public fields locally, before any network call. The same
// fixed key order is used by the server to hash the normalized record.
export function qaRequest(input) {
  const { record, edition } = input || {};
  const object = v => v && typeof v === "object" && !Array.isArray(v);
  const text = (s, n = 160) => typeof s === "string" && s.trim() && s.length <= n && !/[\x00-\x1f\x7f]/.test(s);
  if (!object(record) || !text(record.name) || !object(record.protocols) ||
      Object.keys(input).some(k => k !== "record" && k !== "edition") ||
      (edition !== undefined && !isHash(edition))) throw new Error("Invalid data-qa record or edition.");
  const protocols = {};
  for (const kind of ["a2a", "mcp"]) {
    const raw = record.protocols[kind];
    if (raw == null) continue;
    const error = new Error("Expected public HTTPS card origins without credentials, queries or fragments.");
    if (!text(raw, 512) || !/^https:\/\/[^/\s?#\\][^\s?#\\]*$/.test(raw)) throw error;
    let url;
    try { url = new URL(raw); } catch { throw error; }
    if (url.username || url.password || url.port || !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname) ||
        /\.(localhost|local|internal)$/.test(url.hostname) ||
        url.hostname.split(".").some(s => !s || s.length > 63 || s.startsWith("-") || s.endsWith("-"))) throw error;
    protocols[kind] = url.href;
  }
  const skills = record.skills ?? [];
  if (!Object.keys(protocols).length || !Array.isArray(skills) || skills.length > 32 ||
      !skills.every(v => text(v, 96)) || !object(record.profile ?? {})) throw new Error("Invalid record fields.");
  const profile = {};
  for (const key of ["mcp_server", "mcp_version"]) {
    const value = record.profile?.[key];
    if (value == null) continue;
    if (!text(value)) throw new Error("Invalid MCP field.");
    profile[key] = value;
  }
  const body = { record: { name: record.name, protocols, skills: [...new Set(skills)], profile }, edition };
  if (Buffer.byteLength(JSON.stringify(body)) > 16384) throw new Error("Record exceeds 16 KiB.");
  return body;
}

export async function readQaRecord(args) {
  if (args[0] !== "--record" || !args[1] || !(args.length === 2 ||
      (args.length === 4 && args[2] === "--edition" && isHash(args[3])))) {
    throw new Error("Use data-qa --record <public-record.json> [--edition <hash>].");
  }
  const file = await open(args[1], "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 16384) throw new Error("Expected a JSON record file up to 16 KiB.");
    let record;
    try { record = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await file.readFile())); }
    catch { throw new Error("Invalid data-qa JSON record file."); }
    return qaRequest({ record, edition: args[3] });
  } finally { await file.close(); }
}

const qaInit = body => ({
  method: "POST", headers: { accept: "application/json", "content-type": "application/json" },
  body: JSON.stringify(body), redirect: "error",
});

export async function previewQa(baseUrl, input, fetchImpl = fetch) {
  const endpoint = buildEndpoint(baseUrl, "data-qa");
  endpoint.pathname += "/preview";
  return readJsonResponse(await fetchImpl(endpoint, { ...qaInit(qaRequest(input)), signal: AbortSignal.timeout(30000) }));
}

export function pinQa(body, preview) {
  const recordSha256 = sha256(JSON.stringify(body.record));
  const kinds = Object.keys(body.record.protocols);
  if (!isHash(preview?.edition) || preview.recordSha256 !== recordSha256 ||
      (body.edition && preview.edition !== body.edition) || !Number.isInteger(preview.remainingToday) ||
      preview.remainingToday < 1 || !Array.isArray(preview.sources) || preview.sources.length !== kinds.length ||
      !preview.sources.some(s => isHash(s?.sha256)) || !preview.sources.every((s, i) => s?.kind === kinds[i])) {
    throw new Error("Record, availability or card edition does not match preview. No payment attempted.");
  }
  if (!body.edition && !preview.sources.every(s => isHash(s.sha256))) {
    throw new Error("Partial card coverage. Review the sources, then explicitly supply the edition to accept.");
  }
  body.edition = preview.edition;
  return { recordSha256, edition: preview.edition, fields: preview.fields };
}

export function verifyQaReport(body, pin) {
  if (body?.product !== "data-qa" || !isHash(pin?.edition) || !isHash(pin.recordSha256) ||
      body.edition !== pin.edition || body.recordSha256 !== pin.recordSha256 ||
      !Array.isArray(body.sources) || !body.sources.some(s => isHash(s?.sha256)) ||
      !Array.isArray(body.findings) || !body.findings.length || body.findings.length !== pin.fields ||
      sha256(JSON.stringify([body.recordSha256, body.sources, body.findings])) !== pin.edition) return false;
  const counts = { match: 0, different: 0, unknown: 0, not_observed: 0 };
  for (const row of body.findings) {
    if (typeof row?.state !== "string" || !Object.hasOwn(counts, row.state) || !Array.isArray(row.evidence)) return false;
    counts[row.state]++;
  }
  return Object.keys(counts).every(state => body.totals?.[state] === counts[state]);
}

function validPriceRow(row) {
  return typeof row?.price === "string" && row.price.length > 0 && row.price.length <= 64 &&
    typeof row.context === "string" && row.context.length <= 224 &&
    Number.isSafeInteger(row.start) && row.start >= 0 && Number.isSafeInteger(row.index) &&
    row.index >= row.start && row.context.startsWith(row.price, row.index - row.start) &&
    sha256(row.context) === row.contextSha256;
}

export function verifyTables(page, expected) {
  if (!isHash(expected) || expected !== page?.tableSha256 || page?.tablesTruncated !== false ||
      !Array.isArray(page.tables) || !page.tables.length || !page.tables.every(t =>
        typeof t?.caption === "string" && Array.isArray(t.rows) && t.rows.length &&
        Number.isInteger(t.headerRows) && t.headerRows >= 0 && t.headerRows <= t.rows.length &&
        t.rows.every(row => Array.isArray(row) && row.length && row.length === t.rows[0].length &&
          row.every(c => c === null || typeof c === "string")))) return false;
  return expected === sha256(JSON.stringify([false, page.tables.map(t => [t.caption, t.headerRows, t.rows])]));
}

export async function checkTablePin(endpoint, preview) {
  if (!endpoint.searchParams.has("tableSha256")) throw new Error("Invalid table pin or URL.");
  return checkPagePins(endpoint, preview);
}

export function verifyMarkdown(page, expected) {
  return isHash(expected) && page?.markdownSha256 === expected && typeof page.markdown === "string" &&
    page.markdown.trim().length > 0 && sha256(page.markdown) === expected;
}

export async function checkPagePins(endpoint, preview) {
  const targets = endpoint.searchParams.getAll("url"), pins = endpoint.searchParams.getAll("tableSha256");
  const hashes = endpoint.searchParams.getAll("markdownSha256");
  if (targets.length !== 1 || pins.length > 1 || hashes.length > 1 || !(pins.length || hashes.length) ||
      ![...pins, ...hashes].every(isHash)) throw new Error("Invalid page pins or URL.");
  const page = await preview(targets[0]);
  if (hashes.length && (page?.url !== targets[0] || page.markdownSha256 !== hashes[0] ||
      !Number.isInteger(page.fullMarkdownChars) || page.fullMarkdownChars < 1)) {
    throw new Error("Markdown missing or changed. Preview again before paying.");
  }
  if (!pins.length) return;
  const info = page?.tablePreview;
  if (page?.url !== targets[0] || info?.tableSha256 !== pins[0] || info.truncated !== false ||
      !Number.isInteger(info.count) || info.count < 1 || !info.sample?.rows?.length) {
    throw new Error("Tables missing, incomplete or changed. Preview again before paying.");
  }
}

export async function pinPriceEvidence(endpoint, preview) {
  const targets = [...new Set(endpoint.searchParams.getAll("url"))];
  if (!targets.length || targets.length > 5) throw new Error("Expected one to five public pricing pages.");
  const existing = endpoint.searchParams.getAll("evidence");
  const requested = existing[0]?.split(",");
  if (existing.length && (existing.length > 1 || requested.length !== targets.length || !requested.every(isHash))) {
    throw new Error("Invalid price evidence pins.");
  }
  const hashes = [];
  for (const target of targets) {
    const page = await preview(target);
    const info = page?.pricePreview;
    if (page?.url !== target || !isHash(page?.sourceSha256) || !isHash(info?.evidenceSha256) ||
        !Number.isInteger(info.distinctMentions) || info.distinctMentions < 1 || info.distinctMentions > 100 ||
        !validPriceRow(info.sample)) {
      throw new Error("No usable pricing evidence for one or more pages. Check each free preview before paying.");
    }
    const available = [info.evidenceSha256];
    if (page.tablePreview?.count && !page.tablePreview.truncated) {
      if (!isHash(page.tablePreview.tableSha256) ||
          info.combinedSha256 !== sha256(JSON.stringify([info.evidenceSha256, page.tablePreview.tableSha256]))) {
        throw new Error("Invalid price and table checksum. Preview again before paying.");
      }
      available.push(info.combinedSha256);
      if (info.indexedSha256 != null) {
        if (!isHash(info.indexedSha256) || info.tableMentionsTruncated !== false ||
            !Number.isInteger(info.tableMentions) || info.tableMentions < 1 || info.tableMentions > 512) {
          throw new Error("Invalid table price index. Preview again before paying.");
        }
        available.push(info.indexedSha256);
      }
    }
    const pin = requested?.[hashes.length] ?? available.at(-1);
    if (!available.includes(pin)) throw new Error("Price evidence changed. Preview again before paying.");
    hashes.push(pin);
  }
  endpoint.searchParams.set("evidence", hashes.join(","));
}

function verifyTablePrices(page) {
  const rows = page.tablePrices;
  if (!isHash(page.indexedSha256) || !Array.isArray(rows) || !rows.length || rows.length > 512 ||
      page.tablePricesTruncated !== false || page.indexedSha256 !== sha256(JSON.stringify([page.combinedSha256, rows]))) return false;
  let previous;
  return rows.every(tuple => {
    if (!Array.isArray(tuple) || tuple.length !== 5 || !tuple.slice(0, 4).every(n => Number.isSafeInteger(n) && n >= 0)) return false;
    const [t, r, c, offset, price] = tuple;
    const cell = page.tables[t]?.rows[r]?.[c];
    if (typeof cell !== "string" || typeof price !== "string" || !price.length || price.length > 64 ||
        offset >= cell.length || !cell.startsWith(price, offset)) return false;
    if (previous) {
      const [pt, pr, pc, start, last] = previous;
      if (t < pt || t === pt && (r < pr || r === pr && (c < pc || c === pc && offset < start + last.length))) return false;
    }
    previous = tuple;
    return true;
  });
}

export function verifyPriceEvidence(body, hashes, targets) {
  if (body?.product !== "pricing-snapshot" || !Array.isArray(body.sources) || !Array.isArray(hashes) ||
      !hashes.length || hashes.length > 5 || body.sources.length !== hashes.length ||
      body.requestedSources !== hashes.length || (targets !== undefined && (!Array.isArray(targets) ||
        targets.length !== hashes.length || !targets.every(url => typeof url === "string" && url)))) return false;
  return body.sources.every((page, i) => {
    const source = page?.source, rows = page?.priceEvidence;
    if (!isHash(source?.sourceSha256) || !isHash(source.markdownSha256) ||
        (targets && source.url !== targets[i]) || typeof page.markdown !== "string" ||
        typeof page.markdownTruncated !== "boolean" || (!page.markdownTruncated && sha256(page.markdown) !== source.markdownSha256) ||
        !Array.isArray(rows) || !rows.length || rows.length > 100 ||
        !Array.isArray(page.priceMentions) || page.priceMentions.length !== rows.length ||
        !rows.every((row, j) => validPriceRow(row) && row.price === page.priceMentions[j] &&
          (page.markdownTruncated && row.start + row.context.length > page.markdown.length ||
            page.markdown.startsWith(row.context, row.start)))) return false;
    const tuples = rows.map(r => [r.price, r.index, r.start, r.contextSha256]);
    if (page.evidenceSha256 !== sha256(JSON.stringify(tuples))) return false;
    if (hashes[i] === page.evidenceSha256) {
      return hashes[i] !== page.combinedSha256 && hashes[i] !== page.indexedSha256;
    }
    if (!verifyTables(page, page.tableSha256) ||
        page.combinedSha256 !== sha256(JSON.stringify([page.evidenceSha256, page.tableSha256]))) return false;
    if (hashes[i] === page.combinedSha256) return hashes[i] !== page.indexedSha256;
    return hashes[i] === page.indexedSha256 && verifyTablePrices(page);
  });
}

// Keep units, labels and billing terms as written. A price in a formula,
// heading or example isn't necessarily a plan a buyer can purchase.
export function comparePricing({ body, previewEvidence, previewUrls, deliveryError }) {
  if (deliveryError || !verifyPriceEvidence(body, previewEvidence, previewUrls)) {
    throw new Error("Missing or invalid pricing evidence. Do not repurchase.");
  }
  const pages = body.sources.map((page, i) => {
    const { url, fetchedAt } = page.source;
    if (!isHash(page.indexedSha256) || page.indexedSha256 !== previewEvidence[i]) {
      return { url, fetchedAt, indexed: false, contexts: page.priceEvidence };
    }
    const tables = [];
    for (const [t, r, c, offset, price] of page.tablePrices) {
      const table = page.tables[t];
      if (tables.at(-1)?.index !== t) {
        tables.push({ index: t, caption: table.caption, headers: table.rows.slice(0, table.headerRows), rows: [] });
      }
      const rows = tables.at(-1).rows;
      if (rows.at(-1)?.index !== r) rows.push({ index: r, cells: table.rows[r], mentions: [] });
      rows.at(-1).mentions.push({ column: c, offset, price });
    }
    const literals = new Set(page.tablePrices.map(row => row[4]));
    const contexts = page.priceEvidence.filter(row => !literals.has(row.price));
    return { url, fetchedAt, indexed: true, tables, contexts };
  });
  return {
    pages,
    scope: "Indexed: price-bearing rows in expanded tables, including repeated cells. Contexts: first Markdown mention per literal not in the index. Untrusted text, not verified or normalized offers.",
  };
}

export function verifyGpuComparison(body, expected) {
  if (!body || !/^[0-9a-f]{64}$/.test(expected) || expected !== body.comparisonSha256) return false;
  const { edition, query, ranking, singleNode, benchmark, dailyIndex, provenance } = body;
  return expected === sha256(JSON.stringify([edition, query, ranking, singleNode, benchmark, dailyIndex, provenance?.offersFile?.sha256 ?? null]));
}

export function verifyGpuSeries(body, expected) {
  if (!body || !/^[0-9a-f]{64}$/.test(expected) || expected !== body.seriesSha256) return false;
  const { columns, rows, summary, model } = body;
  return Array.isArray(columns) && columns[0] === "gpu" && Array.isArray(rows) && rows.length > 1 &&
    rows.every(r => Array.isArray(r) && r.length === columns.length && r[0] === model) &&
    Array.isArray(summary) && summary.some(s => s?.weeksWith3Providers >= 2) &&
    expected === sha256(JSON.stringify([columns, rows, summary]));
}

// Reconcile only the supplied rows, not unseen competitors or live capacity.
export function verifyGpuOffers(body, bytes) {
  const file = body?.provenance?.offersFile;
  if (!file || file.bytes !== bytes.length || file.sha256 !== sha256(bytes)) throw new Error("GPU source checksum mismatch.");
  const feed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (feed.schema_version !== 2 || !Array.isArray(feed.offers) ||
      new Date(feed.exported_at).toISOString() !== body.pricesAsOf) throw new Error("GPU source revision mismatch.");
  const offers = new Map(feed.offers.map(p => [p.offer_id, p]));
  const { gpus, hours, market } = body.query;
  const rows = body.ranking ?? body.sample;
  const oneNode = body.singleNode?.ranking ?? [];
  if (!Array.isArray(rows) || !rows.length || !Array.isArray(oneNode)) throw new Error("No GPU rows to check.");
  for (const row of [...rows, ...oneNode]) {
    const p = offers.get(row.instance);
    if (!p || p.currency !== "USD" || p.pricing !== market || row.market !== market ||
        p.fresh !== true || p.in_stock !== true || p.reseller !== false || p.via !== null ||
        p.cloud_type !== "datacenter" || !p.price_per_hour || p.gpu_id.includes("-mig-")) {
      throw new Error("GPU offer absent or ineligible in source.");
    }
    const model = p.gpu_id.replace(/-\d+gb$/, "").replace(/^(a100|v100)-(pcie|sxm)$/, "$1-$2-" + p.vram_gb);
    const units = Math.ceil(gpus / p.gpu_count);
    const rate = Number((p.gpu_count * p.price_per_hour).toFixed(8));
    if (row.providerId !== p.provider_id || row.provider !== p.provider_name ||
        row.sourceUrl !== new URL(p.provider_url).href || row.confirmedAt !== new Date(p.checked_at).toISOString() ||
        row.region !== (p.regions.length === 1 ? p.regions[0].id : null) ||
        row.model !== model || row.vramGb !== p.vram_gb || row.unitGpus !== p.gpu_count ||
        row.usdPerGpuHour !== p.price_per_hour || row.unitUsdPerHour !== rate ||
        row.units !== units || row.billedGpus !== units * p.gpu_count ||
        row.totalUsd !== Number((units * rate * hours).toFixed(6))) throw new Error("GPU row differs from source or cost calculation.");
  }
  return { edition: body.edition, pricesAsOf: body.pricesAsOf, sourceSha256: file.sha256,
    rowsChecked: rows.length, alternativeRowsChecked: oneNode.length,
    scope: "Supplied United Compute offers and workload costs only; not ranking completeness, history, payment or availability." };
}

// Never fetch an arbitrary URL from a receipt or preview, or send a wallet.
export async function auditGpu(body, fetchImpl = fetch) {
  const file = body?.provenance?.offersFile;
  const prefix = "https://api.github.com/repos/United-Compute/gpu-price-tracker/git/blobs/";
  if (!file || typeof file.blobUrl !== "string" || !file.blobUrl.startsWith(prefix) ||
      !/^[0-9a-f]{40}$/.test(file.blobUrl.slice(prefix.length)) || !Number.isSafeInteger(file.bytes) ||
      file.bytes < 1 || file.bytes > 7500000 || !/^[0-9a-f]{64}$/.test(file.sha256)) {
    throw new Error("No supported United Compute file for this edition.");
  }
  const response = await fetchImpl(file.blobUrl, { headers: { accept: "application/vnd.github.raw+json" },
    redirect: "error", signal: AbortSignal.timeout(30000) });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw new Error("GPU source unavailable: HTTP " + response.status);
  }
  const bytes = new Uint8Array(file.bytes);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > bytes.length) throw new Error("GPU source larger than expected.");
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return verifyGpuOffers(body, bytes.subarray(0, offset));
}

export function decodeGpuArchive(body, expected = body?.edition) {
  const archive = body?.archive;
  if (!archive || archive.format !== "fetchdelta.gpu.v1" || archive.encoding !== "gzip+base64" ||
      typeof archive.data !== "string" || archive.data.length > 1200000 || expected !== body.edition) {
    throw new Error("Unexpected GPU archive or edition. Retain the receipt; do not repurchase.");
  }
  const compressed = Buffer.from(archive.data, "base64");
  if (compressed.length !== archive.compressedBytes || sha256(compressed) !== archive.sha256) {
    throw new Error("GPU archive checksum mismatch. Retain the receipt; do not repurchase.");
  }
  const json = gunzipSync(compressed, { maxOutputLength: 6000000 });
  if (json.length !== archive.jsonBytes || sha256(json) !== expected || JSON.parse(json).format !== archive.format) {
    throw new Error("GPU history checksum mismatch. Retain the receipt; do not repurchase.");
  }
  return json;
}

export async function unpackGpu(receiptPath, outputPath) {
  if (!receiptPath || !outputPath) throw new Error("Use unpack <receipt-file> <new-json-file>.");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
  if (receipt.deliveryError) throw new Error("Receipt records a delivery error. Keep it for review; do not repurchase.");
  const data = decodeGpuArchive(receipt.body);
  const file = await open(outputPath, "wx", 0o600);
  try {
    await file.writeFile(data);
    await file.sync();
  } finally { await file.close(); }
  return { file: outputPath, bytes: data.length, sha256: receipt.body.edition };
}

export async function previewWeather(endpoint, fetchImpl = fetch) {
  const url = new URL("/api/weather/preview", validateBaseUrl(endpoint));
  url.search = new URL(endpoint).search;
  return readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

export function checkWeatherPreview(preview, endpoint) {
  if (preview?.place?.matches > 1) throw new Error("Multiple city matches. Preview and specify --country or --station before payment.");
  if (endpoint?.searchParams.get("requireWindow") === "1" && preview?.windowCount === 0) {
    throw new Error("No matching weather window. No payment attempted.");
  }
  if (!preview?.station?.id || !Number.isFinite(preview.station.distanceKm) || preview.station.distanceKm > 50 ||
      !Number.isFinite(preview.currentHour?.tempC) || preview.offer?.hours !== 48 || preview.offer?.days !== 7 ||
      !Number.isSafeInteger(preview.windowCount) || preview.windowCount < 0 || !isHash(preview.edition)) {
    throw new Error("No usable 48-hour weather forecast.");
  }
  if (!endpoint) return;
  const pinned = endpoint.searchParams.get("edition");
  if (pinned && pinned !== preview.edition) throw new Error("Forecast changed. Preview again before paying.");
  const expected = new URL(endpoint);
  expected.searchParams.set("edition", preview.edition);
  const offered = new URL(preview.offer.path, endpoint.origin);
  // MCP tools may serialize the original arguments in schema order.
  offered.searchParams.sort();
  expected.searchParams.sort();
  if (offered.href !== expected.href || preview.offer.usdc !== prices.weather) throw new Error("Forecast offer does not match the request.");
  endpoint.searchParams.set("edition", preview.edition);
}

export function verifyWeather(body, expected) {
  if (!isHash(expected) || body?.edition !== expected) return false;
  const { edition, ...data } = body;
  return Array.isArray(data.windows) && data.windowCount === data.windows.length &&
    data.hourly?.length === 48 && data.daily?.length === 7 && sha256(JSON.stringify(data)) === edition;
}

export function checkMarketPreview(endpoint, preview) {
  const service = endpoint.searchParams.get("service");
  if (service) {
    const target = preview?.selection;
    if (endpoint.pathname !== "/api/x402-scout" || !isService(service) || target?.service !== service ||
        !isHash(preview.marketEdition) || !isHash(target.inputSha256) || !Number.isSafeInteger(target.transfers) ||
        target.transfers < 3 || !target.category || target.category === "All" ||
        !preview.offers?.some(o => o.mcpTool === "x402_scout" && o.usdc === prices["x402-scout"])) {
      throw new Error("No matching seller activity preview.");
    }
  } else if (preview?.selection) throw new Error("Unexpected seller selection.");
  const category = service ? preview.selection.category : endpoint.searchParams.get("category") || "All";
  const group = category === "All" ? preview?.market : preview?.categories?.find((row) => row.category === category);
  if (!group || !Number.isSafeInteger(group.qualified) || group.qualified < 1) throw new Error("No qualifying services in this category.");
  if (!/^[a-f0-9]{64}$/.test(preview?.edition)) throw new Error("No valid market edition.");
  const pinned = endpoint.searchParams.get("edition");
  if (pinned && pinned !== preview.edition) throw new Error("Edition changed. Inspect the free market preview before paying.");
  endpoint.searchParams.set("edition", preview.edition);
}

export function verifySeller(body, service, edition) {
  const s = body?.seller;
  return isService(service) && isHash(edition) && body?.edition === edition && isHash(body.marketEdition) &&
    s?.service === service && s.category === body.benchmark?.category && s.until === body.asOf &&
    isHash(s.inputSha256) && s.all?.transfers === s.transfers && s.transfers >= 3 &&
    s.excludingKnownTests?.transfers >= 1 && s.excludingKnownTests.transfers <= s.transfers &&
    Array.isArray(body.ranking) && body.ranking.length === Math.min(body.benchmark?.qualified, 10) &&
    edition === sha256(JSON.stringify([body.marketEdition, s, body.benchmark, body.ranking]));
}

export async function inspectPayment(endpoint, fetchImpl = fetch, input) {
  const qa = endpoint.pathname === PRODUCTS["data-qa"].path;
  const response = await fetchImpl(endpoint, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
    ...(qa ? qaInit(qaRequest(input)) : {}),
  });
  const requirement = response.headers.get("PAYMENT-REQUIRED");
  if (response.status === 402 && requirement) {
    await response.body?.cancel();
    return { status: 402, paymentRequired: decodeHeader(requirement) };
  }
  return { status: response.status, body: await readJsonResponse(response) };
}

export function paymentPolicy(maxUsdc, network = "eip155:8453") {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(maxUsdc));
  if (!match || !Object.hasOwn(USDC, network)) throw new Error("Invalid payment limit or unsupported payment network.");
  const maximum = BigInt(match[1]) * 1000000n + BigInt((match[2] || "").padEnd(6, "0"));
  return (version, offers) => offers.filter((offer) => {
    if (version !== 2 || offer?.network !== network || offer.scheme !== "exact" || typeof offer.asset !== "string" || offer.asset.toLowerCase() !== USDC[network]) return false;
    if (typeof offer.payTo !== "string" || !/^0x[0-9a-f]{40}$/i.test(offer.payTo)) return false;
    if (network === "eip155:8453" && offer.payTo.toLowerCase() !== BASE_RECEIVER) return false;
    if (typeof offer.amount !== "string" || !/^[1-9]\d{0,77}$/.test(offer.amount)) return false;
    return BigInt(offer.amount) > 0n && BigInt(offer.amount) <= maximum;
  });
}

export function checkPaymentResource(expected, paymentRequired, mcp = false) {
  const resource = paymentRequired.resource?.url;
  const input = paymentRequired.extensions?.bazaar?.info?.input;
  if (mcp) {
    const tool = expected.pathname.slice("/api/".length).replaceAll("-", "_");
    if (resource !== new URL("/mcp", expected.origin).href || input?.type !== "mcp" ||
        input.toolName !== tool || input.transport !== "streamable-http") {
      throw new Error("Payment resource does not match the requested MCP tool.");
    }
  } else if (input?.type === "mcp" || (expected.pathname === PRODUCTS["data-qa"].path && input?.method !== "POST") ||
      (resource !== expected.href && resource !== new URL(expected.pathname, expected.origin).href)) {
    throw new Error("Payment resource does not match the requested API operation.");
  }
}

function purchasePolicy(endpoint, maxUsdc, network) {
  const product = Object.values(PRODUCTS).find(p => p.path === endpoint.pathname);
  if (!product) throw new Error("Unknown paid operation.");
  const budget = paymentPolicy(maxUsdc, network);
  const ceiling = paymentPolicy(product.price, network);
  return (version, offers) => ceiling(version, budget(version, offers));
}

function checkAuthorization(endpoint, paymentRequired, offer, mcp) {
  checkPaymentResource(endpoint, paymentRequired, mcp);
  const { extra, maxTimeoutSeconds } = offer;
  if (extra?.name !== (offer.network === "eip155:8453" ? "USD Coin" : "USDC") ||
      extra.version !== "2" || (extra.assetTransferMethod ?? "eip3009") !== "eip3009" ||
      !Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 1 || maxTimeoutSeconds > 300) {
    throw new Error("Expected a short-lived USDC transfer authorization.");
  }
}

// Pass only the typed-data capability to the SDK, never a wallet's transaction methods.
export async function createBuyer(endpoint, { signer, privateKey, maxUsdc, network = "eip155:8453" }, mcp = false) {
  if (signer != null && privateKey != null) throw new Error("Supply either signer or privateKey, not both.");
  const policy = purchasePolicy(endpoint, maxUsdc, network);
  if (privateKey) {
    const { privateKeyToAccount } = await import("viem/accounts");
    signer = privateKeyToAccount(privateKey);
  }
  const address = signer?.address;
  if (typeof address !== "string" || !/^0x[0-9a-f]{40}$/i.test(address) || /^0x0+$/i.test(address) ||
      typeof signer.signTypedData !== "function") {
    throw new Error("An authorized signer with address and signTypedData or a privateKey is required.");
  }
  const [{ x402Client }, { ExactEvmScheme }] = await Promise.all([
    import("@x402/fetch"), import("@x402/evm/exact/client"),
  ]);
  let signed = false;
  const scheme = new ExactEvmScheme({
    address,
    signTypedData(data) {
      if (signed || data.primaryType !== "TransferWithAuthorization") throw new Error("Unexpected payment signature request.");
      signed = true;
      return signer.signTypedData(data);
    },
  });
  return new x402Client().register(network, scheme).registerPolicy(policy)
    .onBeforePaymentCreation(({ paymentRequired, selectedRequirements }) =>
      checkAuthorization(endpoint, paymentRequired, selectedRequirements, mcp));
}

// A successful settlement and a usable result are separate facts. Preserve
// the private receipt even if the returned edition, archive or token is bad.
export async function finishPurchase(endpoint, receipt, file, deliveryError, expectedComparison, qaPin) {
  const { payment, body } = receipt;
  const tx = payment?.transaction;
  if (payment?.success !== true || typeof tx !== "string" || !/^0x[0-9a-f]{64}$/i.test(tx)) {
    throw new Error("The server did not confirm settlement. Do not retry an uncertain payment.");
  }
  const edition = endpoint.searchParams.get("edition");
  if (qaPin) receipt.previewQa = qaPin;
  if (endpoint.pathname === "/api/x402-scout" && endpoint.searchParams.has("service")) {
    receipt.previewSeller = { service: endpoint.searchParams.get("service"), edition };
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("tableSha256")) {
    receipt.previewTableSha256 = endpoint.searchParams.get("tableSha256");
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("markdownSha256")) {
    receipt.previewMarkdownSha256 = endpoint.searchParams.get("markdownSha256");
  }
  if (endpoint.pathname === "/api/pricing-snapshot") {
    receipt.previewEvidence = endpoint.searchParams.get("evidence")?.split(",") || [];
    receipt.previewUrls = [...new Set(endpoint.searchParams.getAll("url"))];
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    deliveryError ||= "Missing structured result";
  } else if (edition && edition !== body.edition) {
    deliveryError ||= "Delivered edition does not match preview";
  } else if (endpoint.pathname === PRODUCTS["data-qa"].path && !verifyQaReport(body, qaPin)) {
    deliveryError ||= "Card comparison does not match the preview";
  } else if (receipt.previewSeller && !verifySeller(body, receipt.previewSeller.service, edition)) {
    deliveryError ||= "Seller report does not match the preview";
  } else if (endpoint.pathname === "/api/weather" && (!verifyWeather(body, edition) ||
      (endpoint.searchParams.has("requireWindow") && !body.windowCount))) {
    deliveryError ||= "Forecast does not match the preview";
  } else if (receipt.previewMarkdownSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyMarkdown(body, receipt.previewMarkdownSha256))) {
    deliveryError ||= "Markdown does not match the preview";
  } else if (receipt.previewTableSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyTables(body, receipt.previewTableSha256))) {
    deliveryError ||= "Tables do not match the preview";
  } else if (endpoint.pathname === "/api/pricing-snapshot" &&
      !verifyPriceEvidence(body, receipt.previewEvidence, receipt.previewUrls)) {
    deliveryError ||= "Pricing evidence does not match the preview";
  } else if (endpoint.pathname === "/api/gpu-history") {
    try { decodeGpuArchive(body, edition); } catch { deliveryError ||= "GPU archive verification failed"; }
  } else if (endpoint.pathname === "/api/gpu-series" &&
      (body.model !== endpoint.searchParams.get("model") || !verifyGpuSeries(body, expectedComparison))) {
    deliveryError ||= "GPU series does not match the preview";
  } else if (endpoint.pathname === "/api/gpu-prices" &&
      (!matchesGpuWorkload(endpoint, body, body.ranking) || body.providers < 2 || body.ranking.length !== body.providers)) {
    deliveryError ||= "GPU comparison does not match the requested workload";
  } else if (endpoint.pathname === "/api/gpu-prices" && !verifyGpuComparison(body, expectedComparison)) {
    deliveryError ||= "GPU comparison checksum differs from the preview";
  } else if (endpoint.pathname === "/api/page-watch-30d" &&
      (typeof body.access?.token !== "string" || !/^[0-9a-f]{64}$/i.test(body.access.token))) {
    deliveryError ||= "Paid watch response has no valid access token";
  }
  if (expectedComparison) {
    if (endpoint.pathname === "/api/gpu-series") receipt.previewSeriesSha256 = expectedComparison;
    else receipt.previewComparisonSha256 = expectedComparison;
  }
  if (deliveryError) {
    receipt.deliveryError = deliveryError;
    if (edition) receipt.expectedEdition = edition;
  }
  if (file) {
    try {
      await file.writeFile(JSON.stringify(receipt, null, 2) + "\n");
      await file.sync();
    } catch {
      throw new Error(`Could not save the receipt for transaction ${tx}. Do not repurchase.`);
    }
  }
  if (deliveryError) throw new Error(`${deliveryError}. Transaction ${tx}. Do not repurchase.`);
  return receipt;
}

async function pinPurchase(endpoint, fetchImpl) {
  if (endpoint.pathname === "/api/resolve" && (endpoint.searchParams.has("tableSha256") || endpoint.searchParams.has("markdownSha256"))) {
    await checkPagePins(endpoint, target => previewPage(endpoint.origin, target, fetchImpl));
  }
  if (endpoint.pathname === "/api/pricing-snapshot") {
    await pinPriceEvidence(endpoint, target => previewPage(endpoint.origin, target, fetchImpl));
  }
  const expectedComparison = endpoint.pathname.startsWith("/api/gpu-")
    ? checkGpuPreview(endpoint, await previewGpu(endpoint, fetchImpl)) : undefined;
  if (endpoint.pathname === "/api/weather") checkWeatherPreview(await previewWeather(endpoint, fetchImpl), endpoint);
  if (["/api/x402-scout", "/api/x402-market"].includes(endpoint.pathname)) {
    checkMarketPreview(endpoint, await previewMarket(endpoint.origin, fetchImpl, endpoint.searchParams.get("service")));
  }
  return expectedComparison;
}

// Unpaid handoff for an agent that already has an x402 wallet. Build the
// destination locally; a server-supplied link must never redirect a payment.
export async function preparePurchase(baseUrl, action, args = [], {
  maxUsdc = prices[action], network = "eip155:8453", fetchImpl = fetch,
} = {}) {
  const body = action === "data-qa" ? qaRequest(args) : undefined;
  const endpoint = buildEndpoint(baseUrl, action, body ? [] : args);
  const policy = purchasePolicy(endpoint, maxUsdc, network);
  const qaPin = body && pinQa(body, await previewQa(baseUrl, body, fetchImpl));
  const comparisonSha256 = !body && await pinPurchase(endpoint, fetchImpl);
  const { status, paymentRequired } = await inspectPayment(endpoint, fetchImpl, body);
  if (status !== 402 || !Array.isArray(paymentRequired?.accepts) || paymentRequired.accepts.length !== 1) {
    throw new Error("Expected one unpaid FetchDelta quote.");
  }
  const [offer] = policy(paymentRequired.x402Version, paymentRequired.accepts);
  if (!offer) throw new Error("Offer does not match the authorized budget or catalog terms.");
  checkAuthorization(endpoint, paymentRequired, offer);
  const { asset, amount, payTo, scheme, maxTimeoutSeconds } = offer;
  return {
    action, method: body ? "POST" : "GET", url: endpoint.href, paid: false, x402Version: 2,
    ...(body ? { body, contentType: "application/json", previewQa: qaPin } : {}),
    scheme, network, asset, payTo, amount, usdc: String(Number(amount) / 1e6), maxTimeoutSeconds,
    ...(action === "gpu-series" ? { seriesSha256: comparisonSha256 } : comparisonSha256 ? { comparisonSha256 } : {}),
    requiresPrivateReceipt: action === "page-watch-30d" || action === "gpu-history",
  };
}

export async function payForRequest(endpoint, { signer, privateKey, maxUsdc, network, fetchImpl = fetch, receiptPath, input } = {}) {
  if (!signer && !privateKey) throw new Error("An authorized signer or privateKey is required for pay mode.");
  endpoint = validateBaseUrl(endpoint);
  if (!Object.values(PRODUCTS).some(p => p.path === endpoint.pathname)) throw new Error("Unknown paid operation.");
  const qa = endpoint.pathname === PRODUCTS["data-qa"].path;
  if (qa && (endpoint.search || endpoint.hash) || !qa && input !== undefined) throw new Error("Unexpected payment parameters.");
  const requestBody = qa ? qaRequest(input) : undefined;
  const qaPin = qa && pinQa(requestBody, await previewQa(endpoint.origin, requestBody, fetchImpl));
  const expectedComparison = !qa && await pinPurchase(endpoint, fetchImpl);
  const wallet = await createBuyer(endpoint, { signer, privateKey, maxUsdc, network });
  const { wrapFetchWithPayment } = await import("@x402/fetch");
  const paidFetch = wrapFetchWithPayment(fetchImpl, wallet);
  const file = receiptPath ? await open(receiptPath, "wx", 0o600) : null;
  try {
    const response = await paidFetch(endpoint, {
      headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(90000),
      ...(qa ? qaInit(requestBody) : {}),
    });
    let payment;
    try { payment = decodeHeader(response.headers.get("PAYMENT-RESPONSE")); } catch {
      throw new Error("Invalid settlement header. Do not retry an uncertain payment.");
    }
    if (!response.ok && !payment?.success) return await readJsonResponse(response);
    const body = await response.json().catch(() => null);
    return await finishPurchase(endpoint, { status: response.status, payment, body }, file,
      response.ok ? undefined : "Delivery returned HTTP " + response.status, expectedComparison, qaPin);
  } finally {
    await file?.close();
  }
}

export async function pollWatch(receipt, baseUrl, fetchImpl = fetch) {
  const base = validateBaseUrl(baseUrl);
  const url = new URL(receipt?.body?.watch?.statusUrl);
  const token = receipt?.body?.access?.token;
  if (url.origin !== base.origin || url.search || url.hash || !/^\/api\/page-watch-30d\/[0-9a-f-]{36}$/i.test(url.pathname)) {
    throw new Error("The receipt status URL must belong to the configured FetchDelta API.");
  }
  if (!/^[0-9a-f]{64}$/i.test(String(token || ""))) throw new Error("The receipt has no valid watch token.");
  const response = await fetchImpl(url, {
    headers: { accept: "application/json", authorization: `Bearer ${token}` },
    redirect: "error", signal: AbortSignal.timeout(30000),
  });
  return readJsonResponse(response);
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const [mode, action, ...args] = argv;
    if (!mode || mode === "--help" || mode === "-h") {
      console.log(`FetchDelta client ${CLIENT_VERSION} (Node.js 22+)
  discover
  preview <url>
  preview market [--service fetchdelta]
  preview|inspect|prepare|pay data-qa --record <public-record.json> [--edition <hash>] [--receipt <file> for pay]
  audit data-qa --receipt <file> (offline)
  audit seller --receipt <file> (offline)
  preview gpu [--model h100] [--gpus 8] [--hours 24] [--market spot] [--minVram 80] [--placement single_node]
  audit gpu [same options, or --receipt <gpu-prices-receipt>] (read-only)
  audit pricing-snapshot --receipt <file> (offline)
  compare pricing-snapshot --receipt <file> (offline)
  audit tables --receipt <pinned-resolve-receipt> (offline)
  audit markdown --receipt <pinned-resolve-receipt> (offline)
  inspect|pay resolve <url> [--markdown-sha256 <hash>] [--table-sha256 <hash>] [--receipt <file>]
  inspect|pay gpu-prices [same options] [--edition <hash>]
  inspect|pay gpu-series [--model nvidia-h100] [--edition <hash>]
  inspect|pay gpu-history [--edition <hash>] [--receipt <file> required for pay]
  unpack <receipt-file> <new-json-file> (offline)
  preview|inspect|pay weather --city <name> [--country GB] [--durationHours 3] [--maxPrecipPct 20] [--maxWindKph 15]
  Alternative location: --lat 59.44 --lon 24.75 or --station EETN. Optional: --minTempC 10 --maxTempC 25 --requireWindow 1 --edition <hash>
  inspect|pay x402-scout [--category Data | --service fetchdelta] [--edition <hash>]
  inspect|pay x402-market [--edition <hash>]
  inspect <resolve|diff|pricing-snapshot|page-watch-30d> <url> [url...]
  prepare <action> [same arguments as inspect] (unpaid, checked URL and amount)
  pay <action> <url> [url...] [--receipt <file>]
  poll <receipt-file>

Watch purchases require --receipt. The private token is stored with mode 0600.
Paid calls need: npm install @x402/fetch@2.7.0 @x402/evm@2.7.0 viem@2.47.4
Environment: API_BASE_URL (default https://fetchdelta.com), EVM_PRIVATE_KEY,
MAX_PAYMENT_USDC (default product price), PAYMENT_NETWORK (default eip155:8453).`);
      return;
    }
    const baseUrl = process.env.API_BASE_URL || "https://fetchdelta.com";
    if (mode === "audit" && action === "data-qa") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit data-qa --receipt <file>.");
      const { body, deliveryError, previewQa: pin } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyQaReport(body, pin)) throw new Error("Invalid card comparison. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedPreview: true, edition: pin.edition, totals: body.totals }));
      return;
    }
    if (mode === "audit" && action === "markdown") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit markdown --receipt <file>.");
      const { body, deliveryError, previewMarkdownSha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyMarkdown(body, previewMarkdownSha256)) throw new Error("Invalid Markdown evidence. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedMarkdown: true, chars: body.markdown.length, markdownSha256: previewMarkdownSha256 }));
      return;
    }
    if (mode === "audit" && action === "seller") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit seller --receipt <file>.");
      const { body, deliveryError, previewSeller } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifySeller(body, previewSeller?.service, previewSeller?.edition)) {
        throw new Error("Seller report does not match the saved preview. Do not repurchase.");
      }
      console.log(JSON.stringify({ matchesSavedPreview: true, service: previewSeller.service, edition: previewSeller.edition }));
      return;
    }
    if (mode === "audit" && action === "tables") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit tables --receipt <file>.");
      const { body, deliveryError, previewTableSha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyTables(body, previewTableSha256)) throw new Error("Invalid table evidence. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedTables: true, tables: body.tables.length, tableSha256: previewTableSha256 }));
      return;
    }
    if ((mode === "audit" || mode === "compare") && action === "pricing-snapshot") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use " + mode + " pricing-snapshot --receipt <file>.");
      const receipt = JSON.parse(await readFile(args[1], "utf8"));
      if (mode === "compare") {
        console.log(JSON.stringify(comparePricing(receipt)));
        return;
      }
      const { body, deliveryError, previewEvidence, previewUrls } = receipt;
      if (deliveryError || !verifyPriceEvidence(body, previewEvidence, previewUrls)) {
        throw new Error("Missing or invalid pricing evidence. Do not repurchase.");
      }
      console.log(JSON.stringify({ matchesSavedEvidence: true, pages: body.sources.map((row, i) => ({
        fetchedAt: row.source.fetchedAt, prices: row.priceEvidence.length, evidenceSha256: row.evidenceSha256,
        tablesChecked: row.combinedSha256 === previewEvidence[i] || row.indexedSha256 === previewEvidence[i],
        tableMentionsChecked: row.indexedSha256 === previewEvidence[i] ? row.tablePrices.length : null,
        fullMarkdownChecked: !row.markdownTruncated,
      })) }, null, 2));
      return;
    }
    if (mode === "audit" && action === "gpu") {
      let body;
      if (args[0] === "--receipt") {
        if (args.length !== 2) throw new Error("Use audit gpu --receipt <gpu-prices-receipt>.");
        const receipt = JSON.parse(await readFile(args[1], "utf8"));
        body = receipt.body;
        if (receipt.deliveryError || !body?.ranking || !verifyGpuComparison(body, receipt.previewComparisonSha256)) {
          throw new Error("Missing or invalid GPU comparison receipt. Do not repurchase.");
        }
      } else {
        body = await previewGpu(buildEndpoint(baseUrl, "gpu-prices", args));
      }
      console.log(JSON.stringify(await auditGpu(body), null, 2));
      return;
    }
    if (mode === "unpack") {
      if (args.length !== 1) throw new Error("Use unpack <receipt-file> <new-json-file>.");
      console.log(JSON.stringify(await unpackGpu(action, args[0]), null, 2));
      return;
    }
    if (mode === "discover") {
      if (action || args.length) throw new Error("Use discover without arguments.");
      console.log(JSON.stringify(await discoverServices(baseUrl), null, 2));
      return;
    }
    if (mode === "preview") {
      if (action === "data-qa") {
        console.log(JSON.stringify(await previewQa(baseUrl, await readQaRecord(args)), null, 2));
        return;
      }
      if (action === "gpu") {
        console.log(JSON.stringify(await previewGpu(buildEndpoint(baseUrl, "gpu-prices", args)), null, 2));
        return;
      }
      if (action === "weather") {
        console.log(JSON.stringify(await previewWeather(buildEndpoint(baseUrl, action, args)), null, 2));
        return;
      }
      if (action === "market") {
        if (args.length && (args.length !== 2 || args[0] !== "--service")) throw new Error("Use preview market [--service <slug>].");
        console.log(JSON.stringify(await previewMarket(baseUrl, fetch, args[1]), null, 2));
        return;
      }
      if (!action || args.length) throw new Error("Use preview <url>.");
      console.log(JSON.stringify(await previewPage(baseUrl, action), null, 2));
      return;
    }
    if (mode === "poll") {
      const receipt = JSON.parse(await readFile(action, "utf8"));
      console.log(JSON.stringify(await pollWatch(receipt, baseUrl), null, 2));
      return;
    }
    if (mode === "prepare") {
      const input = action === "data-qa" ? await readQaRecord(args) : args;
      console.log(JSON.stringify(await preparePurchase(baseUrl, action, input, {
        maxUsdc: process.env.MAX_PAYMENT_USDC || prices[action], network: process.env.PAYMENT_NETWORK || "eip155:8453",
      }), null, 2));
      return;
    }
    if (!["inspect", "pay"].includes(mode)) throw new Error("Use discover, preview, inspect, prepare, pay, or poll.");
    const receiptIndex = args.indexOf("--receipt");
    const receiptPath = receiptIndex < 0 ? null : args[receiptIndex + 1];
    if (receiptIndex >= 0 && (!receiptPath || receiptIndex !== args.length - 2)) throw new Error("Use --receipt <file> after the URLs.");
    const urls = receiptIndex < 0 ? args : args.slice(0, receiptIndex);
    const input = action === "data-qa" ? await readQaRecord(urls) : undefined;
    const endpoint = buildEndpoint(baseUrl, action, input ? [] : urls);
    if (mode === "inspect") {
      console.log(JSON.stringify(await inspectPayment(endpoint, fetch, input), null, 2));
      return;
    }
    if (action === "page-watch-30d" && !receiptPath) throw new Error("Watch purchases require --receipt <file> to retain your access token.");
    if (action === "gpu-history" && !receiptPath) throw new Error("Dataset purchases require --receipt <file> to retain the archive.");
    if (!process.env.EVM_PRIVATE_KEY) throw new Error("EVM_PRIVATE_KEY is required for pay mode.");
    const receipt = await payForRequest(endpoint, {
      receiptPath, input,
      privateKey: process.env.EVM_PRIVATE_KEY,
      maxUsdc: process.env.MAX_PAYMENT_USDC || PRODUCTS[action].price,
      network: process.env.PAYMENT_NETWORK || "eip155:8453",
    });
    const { access, ...body } = receipt.body;
    if (action === "gpu-history") delete body.archive.data;
    console.log(JSON.stringify({ ...receipt, body, ...(receiptPath ? { receiptFile: receiptPath } : {}) }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

const entrypoint = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) await main();
