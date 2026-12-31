#!/usr/bin/env node
import { lstat, open, readFile, realpath, rename, unlink } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { isDeepStrictEqual } from "node:util";

export const CLIENT_VERSION = "0.77.0";

const PRODUCTS = {
  resolve: { path: "/api/resolve", maxUrls: 1, price: "0.002" },
  diff: { path: "/api/diff", maxUrls: 1, price: "0.004" },
  "pricing-snapshot": { path: "/api/pricing-snapshot", maxUrls: 5, price: "0.02" },
  "page-watch-30d": { path: "/api/page-watch-30d", maxUrls: 5, price: "0.50" },
  "x402-scout": { path: "/api/x402-scout", maxUrls: 0, price: "0.05" },
  "x402-market": { path: "/api/x402-market", maxUrls: 0, price: "0.50" },
  weather: { path: "/api/weather", maxUrls: 0, price: "0.005" },
  "gpu-prices": { path: "/api/gpu-prices", maxUrls: 0, price: "0.02" },
  "gpu-history": { path: "/api/gpu-history", maxUrls: 0, price: "0.99" },
  "gpu-series": { path: "/api/gpu-series", maxUrls: 0, price: "0.05" },
  "gpu-index": { path: "/api/gpu-index", maxUrls: 0, price: "0.01" },
  "data-qa": { path: "/api/data-qa", method: "POST", price: "0.10" },
};
export const prices = Object.freeze(Object.fromEntries(Object.entries(PRODUCTS).map(([name, p]) => [name, p.price])));
const USDC = {
  "eip155:8453": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  "eip155:84532": "0x036cbd53842c5426634e7929541ec2318f3dcf7e",
};
const BASE_RECEIVER = "0x788aa4a08da3025c5b5a68be80752ca244e73158";
const recoveryOrigin = "https://fetchdelta.com";
const recoveryHeader = "X-FetchDelta-Recovery";
const checkpointLimit = 2 * 1024 * 1024;
const recoverableActions = ["gpu-prices", "gpu-series", "gpu-history", "gpu-index", "weather", "x402-market", "x402-scout", "resolve", "pricing-snapshot", "page-watch-30d"];
const resolvePinFlags = {
  markdownSha256: "--markdown-sha256", sourceSha256: "--source-sha256", tableSha256: "--table-sha256",
  companySha256: "--company-sha256", productSha256: "--product-sha256", publicationSha256: "--publication-sha256",
};
const isService = value => typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,159}$/.test(value);
const isHost = value => typeof value === "string" && value.length <= 253 &&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value);

function validateBaseUrl(baseUrl) {
  const url = new URL(baseUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password) {
    throw new Error("API_BASE_URL must use HTTPS (HTTP is allowed for localhost).");
  }
  return url;
}

function pageTargets(action, urls) {
  const { maxUrls } = PRODUCTS[action];
  if (!Array.isArray(urls) || !urls.length || urls.length > maxUrls) {
    throw new Error(`${action} needs 1${maxUrls > 1 ? ` to ${maxUrls}` : ""} URL(s).`);
  }
  return urls.map(value => {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Targets must be public HTTP(S) URLs without credentials.");
    }
    url.hash = "";
    return url.href;
  });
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
        action === "gpu-index" ? key === "date" && value.length === 10 && Number.isFinite(utcDay(value)) :
        key === "model" ? action !== "gpu-history" && /^[a-z0-9][a-z0-9-]{0,47}$/i.test(value) : action === "gpu-prices" && (
        (key === "market" && ["spot", "on_demand", "both"].includes(value)) ||
        (key === "placement" && ["any", "single_node"].includes(value)) ||
        (key === "area" && Object.hasOwn(gpuLocations, value)) ||
        (key === "requireDaily" && requiredCloses(value) !== null) ||
        (["gpus", "minVram", "hours"].includes(key) && /^[1-9]\d{0,3}$/.test(value) &&
          Number(value) <= (key === "hours" ? 8760 : 1024)));
      if (!urls[i].startsWith("--") || !valid || endpoint.searchParams.has(key)) throw new Error("Invalid or repeated GPU option.");
      endpoint.searchParams.set(key, value);
    }
    const gpu = endpoint.searchParams;
    if (action === "gpu-index" && !gpu.has("date")) throw new Error("Use --date YYYY-MM-DD from preview gpu --date latest.");
    if (gpu.get("market") === "both" && gpu.get("model")?.toLowerCase() === "any") {
      throw new Error("Specify a GPU model to compare both billing markets.");
    }
    if (gpu.has("requireDaily") && (gpu.get("model")?.toLowerCase() === "any" || gpu.has("area") ||
        (gpu.get("market") ?? "on_demand") !== "on_demand" || Number(gpu.get("gpus") ?? 1) !== 1)) {
      throw new Error("Daily closes require one on-demand GPU, a specific model and no area filter.");
    }
    return endpoint;
  }
  if (action === "weather") {
    const allowed = ["city", "country", "lat", "lon", "station", "days", "hours", "units", "timezone", "localHours", "maxPrecipPct", "maxWindKph", "minTempC", "maxTempC", "durationHours", "eventStart", "requireWindow", "requireObservation", "edition"];
    if (!Array.isArray(urls) || urls.length % 2) throw new Error("Weather requires named options.");
    const q = endpoint.searchParams;
    for (let i = 0; i < urls.length; i += 2) {
      const key = urls[i].slice(2);
      if (!urls[i].startsWith("--") || !allowed.includes(key) || q.has(key) || !String(urls[i + 1]).trim() ||
          (key === "edition" && !isHash(urls[i + 1])) || (["requireWindow", "requireObservation"].includes(key) && String(urls[i + 1]) !== "1") ||
          (key === "eventStart" && !validEventTime(urls[i + 1])) ||
          (key === "units" && !["metric", "imperial"].includes(urls[i + 1])) ||
          (key === "timezone" && !validDailyZone(urls[i + 1]))) {
        throw new Error("Invalid or repeated weather option.");
      }
      q.set(key, urls[i + 1]);
    }
    if (q.has("lat") !== q.has("lon") || Number(q.has("city")) + Number(q.has("lat")) + Number(q.has("station")) !== 1 ||
        (q.has("country") && !q.has("city"))) {
      throw new Error("Use --city [--country], --lat with --lon, or --station.");
    }
    if (q.has("hours") && (!/^([1-9]|[1-3][0-9]|4[0-8])$/.test(q.get("hours")) || q.has("days") || q.has("eventStart"))) {
      throw new Error("Use --hours 1-48 for hourly forecasts and windows only, without --days or --eventStart.");
    }
    if (q.has("days") && (!/^[1-7]$/.test(q.get("days")) || q.has("eventStart") || q.has("requireWindow"))) {
      throw new Error("Use --days 1-7 for daily summaries only, without --eventStart or --requireWindow.");
    }
    if (q.has("localHours") && (!validLocalHours(q.get("localHours")) || (!q.has("city") && !q.has("timezone")))) {
      throw new Error("Use --localHours HH:MM-HH:MM with a city or explicit --timezone.");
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
      const repeat = flag === "--view" && action === "x402-scout" && value === "repeat";
      const edition = flag === "--edition" && isHash(value);
      if (!(category || edition || service || repeat) || endpoint.searchParams.has(flag.slice(2))) throw new Error("Invalid or repeated market option.");
      endpoint.searchParams.set(flag.slice(2), value);
    }
    if (endpoint.searchParams.has("service") && (endpoint.searchParams.get("category") ?? "All") !== "All") {
      throw new Error("A service selects its own category.");
    }
    if (endpoint.searchParams.has("view") && (endpoint.searchParams.has("category") || endpoint.searchParams.has("service"))) {
      throw new Error("Use --view repeat without a category or service.");
    }
    return endpoint;
  }
  if ((action === "resolve" || action === "pricing-snapshot") && Array.isArray(urls) && urls.includes("--max-result-bytes")) {
    const index = urls.indexOf("--max-result-bytes"), bytes = urls[index + 1];
    if (index < 1 || index !== urls.lastIndexOf("--max-result-bytes") ||
        typeof bytes !== "string" || !/^[1-9]\d{0,7}$/.test(bytes) || Number(bytes) > 33554432) {
      throw Error("Use one --max-result-bytes integer from 1 to 33554432 after the URL.");
    }
    endpoint.searchParams.set("maxResultBytes", bytes);
    urls = urls.toSpliced(index, 2);
  }
  if (action === "page-watch-30d" && Array.isArray(urls) && urls.includes("--product-sha256")) {
    if (urls.indexOf("--product-sha256") !== urls.length - 2) throw new Error("Put --product-sha256 and its list after all URLs.");
    const list = urls.at(-1);
    urls = urls.slice(0, -2);
    productWatchPins(urls, list);
    endpoint.searchParams.set("productSha256", list);
  }
  if ((action === "resolve" || action === "diff") && Array.isArray(urls) && urls.length > 1) {
    if (action === "resolve" && urls.includes("--include-source")) {
      endpoint.searchParams.set("includeSource", "1");
      urls = urls.slice();
      urls.splice(urls.indexOf("--include-source"), 1);
    }
    const fields = new Map(action === "diff"
      ? [["--markdown-sha256", "markdownSha256"], ["--since-sha256", "sinceSha256"]]
      : Object.entries(resolvePinFlags).map(([field, flag]) => [flag, field]));
    for (let i = 1; i < urls.length; i += 2) {
      const field = fields.get(urls[i]);
      if (!field || endpoint.searchParams.has(field) || !isHash(urls[i + 1])) {
        if (action === "diff") throw new Error("Diff needs 1 URL and optional unique --since-sha256 and --markdown-sha256 hashes.");
        throw new Error("Resolve needs 1 URL and optional unique source, company, product, publication, table or Markdown SHA-256 pins from the free preview.");
      }
      endpoint.searchParams.set(field, urls[i + 1]);
    }
    if (endpoint.searchParams.has("productSha256")) checkProductUrl(urls[0], endpoint.searchParams);
    if (endpoint.searchParams.has("publicationSha256")) checkPublicationUrl(urls[0], endpoint.searchParams);
    if (endpoint.searchParams.has("companySha256")) {
      if (endpoint.searchParams.has("includeSource")) throw new Error("Use a regular page preview for company data.");
      checkCompanyHomepage(urls[0]);
    }
    if (endpoint.searchParams.has("includeSource")) {
      if (!endpoint.searchParams.has("sourceSha256")) throw new Error("--include-source requires --source-sha256 from a source preview.");
      checkSourceUrl(urls[0]);
    }
    urls = urls.slice(0, 1);
  }
  for (const target of pageTargets(action, urls)) endpoint.searchParams.append("url", target);
  // Match the upgrade URLs handed to a buyer by HTTP and A2A.
  for (const key of ["companySha256", "productSha256", "publicationSha256"]) {
    const pin = endpoint.searchParams.get(key);
    if (!pin) continue;
    endpoint.searchParams.delete(key);
    endpoint.searchParams.set(key, pin);
  }
  return endpoint;
}

function decodeHeader(value) {
  return value ? JSON.parse(Buffer.from(value, "base64url").toString("utf8")) : null;
}

// A retry hint is for the public preview only, never for a payment attempt.
export function marketPreviewWait(body) {
  const { preview, retryAfterSeconds } = body ?? {};
  if (preview !== "/api/x402-market/preview" || !Number.isInteger(retryAfterSeconds) ||
      retryAfterSeconds < 1 || retryAfterSeconds > 86400) return null;
  const sample = body.repeatPreview?.previewPath === preview + "?view=repeat"
    ? " Separate free sample of 7-day repeat Base payer bounds: preview market --view repeat." : "";
  return Object.assign(new Error("Retry only the free market preview after " + retryAfterSeconds +
    " seconds. No payment attempted." + sample), { preview, retryAfterSeconds });
}

async function readJsonResponse(response, { unpaidMarket = false } = {}) {
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { throw new Error(`Expected JSON; received HTTP ${response.status}.`); }
  if (!response.ok) {
    const wait = unpaidMarket && [429, 503].includes(response.status) && marketPreviewWait(body);
    if (wait) {
      wait.message = "HTTP " + response.status + ": " + wait.message;
      throw wait;
    }
    throw new Error(`HTTP ${response.status}: ${body.error || body.message || "Request failed"}`);
  }
  return body;
}

// Only advertise known free routes. Validate example inputs without executing
// the request or forwarding headers supplied by either catalog.
function discoveryPreview(base, name, method, example) {
  const family = PRODUCTS[name].maxUrls ? "resolve" : name.startsWith("gpu-") ? "gpu-prices"
    : name === "x402-scout" ? "x402-market" : name;
  const preview = new URL(PRODUCTS[family].path + "/preview", base).href;
  if (!example || example.method !== method || typeof example.url !== "string") return { preview };
  try {
    if (method === "POST") {
      if (example.url !== preview || example.body?.edition !== undefined) return { preview };
      return { preview, freeExample: { method, url: preview, headers: { "Content-Type": "application/json" },
        body: qaRequest(example.body) } };
    }
    const query = new URL(example.url).searchParams;
    const args = PRODUCTS[name].maxUrls ? [query.get("url")] : [...query].flatMap(([k, v]) => ["--" + k, v]);
    const checked = buildEndpoint(base, name, args);
    if (query.has("edition") || example.url !== preview + checked.search) return { preview };
    return { preview, freeExample: { method, url: preview + checked.search } };
  } catch {
    return { preview };
  }
}

const catalogPrice = /^(?:0|[1-9]\d{0,8})(?:\.\d{1,6})?$/;

export async function discoverServices(baseUrl = "https://fetchdelta.com", fetchImpl = fetch, { maxUsdc } = {}) {
  if (maxUsdc !== undefined && (typeof maxUsdc !== "string" || !catalogPrice.test(maxUsdc))) {
    throw new Error("Use a nonnegative --max-usdc amount with up to six decimal places.");
  }
  const cap = maxUsdc === undefined ? null : paymentUnits(maxUsdc);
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
  const products = [], postProducts = [], previewOnly = [];
  for (const [name, product] of Object.entries(PRODUCTS)) {
    const endpoint = new URL(product.path, base).href;
    const method = product.method || "GET";
    if (method === "POST" && !manifest.postProducts) continue;
    const entries = method === "POST" ? manifest.postProducts : manifest.products;
    const entry = entries.find((item) => item.name === name && item.url === endpoint && item.method === method);
    if (!entry) throw new Error(`The API manifest is missing the expected ${name} endpoint.`);
    const usdc = typeof entry.price === "string" && entry.price.startsWith("$") ? entry.price.slice(1) : "";
    if (!catalogPrice.test(usdc)) throw new Error("Invalid manifest price for " + name + ".");
    const sample = discoveryPreview(base, name, method, entry.freeExample);
    if (cap !== null && paymentUnits(usdc) > cap) {
      // Several products share one free page check. List the request just once.
      if (sample.freeExample) {
        const shared = previewOnly.find(row => method === "GET" && row.freeExample.url === sample.freeExample.url);
        if (shared) shared.forProducts.push(name);
        else previewOnly.push({ forProducts: [name], freeExample: sample.freeExample });
      }
      continue;
    }
    const indexed = resources.find((item) => item.resource === endpoint && item.type === "http");
    const output = method === "POST" ? postProducts : products;
    output.push({
      name, method, url: endpoint, price: entry.price, usdc,
      ...sample,
      ...(method === "POST" ? { unit: "record" } : { maxUrls: product.maxUrls }),
      listedInBazaar: indexed ? true : catalog.status === "available" ? false : null,
      catalogUpdatedAt: indexed?.lastUpdated || null,
    });
  }
  return {
    api: base.origin, catalog, products, postProducts, ...(cap !== null && { maxUsdc }),
    ...(previewOnly.length && { previewOnly }),
    note: "Examples only, no payment or authorization headers. Listing and price filters do not guarantee availability or authorize spending. Check a live quote before paying.",
  };
}

function checkSourceUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.href.includes("#") || url.username || url.password ||
      [...url.searchParams.keys()].some(k => /(?:token|secret|passw|signature|api[-_]?key|^key$|^auth|^sig$|^x-amz-)/i.test(k))) {
    throw new Error("Source evidence requires a public HTTPS URL without fragments, credentials or signed links.");
  }
}

function checkCompanyHomepage(value) {
  const u = new URL(value);
  if (u.protocol !== "https:" || u.port || u.username || u.password || /[?#]/.test(u.href) ||
      !/^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i.test(u.pathname)) {
    throw new Error("Company data needs a direct HTTPS homepage without query or fragment.");
  }
}

function checkPublicationUrl(value, params) {
  const u = new URL(value);
  if (typeof value !== "string" || value.length > 2000 || u.href !== value || !/^https:\/\/[^\s\\/?#@]+\/[^\s\\?#]+$/.test(value) ||
      u.port || params?.has("includeSource") || params?.has("companySha256") || params?.has("productSha256")) {
    throw new Error("Publication needs a direct HTTPS article without query, fragment, company, product or source attachment.");
  }
}

function checkProductUrl(value, params) {
  const u = new URL(value);
  if (typeof value !== "string" || value.length > 2000 || u.href !== value || !/^https:\/\/[^\s\\?#@]+$/.test(value) ||
      u.port || /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/?)?$/i.test(u.pathname) ||
      params?.has("includeSource") || params?.has("companySha256")) {
    throw new Error("Product offers need a direct HTTPS path without query, fragment, company or source attachment.");
  }
}

export function pagePreviewArgs(url, args) {
  if (!url || (args.length && (args.length !== 1 || args[0] !== "--include-source"))) {
    throw new Error("Use preview <url> [--include-source].");
  }
  if (args.length) checkSourceUrl(url);
  return { url, ...(args.length && { includeSource: true }) };
}

export async function previewPage(baseUrl, targetUrl, fetchImpl = fetch, includeSource = false) {
  const endpoint = buildEndpoint(baseUrl, "resolve", [targetUrl]);
  endpoint.pathname = "/api/resolve/preview";
  if (includeSource) {
    checkSourceUrl(targetUrl);
    endpoint.searchParams.set("includeSource", "1");
  }
  return readJsonResponse(await fetchImpl(endpoint, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

export function marketPreviewArgs(args) {
  if (!args.length) return {};
  if (args.length === 2 && args[0] === "--view" && args[1] === "repeat") return { view: "repeat" };
  if (args.length === 2 && args[0] === "--service" && isService(args[1])) return { service: args[1] };
  if (args[0] === "--host" && isHost(args[1])) {
    if (args.length === 2) return { host: args[1] };
    if (args.length === 4 && args[2] === "--pay-to" && /^0x[0-9a-f]{40}$/i.test(args[3])) {
      return { host: args[1], payTo: args[3] };
    }
  }
  throw new Error("Use preview market [--view repeat | --service <slug> | --host <lowercase hostname> [--pay-to <Base USDC recipient>]].");
}

export function checkSellerHost(data, host, payTo, baseUrl = "https://fetchdelta.com") {
  const seller = data?.selection;
  if (!isHost(host) || !isService(seller?.service) || seller.listedHost !== host ||
      typeof seller.observedPayTo !== "string" || !/^0x[0-9a-f]{40}$/.test(seller.observedPayTo) ||
      /^0x0+$/.test(seller.observedPayTo)) throw new Error("No matching seller hostname and payout.");
  if (payTo !== undefined && (typeof payTo !== "string" || payTo.toLowerCase() !== seller.observedPayTo)) {
    throw new Error("Base USDC recipient differs from the listed payout. Stop before payment.");
  }
  const endpoint = buildEndpoint(baseUrl, "x402-scout", ["--service", seller.service]);
  checkMarketPreview(endpoint, data);
}

export async function previewMarket(baseUrl, fetchImpl = fetch, service = null) {
  const url = new URL("/api/x402-market/preview", validateBaseUrl(baseUrl));
  const host = service?.host;
  if (service?.view === "repeat" && Object.keys(service).length === 1) {
    url.searchParams.set("view", "repeat");
  } else if (host !== undefined) {
    if (!isHost(host) || Object.keys(service).some(k => k !== "host" && k !== "payTo")) {
      throw new Error("Expected one lowercase API hostname.");
    }
    url.searchParams.set("host", host);
  } else if (service !== null) {
    if (!isService(service)) throw new Error("Invalid service slug.");
    url.searchParams.set("service", service);
  }
  const data = await readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }), { unpaidMarket: true });
  if (host !== undefined) checkSellerHost(data, host, service.payTo, baseUrl);
  return data;
}

const QUOTE_FILE_LIMIT = 256 * 1024;
async function readLocalInput(path, limit, limitError, stdinError) {
  if (path !== "-") return readBoundedFile(path, limit, limitError);
  if (process.stdin.isTTY) throw new Error(stdinError);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error(limitError);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readChallenge(path) {
  const bytes = await readLocalInput(path, QUOTE_FILE_LIMIT,
    "Expected one unpaid quote up to 256 KiB.", "Pipe one unpaid quote to standard input.");
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const atomicAmount = value => typeof value === "string" && /^[1-9][0-9]{0,77}$/.test(value) && BigInt(value) < (1n << 256n);

// Decode an existing challenge locally. Never contact an endpoint named by the quote.
function sellerQuote(host, input, { network, listedUsdc } = {}) {
  if (!isHost(host)) throw new Error("Expected the independent lowercase API hostname.");
  if (network !== undefined && network !== "eip155:8453") throw new Error("Only Base mainnet (eip155:8453) is supported.");
  if (listedUsdc !== undefined && (typeof listedUsdc !== "string" || !catalogPrice.test(listedUsdc))) {
    throw new Error("Use a nonnegative --listed-usdc amount with up to nine whole and six decimal digits.");
  }
  let quote = input;
  if (typeof input === "string") {
    try {
      if (Buffer.byteLength(input) > QUOTE_FILE_LIMIT) throw new Error();
      let raw = input.trim();
      if (!raw.startsWith("{")) {
        raw = raw.replace(/^payment-required:[ \t]*/i, "");
        const bytes = Buffer.from(raw, "base64");
        if (bytes.toString("base64") !== raw) throw new Error();
        raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      }
      quote = JSON.parse(raw);
    } catch { throw new Error("Expected an unpaid x402 JSON quote or PAYMENT-REQUIRED header up to 256 KiB."); }
  }
  if (quote?.status === 402 && quote.paymentRequired) {
    if ("accepts" in quote || "resource" in quote) throw new Error("Ambiguous seller quote. Stop before payment.");
    quote = quote.paymentRequired;
  }
  const resource = quote?.resource?.url;
  if (typeof resource !== "string" || !resource.startsWith("https://" + host + "/") ||
      /[\s\\#]/.test(resource) || !URL.canParse(resource) || new URL(resource).hostname !== host) {
    throw new Error("Quote resource does not match the expected HTTPS host. Stop before payment.");
  }
  const { accepts } = quote;
  if (quote.x402Version !== 2 || ("status" in quote && quote.status !== 402) ||
      !Array.isArray(accepts) || !accepts.length || accepts.length > (network ? 32 : 1)) {
    throw new Error("Expected one offer by default, up to 32 with an explicit Base network in x402 v2. Stop before payment.");
  }
  // Count every Base row before checking asset or scheme. Never select by price or order.
  const candidates = accepts.filter(row => row?.network === "eip155:8453");
  const [offer] = candidates;
  if (candidates.length !== 1 || offer.scheme !== "exact" ||
      typeof offer.asset !== "string" || offer.asset.toLowerCase() !== USDC[offer.network] ||
      typeof offer.payTo !== "string" || !/^0x[0-9a-f]{40}$/i.test(offer.payTo) || /^0x0+$/i.test(offer.payTo) ||
      !atomicAmount(offer.amount) ||
      !Number.isSafeInteger(offer.maxTimeoutSeconds) || offer.maxTimeoutSeconds < 1) {
    throw new Error("Expected one exact Base mainnet USDC offer in an x402 v2 challenge. Stop before payment.");
  }
  // XRPL issued currencies can use decimal strings. Hash the original text, never convert or pay these rows.
  const tuples = Array.from(accepts, row => {
    const tuple = [row?.network, row?.asset, row?.amount, row?.payTo, row?.scheme];
    if (!tuple.every(value => typeof value === "string" && /^[!-~]{1,256}$/.test(value)) ||
        !/^[-a-z0-9]{3,8}:[-_a-zA-Z0-9]{1,32}$/.test(row.network) ||
        (row.network.startsWith("eip155:") && !/^eip155:[1-9][0-9]*$/.test(row.network)) ||
        !(atomicAmount(row.amount) || (/^xrpl:[0-9]+$/.test(row.network) &&
          /^(0|[1-9][0-9]*)\.[0-9]+$/.test(row.amount) && /[1-9]/.test(row.amount))) ||
        !Number.isSafeInteger(row.maxTimeoutSeconds) || row.maxTimeoutSeconds < 1) {
      throw new Error("Malformed x402 offer. Stop before payment.");
    }
    return tuple;
  });
  tuples.sort((a, b) => {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    return 0;
  });
  const summary = {
    host, offerCount: accepts.length, selectedIndex: accepts.indexOf(offer),
    network: offer.network, scheme: offer.scheme, quotedMicrousdc: offer.amount,
    offersSha256: sha256(JSON.stringify(tuples)),
  };
  if (listedUsdc !== undefined) {
    const listed = paymentUnits(listedUsdc);
    const delta = BigInt(offer.amount) - listed;
    summary.listedMicrousdc = String(listed);
    summary.quotedMinusListedMicrousdc = String(delta);
    summary.matchesListedPrice = delta === 0n;
  }
  return { payTo: offer.payTo, summary, resource, offer,
    priceOnly: typeof quote.error === "string" && quote.error.startsWith("Price only."),
    input: quote.extensions?.bazaar?.info?.input };
}

export function inspectSellerQuote(host, input, options) {
  const { summary } = sellerQuote(host, input, options);
  return { ...summary, matchesListedPayout: null,
    note: "Offline offer comparison only. No listing check, authorization, payment or delivery evidence." };
}

export async function checkSellerQuote(host, input, fetchImpl = fetch, options) {
  const { payTo, summary } = sellerQuote(host, input, options);
  if (summary.matchesListedPrice === false) {
    return { ...summary, matchesListedPayout: null,
      note: "Quoted price differs from the supplied listing. Stop. No payout lookup or payment made." };
  }
  const data = await previewMarket("https://fetchdelta.com", fetchImpl, { host, payTo });
  const { service, from, until, transfers } = data.selection;
  const end = Date.parse(until);
  const age = Date.now() - end;
  const path = "/api/x402-scout?" + new URLSearchParams({ service, edition: data.edition });
  const report = data.offers[0];
  if (typeof from !== "string" || typeof until !== "string" || data.asOf !== until ||
      end - Date.parse(from) !== 30 * 86400000 || new Date(from).toISOString() !== from || new Date(end).toISOString() !== until ||
      age >= 36 * 3600000 || age < -300000 || !Array.isArray(data.offers) || data.offers.length !== 1 ||
      report.path !== path || report.method !== "GET" || report.protocol !== "x402") {
    throw new Error("Stale or inconsistent seller preview. Stop before payment.");
  }
  return {
    matchesListedPayout: true, ...summary, service, from, until, transfers,
    optionalReport: { method: "GET", path, usdc: prices["x402-scout"] },
    note: "Listed Base USDC payout only. Not identity, delivery, price approval or verified purchases. No payment made.",
    sources: ["x402-list.com (CC BY 4.0, filtered by FetchDelta)", "ACHIVX Stablecoin Scanner (stablescan.achivx.com)"],
  };
}

const gpuBudget = /^(?:0[.](?:0[1-9]|[1-9][0-9]?)|[1-9][0-9]{0,8}(?:[.][0-9]{1,2})?)$/;
export function gpuPreviewEndpoint(baseUrl, args = []) {
  if (args.some((key, i) => i % 2 === 0 && key === "--date")) {
    const url = new URL("/api/gpu-prices/preview", validateBaseUrl(baseUrl));
    const query = url.searchParams;
    for (let i = 0; i < args.length; i += 2) {
      const option = args[i], value = args[i + 1];
      if (option === "--date" && !query.has("date") &&
          (value === "latest" || Number.isFinite(utcDay(value)))) query.set("date", value);
      else if (option === "--edition" && !query.has("edition") && isHash(value)) query.set("edition", value);
      else throw new Error("Use --date latest or YYYY-MM-DD without rental options.");
    }
    return url;
  }
  const index = args.findIndex((key, i) => i % 2 === 0 && key === "--budgetUsd");
  const fixed = index < 0 ? args : [...args.slice(0, index), ...args.slice(index + 2)];
  const endpoint = buildEndpoint(baseUrl, "gpu-prices", fixed);
  endpoint.pathname = "/api/gpu-prices/preview";
  if (index >= 0) {
    const q = endpoint.searchParams;
    const amount = args[index + 1];
    if (!gpuBudget.test(amount) ||
        !q.has("model") || q.get("model").toLowerCase() === "any" || !q.has("hours") ||
        q.has("gpus") || q.has("requireDaily") || q.get("market") === "both") {
      throw new Error("Use --budgetUsd 0.01-999999999.99 with a specific GPU model, hours and one market, without gpus or requireDaily.");
    }
    q.set("budgetUsd", amount);
  }
  return endpoint;
}

export async function previewGpu(endpoint, fetchImpl = fetch) {
  const url = new URL("/api/gpu-prices/preview", validateBaseUrl(endpoint));
  url.search = new URL(endpoint).search;
  return readJsonResponse(await fetchImpl(url, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(30000),
  }));
}

// hf-mem reports bytes for the whole configuration. Never divide the
// single-card total by a suggested count or discard runtime headroom.
function gpuMemoryFloor(data) {
  const invalid = () => { throw Error("Expected one complete hf-mem 1.x GPU estimate without CPU offload."); };
  const positive = n => Number.isSafeInteger(n) && n > 0;
  if (!/^hf-mem@1[.]\d+[.]\d+$/.test(data?.version) || !["safetensors", "gguf"].includes(data.format) ||
      data.files !== undefined || data.offloaded !== null || !Array.isArray(data.warnings) ||
      !data.warnings.every(w => typeof w === "string")) invalid();
  const { weights, kv_cache: cache, overhead, total, fit, recommended_gpu_memory: bytes,
    gpu_memory_utilization: utilization } = data;
  if (!positive(total) || !positive(bytes) || !positive(weights?.bytes) || !positive(overhead?.bytes) ||
      !(cache === null || (Number.isSafeInteger(cache?.bytes) && cache.bytes >= 0)) ||
      total !== weights.bytes + (cache?.bytes ?? 0) + overhead.bytes ||
      !Number.isFinite(utilization) || utilization <= 0 || utilization > 1) invalid();
  let gpus = 1;
  if (fit !== null) {
    if (fit?.fits !== true) throw Error("hf-mem did not confirm this GPU setup. Re-estimate before comparing rentals.");
    gpus = fit.gpus === null ? 1 : fit.gpus;
    if (!positive(gpus) || gpus > 1024 || !positive(fit.required) || fit.required < weights.bytes ||
        !positive(fit.gpu_memory) || !positive(fit.usable) || fit.usable !== Math.floor(fit.gpu_memory * utilization) ||
        fit.required > gpus * fit.usable ||
        bytes > gpus * fit.gpu_memory || (fit.startup_required !== undefined &&
          (!positive(fit.startup_required) || fit.startup_required > gpus * fit.usable)) ||
        (fit.capacity_required !== undefined && (!positive(fit.capacity_required) || bytes < fit.capacity_required))) invalid();
  }
  const reserve = data.startup_reserve_per_gpu ?? 0;
  if (!Number.isSafeInteger(reserve) || reserve < 0 ||
      bytes < Math.ceil(Math.max((fit?.required ?? total) + gpus * reserve, fit?.startup_required ?? 0) / utilization)) invalid();
  // Don't downsize a checked card: runtime overhead can depend on its
  // capacity. Provider labels are GB, not guaranteed usable GiB.
  const testedBytesPerGpu = fit?.gpu_memory ?? null;
  const minVram = Math.ceil(Math.max(bytes / gpus, testedBytesPerGpu ?? 0) / 1e9);
  if (minVram > 1024) throw Error("hf-mem estimate exceeds the GPU search range.");
  return { gpus, minVram, recommendedBytes: bytes, testedBytesPerGpu, warningCount: data.warnings.length };
}

export async function shortlistGpu(baseUrl, estimate, args, fetchImpl = fetch) {
  const memory = gpuMemoryFloor(estimate);
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i], value = args[i + 1];
    if (!["--hours", "--market", "--area", "--budgetUsd"].includes(key) || options.has(key) ||
        typeof value !== "string" || (key === "--budgetUsd" && !gpuBudget.test(value))) {
      throw Error("Use --hours with optional --market, --area and --budgetUsd for the GPU shortlist.");
    }
    options.set(key, value);
  }
  const market = options.get("--market") ?? "on_demand";
  if (!options.has("--hours") || !["on_demand", "spot"].includes(market)) throw Error("Specify GPU hours and one market.");
  const budget = options.has("--budgetUsd") ? Number(options.get("--budgetUsd")) : null;
  const inputs = ["--model", "any", "--gpus", memory.gpus, "--minVram", memory.minVram,
    "--hours", options.get("--hours"), "--placement", "single_node", "--market", market];
  if (options.has("--area")) inputs.push("--area", options.get("--area"));
  const endpoint = buildEndpoint(baseUrl, "gpu-prices", inputs);
  const data = await previewGpu(endpoint, fetchImpl);
  const { edition, pricesAsOf, weeklyAsOf, settleBefore, query, familyEstimates, provenance } = data;
  checkCutoff(endpoint, data);
  const invalid = () => { throw Error("Inconsistent GPU family preview. Stop and review the free search."); };
  if (!isHash(edition) || !matchesGpuQuery(endpoint, query) ||
      Object.keys(query).some(k => !endpoint.searchParams.has(k)) || !Array.isArray(familyEstimates) ||
      data.comparisonAvailable !== false || !Array.isArray(data.purchases) || data.purchases.length) invalid();
  const families = [];
  const seen = new Set();
  for (const { family, providers, lowestTotalUsd: low, secondProviderTotalUsd: second, previewPath } of familyEstimates) {
    if (typeof family !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(family) || family === "any" || seen.has(family) ||
        !Number.isSafeInteger(providers) || providers < 1 || !Number.isFinite(low) || low <= 0 ||
        (providers === 1 ? second !== null : !Number.isFinite(second) || second < low)) invalid();
    seen.add(family);
    const params = new URLSearchParams(endpoint.search);
    params.set("model", family);
    params.set("edition", edition);
    if (previewPath !== "/api/gpu-prices/preview?" + params) invalid();
    if (budget !== null && low > budget) continue;
    families.push({ family, providers, lowestTotalUsd: low, secondProviderTotalUsd: second, previewPath,
      ...(budget !== null && { secondWithinBudget: second !== null && second <= budget }) });
  }
  return { memory, query, edition, pricesAsOf, weeklyAsOf, settleBefore, families, provenance,
    note: "Free estimate only. Review hf-mem warnings locally. Check runtime, precision, usable VRAM, interconnect and stock for the exact hardware. No booking or payment." };
}

function gpuSpelling(model) {
  return model.replace(/^(nvidia-)?rtx(?=a?\d{4})/, "$1rtx-")
    .replace(/^((?:nvidia-)?rtx-\d{4})(?=ti|super)/, "$1-")
    .replace(/^((?:nvidia-)?rtx-\d{4}-ti)super$/, "$1-super")
    .replace(/^([hb]\d00)(sxm|nvl|pcie)$/, "$1-$2");
}

function matchesGpuModel(requested, row) {
  if (typeof row?.model !== "string" || typeof requested !== "string") return false;
  requested = gpuSpelling(requested);
  const family = row.model.replace(/^(a100|h100|h200|v100)-.*$/, "$1")
    .replace(/^(b200|b300)-sxm$/, "$1").replace(/^rtx-pro-6000-(server|workstation)$/, "rtx-pro-6000");
  const id = requested.replace(/^amd-(?=mi\d|rx-|radeon-)/, "")
    .replace(/^nvidia-(?!mi\d|rx-|radeon-|gaudi)/, "")
    .replace(/^a(2000|4000|5000|6000)$/, "rtx-a$1").replace(/^intel-gaudi2$/, "gaudi-2");
  return [requested, id].some(key => key === row.model || key === family ||
    (["a100", "v100"].includes(family) && key === family + "-" + row.vramGb));
}

// The standalone CLI checks labels independently of Worker responses.
export const gpuLocations = {
  eu: new Set([
    "Austria", "Belgium", "Bulgaria", "Croatia", "Cyprus", "Czechia", "Denmark", "Estonia", "Finland",
    "France", "Germany", "Greece", "Hungary", "Ireland", "Italy", "Latvia", "Lithuania", "Luxembourg",
    "Malta", "Netherlands", "Poland", "Portugal", "Romania", "Slovakia", "Slovenia", "Spain", "Sweden",
    "Frankfurt, Germany", "Helsinki, Finland", "Maastricht, Netherlands", "Paris, France", "Sines, Portugal",
  ]),
  us: new Set([
    "US", "USA", "United States", "Georgia, USA", "Grand Rapids, MI, US", "Midwest, United States",
    "Minneapolis, MN, United States", "New York, United States", "North Texas, USA", "S. California, USA",
    "Texas, United States", "Utah, USA", "Virginia, USA",
  ]),
  au: new Set(["Australia"]),
  ca: new Set(["Canada", "Montreal, Canada"]),
  de: new Set(["Germany", "Frankfurt, Germany", "Nuremberg, Germany"]),
  fi: new Set(["Finland", "Helsinki, Finland"]),
  fr: new Set(["France", "Paris, France"]),
  gb: new Set(["United Kingdom"]),
  id: new Set(["Indonesia"]),
  in: new Set(["India", "Chennai, India", "Noida, India"]),
  jp: new Set(["Japan"]),
  no: new Set(["Norway", "Oslo, Norway"]),
};

function utcDay(date) {
  const ms = Date.parse(date);
  return typeof date === "string" && Number.isFinite(ms) &&
    new Date(ms).toISOString().slice(0, 10) === date ? ms : NaN;
}

function requiredCloses(value) {
  if (value === "1") return [];
  if (!/^\d{4}-\d{2}-\d{2}(?:\.\.\d{4}-\d{2}-\d{2})?$/.test(value)) return null;
  const [from, to = from] = value.split("..").map(utcDay);
  const days = (to - from) / 86400000 + 1;
  if (!(days >= 1 && days <= 90)) return null;
  return Array.from({ length: days }, (_, i) => new Date(from + i * 86400000).toISOString().slice(0, 10));
}

function matchesDaily(query, index, required, preview) {
  if (query?.requireDaily !== (required ?? undefined)) return false;
  if (required == null) return true;
  const requested = requiredCloses(required);
  if (!requested || query.area || query.market !== "on_demand" || query.gpus !== 1 ||
      typeof index?.gpuId !== "string" || !/-\d+gb$/.test(index.gpuId)) return false;
  const vramGb = Number(/-(\d+)gb$/.exec(index.gpuId)[1]);
  const model = index.gpuId.replace(/-\d+gb$/, "").replace(/^(a100|v100)-(pcie|sxm)$/, "$1-$2-" + vramGb);
  if (!matchesGpuModel(query.model, { model, vramGb }) || vramGb < (query.minVram ?? 0)) return false;
  const dates = preview ? index.dates : Array.isArray(index.rows) && index.rows.map(row => row?.date);
  if (!Array.isArray(dates) || dates.length < 2 || dates.length > 90 ||
      !dates.every((date, i) => Number.isFinite(utcDay(date)) && (!i || dates[i - 1] < date)) ||
      !requested.every(date => dates.includes(date))) return false;
  const valid = row => [row?.low, row?.high, row?.close].every(n => Number.isFinite(n) && n > 0) &&
    row.low <= row.close && row.close <= row.high && Number.isSafeInteger(row.clouds) && row.clouds >= 5;
  return preview ? index.closes === dates.length && index.firstDate === dates[0] &&
    index.latestDate === dates.at(-1) && index.sample?.date === index.latestDate && valid(index.sample)
    : index.rows.every(valid);
}

function matchesGpuQuery(endpoint, q) {
  const params = endpoint.searchParams;
  const placement = params.get("placement") ?? "any";
  return q?.model === (params.get("model") ?? "h100").toLowerCase() &&
    q.gpus === Number(params.get("gpus") ?? 1) && q.hours === Number(params.get("hours") ?? 24) &&
    q.market === (params.get("market") ?? "on_demand") &&
    q.minVram === (params.has("minVram") ? Number(params.get("minVram")) : null) &&
    q.placement === placement && q.area === (params.get("area") ?? undefined);
}

function matchesGpuWorkload(endpoint, result, rows, preview = false) {
  const { query: q } = result, params = endpoint.searchParams;
  return matchesGpuQuery(endpoint, q) &&
    matchesDaily(q, result.dailyIndex, params.get("requireDaily"), preview) &&
    (!q.area || (result.benchmark === null && result.dailyIndex === null)) && validGpuRows(q, rows);
}

function validGpuRows(q, rows) {
  return Number.isInteger(q.gpus) && q.gpus > 0 && q.gpus <= 1024 &&
    Number.isInteger(q.hours) && q.hours > 0 && q.hours <= 8760 &&
    ["any", "single_node"].includes(q.placement) && ["on_demand", "spot", "both"].includes(q.market) &&
    (q.area === undefined || Object.hasOwn(gpuLocations, q.area)) &&
    Array.isArray(rows) && rows.length > 0 &&
    rows.every(row => matchesGpuModel(q.model, row) && row.market === (q.market === "both" ? "on_demand" : q.market) &&
      (!q.area || (typeof row.region === "string" && row.region.length > 0 && gpuLocations[q.area].has(row.location))) &&
      Number.isFinite(row.vramGb) && row.vramGb > 0 && row.vramGb >= (q.minVram ?? 0) &&
      Number.isSafeInteger(row.unitGpus) && row.unitGpus > 0 && row.units === Math.ceil(q.gpus / row.unitGpus) &&
      (q.placement !== "single_node" || row.units === 1));
}

function validGpuCosts(result, rows) {
  const { query, provenance } = result;
  return rows.every(row => {
    const { units, unitGpus, billedGpus, unit, usdPerGpuHour, unitUsdPerHour, totalUsd } = row;
    if (![usdPerGpuHour, unitUsdPerHour, totalUsd].every(n => Number.isFinite(n) && n > 0) ||
        !Number.isSafeInteger(billedGpus) || billedGpus !== units * unitGpus ||
        (unit !== "per_node" && !(unit === "per_gpu" && unitGpus === 1))) return false;
    // United Compute supplies the per-GPU rate. GPU Economy rounds it separately from the node price.
    const nodePrice = unitGpus * usdPerGpuHour;
    const consistent = provenance?.sources?.offers
      ? Number(nodePrice.toFixed(8)) === unitUsdPerHour
      : Math.abs(nodePrice - unitUsdPerHour) < 0.0001 * (unitGpus + 1);
    return consistent && totalUsd === Number((units * unitUsdPerHour * query.hours).toFixed(6));
  });
}

function validMarketSample(result, query, side) {
  const { providers, sample, secondProviderTotalUsd: second } = side;
  if (!Number.isSafeInteger(providers) || providers < 0 || !Array.isArray(sample)) return false;
  if (!providers) return sample.length === 0 && second === null;
  return sample.length === 1 && validGpuRows(query, sample) && validGpuCosts(result, sample) &&
    (providers === 1 ? second === null : Number.isFinite(second) && second >= sample[0].totalUsd);
}

function validSpotCoverage(result, preview) {
  const { query, spot, matchedOfferCount, matchedProviderCount } = result;
  if (query.market !== "both") return spot === undefined && result.matchedPairs === undefined;
  if (query.requireDaily || query.model === "any" || result.dailyIndex !== null || !spot ||
      !Number.isSafeInteger(spot.providers) ||
      (Math.min(result.providers, spot.providers) < 2 && !(preview && result.comparisonAvailable === false)) ||
      !Number.isSafeInteger(matchedOfferCount) || matchedOfferCount < 0 ||
      !Number.isSafeInteger(matchedProviderCount) || matchedProviderCount < 0 ||
      matchedProviderCount > Math.min(matchedOfferCount, result.providers, spot.providers) ||
      Boolean(matchedProviderCount) !== Boolean(matchedOfferCount)) return false;
  const spotQuery = { ...query, market: "spot" };
  if (preview) return validMarketSample(result, query, result) && validMarketSample(result, spotQuery, spot);
  if (!validProviderRanking({ ...spot, query: spotQuery, provenance: result.provenance }) ||
      !Array.isArray(result.matchedPairs) || result.matchedPairs.length !== matchedOfferCount) return false;
  const costs = rows => new Map(rows.map(row => [row.providerId, row.totalUsd]));
  const demandCosts = costs(result.ranking), spotCosts = costs(spot.ranking);
  const ids = new Set(), providers = new Set();
  for (const pair of result.matchedPairs) {
    const regular = pair?.onDemand, s = pair?.spot;
    if (!regular || !s || !validGpuRows(query, [regular]) || !validGpuRows(spotQuery, [s]) ||
        !validGpuCosts(result, [regular, s]) || !(regular.totalUsd >= demandCosts.get(regular.providerId)) ||
        !(s.totalUsd >= spotCosts.get(s.providerId)) || ids.has(s.instance) ||
        !s.region || !s.confirmedAt || !s.sourceUrl || typeof s.instance !== "string" ||
        !/\|spot(?=\||$)/.test(s.instance) || regular.instance !== s.instance.replace(/\|spot(?=\||$)/, "|on_demand") ||
        !["providerId", "provider", "model", "vramGb", "region", "location", "unit", "unitGpus", "confirmedAt",
          "sourceUrl"].every(k => regular[k] === s[k]) ||
        pair.onDemandMinusSpotUsd !== Number((regular.totalUsd - s.totalUsd).toFixed(6))) return false;
    ids.add(s.instance);
    providers.add(s.providerId);
  }
  return providers.size === matchedProviderCount;
}

function validGpuRanking(result) {
  return validProviderRanking(result) && validSpotCoverage(result, false);
}

function validProviderRanking(result) {
  const { query, ranking, providers, singleNode, singleNodeProviders } = result;
  const ranked = rows => {
    if (!validGpuRows(query, rows) || !validGpuCosts(result, rows)) return false;
    const ids = new Set(rows.map(r => r.providerId));
    return ids.size === rows.length && rows.every((r, i) => typeof r.providerId === "string" &&
      r.providerId.length && (!i || rows[i - 1].totalUsd <= r.totalUsd));
  };
  if (!ranked(ranking) || ranking.length !== providers || providers < 2 ||
      !Number.isSafeInteger(singleNodeProviders) || singleNodeProviders < 0 || singleNodeProviders > providers) return false;
  if (query.gpus === 1 || query.placement === "single_node") {
    return singleNode === null && singleNodeProviders === providers;
  }
  if (!singleNodeProviders) return singleNode === null && ranking.every(r => r.units > 1);
  const alternatives = singleNode?.ranking;
  if (!ranked(alternatives) || alternatives.length !== singleNodeProviders) return false;
  const costs = new Map(ranking.map(row => [row.providerId, row.totalUsd]));
  const solo = new Map(alternatives.map(row => [row.providerId, row.totalUsd]));
  return ranking.every(r => r.units !== 1 || r.totalUsd === solo.get(r.providerId)) &&
    alternatives.every(r => r.units === 1 && costs.has(r.providerId) && r.totalUsd >= costs.get(r.providerId)) &&
    singleNode.premiumUsd === Number((alternatives[0].totalUsd - ranking[0].totalUsd).toFixed(6));
}

function dataCutoff(path, data) {
  const hour = 3600000;
  switch (path) {
    case "/api/weather": return Math.min(Date.parse(data.forecastStart), Date.parse(data.issuedAt) + 12 * hour,
      data.observation ? Date.parse(data.observation.observedAt) + 90 * 60000 : Infinity);
    case "/api/x402-scout":
    case "/api/x402-market": return Date.parse(data.asOf) + (data.view === "repeat" ? 6 : 36) * hour;
    case "/api/gpu-prices":
    case "/api/gpu-history":
    case "/api/gpu-index":
    case "/api/gpu-series": return Math.min(Date.parse(data.pricesAsOf) + 336 * hour, Date.parse(data.weeklyAsOf) + 96 * hour);
    default: return null;
  }
}

function checkCutoff(endpoint, data) {
  if (endpoint?.origin !== "https://fetchdelta.com") return;
  const until = dataCutoff(endpoint.pathname, data);
  if (!(until > Date.now()) || data.settleBefore !== new Date(until).toISOString()) {
    throw Error("Stale or inconsistent preview. No payment attempted.");
  }
}

const gpuPanel = [
  ["UC-A100", "a100-sxm-80gb"], ["UC-B200", "b200-sxm-180gb"], ["UC-B300", "b300-sxm-288gb"],
  ["UC-H100", "h100-sxm-80gb"], ["UC-H200", "h200-sxm-141gb"], ["UC-5090", "rtx-5090-32gb"],
];
const validClose = row => [row?.low, row?.high, row?.close].every(n => Number.isFinite(n) && n > 0) &&
  row.low <= row.close && row.close <= row.high && Number.isSafeInteger(row.clouds) && row.clouds >= 5 &&
  [row.change1dPct, row.change7dPct].every(n => n === null || Number.isFinite(n));

function checkDailyPanel(endpoint, preview) {
  const { query, date, dates, tickers, h100Sample, edition, indexSha256, purchaseByTask } = preview;
  const offer = purchaseByTask?.dailyPanel;
  const paid = new URLSearchParams({ date, edition });
  if (endpoint.searchParams.get("date") !== date || query?.date !== date || preview.comparisonStatus !== "index-ready" ||
      endpoint.searchParams.size !== 1 + Number(endpoint.searchParams.has("edition")) ||
      !Array.isArray(dates) || dates.length > 90 || !dates.includes(date) ||
      !dates.every((d, i) => utcDay(d) + 86400000 <= Date.now() && (!i || dates[i - 1] < d)) ||
      !Array.isArray(tickers) || tickers.length !== gpuPanel.length || gpuPanel.some(([ticker], i) => tickers[i] !== ticker) ||
      h100Sample?.date !== date || !validClose(h100Sample) || !isHash(indexSha256) ||
      offer?.method !== "GET" || offer.path !== endpoint.pathname + "?" + paid ||
      offer.mcpTool !== "gpu_index" || offer.usdc !== PRODUCTS["gpu-index"].price) {
    throw new Error("Missing or inconsistent six-GPU index preview for the requested UTC date. No payment attempted.");
  }
  endpoint.search = paid;
  return indexSha256;
}

export function checkGpuPreview(endpoint, preview) {
  const pinned = endpoint.searchParams.get("edition");
  if (!/^[a-f0-9]{64}$/.test(preview?.edition) || (pinned && pinned !== preview.edition)) {
    throw new Error("Missing or changed GPU edition. Inspect the free preview before paying.");
  }
  checkCutoff(endpoint, preview);
  if (endpoint.pathname === "/api/gpu-index") return checkDailyPanel(endpoint, preview);
  if (endpoint.pathname === "/api/gpu-prices" && endpoint.searchParams.has("requireDaily") &&
      !matchesDaily(preview.query, preview.dailyIndex, endpoint.searchParams.get("requireDaily"), true)) {
    throw new Error("Missing or inconsistent required daily GPU closes. No payment attempted.");
  }
  if (endpoint.pathname === "/api/gpu-prices" && (preview.comparisonAvailable !== true ||
      !Number.isSafeInteger(preview.providers) || preview.providers < 2)) {
    throw new Error("Fewer than two matching GPU providers.");
  }
  if (endpoint.pathname === "/api/gpu-prices" && (!matchesGpuWorkload(endpoint, preview, preview.sample, true) ||
      preview.sample.length !== 1 || !validGpuCosts(preview, preview.sample) || !validSpotCoverage(preview, true))) {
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
    const model = gpuSpelling((endpoint.searchParams.get("model") || "h100").toLowerCase());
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

const qaText = (s, n = 160) => typeof s === "string" && !!s.trim() && s.length <= n && !/[\x00-\x1f\x7f]/.test(s);

function qaEndpoint(raw) {
  if (!qaText(raw, 512) || !/^https:\/\/[^/\s?#\\][^\s?#\\]*$/.test(raw)) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.port || !/^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname) ||
      /\.(localhost|local|internal)$/.test(url.hostname) ||
      url.hostname.split(".").some(s => !s || s.length > 63 || s.startsWith("-") || s.endsWith("-"))) return null;
  return url.href;
}

// Project only public fields locally, before any network call. The same
// fixed key order is used by the server to hash the normalized record.
export function qaRequest(input) {
  const { record, edition } = input || {};
  const object = v => v && typeof v === "object" && !Array.isArray(v);
  if (!object(record) || !qaText(record.name) || !object(record.protocols) ||
      Object.keys(input).some(k => k !== "record" && k !== "edition") ||
      (edition !== undefined && !isHash(edition))) throw new Error("Invalid data-qa record or edition.");
  const protocols = {};
  for (const kind of ["a2a", "mcp"]) {
    const raw = record.protocols[kind];
    if (raw == null) continue;
    const url = qaEndpoint(raw);
    if (!url) throw new Error("Expected public HTTPS card origins without credentials, queries or fragments.");
    protocols[kind] = url;
  }
  const skills = record.skills ?? [];
  if (!Object.keys(protocols).length || !Array.isArray(skills) || skills.length > 32 ||
      !skills.every(v => qaText(v, 96)) || !object(record.profile ?? {})) throw new Error("Invalid record fields.");
  const profile = {};
  for (const key of ["mcp_server", "mcp_version"]) {
    const value = record.profile?.[key];
    if (value == null) continue;
    if (!qaText(value)) throw new Error("Invalid MCP field.");
    profile[key] = value;
  }
  const body = { record: { name: record.name, protocols, skills: [...new Set(skills)], profile } };
  if (edition !== undefined) body.edition = edition;
  if (Buffer.byteLength(JSON.stringify(body)) > 16384) throw new Error("Record exceeds 16 KiB.");
  return body;
}

async function readBoundedFile(path, limit, error) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error(error);
    const data = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== stat.size) throw new Error("File changed or incomplete. Read it again.");
    return data.subarray(0, bytesRead);
  } finally { await file.close(); }
}

async function readQaFile(path, batch) {
  const bytes = await readBoundedFile(path, batch ? 4 * 1024 * 1024 : 16384,
    batch ? "Expected a directory file up to 4 MiB." : "Expected a JSON record file up to 16 KiB.");
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("Invalid UTF-8 data-qa file."); }
}

function qaRows(text) {
  let doc;
  try { doc = JSON.parse(text); }
  catch {
    const lines = text.trim().split(/\r?\n/);
    if (lines.length > 5000) throw new Error("At most 5000 directory rows.");
    try { doc = lines.map(line => JSON.parse(line)); }
    catch { throw new Error("Invalid data-qa JSON or JSONL directory."); }
  }
  const rows = Array.isArray(doc) ? doc :
    Array.isArray(doc?.agents) && !doc.results ? doc.agents :
    Array.isArray(doc?.results) && !doc.agents ? doc.results :
    doc?.protocols && !doc.agents && !doc.results ? [doc] : null;
  if (!rows || rows.length > 5000) throw new Error("Expected up to 5000 records as JSON, agents, results or JSONL.");
  return rows;
}

// Keep directory metadata local. Selection uses the same projected record
// digest that the free preview and the paid report independently recompute.
function qaCandidates(rows) {
  const unique = new Map(), skipped = { notT1: 0, invalid: 0, duplicate: 0 };
  for (const [i, source] of rows.entries()) {
    if (source?.depth !== 1) { skipped.notT1++; continue; }
    let record;
    try { ({ record } = qaRequest({ record: source })); }
    catch { skipped.invalid++; continue; }
    const recordSha256 = sha256(JSON.stringify(record));
    if (unique.has(recordSha256)) { skipped.duplicate++; continue; }
    unique.set(recordSha256, { row: i + 1, recordSha256, record });
  }
  return { unique, skipped };
}

export async function shortlistQa(args, date = new Date()) {
  if (args[0] !== "--records" || !args[1] || !(args.length === 2 ||
      (args.length === 4 && args[2] === "--limit" && /^(?:[1-9]|10)$/.test(args[3])))) {
    throw new Error("Use shortlist data-qa --records <file> [--limit 1..10].");
  }
  const limit = Number(args[3] ?? 3);
  const rows = qaRows(await readQaFile(args[1], true));
  const { unique, skipped } = qaCandidates(rows);
  const day = date.toISOString().slice(0, 10);
  const ranked = Array.from(unique.values(), ({ row, recordSha256, record }) => ({
    row, recordSha256, protocols: Object.keys(record.protocols), skills: record.skills.length,
    rank: sha256(day + ":" + recordSha256),
  }));
  ranked.sort((a, b) => a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0);
  const selected = ranked.slice(0, limit).map(({ rank, ...item }) => item);
  const unitUsdc = prices["data-qa"];
  return { day, rows: rows.length, eligible: unique.size, skipped, selected, unitUsdc,
    ifAllPurchasedUsdc: (Number(unitUsdc) * selected.length).toFixed(2), offline: true };
}

export async function readQaRecord(args) {
  const batch = args[0] === "--records";
  const n = batch ? 4 : 2;
  if (!args[1] || (batch ? args[2] !== "--pick" || !isHash(args[3]) : args[0] !== "--record") ||
      !(args.length === n || (args.length === n + 2 && args[n] === "--edition" && isHash(args[n + 1])))) {
    throw new Error("Use data-qa --record <file> or --records <file> --pick <recordSha256> [--edition <hash>].");
  }
  const text = await readQaFile(args[1], batch);
  let record;
  if (batch) {
    record = qaCandidates(qaRows(text)).unique.get(args[3])?.record;
    if (!record) throw new Error("T1 record missing or changed. Run shortlist again. No payment attempted.");
  } else {
    try { record = JSON.parse(text); }
    catch { throw new Error("Invalid data-qa JSON record file."); }
  }
  return qaRequest({ record, edition: args[n + 1] });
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

const qaLegacyPath = "/.well-known/mcp.json";

function qaSourcePaths(kind, endpoint) {
  const { pathname, origin } = new URL(endpoint);
  if (kind === "a2a") return [origin + "/.well-known/agent-card.json", origin + "/.well-known/agent.json"];
  if (!/^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*$/.test(pathname)) return [];
  const prefix = pathname.replace(/\/$/, "");
  const paths = [origin + prefix + "/server-card"];
  if (prefix === "/mcp") paths.push(origin + "/.well-known/mcp/server-card.json");
  return [...paths, origin + qaLegacyPath];
}

function validQaSources({ protocols }, sources) {
  const kinds = Object.keys(protocols);
  if (!Array.isArray(sources) || !sources.some(s => isHash(s?.sha256))) return false;
  // An MCP-only row can acquire one linked A2A card on the same origin
  // after scoped lookup failed. The saved card must also name that transport.
  const linked = !protocols.a2a && protocols.mcp && sources.length === 2;
  if (linked) {
    if (sources[0]?.sha256 && sources[0].url !== new URL(qaLegacyPath, protocols.mcp).href) return false;
    if (!isHash(sources[1]?.sha256)) return false;
    kinds.push("a2a");
  }
  return sources.length === kinds.length && kinds.every((kind, i) => {
    const source = sources[i];
    if (source?.kind !== kind || source.relatedTo !== (linked && i === 1 ? "mcp" : undefined)) return false;
    const paths = qaSourcePaths(kind, protocols[kind] ?? protocols.mcp);
    if (isHash(source.sha256)) return paths.includes(source.url) && !("attempts" in source) &&
      !("reason" in source) && Number.isInteger(source.bytes) && source.bytes > 0 && source.bytes <= 262144;
    const attempts = source.attempts;
    if ("sha256" in source || "url" in source || "bytes" in source || !Array.isArray(attempts)) return false;
    if (!paths.length) return !linked && !attempts.length && source.reason === "unsupported-path";
    if (!attempts.length || attempts.length > paths.length || attempts[0]?.url !== paths[0]) return false;
    return attempts.every((attempt, j) => {
      const legacy = kind === "mcp" && attempt?.url === paths.at(-1);
      if (legacy) return j === attempts.length - 1 &&
        attempts.slice(0, j).every(a => [404, 405, 406, 410].includes(a.status));
      return attempt?.url === paths[j] && (!j || [404, 410].includes(attempts[j - 1].status)) &&
        (!linked || [404, 405, 406, 410].includes(attempt.status));
    });
  });
}

export function pinQa(body, preview) {
  const recordSha256 = sha256(JSON.stringify(body.record));
  const kinds = Object.keys(body.record.protocols);
  const fields = ["name", ...kinds.map(k => "protocols." + k),
    ...Object.keys(body.record.profile || {}).map(k => "profile." + k)];
  const skillCount = body.record.skills?.length || 0;
  if (!isHash(preview?.edition) || preview.recordSha256 !== recordSha256 ||
      !Number.isSafeInteger(preview.comparable) || preview.comparable < 1 ||
      preview.fields !== fields.length + skillCount || preview.fields < preview.comparable ||
      !Array.isArray(preview.comparableFields) || preview.comparableFields.length > fields.length ||
      !preview.comparableFields.every((name, i, list) => fields.includes(name) && list.indexOf(name) === i) ||
      !Number.isInteger(preview.comparableSkills) || preview.comparableSkills < 0 || preview.comparableSkills > skillCount ||
      preview.comparableFields.length + preview.comparableSkills !== preview.comparable ||
      (body.edition && preview.edition !== body.edition) || !Number.isInteger(preview.remainingToday) ||
      preview.remainingToday < 1 || !validQaSources(body.record, preview.sources)) {
    throw new Error("Record, availability or card edition does not match preview. No payment attempted.");
  }
  if (!body.edition && !preview.sources.every(s => isHash(s.sha256))) {
    throw new Error("Partial card coverage. Review the sources, then explicitly supply the edition to accept.");
  }
  body.edition = preview.edition;
  return { recordSha256, edition: preview.edition, fields: preview.fields,
    comparableFields: [...preview.comparableFields], comparableSkills: preview.comparableSkills };
}

// Rebuild the public projection from ordered findings, never treating a
// field supplied in a report as an object key or a path to follow.
function qaReportRecord({ findings, recordSha256 }) {
  if (!Array.isArray(findings) || findings.length < 2 || findings.length > 37) return null;
  let i = 0;
  const take = field => findings[i]?.field === field ? findings[i++].expected : undefined;
  const name = take("name");
  const protocols = { a2a: take("protocols.a2a"), mcp: take("protocols.mcp") };
  const profile = { mcp_server: take("profile.mcp_server"), mcp_version: take("profile.mcp_version") };
  const skills = [];
  for (let j = 0, n = findings.length - i; j < n; j++) skills.push(take("skills[" + j + "]"));
  try {
    const { record } = qaRequest({ record: { name, protocols, profile, skills } });
    if (findings.length !== 1 + Object.keys(record.protocols).length + Object.keys(record.profile).length + record.skills.length ||
        Object.keys(record.protocols).some(k => record.protocols[k] !== protocols[k]) ||
        sha256(JSON.stringify(record)) !== recordSha256) return null;
    return record;
  } catch { return null; }
}

function verifiedQaRecord(body, pin) {
  if (body?.product !== "data-qa" || !isHash(pin?.edition) || !isHash(pin.recordSha256) ||
      body.edition !== pin.edition || body.recordSha256 !== pin.recordSha256 ||
      !Array.isArray(body.sources) || body.sources.length > 2 ||
      !Array.isArray(body.findings) || !body.findings.length || body.findings.length !== pin.fields ||
      sha256(JSON.stringify([body.recordSha256, body.sources, body.findings])) !== pin.edition) return null;
  const record = qaReportRecord(body);
  if (!record || !validQaSources(record, body.sources)) return null;
  const counts = { match: 0, different: 0, unknown: 0, not_observed: 0 };
  const fields = [];
  let skills = 0;
  for (const row of body.findings) {
    if (typeof row?.field !== "string" || typeof row.state !== "string" ||
        !Object.hasOwn(counts, row.state) || !Array.isArray(row.evidence)) return null;
    counts[row.state]++;
    if (row.state === "match" || row.state === "different") {
      if (row.field.startsWith("skills[")) skills++;
      else fields.push(row.field);
    }
  }
  // Older receipts only pinned the complete report hash, not the coverage summary.
  if ((pin.comparableFields !== undefined || pin.comparableSkills !== undefined) &&
      (pin.comparableSkills !== skills || JSON.stringify(pin.comparableFields) !== JSON.stringify(fields))) return null;
  return Object.keys(counts).every(state => body.totals?.[state] === counts[state]) ? record : null;
}

export function verifyQaReport(body, pin) {
  return !!verifiedQaRecord(body, pin);
}

// Replay the comparison independently from bounded local files. Generate the
// evidence paths from the card structure; never follow URLs or receipt paths.
const qaName = value => value.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ");
const qaSkill = value => qaName(value).replace(/[\s_-]+/gu, "-");

function qaCardEvidence(source, doc, endpoint) {
  const { kind: card } = source;
  const legacy = card === "mcp" && source.url !== qaSourcePaths(card, endpoint)[0];
  const nested = legacy && doc && !Object.hasOwn(doc, "remotes");
  const info = nested ? doc.serverInfo : doc;
  const prefix = nested ? "/serverInfo" : "";
  const invalid = () => { throw new Error("Unsupported or unrelated " + card + " evidence. Do not repurchase."); };
  if (!qaText(info?.name)) invalid();
  const ref = (pointer, value) => ({ card, pointer, value });
  const names = [ref(prefix + "/name", info.name)], versions = [], urls = [], skills = new Map();
  let completeUrls = true, completeSkills = true;
  const addUrl = (pointer, value, relative = false) => {
    const href = relative && qaText(value, 512) && /^\/(?!\/)[A-Za-z0-9._~/-]*$/.test(value)
      ? new URL(endpoint).origin + value : qaEndpoint(value);
    if (href) urls.push({ ...ref(pointer, value), href });
    else completeUrls = false;
  };
  if (card === "a2a") {
    if (!Array.isArray(doc.skills) || doc.skills.length > 512) invalid();
    if (doc.url != null) addUrl("/url", doc.url);
    for (const key of ["supportedInterfaces", "additionalInterfaces"]) {
      const entries = doc[key] ?? [];
      if (!Array.isArray(entries) || entries.length > 32) invalid();
      entries.forEach((v, i) => addUrl("/" + key + "/" + i + "/url", v?.url));
    }
    doc.skills.forEach((skill, i) => {
      if (!qaText(skill?.id)) { completeSkills = false; return; }
      const add = (path, value) => {
        if (qaText(value) && !skills.has(qaSkill(value))) skills.set(qaSkill(value), ref("/skills/" + i + "/" + path, value));
      };
      add("id", skill.id);
      add("name", skill.name);
      if (Array.isArray(skill.tags)) {
        if (skill.tags.length > 32) completeSkills = false;
        skill.tags.slice(0, 32).forEach((tag, j) => add("tags/" + j, tag));
      }
    });
  } else {
    if (qaText(info.title)) names.push(ref(prefix + "/title", info.title));
    if (qaText(info.version)) versions.push(ref(prefix + "/version", info.version));
    const transports = nested ? [doc.transport] : doc.remotes;
    if (!Array.isArray(transports) || transports.length > 32) invalid();
    transports.forEach((remote, i) => {
      if (!["streamable-http", "sse"].includes(remote?.type)) completeUrls = false;
      else if (nested) addUrl("/transport/endpoint", remote.endpoint, true);
      else addUrl("/remotes/" + i + "/url", remote.url);
    });
  }
  if (!urls.length || ((legacy || source.relatedTo) && !urls.some(row => row.href === endpoint)) ||
      (legacy && new URL(source.url).pathname === qaLegacyPath && doc.mcp != null && qaEndpoint(doc.mcp) !== endpoint)) invalid();
  return { names, versions, urls, skills, completeUrls, completeSkills };
}

function checkQaFindings(findings, docs, allCards) {
  const a2a = docs.get("a2a"), mcp = docs.get("mcp");
  let matchedPointers = 0;
  for (const { field, expected, state, evidence, more } of findings) {
    let entries, hit, fallback;
    if (field.startsWith("skills[")) {
      hit = a2a?.skills.get(qaSkill(expected));
      entries = [];
      fallback = a2a?.completeSkills ? "not_observed" : "unknown";
    } else {
      let complete = true;
      if (field.startsWith("protocols.")) {
        const card = docs.get(field.slice("protocols.".length));
        entries = card?.urls ?? [];
        hit = entries.find(row => row.href === expected);
        complete = card?.completeUrls;
      } else if (field === "profile.mcp_version") {
        entries = mcp?.versions ?? [];
        hit = entries.find(row => row.value === expected);
      } else {
        const name = field === "name";
        entries = name ? [...(a2a?.names ?? []), ...(mcp?.names ?? [])] : (mcp?.names.slice(0, 1) ?? []);
        hit = entries.find(row => qaName(row.value) === qaName(expected));
        complete = !name || allCards;
      }
      fallback = complete && entries.length ? "different" : "unknown";
    }
    const refs = hit ? [hit] : entries.slice(0, 4);
    if (state !== (hit ? "match" : fallback) || more !== (!hit && entries.length > 4 ? entries.length - 4 : undefined) ||
        evidence.length !== refs.length || refs.some(({ card, pointer, value }, i) =>
          evidence[i]?.card !== card || evidence[i].pointer !== pointer || evidence[i].value !== value)) {
      throw new Error("Verdict or evidence differs from the saved cards. Do not repurchase.");
    }
    matchedPointers += refs.length;
  }
  return matchedPointers;
}

export function auditQaEvidence(body, pin, cards) {
  const record = verifiedQaRecord(body, pin);
  if (!record) throw new Error("Invalid card comparison. Do not repurchase.");
  const docs = new Map();
  for (const source of body.sources) {
    if (!source.sha256) continue;
    const kind = source.kind;
    const bytes = cards?.[kind];
    if (!(bytes instanceof Uint8Array) || bytes.length !== source.bytes ||
        sha256(bytes) !== source.sha256) throw new Error("Missing or different " + kind + " card bytes. Do not repurchase.");
    let doc;
    try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new Error("Invalid card JSON."); }
    docs.set(kind, qaCardEvidence(source, doc, record.protocols[kind] ?? record.protocols.mcp));
  }
  if (Object.keys(cards).some(key => !docs.has(key))) throw new Error("Unexpected card file.");
  const matchedPointers = checkQaFindings(body.findings, docs, docs.size === body.sources.length);
  return { matchedCards: [...docs.keys()], matchedPointers };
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

function leiUrl(lei) {
  // ISO 17442: the last two digits are check digits, not proof of issuance.
  if (typeof lei === "string" && /^[A-Z0-9]{18}[0-9]{2}$/.test(lei)) {
    const digits = lei.slice(0, 18).replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
    if (Number(lei.slice(-2)) === 98 - Number(BigInt(digits + "00") % 97n)) {
      return "https://api.gleif.org/api/v1/lei-records/" + lei;
    }
  }
  throw Error("Expected one uppercase 20-character LEI with valid check digits.");
}

function recordText(v) {
  return typeof v === "string" && v.trim() && v.length <= 1024 &&
    !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(v);
}

function leiRecord(lei, doc, invalid) {
  const data = doc?.data, attr = data?.attributes;
  const record = {
    lei, legalName: attr?.entity?.legalName?.name, jurisdiction: attr?.entity?.jurisdiction,
    entityStatus: attr?.entity?.status, registrationStatus: attr?.registration?.status,
    publishedAt: doc?.meta?.goldenCopy?.publishDate, lastUpdatedAt: attr?.registration?.lastUpdateDate,
  };
  if (doc?.errors || data?.type !== "lei-records" || data.id !== lei || attr?.lei !== lei ||
      !Object.values(record).every(recordText) ||
      ![record.publishedAt, record.lastUpdatedAt].every(t => Number.isFinite(Date.parse(t)))) invalid();
  return record;
}

const asicResource = "5c3914e6-413e-4a2c-b890-bf8efe3eabf2";
const asicCredit = Object.freeze({
  publisher: "Australian Securities and Investments Commission",
  title: "ASIC - Company Dataset", url: "https://data.gov.au/data/dataset/asic-companies",
  license: "https://creativecommons.org/licenses/by/3.0/au/",
  changes: "Selected and renamed fields; unavailable ABN shown as null.",
  scope: "Weekly company snapshot. Not live status, ABN validity, GST registration or identity verification.",
});

function validAustralianId(kind, id) {
  if (typeof id !== "string" || /^0+$/.test(id)) return false;
  const acn = kind === "acn";
  if (!(acn ? /^[0-9]{9}$/ : /^[0-9]{11}$/).test(id)) return false;
  // ASIC check digits: ACN includes the final digit; ABN subtracts one from the first digit.
  const weights = acn ? [8, 7, 6, 5, 4, 3, 2, 1, 1] : [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19];
  return weights.reduce((sum, w, i) => sum + w * Number(id[i]), acn ? 0 : -10) % (acn ? 10 : 89) === 0;
}

function companyUrl(kind, id) {
  if (kind === "lei") return leiUrl(id);
  if (kind !== "acn" && kind !== "abn") throw Error("Use lei, acn or abn.");
  if (!validAustralianId(kind, id)) {
    throw Error("Expected one " + (kind === "acn" ? "9-digit ACN" : "11-digit ABN") + " with valid check digits.");
  }
  const filters = { [kind.toUpperCase()]: id, "Current Name Indicator": "Y" };
  return "https://data.gov.au/data/api/3/action/datastore_search?resource_id=" + asicResource +
    "&filters=" + encodeURIComponent(JSON.stringify(filters)) + "&limit=2";
}

function companyRecord(kind, id, bytes) {
  const invalid = () => { throw Error("Missing or unexpected public " + kind.toUpperCase() + " record."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (kind === "lei") return leiRecord(id, doc, invalid);
  const field = kind.toUpperCase(), result = doc?.result;
  if (doc?.success !== true || doc.error || result?.resource_id !== asicResource ||
      result.filters?.[field] !== id || result.filters["Current Name Indicator"] !== "Y" ||
      result.total_was_estimated !== false || result.total !== 1 ||
      !Array.isArray(result.records) || result.records.length !== 1) invalid();
  const row = result.records[0];
  if (row?.[field] !== id || row["Current Name Indicator"] !== "Y" ||
      !validAustralianId("acn", row.ACN) || !recordText(row["Company Name"]) || !recordText(row.Status)) invalid();
  const abn = [null, 0, "0"].includes(row.ABN) ? null : row.ABN;
  if (abn !== null && !validAustralianId("abn", abn)) invalid();
  return { acn: row.ACN, abn, companyName: row["Company Name"], companyStatus: row.Status, source: asicCredit };
}

function recordArgs(url, digest) {
  return [url, "--include-source", "--source-sha256", digest];
}

function checkRecordOrigin(baseUrl, network, name) {
  if (validateBaseUrl(baseUrl).origin !== "https://fetchdelta.com" || (network && network !== "eip155:8453")) {
    throw Error("The " + name + " receipt verifier requires the FetchDelta Base mainnet offer.");
  }
}

async function publicRecord(sourceUrl, name, fetchImpl) {
  const response = await fetchImpl(sourceUrl, {
    headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 200 || !response.body || response.redirected || response.headers.has("content-range") ||
      !/^application\/(?:vnd\.api\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type"))) {
    await response.body?.cancel();
    throw Error("Public " + name + " record unavailable: HTTP " + response.status);
  }
  return boundedSource(response, sourceLimit, name + " record exceeds 256 KiB.");
}

// The record itself is free. Only quote a signed copy of the exact bytes
// read directly here. No server-supplied link, credentials or signing code.
export async function checkCompany(kind, id, { baseUrl = "https://fetchdelta.com", fetchImpl = fetch, maxUsdc, network } = {}) {
  const sourceUrl = companyUrl(kind, id), name = kind.toUpperCase();
  checkRecordOrigin(baseUrl, network, name);
  const bytes = await publicRecord(sourceUrl, name, fetchImpl);
  const record = companyRecord(kind, id, bytes);
  const sourceSha256 = sha256(bytes);
  const resolveArgs = recordArgs(sourceUrl, sourceSha256);
  const quote = await preparePurchase(baseUrl, "resolve", resolveArgs, { fetchImpl, maxUsdc, network });
  return { paid: false, record, sourceUrl, sourceSha256, sourceBytes: bytes.length, previewMatched: true,
    resolveArgs, quote, scope: "Free public data. Optional FetchDelta signed copy, not registry endorsement or identity verification." };
}

function auditRecord(sourceUrl, name, receipt, expectedRequestSha256, { pagePublicKey, deliveryPublicKey } = {}) {
  const { body, previewSourceSha256: digest } = receipt || {};
  if (receipt?.includeSource !== true || !isHash(digest) || digest !== body?.sourceSha256 ||
      !isHash(expectedRequestSha256) || expectedRequestSha256 !== requestSha256(
        buildEndpoint("https://fetchdelta.com", "resolve", recordArgs(sourceUrl, digest)))) {
    throw Error(name + " receipt does not match the approved request. Do not repurchase.");
  }
  const proof = auditPageObservation(body, sourceUrl, { trustedKey: pagePublicKey });
  if (!proof.bundledSourceVerified || proof.status !== 200 || body.finalUrl !== sourceUrl) {
    throw Error("No verified " + name + " source attachment. Do not repurchase.");
  }
  const delivery = auditDelivery(receipt, { trustedKey: deliveryPublicKey, expectedRequestSha256 });
  if (delivery.path !== "/api/resolve" || delivery.status !== 200) throw Error("Unexpected " + name + " delivery. Do not repurchase.");
  return { sourceUrl, sourceSha256: digest,
    sourceBytes: proof.sourceBytes, fetchedAt: proof.fetchedAt, observationSha256: proof.observationSha256,
    requestSha256: delivery.requestSha256, observationVerified: true, deliveryVerified: true, finalityChecked: false,
    scope: "Signed FetchDelta statements about a saved record, not its current status or a registry signature." };
}

export function auditCompany(kind, id, receipt, expectedRequestSha256, keys) {
  const proof = auditRecord(companyUrl(kind, id), kind.toUpperCase(), receipt, expectedRequestSha256, keys);
  return { record: companyRecord(kind, id, Buffer.from(receipt.body.sourceBase64, "base64")), ...proof };
}

export const checkLei = (id, options) => checkCompany("lei", id, options);
export const auditLei = (id, receipt, digest, keys) => auditCompany("lei", id, receipt, digest, keys);

const jurisdictionCode = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;
const leiSearchLimit = 64;

function leiSearchUrl(name, jurisdiction) {
  if (!recordText(name) || name.length > 180 || !name.isWellFormed() || name.trim() !== name ||
      name.startsWith("--") || !/[\p{L}\p{N}]/u.test(name) || /[:/@?#\\\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) {
    throw Error("Use one public company name (up to 180 characters), not a URL or private data.");
  }
  if (jurisdiction !== undefined && (typeof jurisdiction !== "string" || !jurisdictionCode.test(jurisdiction))) {
    throw Error("Use the exact uppercase jurisdiction code, e.g. GB or US-DE.");
  }
  // A comma separates filter values unless escaped. Keep jurisdiction local
  // so that conflicting hits remain visible, and do not request page two.
  return "https://api.gleif.org/api/v1/lei-records?" +
    new URLSearchParams({ "filter[fulltext]": name.replaceAll(",", "\\,"), "page[size]": String(leiSearchLimit) });
}

function leiNameResults(name, jurisdiction, bytes) {
  const invalid = () => { throw Error("Missing or unexpected public LEI search response."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  const { meta, data } = doc ?? {};
  const page = meta?.pagination, total = page?.total, publishedAt = meta?.goldenCopy?.publishDate;
  if (doc?.errors || !Array.isArray(data) || !recordText(publishedAt) || !Number.isFinite(Date.parse(publishedAt)) ||
      !Number.isSafeInteger(total) || total < 0 || data.length !== Math.min(total, leiSearchLimit) ||
      page.currentPage !== 1 || page.perPage !== leiSearchLimit || page.from !== (total ? 1 : null) ||
      page.to !== (data.length || null) || page.lastPage !== Math.max(1, Math.ceil(total / leiSearchLimit))) invalid();
  const seen = new Set();
  // Never drop punctuation, suffixes, accents or words to promote a full-text hit.
  const key = value => value.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  const wanted = key(name);
  const records = data.map(row => {
    const record = leiRecord(row?.id, { meta, data: row }, invalid);
    const recordUrl = leiUrl(record.lei);
    const { registeredAt, registeredAs, otherNames } = row.attributes.entity;
    if (seen.has(record.lei) || !jurisdictionCode.test(record.jurisdiction) || !Array.isArray(otherNames) ||
        !otherNames.every(n => recordText(n?.name) && recordText(n.type)) ||
        (registeredAt?.id != null && !recordText(registeredAt.id)) ||
        (registeredAs != null && !recordText(registeredAs))) invalid();
    seen.add(record.lei);
    const former = otherNames.find(n => n.type === "PREVIOUS_LEGAL_NAME" && key(n.name) === wanted);
    const current = key(record.legalName) === wanted;
    return { ...record, recordUrl, registeredAt: registeredAt?.id ?? null, registeredAs: registeredAs ?? null,
      nameMatch: current ? "current" : former ? "previous" : "other-hit",
      matchedName: current ? record.legalName : former?.name ?? null,
      jurisdictionMatch: jurisdiction === undefined ? null : jurisdiction === record.jurisdiction };
  });
  const sameName = records.filter(r => r.nameMatch !== "other-hit");
  const matches = sameName.filter(r => r.jurisdictionMatch !== false);
  const truncated = total > records.length;
  const outcome = truncated ? "truncated" : matches.length > 1 ? "ambiguous" :
    matches.length === 1 ? "one-candidate" : "no-candidate";
  const visible = records.length > 10 ? sameName : records;
  return { publishedAt, total, truncated, jurisdiction: jurisdiction ?? null, records: visible, outcome,
    checked: records.length, otherHitsOmitted: records.length - visible.length,
    scope: "First page of a free public full-text search. Names and jurisdiction are local comparisons, not identity verification. No match does not establish absence of an LEI." };
}

export async function checkLeiName(name, { jurisdiction, quote = false, baseUrl = "https://fetchdelta.com",
  fetchImpl = fetch, maxUsdc, network } = {}) {
  const sourceUrl = leiSearchUrl(name, jurisdiction);
  if (typeof quote !== "boolean") throw Error("Quote must be a boolean.");
  if (quote) checkRecordOrigin(baseUrl, network, "LEI");
  const bytes = await publicRecord(sourceUrl, "LEI search", fetchImpl);
  const result = { ...leiNameResults(name, jurisdiction, bytes), sourceUrl, sourceBytes: bytes.length,
    sourceSha256: sha256(bytes), paid: false, quote: null };
  if (!quote || result.outcome !== "one-candidate") return result;
  return optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network });
}

export function auditLeiName(name, receipt, expectedRequestSha256, { jurisdiction, ...keys } = {}) {
  const proof = auditRecord(leiSearchUrl(name, jurisdiction), "LEI search", receipt, expectedRequestSha256, keys);
  const result = leiNameResults(name, jurisdiction, Buffer.from(receipt.body.sourceBase64, "base64"));
  return { ...proof, ...result, scope: result.scope + " Only the saved response is signed, not the jurisdiction or comparisons." };
}

function githubContents(repo, revision, path) {
  const invalid = () => { throw Error("Use a public GitHub owner/repo, full lowercase commit ID and one simple path (. for root)."); };
  if (typeof repo !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(repo) ||
      /\/\.{1,2}$/.test(repo) || typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision) ||
      /^0+$/.test(revision) || typeof path !== "string" || path.length > 512) invalid();
  const parts = path === "." ? [] : path.split("/");
  if (parts.some(s => s === "." || s === ".." || !/^[a-zA-Z0-9._ -]{1,255}$/.test(s) || s.trim() !== s)) invalid();
  const suffix = parts.map(s => "/" + encodeURIComponent(s)).join("");
  const url = "https://api.github.com/repos/" + repo + "/contents" + suffix + "?ref=" + revision;
  const rawUrl = "https://raw.githubusercontent.com/" + repo + "/" + revision + suffix;
  return { repo, revision, path, url, rawUrl };
}

function githubFile({ repo, revision, path }, data) {
  if (path === "." || data.length > 128 * 1024) throw Error("Expected one GitHub file up to 128 KiB.");
  const gitId = createHash("sha1").update("blob " + data.length + "\0").update(data).digest("hex");
  return { repo, revision, type: "file", path, size: data.length, gitId,
    sha256: sha256(data), contentBase64: data.toString("base64") };
}

function githubRecord(target, bytes) {
  const { repo, revision, path } = target;
  const invalid = () => { throw Error("Invalid or unsupported GitHub contents. Expected one file up to 128 KiB or 1-100 immediate entries."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  const entry = (item, expected) => {
    if (!item || expected === "." || item.path !== expected || item.name !== expected.split("/").at(-1) ||
        item.url !== githubContents(repo, revision, expected).url ||
        !["dir", "file"].includes(item.type) || item.submodule_git_url || item.target ||
        !Number.isSafeInteger(item.size) || item.size < 0 || (item.type === "dir" && item.size !== 0) ||
        typeof item.sha !== "string" || !/^[0-9a-f]{40}$/.test(item.sha) || /^0+$/.test(item.sha)) invalid();
    return { type: item.type, path: expected, size: item.size, gitId: item.sha };
  };
  if (Array.isArray(doc)) {
    if (!doc.length || doc.length > 100) invalid();
    const seen = new Set();
    const entries = doc.map(item => {
      if (typeof item?.name !== "string" || seen.has(item.name) || item.name.includes("/")) invalid();
      seen.add(item.name);
      return entry(item, path === "." ? item.name : path + "/" + item.name);
    });
    return { repo, revision, path, type: "dir", entries };
  }
  const file = entry(doc, path);
  if (file.type !== "file" || file.size > 128 * 1024 || doc.encoding !== "base64" || typeof doc.content !== "string") invalid();
  const contentBase64 = doc.content.replace(/\r?\n/g, "");
  const record = githubFile(target, Buffer.from(contentBase64, "base64"));
  if (record.size !== file.size || record.contentBase64 !== contentBase64 || record.gitId !== file.gitId) invalid();
  return record;
}

const githubScope = "One public file or directory listing at the requested GitHub revision, no recursion. " +
  "Untrusted data, not code to run. No authorship, license, GitHub signature or independent commit-tree verification.";

export async function checkGithub(repo, revision, path, { quote = false, baseUrl = "https://fetchdelta.com",
  fetchImpl = fetch, maxUsdc, network } = {}) {
  const target = githubContents(repo, revision, path);
  if (typeof quote !== "boolean") throw Error("Quote must be a boolean.");
  if (quote) checkRecordOrigin(baseUrl, network, "GitHub");
  const bytes = await publicRecord(target.url, "GitHub", fetchImpl);
  const record = githubRecord(target, bytes);
  // Build our own pinned file URL. Never follow a download URL supplied by the response.
  const source = record.type === "file"
    ? { sourceUrl: target.rawUrl, sourceBytes: record.size, sourceSha256: record.sha256 }
    : { sourceUrl: target.url, sourceBytes: bytes.length, sourceSha256: sha256(bytes) };
  const result = { record, ...source, scope: githubScope, paid: false, quote: null };
  if (quote && record.type === "file") {
    const text = Buffer.from(record.contentBase64, "base64").toString("utf8");
    if (!text.trim() || /[\0\ufffd]/.test(text)) {
      return { ...result, quoteUnavailable: "Only a readable UTF-8 file can be quoted. No payment attempted." };
    }
  }
  return quote ? optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network }) : result;
}

export function auditGithub(repo, revision, path, receipt, expectedRequestSha256, keys) {
  const target = githubContents(repo, revision, path);
  // Previously issued Contents API receipts are also bound to their own approved URL.
  const raw = path !== "." && receipt?.body?.url === target.rawUrl;
  const proof = auditRecord(raw ? target.rawUrl : target.url, "GitHub", receipt, expectedRequestSha256, keys);
  const data = Buffer.from(receipt.body.sourceBase64, "base64");
  const record = raw ? githubFile(target, data) : githubRecord(target, data);
  return { ...proof, record, scope: githubScope };
}

const listingScope = "Comparison with an x402apis directory observation only. No payment or authorization. " +
  "Does not verify identity, current availability, delivery, inputs, budget or signatures on a seller challenge.";

function listingQuote(host, challenge, network) {
  const parsed = sellerQuote(host, challenge, { network });
  const { extra, maxTimeoutSeconds } = parsed.offer;
  if (maxTimeoutSeconds > 300 || extra?.name !== "USD Coin" || extra.version !== "2" ||
      (extra.assetTransferMethod !== undefined && extra.assetTransferMethod !== "eip3009") ||
      (extra.paymentFlow !== undefined && extra.paymentFlow !== "authorization") ||
      Object.keys(extra).some(k => !["name", "version", "assetTransferMethod", "paymentFlow"].includes(k))) {
    throw Error("Unsupported x402apis payment terms. Stop before payment.");
  }
  return parsed;
}

function listingTarget(id, method, url, challenge, network) {
  const invalid = () => { throw Error("Use an x402apis endpoint ID, GET or POST and an independent public HTTPS endpoint without parameters."); };
  if (typeof id !== "string" || !/^[1-9]\d{0,14}$/.test(id) || !["GET", "POST"].includes(method) ||
      typeof url !== "string" || url.length > 1024 || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9_./~-]*$/.test(url) ||
      !URL.canParse(url)) invalid();
  const u = new URL(url);
  if (!isHost(u.host) || u.href !== url || u.pathname.includes("//")) invalid();
  const live = listingQuote(u.host, challenge, network);
  if (live.resource !== url || live.input?.type !== "http" || live.input.method !== method) {
    throw Error("Expected an unpaid HTTP challenge declaring this exact method and resource. Stop before payment.");
  }
  return { id, method, url, host: u.host, live, network, sourceUrl: "https://x402apis.com/api/v1/endpoints/" + id };
}

function listingComparison(target, bytes, asOf) {
  const { id, method, url, host, live } = target;
  const invalid = () => { throw Error("Unsupported, stale or inconsistent x402apis listing. Stop before payment."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  const row = doc?.endpoint, last = row?.recent_checks?.[0], checkedAt = row?.verified_402_at;
  const time = Date.parse(checkedAt);
  if (doc?.license !== "CC BY 4.0, credit x402apis.com with a link" ||
      row?.id !== Number(id) || row.method !== method || row.url !== url || row.provider?.host !== host ||
      row.resold_from !== null || row.price_unit !== null || row.scheme !== "exact" ||
      row.health !== "ok" || row.down_since !== null || !Array.isArray(row.issues) || row.issues.length ||
      !Array.isArray(row.recent_checks) || last?.status !== "ok" || last.status_code !== 402 ||
      last.at !== checkedAt || row.last_checked_at !== checkedAt || !Number.isFinite(time) ||
      new Date(time).toISOString() !== checkedAt || !Number.isFinite(asOf) || time > asOf || asOf - time >= 86400000) invalid();
  const listed = listingQuote(host, { resource: { url }, x402Version: row.x402_version, accepts: row.accepts }, target.network);
  const networks = new Set(row.accepts.map(a => a.network));
  if (typeof row.pay_to !== "string" || row.pay_to.toLowerCase() !== listed.payTo.toLowerCase() ||
      typeof row.asset !== "string" || row.asset.toLowerCase() !== USDC[listed.summary.network] ||
      !Array.isArray(row.networks) || row.networks.length !== networks.size || [...networks].some(n => !row.networks.includes(n)) ||
      !Number.isFinite(row.price_usd) || !catalogPrice.test(String(row.price_usd)) ||
      paymentUnits(String(row.price_usd)) !== BigInt(listed.summary.quotedMicrousdc)) invalid();
  const matchesListedPrice = live.summary.quotedMicrousdc === listed.summary.quotedMicrousdc;
  const matchesListedPayout = live.payTo.toLowerCase() === listed.payTo.toLowerCase();
  const matchesTimeout = live.offer.maxTimeoutSeconds === listed.offer.maxTimeoutSeconds;
  const { network, scheme, quotedMicrousdc, offersSha256, offerCount } = live.summary;
  // With alternatives, bind both sides to the same full set of payment tuples, regardless of order.
  const sameOfferTuples = offersSha256 === listed.summary.offersSha256;
  const multiple = offerCount > 1 || listed.summary.offerCount > 1;
  return { method, endpointSha256: sha256(JSON.stringify([method, url])), checkedAt, priceOnlyNotice: live.priceOnly,
    offerCount, listedOfferCount: listed.summary.offerCount, sameOfferTuples,
    network, scheme, quotedMicrousdc, offersSha256, listedMicrousdc: listed.summary.quotedMicrousdc,
    listedOffersSha256: listed.summary.offersSha256, listedTimeoutSeconds: listed.offer.maxTimeoutSeconds,
    quotedTimeoutSeconds: live.offer.maxTimeoutSeconds,
    matchesListedPrice, matchesListedPayout, matchesTimeout,
    matches: matchesListedPrice && matchesListedPayout && matchesTimeout && (!multiple || sameOfferTuples),
    sourceUrl: target.sourceUrl, credit: "Adapted from x402apis.com (CC BY 4.0): https://x402apis.com/endpoints/" + id,
    scope: listingScope };
}

export async function checkListing(id, method, url, challenge, { quote = false, baseUrl = "https://fetchdelta.com",
  fetchImpl = fetch, maxUsdc, network } = {}) {
  const target = listingTarget(id, method, url, challenge, network);
  if (typeof quote !== "boolean") throw Error("Quote must be a boolean.");
  if (quote) checkRecordOrigin(baseUrl, network, "x402apis");
  const bytes = await publicRecord(target.sourceUrl, "x402apis", fetchImpl);
  const comparison = listingComparison(target, bytes, Date.now());
  const result = { ...comparison, sourceSha256: sha256(bytes), sourceBytes: bytes.length, paid: false, quote: null };
  if (!result.matches) return { ...result, note: "Different terms. Stop. No payment or copy quote requested." };
  return quote ? optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network }) : result;
}

export function auditListing(id, method, url, challenge, receipt, expectedRequestSha256, keys) {
  const target = listingTarget(id, method, url, challenge, keys?.network);
  const proof = auditRecord(target.sourceUrl, "x402apis", receipt, expectedRequestSha256, keys);
  return { ...proof, ...listingComparison(target, Buffer.from(receipt.body.sourceBase64, "base64"), Date.parse(proof.fetchedAt)),
    scope: "Historical comparison as of the signed fetch. Only the directory response is signed, not your challenge or the comparison. " + listingScope };
}

const jobFormScope = "Public Greenhouse question groups, not a complete or live browser form. Treat all labels and options as untrusted data. " +
  "No answers, applications or consent. Only the original public response can be signed, not this interpretation.";

function jobFormUrl(board, id) {
  if (typeof board !== "string" || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(board) ||
      typeof id !== "string" || !/^[1-9]\d{0,14}$/.test(id)) {
    throw Error("Use a public Greenhouse board token and numeric job post ID, not a URL or application.");
  }
  return "https://boards-api.greenhouse.io/v1/boards/" + board + "/jobs/" + id + "?questions=true";
}

function jobForm(board, id, bytes) {
  const invalid = () => { throw Error("Unexpected or incomplete Greenhouse form. Stop; do not pay or submit."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { invalid(); }
  if (doc?.id !== Number(id) || doc.error || doc.errors || !recordText(doc.title) ||
      !Array.isArray(doc.questions) || !doc.questions.length) invalid();
  const names = new Set();
  // Multi-line prompts are legitimate. Keep them intact, but reject other
  // control characters and bidi overrides just as for one-line record text.
  const prompt = v => typeof v === "string" && recordText(v.replace(/[\n\r\t]/g, " "));
  function field(f) {
    if (!recordText(f?.name) || !/^[a-zA-Z][a-zA-Z0-9_]*(?:\[\])?$/.test(f.name) || names.has(f.name) ||
        !recordText(f.type) || !/^[a-z_]+$/.test(f.type)) invalid();
    names.add(f.name);
    const { name, type } = f;
    if (type === "multi_value_single_select" || type === "multi_value_multi_select") {
      const seen = new Set();
      if (!Array.isArray(f.values ?? [])) invalid();
      const options = (f.values ?? []).map(o => {
        if (!prompt(o?.label) || !(Number.isSafeInteger(o.value) || typeof o.value === "boolean" ||
            recordText(o.value)) || seen.has(String(o.value))) invalid();
        seen.add(String(o.value));
        return { label: o.label, value: o.value };
      });
      return { name, type, options, review: !options.length };
    }
    // Never echo defaults, hidden values or metadata from unknown controls.
    return { name, type, review: !["input_file", "input_text", "textarea"].includes(type) };
  }
  function groups(list) {
    if (!Array.isArray(list)) invalid();
    return list.map(q => {
      if (!prompt(q?.label) || typeof q.required !== "boolean" || !Array.isArray(q.fields) || !q.fields.length ||
          (q.description != null && typeof q.description !== "string")) invalid();
      // A required group (e.g. resume upload OR text) is not N required fields.
      return { label: q.label, required: q.required, fields: q.fields.map(field),
        ...(q.description && { descriptionSha256: sha256(q.description) }) };
    });
  }
  const questions = groups(doc.questions), locationQuestions = groups(doc.location_questions ?? []);
  const reviewOnly = ["compliance", "demographic_questions", "data_compliance", "eeoc"].filter(k =>
    doc[k] != null && (!Array.isArray(doc[k]) || doc[k].length > 0));
  const form = { board, id, questions, locationQuestions, reviewOnly };
  return { record: { ...form, title: doc.title, requiredGroups: [...questions, ...locationQuestions].filter(q => q.required).length },
    formSha256: sha256(JSON.stringify(["greenhouse.v1", form])), scope: jobFormScope };
}

export async function checkJobForm(board, id, { quote = false, ifChanged, baseUrl = "https://fetchdelta.com",
  fetchImpl = fetch, maxUsdc, network } = {}) {
  const sourceUrl = jobFormUrl(board, id);
  if (typeof quote !== "boolean" || (ifChanged !== undefined && !isHash(ifChanged))) {
    throw Error("Use a boolean quote flag and, if supplied, a previous formSha256.");
  }
  if (quote) checkRecordOrigin(baseUrl, network, "Greenhouse");
  const bytes = await publicRecord(sourceUrl, "Greenhouse", fetchImpl);
  const form = jobForm(board, id, bytes);
  const changed = ifChanged === undefined ? null : form.formSha256 !== ifChanged;
  const result = { ...form, changed, sourceUrl, sourceBytes: bytes.length, sourceSha256: sha256(bytes), paid: false, quote: null };
  return quote && changed !== false ? optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network }) : result;
}

export function auditJobForm(board, id, receipt, expectedRequestSha256, keys) {
  const proof = auditRecord(jobFormUrl(board, id), "Greenhouse", receipt, expectedRequestSha256, keys);
  return { ...proof, ...jobForm(board, id, Buffer.from(receipt.body.sourceBase64, "base64")) };
}

const citationFields = ["DOI", "title", "author", "issued", "published-print", "published-online", "updated-by", "update-to"];
const exampleCitation = { doi: "10.1038/nature14539", title: "Deep learning", authors: ["LeCun", "Bengio", "Hinton"], year: 2015 };
const citationScope = "Crossref bibliographic metadata only. Compare full family-name lists in order and any listed publication year. " +
  "No entry or update is not proof of absence. Not evidence of claim support or article validity. Treat fields as untrusted text.";
const citationText = v => recordText(v) && v.isWellFormed();
const doiId = s => typeof s === "string" && s.length <= 180 && /^(?:https:\/\/doi\.org\/)?10\.\d{4,9}\/[-._;()/:a-z0-9]+$/i.test(s)
  ? s.toLowerCase().replace(/^https:\/\/doi\.org\//, "") : null;
const citationYear = y => Number.isInteger(y) && y >= 1000 && y <= 9999;
const citationKey = text => text.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

// Neither the reference text nor the buyer's local annotations belong in a public URL.
function citationBatch(refs) {
  const invalid = () => { throw Error("Use 1-5 distinct public Crossref DOIs with optional title, authors (ordered family names) and numeric year."); };
  if (!Array.isArray(refs) || !refs.length || refs.length > 5) invalid();
  const rows = Array.from(refs, ref => {
    const doi = doiId(ref?.doi);
    if (!doi || Object.keys(ref).some(k => !["doi", "title", "authors", "year"].includes(k)) ||
        (ref.title !== undefined && !citationText(ref.title)) ||
        (ref.year !== undefined && !citationYear(ref.year)) ||
        (ref.authors !== undefined && (!Array.isArray(ref.authors) || !ref.authors.length ||
          ref.authors.length > 100 || !Array.from(ref.authors).every(citationText)))) invalid();
    return { doi, title: ref.title, authors: ref.authors?.slice(), year: ref.year };
  });
  if (new Set(rows.map(r => r.doi)).size !== rows.length) invalid();
  const url = new URL("https://api.crossref.org/works");
  url.search = new URLSearchParams({ filter: rows.map(r => "doi:" + r.doi).join(","),
    select: citationFields.join(","), rows: rows.length, sort: "created", order: "asc" });
  if (url.href.length > 1500) invalid();
  return { refs: rows, sourceUrl: url.href };
}

function citationRecords(refs, bytes) {
  const invalid = () => { throw Error("Invalid or incomplete Crossref response. Do not retry payment."); };
  let doc;
  try { doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { invalid(); }
  const items = doc?.message?.items;
  if (doc?.status !== "ok" || doc["message-type"] !== "work-list" || !Array.isArray(items) ||
      doc.message["total-results"] !== items.length || items.length > refs.length) invalid();
  const byDoi = new Map();
  for (const item of items) {
    const doi = doiId(item?.DOI);
    if (!doi || !refs.some(ref => ref.doi === doi) || byDoi.has(doi) ||
        Object.keys(item).some(k => !citationFields.includes(k))) invalid();
    byDoi.set(doi, item);
  }
  const notices = (list = []) => {
    if (!Array.isArray(list) || list.length > 50) invalid();
    return list.map(entry => {
      const doi = doiId(entry?.DOI);
      if (!doi || !citationText(entry.type) || entry.type.length > 80) invalid();
      return { doi, type: entry.type, source: citationText(entry.source) ? entry.source : null };
    });
  };
  const compare = (available, match) => !available ? "unavailable" : match ? "match" : "different";
  const records = refs.map(({ doi, title, authors, year }) => {
    const item = byDoi.get(doi);
    if (!item) return { doi, status: "not-found" };
    if ((item.title !== undefined && !Array.isArray(item.title)) ||
        (item.author !== undefined && !Array.isArray(item.author))) invalid();
    const titles = item.title ?? [];
    const names = (item.author ?? []).map(a => a?.family ?? a?.name);
    const years = [];
    for (const key of ["issued", "published-print", "published-online"]) {
      if (!item[key]) continue;
      const n = item[key]["date-parts"]?.[0]?.[0];
      if (citationYear(n) && !years.includes(n)) years.push(n);
    }
    years.sort((a, b) => a - b);
    const checks = {};
    if (title !== undefined) checks.title = compare(titles.length === 1 && citationText(titles[0]),
      citationText(titles[0]) && citationKey(titles[0]) === citationKey(title));
    if (authors) checks.authors = compare(names.length && names.every(citationText),
      names.length === authors.length && names.every((n, i) => citationText(n) && citationKey(n) === citationKey(authors[i])));
    if (year !== undefined) checks.year = compare(years.length, years.includes(year));
    return { doi, status: "found", title: titles.length === 1 && citationText(titles[0]) ? titles[0] : null,
      authorCount: names.length || null, years, checks,
      updatedBy: notices(item["updated-by"]), updates: notices(item["update-to"]) };
  });
  return { found: items.length, records, scope: citationScope };
}

export async function checkCitations(refs, { quote = false, baseUrl = "https://fetchdelta.com",
  fetchImpl = fetch, maxUsdc, network } = {}) {
  const batch = citationBatch(refs);
  const { sourceUrl } = batch;
  if (typeof quote !== "boolean") throw Error("Quote must be a boolean.");
  if (quote) checkRecordOrigin(baseUrl, network, "Crossref");
  const bytes = await publicRecord(sourceUrl, "Crossref", fetchImpl);
  const result = { ...citationRecords(batch.refs, bytes), sourceUrl, sourceBytes: bytes.length,
    sourceSha256: sha256(bytes), paid: false, quote: null };
  if (!quote || result.found !== batch.refs.length) return result;
  return optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network });
}

async function optionalRecordQuote(result, { fetchImpl, baseUrl, maxUsdc, network }) {
  const resolveArgs = recordArgs(result.sourceUrl, result.sourceSha256);
  try {
    if (paymentUnits(maxUsdc ?? prices.resolve) < paymentUnits(prices.resolve)) {
      return { ...result, quoteUnavailable: "Signed copy exceeds the per-call budget. No payment attempted." };
    }
    const offer = await preparePurchase(baseUrl, "resolve", resolveArgs, { fetchImpl, maxUsdc, network });
    return { ...result, resolveArgs, quote: offer, previewMatched: true };
  } catch {
    return { ...result, quoteUnavailable: "Could not confirm identical public bytes and an eligible offer. No payment attempted. Do not sign." };
  }
}

export function auditCitations(refs, receipt, expectedRequestSha256, keys) {
  const batch = citationBatch(refs);
  const proof = auditRecord(batch.sourceUrl, "Crossref", receipt, expectedRequestSha256, keys);
  const result = citationRecords(batch.refs, Buffer.from(receipt.body.sourceBase64, "base64"));
  if (result.found !== batch.refs.length) throw Error("Incomplete Crossref receipt. Do not repurchase.");
  return { ...proof, ...result, scope: citationScope + " Only the saved response is signed, not your inputs or these comparisons." };
}

export function verifyMarkdown(page, expected) {
  return isHash(expected) && page?.markdownSha256 === expected && typeof page.markdown === "string" &&
    page.markdown.trim().length > 0 && sha256(page.markdown) === expected;
}

const profileFields = ["name", "legalName", "foundingDate", "description", "linkedin", "wikidataId"];
export function verifyCompanyProfile(page, expected) {
  if (!isHash(expected) || page?.companySha256 !== expected || page.status !== 200 ||
      typeof page.url !== "string" || page.url !== page.finalUrl) return false;
  try { checkCompanyHomepage(page.url); } catch { return false; }
  const company = page.company;
  if (!company || typeof company !== "object" || Array.isArray(company) || !Object.hasOwn(company, "name") ||
      Object.keys(company).length < 2 || !Object.keys(company).every(k => profileFields.includes(k) &&
        recordText(company[k]) && company[k].length <= (k === "description" ? 512 : k === "linkedin" || k === "wikidataId" ? 256 : 200) &&
        !/[\ud800-\udfff\ufffd]/u.test(company[k]))) return false;
  const date = company.foundingDate;
  if (date && (!/^\d{4}(?:-\d{2}-\d{2})?$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      !new Date(date).toISOString().startsWith(date))) return false;
  if (company.linkedin && !/^https:\/\/(?:www\.)?linkedin\.com\/company\/[A-Za-z0-9_-]+\/?$/.test(company.linkedin)) return false;
  if (company.wikidataId && !/^Q[1-9]\d*$/.test(company.wikidataId)) return false;
  const data = ["fetchdelta:company:v1", page.url, ...profileFields.map(k => company[k] ?? null)];
  return sha256(JSON.stringify(data)) === expected;
}

const offerLabel = (v, limit = 200) => typeof v === "string" && v.length > 0 && v.length <= limit &&
  v.trim().replace(/\s+/g, " ") === v && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\ud800-\udfff\ufffd]/u.test(v);

function publicationMatches(page, expected) {
  const p = page?.publication;
  if (!isHash(expected) || page?.publicationSha256 !== expected || page.status !== 200 || page.url !== page.finalUrl ||
      typeof page.title !== "string" || !page.title || !isHash(page.markdownSha256) || !p || typeof p !== "object" ||
      Array.isArray(p) || !Object.keys(p).length || !Object.keys(p).every(k => ["authors", "datePublished", "dateModified"].includes(k))) return false;
  try { checkPublicationUrl(page.url); } catch { return false; }
  if (p.authors !== undefined && (!Array.isArray(p.authors) || !p.authors.length || p.authors.length > 12 ||
      new Set(p.authors).size !== p.authors.length || !p.authors.every(v => offerLabel(v) && !/[@<>]|:\/\//.test(v)))) return false;
  for (const value of [p.datePublished, p.dateModified]) {
    if (value !== undefined && (typeof value !== "string" || value.length > 29 || value.endsWith("-00:00") ||
        !/^[1-9]\d{3}-\d\d-\d\d(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00)))?$/.test(value) ||
        !Number.isFinite(Date.parse(value)) || !new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10)))) return false;
  }
  const { datePublished: start, dateModified: end } = p;
  if (start && end && (start.length === 10 || end.length === 10
    ? start.slice(0, 10) > end.slice(0, 10) : Date.parse(start) > Date.parse(end))) return false;
  const data = ["fetchdelta:publication:v1", page.url, page.title, page.markdownSha256,
    p.datePublished ?? null, p.dateModified ?? null, p.authors ?? null];
  return sha256(JSON.stringify(data)) === expected;
}

export function verifyPublication(page, expected) {
  return publicationMatches(page, expected) && verifyMarkdown(page, page.markdownSha256);
}

const currencyCode = v => typeof v === "string" && /^[A-Z]{3}$/.test(v);
const offerAmount = v => typeof v === "string" && /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/.test(v) && Number(v) > 0;
const availabilityStates = new Set(["InStock", "OutOfStock", "BackOrder", "Discontinued", "InStoreOnly", "LimitedAvailability",
  "OnlineOnly", "PreOrder", "PreSale", "SoldOut", "Reserved", "MadeToOrder"]);
const offerFields = ["name", "sku", "variant", "price", "currency", "availability", "priceValidUntil"];
const variantId = v => typeof v === "string" && /^[1-9][0-9]{0,23}$/.test(v);
const validIdentity = (o, count) => (o.sku === null || offerLabel(o.sku, 96)) && (o.variant === null || variantId(o.variant)) &&
  (count === 1 || (o.variant && o.sku));

export function verifyProductOffers(page, expected) {
  if (!isHash(expected) || page?.productSha256 !== expected || page.status !== 200 || page.url !== page.finalUrl ||
      typeof page.fetchedAt !== "string" || !Number.isFinite(Date.parse(page.fetchedAt)) ||
      new Date(page.fetchedAt).toISOString() !== page.fetchedAt) return false;
  try { checkProductUrl(page.url); } catch { return false; }
  const product = page.product, offers = product?.offers;
  if (!offerLabel(product?.name) || !Array.isArray(offers) || Object.keys(product).length !== 2 ||
      !offers.length || offers.length > 32) return false;
  const skus = new Set(), variants = new Set(), rows = [];
  for (const o of offers) {
    if (!o || Object.keys(o).length !== offerFields.length || !offerFields.every(k => Object.hasOwn(o, k)) ||
        !offerLabel(o.name) || !validIdentity(o, offers.length) || skus.has(o.sku) || variants.has(o.variant) ||
        !offerAmount(o.price) ||
        !currencyCode(o.currency) || o.currency !== offers[0].currency ||
        (o.availability !== null && !availabilityStates.has(o.availability))) return false;
    const until = o.priceValidUntil;
    if (until !== null && (typeof until !== "string" || !/^\d{4}-\d\d-\d\d$/.test(until) ||
        !Number.isFinite(Date.parse(until)) || !new Date(until).toISOString().startsWith(until) ||
        until < page.fetchedAt.slice(0, 10))) return false;
    skus.add(o.sku);
    variants.add(o.variant);
    rows.push(offerFields.map(k => o[k]));
  }
  return sha256(JSON.stringify(["fetchdelta:product:v1", page.url, product.name, rows])) === expected;
}

// Pin the release key. Never look up a key from the receipt, its header or its URLs.
const pageKey = Object.freeze({
  kty: "EC", crv: "P-256", x: "jf4iX62d3B0f8TxNFk7ob2mXKduXoC0HP2vNUBmGEGw", y: "-H7AHZNrxG0C6Xtr4HuDSZPjuGFOsz5OV5xd35EFWsw",
});

const sourceLimit = 256 * 1024;
function checkedSource(page) {
  const { sourceBase64, sourceBytes, sourceSha256, status, url, finalUrl } = page;
  if (status !== 200 || finalUrl !== url || typeof url !== "string" || !url.startsWith("https://") ||
      typeof sourceBase64 !== "string" || !Number.isSafeInteger(sourceBytes) || sourceBytes < 1 ||
      sourceBytes > sourceLimit || sourceBase64.length !== 4 * Math.ceil(sourceBytes / 3)) return null;
  const bytes = Buffer.from(sourceBase64, "base64");
  return bytes.length === sourceBytes && bytes.toString("base64") === sourceBase64 &&
    sha256(bytes) === sourceSha256 ? bytes : null;
}

export function auditPageObservation(page, expectedUrl, { source, sample = false, trustedKey = pageKey } = {}) {
  const invalid = () => { throw new Error("Page observation did not verify. Do not repurchase."); };
  const { crv, kty, x, y } = trustedKey;
  const kid = createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
  if (kty !== "EC" || crv !== "P-256" || typeof page?.observationJws !== "string" ||
      page.observationJws.length > 2048 || typeof expectedUrl !== "string" ||
      (sample && expectedUrl !== "https://example.com/")) invalid();
  const target = new URL(expectedUrl);
  // The client strips fragments on input. A direct API receipt can instead
  // cover the exact URL with its fragment; never drop it from a signed claim.
  if (target.href !== page.url) target.hash = "";
  const { url, finalUrl, status, fetchedAt, sourceBytes, sourceSha256, markdownSha256,
    tableSha256, tablesTruncated, tables } = page;
  if (target.href !== url || typeof finalUrl !== "string" || !/^https?:\/\//.test(finalUrl) ||
      !Number.isInteger(status) || status < 200 || status >= 300 ||
      typeof fetchedAt !== "string" || !Number.isFinite(Date.parse(fetchedAt)) ||
      !Number.isSafeInteger(sourceBytes) || sourceBytes < 1 || !isHash(sourceSha256) ||
      !verifyMarkdown(page, markdownSha256) || typeof tablesTruncated !== "boolean" ||
      !isHash(tableSha256) || !Array.isArray(tables) ||
      tables.some(t => typeof t?.caption !== "string" || !Number.isInteger(t.headerRows) ||
        !Array.isArray(t.rows)) ||
      tableSha256 !== sha256(JSON.stringify([tablesTruncated, tables.map(t => [t.caption, t.headerRows, t.rows])]))) invalid();
  const bundled = page.sourceBase64 !== undefined;
  if (bundled && !checkedSource(page)) invalid();
  if (source !== undefined && (!(source instanceof Uint8Array) ||
      source.byteLength !== sourceBytes || sha256(source) !== sourceSha256)) invalid();

  // Rebuild the exact signed bytes, so extra claims, duplicate keys and swapped algorithms fail.
  const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const header = { alg: "ES256", typ: "fetchdelta-page+jws", kid };
  const claims = {
    iss: "https://fetchdelta.com", v: 1, operation: sample ? "example" : "resolve", fetchedAt, status,
    urlSha256: sha256(url), finalUrlSha256: sha256(finalUrl),
    sourceBytes, sourceSha256, markdownSha256, tableSha256, tablesTruncated,
  };
  const input = encode(header) + "." + encode(claims);
  const signature = Buffer.from(page.observationJws.split(".")[2] ?? "", "base64url");
  if (signature.length !== 64 || page.observationJws !== input + "." + signature.toString("base64url") ||
      !verify("sha256", Buffer.from(input), {
        key: createPublicKey({ format: "jwk", key: { crv, kty, x, y } }), dsaEncoding: "ieee-p1363",
      }, signature)) invalid();
  // An RFC 3161 message imprint must cover the exact signed observation,
  // not the receipt (private fields) or just the unsigned source hash.
  return { signatureValid: true, observationSha256: sha256(page.observationJws),
    sourceCompared: source !== undefined || bundled,
    ...(bundled && { bundledSourceVerified: true }), kid, ...claims };
}

function verifiedPage(receipt, url, sample, trustedKey) {
  const { body, deliveryError, previewMarkdownSha256 } = receipt || {};
  if (deliveryError || typeof sample !== "boolean" ||
      (previewMarkdownSha256 !== undefined && previewMarkdownSha256 !== body?.markdownSha256)) {
    throw new Error("Unusable page receipt. Do not repurchase.");
  }
  const proof = auditPageObservation(body, url, { sample, trustedKey });
  const text = body.markdown;
  if (!text.isWellFormed()) throw Error("Invalid page text. Do not repurchase.");
  return { proof, text };
}

// Read the signed text, not unbound titles, suggested regions or link labels.
// Offsets are UTF-16 indices, as in previewStart and String.slice.
export function readPageText(receipt, url, { start = 0, chars = 4096, find, sample = false, trustedKey } = {}) {
  const { proof, text } = verifiedPage(receipt, url, sample, trustedKey);
  const split = at => at > 0 && at < text.length && /[\ud800-\udbff]/.test(text[at - 1]) &&
    /[\udc00-\udfff]/.test(text[at]);
  if (!Number.isSafeInteger(start) || start < 0 || start > text.length || split(start) ||
      !Number.isInteger(chars) || chars < 2 || chars > 8000 ||
      (find !== undefined && (typeof find !== "string" || !find.trim() || find.length > Math.min(chars, 512) ||
        /[\ud800-\udfff]/u.test(find)))) {
    throw new Error("Use a valid UTF-16 start, 2-8000 chars and optionally a literal fitting both 512 and chars.");
  }
  const info = { sample, observationVerified: true, fetchedAt: proof.fetchedAt,
    markdownSha256: proof.markdownSha256, observationSha256: proof.observationSha256, totalChars: text.length };
  if (find !== undefined) {
    const at = text.indexOf(find, start);
    if (at < 0) return { ...info, match: null, nextSearchStart: null };
    const next = text.indexOf(find, at + 1);
    info.match = { start: at, end: at + find.length };
    info.nextSearchStart = next < 0 ? null : next;
    start = Math.max(0, at - Math.floor((chars - find.length) / 2));
    if (split(start)) start++;
  }
  let end = Math.min(start + chars, text.length);
  if (split(end)) end--;
  return { ...info, start, end, nextStart: end < text.length ? end : null, text: text.slice(start, end) };
}

// Project only grid values covered by the signed observation, never arbitrary receipt metadata.
export function readPageTable(receipt, url, { table, start = 0, rows = 10, column, sample = false, trustedKey } = {}) {
  const { proof } = verifiedPage(receipt, url, sample, trustedKey);
  const { body, previewTableSha256 } = receipt;
  if (proof.status !== 200 || !verifyTables(body, previewTableSha256 === undefined ? proof.tableSha256 : previewTableSha256)) {
    throw Error("Expected complete, matching table evidence from an HTTP 200 page. Do not repurchase.");
  }
  const grid = Number.isSafeInteger(table) && body.tables[table];
  if (!grid || !Number.isSafeInteger(start) || start < 0 || start >= grid.rows.length ||
      !Number.isSafeInteger(rows) || rows < 1 || rows > 25 ||
      (column !== undefined && (!Number.isSafeInteger(column) || column < 0 || column >= grid.rows[0].length))) {
    throw Error("Use zero-based table, start and optional column indices within the grid, and 1-25 rows.");
  }
  const result = { sample, observationVerified: true, fetchedAt: proof.fetchedAt,
    observationSha256: proof.observationSha256, tableSha256: proof.tableSha256,
    tableCount: body.tables.length, table, caption: grid.caption, headerRows: grid.headerRows,
    rowCount: grid.rows.length, columns: grid.rows[0].length, column: column ?? null,
    start, end: start, nextStart: null, rows: [] };
  // Keep the compact JSON within 24 KiB, reserving room for both cursor values and the newline.
  let remaining = 24 * 1024 - Buffer.byteLength(JSON.stringify(result)) - 40;
  for (const row of grid.rows.slice(start, start + rows)) {
    const cells = column === undefined ? row : [row[column]];
    remaining -= Buffer.byteLength(JSON.stringify(cells)) + 1;
    if (remaining < 0) break;
    result.rows.push(cells);
    result.end++;
  }
  if (!result.rows.length) throw Error("Row exceeds the output limit. Select one --column N.");
  if (result.end < grid.rows.length) result.nextStart = result.end;
  return result;
}

// Match literals, not plan assignments. A currency symbol and amount may
// land on separate Markdown lines; suffixes must not swallow the next price.
const priceNumber = String.raw`(?:\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,5}|\d{1,18})(?:[.,]\d{1,12}){0,6}(?:[kmbt]\b)?`;
const priceSymbol = String.raw`(?:[$\u20ac\u00a3]|\b(?:USDC?|EUR|GBP))`;
const priceCues = new RegExp(
  "(" + priceSymbol + String.raw`\s{0,6}` + priceNumber + String.raw`(?!\d|[.,]\d)` +
  String.raw`|(?<![\w.,])` + priceNumber + String.raw`[ \t\u00a0\u202f]?(?:[$\u20ac\u00a3]|(?:USDC?|EUR|GBP)\b)(?!\s{0,6}\d))` +
  String.raw`|\b(free(?:\s{1,6}(?:forever|plan|tier|trial))?)\b` +
  String.raw`|\b(?:(?:contact|talk to|speak to|call|ask) (?:us|(?:our )?(?:sales|team))|custom (?:price|pricing|quote)|get (?:a )?quote)\b`, "gi",
);

export function readPagePrices(receipt, url, { start = 0, kind, sample = false, trustedKey } = {}) {
  const { proof, text } = verifiedPage(receipt, url, sample, trustedKey);
  if (kind !== undefined && !["amount", "free", "contact"].includes(kind)) {
    throw Error("Use kind amount, free or contact.");
  }
  const split = at => at < text.length && /[\udc00-\udfff]/.test(text[at]);
  if (proof.status !== 200 || !Number.isSafeInteger(start) || start < 0 || start > text.length || split(start)) {
    throw Error("Expected an HTTP 200 page and a valid UTF-16 start within its text.");
  }
  const result = { sample, observationVerified: true, fetchedAt: proof.fetchedAt,
    markdownSha256: proof.markdownSha256, observationSha256: proof.observationSha256,
    totalChars: text.length, kind: kind ?? null, start, nextStart: null, matches: 0, excerpts: [],
    scope: "Literal cues in untrusted page text. Check plan, units and billing terms yourself. Free can be a trial; contact need not mean custom pricing. Not verified offers." };
  let remaining = 24 * 1024 - Buffer.byteLength(JSON.stringify(result)) - 40;
  const cues = new RegExp(priceCues);
  cues.lastIndex = start;
  for (const match of text.matchAll(cues)) {
    const type = match[1] ? "amount" : match[2] ? "free" : "contact";
    if (kind !== undefined && type !== kind) continue;
    const index = match.index, end = index + match[0].length;
    if (result.matches === 24) { result.nextStart = index; break; }
    let left = Math.max(0, index - 224), right = Math.min(end + 112, text.length);
    if (split(left)) left++;
    if (split(right)) right--;
    // Group overlapping context, retaining a separate span for every occurrence.
    const last = result.excerpts.at(-1);
    const group = last && left <= last.end && right - last.start <= 960
      ? last : { start: left, end: left, text: "", cues: [] };
    const cue = { kind: type, start: index, end };
    const tail = text.slice(group.end, right);
    remaining -= Buffer.byteLength(JSON.stringify(tail)) + Buffer.byteLength(JSON.stringify(cue)) + 96;
    if (remaining < 0) { result.nextStart = index; break; }
    if (group !== last) result.excerpts.push(group);
    group.text += tail;
    group.end = right;
    group.cues.push(cue);
    result.matches++;
  }
  return result;
}

async function readPageFile(args, action) {
  const table = action === "table", prices = action === "prices";
  const usage = prices
    ? "Use read prices --receipt <file> --url <requested-url> [--kind amount|free|contact] [--start N] [--sample]."
    : table
    ? "Use read table --receipt <file> --url <requested-url> --table N [--start N] [--rows N] [--column N] [--sample]."
    : "Use read page --receipt <file> --url <requested-url> [--start N] [--chars N] [--find <literal>] [--sample].";
  const opts = { sample: args.at(-1) === "--sample" };
  if (opts.sample) args.pop();
  if (args[0] !== "--receipt" || !args[1] || args[2] !== "--url" || !args[3] || args.length % 2) throw Error(usage);
  const keys = new Map(prices ? [["--start", "start"], ["--kind", "kind"]] : table
    ? [["--table", "table"], ["--start", "start"], ["--rows", "rows"], ["--column", "column"]]
    : [["--start", "start"], ["--chars", "chars"], ["--find", "find"]]);
  for (let i = 4; i < args.length; i += 2) {
    const key = keys.get(args[i]);
    const literal = key === "kind" || key === "find";
    if (!key || Object.hasOwn(opts, key) || (!literal && !/^(?:0|[1-9]\d*)$/.test(args[i + 1]))) throw Error(usage);
    opts[key] = literal ? args[i + 1] : Number(args[i + 1]);
  }
  if (table && !Object.hasOwn(opts, "table")) throw Error(usage);
  const read = prices ? readPagePrices : table ? readPageTable : readPageText;
  return read(await pageReceiptFile(args[1]), args[3], opts);
}

async function pageReceiptFile(path) {
  const bytes = await readBoundedFile(path, 32 * 1024 * 1024, "Expected a page receipt up to 32 MiB.");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw Error("Invalid page receipt JSON."); }
}

function previewSize(page, url) {
  const resolveMinBytes = page?.resolveMinBytes;
  if (page?.url === url && Number.isSafeInteger(resolveMinBytes) && resolveMinBytes > 0) return { resolveMinBytes };
}

async function resolveQuote(baseUrl, args, page, fetchImpl, maxUsdc, network) {
  const endpoint = buildEndpoint(baseUrl, "resolve", args);
  const check = quoteChecker(endpoint, maxUsdc, network);
  return { ...check(await inspectPayment(endpoint, fetchImpl)), method: "GET", url: endpoint.href,
    ...previewSize(page, endpoint.searchParams.get("url")) };
}

// A buyer's previous signed resolve is independent of the shared diff baseline.
// Neither the receipt nor the previous hash leaves this process.
export async function checkPage(target, {
  receipt, trustedKey, baseUrl = "https://fetchdelta.com", fetchImpl = fetch, maxUsdc = prices.resolve, network = "eip155:8453",
} = {}) {
  if (validateBaseUrl(baseUrl).origin !== "https://fetchdelta.com" || network !== "eip155:8453") {
    throw Error("Page checks require the FetchDelta Base mainnet offer.");
  }
  const [url] = pageTargets("resolve", [target]);
  const prior = receipt === undefined ? null : verifiedPage(receipt, url, false, trustedKey).proof;
  const page = await previewPage(baseUrl, url, fetchImpl);
  if (page?.url !== url || page.status !== 200 || !isHash(page.markdownSha256) ||
      typeof page.fetchedAt !== "string" || !Number.isFinite(Date.parse(page.fetchedAt)) ||
      !Number.isSafeInteger(page.fullMarkdownChars) || page.fullMarkdownChars < 1 ||
      typeof page.finalUrl !== "string" || !/^https?:\/\//.test(page.finalUrl) ||
      (prior && (sha256(page.finalUrl) !== prior.finalUrlSha256 || Date.parse(page.fetchedAt) <= Date.parse(prior.fetchedAt)))) {
    throw Error("Invalid, stale or redirected page preview. No payment attempted.");
  }
  const { fetchedAt, markdownSha256, fullMarkdownChars } = page;
  const state = !prior ? "initial" : prior.markdownSha256 === markdownSha256 ? "unchanged" : "changed";
  const result = { paid: false, state, url, fetchedAt, markdownSha256, fullMarkdownChars,
    ...(prior && { previousFetchedAt: prior.fetchedAt, previousMarkdownSha256: prior.markdownSha256 }) };
  if (state === "unchanged") return { ...result, quote: null };
  const resolveArgs = [url, "--markdown-sha256", markdownSha256];
  const quote = await resolveQuote(baseUrl, resolveArgs, page, fetchImpl, maxUsdc, network);
  return { ...result, resolveArgs, quote };
}

const ecbUrl = "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html";
const ecbCurrencies = "USD JPY CZK DKK GBP HUF PLN RON SEK CHF ISK NOK TRY AUD BRL CAD CNY HKD IDR ILS INR KRW MXN MYR NZD PHP SGD THB ZAR".split(" ");
const ecbHeaders = ["Currency", "Currency", "Spot", "Chart"];
const ecbScope = {
  source: "Source: ECB statistics.", url: ecbUrl, base: "EUR",
  scope: "Units per EUR, for information only. Not transaction rates. The ECB publishes the figures free of charge.",
};

function referenceDate(label, fetchedAt) {
  if (typeof label !== "string" || !/^\d{1,2} [A-Z][a-z]+ \d{4}$/.test(label) ||
      typeof fetchedAt !== "string" || !Number.isFinite(Date.parse(fetchedAt))) return null;
  const date = new Date(label + " 00:00:00 UTC");
  if (!Number.isFinite(date.getTime()) || date.toLocaleDateString("en-GB", {
    day: "numeric", month: "long", year: "numeric", timeZone: "UTC",
  }) !== label || date.getTime() > Date.parse(fetchedAt)) return null;
  return date.toISOString().slice(0, 10);
}

function ecbRow(row) {
  return Array.isArray(row) && row.length === 4 && ecbCurrencies.includes(row[0]) &&
    typeof row[1] === "string" && row[1].trim() && typeof row[2] === "string" &&
    /^(?:0|[1-9]\d{0,7})(?:\.\d{1,10})?$/.test(row[2]) && Number(row[2]) > 0 && row[3] === "";
}

function referenceRates(table) {
  if (table.headerRows !== 1 || table.rows.length !== ecbCurrencies.length + 1 ||
      JSON.stringify(table.rows[0]) !== JSON.stringify(ecbHeaders)) return null;
  const rows = table.rows.slice(1);
  if (!rows.every(ecbRow) || new Set(rows.map(r => r[0])).size !== ecbCurrencies.length) return null;
  return Object.fromEntries(rows.map(row => [row[0], row[2]]));
}

// The publication date is outside the table. Read it from signed Markdown,
// never from unbound response metadata or from the local calendar.
export function readEcb(receipt, { trustedKey } = {}) {
  const { proof, text } = verifiedPage(receipt, ecbUrl, false, trustedKey);
  const { body, previewTableSha256 } = receipt;
  const dates = [...text.matchAll(/^### (\d{1,2} [A-Z][a-z]+ \d{4})\n\nAll currencies quoted against the euro \(base currency\)\n\nCurrency Spot Chart$/gm)];
  const asOf = dates.length === 1 && referenceDate(dates[0][1], proof.fetchedAt);
  const rates = body.tables.length === 1 && verifyTables(body, previewTableSha256 ?? proof.tableSha256) &&
    referenceRates(body.tables[0]);
  if (!asOf || !rates || body.finalUrl !== ecbUrl || proof.status !== 200) {
    throw Error("Unexpected ECB page, date or reference table. Do not repurchase.");
  }
  return { ...ecbScope, asOf, rates,
    fetchedAt: proof.fetchedAt, tableSha256: proof.tableSha256, observationSha256: proof.observationSha256 };
}

export async function checkEcb({
  receipt, trustedKey, baseUrl = "https://fetchdelta.com", fetchImpl = fetch, maxUsdc = prices.resolve,
  network = "eip155:8453", now = Date.now(),
} = {}) {
  if (validateBaseUrl(baseUrl).origin !== "https://fetchdelta.com" || network !== "eip155:8453") {
    throw Error("ECB checks require the FetchDelta Base mainnet offer.");
  }
  const prior = receipt === undefined ? null : readEcb(receipt, { trustedKey });
  const page = await previewPage(baseUrl, ecbUrl, fetchImpl);
  const table = page?.tablePreview, published = page?.ecbReference;
  const asOf = Array.isArray(page?.headings) && page.headings[0] === "Euro foreign exchange reference rates" &&
    page.headings.filter(label => referenceDate(label, page.fetchedAt)).length === 1 &&
    referenceDate(page.headings[1], page.fetchedAt);
  const observed = Date.parse(page?.fetchedAt);
  const rates = published?.base === "EUR" && published.asOf === asOf &&
    verifyTables({ tables: [published.table], tablesTruncated: table?.truncated, tableSha256: table?.tableSha256 },
      table?.tableSha256) && referenceRates(published.table);
  if (!asOf || !Number.isFinite(observed) || !Number.isFinite(now) || Math.abs(now - observed) > 300000 ||
      observed - Date.parse(asOf) > 7 * 86400000 || page.url !== ecbUrl || page.finalUrl !== ecbUrl || page.status !== 200 ||
      !isHash(page.markdownSha256) || !Number.isSafeInteger(page.fullMarkdownChars) || page.fullMarkdownChars < 1 ||
      !rates || table.count !== 1 || table.rows !== ecbCurrencies.length + 1 ||
      (prior && (asOf < prior.asOf || observed <= Date.parse(prior.fetchedAt)))) {
    throw Error("Invalid, incomplete or stale ECB preview. No payment attempted.");
  }
  const state = !prior ? "initial" : asOf === prior.asOf && table.tableSha256 === prior.tableSha256 ? "unchanged" : "changed";
  const result = { ...ecbScope, paid: false, state, asOf, rates, fetchedAt: page.fetchedAt,
    tableSha256: table.tableSha256, ...(prior && { previousAsOf: prior.asOf }) };
  if (state === "unchanged") return { ...result, quote: null };
  const resolveArgs = [ecbUrl, "--table-sha256", table.tableSha256, "--markdown-sha256", page.markdownSha256];
  const quote = await resolveQuote(baseUrl, resolveArgs, page, fetchImpl, maxUsdc, network);
  return { ...result, resolveArgs, quote };
}

function sourceMatches(page, expected, url) {
  return isHash(expected) && typeof url === "string" && page?.url === url && page.sourceSha256 === expected &&
    Number.isSafeInteger(page.sourceBytes) && page.sourceBytes > 0 &&
    Number.isInteger(page.status) && page.status >= 200 && page.status < 300;
}

function productWatchPins(targets, list) {
  const hashes = typeof list === "string" ? list.split(",") : [];
  if (!targets.length || targets.length > 5 || new Set(targets).size !== targets.length ||
      hashes.length !== targets.length || !hashes.every(isHash)) {
    throw new Error("Use one comma-separated product hash per distinct URL in order.");
  }
  for (const target of targets) checkProductUrl(target);
  return hashes;
}

function checkProductPreview(page, target, pin, watch = false) {
  const info = page?.productPreview;
  if (page?.url !== target || page.finalUrl !== page.url || page.status !== 200 ||
      info?.productSha256 !== pin || !offerLabel(info.name) || !currencyCode(info.currency) ||
      !Number.isInteger(info.count) || info.count < 1 || info.count > 32 ||
      !Number.isInteger(info.availabilityCount) || info.availabilityCount < 0 || info.availabilityCount > info.count ||
      (watch && (info.watchable !== true || info.availabilityCount !== info.count))) {
    throw new Error("Product offers missing or changed. No payment attempted.");
  }
}

function validateSelection(target, selection) {
  checkProductUrl(target);
  if (!selection || typeof selection !== "object" || Array.isArray(selection) ||
      !Object.keys(selection).some(k => k === "sku" || k === "variant") ||
      !Object.entries(selection).every(([k, v]) => k === "sku" ? offerLabel(v, 96) :
        k === "variant" ? variantId(v) : k === "currency" && currencyCode(v))) {
    throw Error("Specify an exact variant ID or SKU, optionally both, and an optional three-letter currency.");
  }
}

function selectOffer(rows, selection, currency, failure) {
  const matches = rows.filter(row => (selection.variant === undefined || row.variant === selection.variant) &&
    (selection.sku === undefined || row.sku === selection.sku));
  if (matches.length !== 1 || (selection.currency !== undefined && currency !== selection.currency)) {
    throw Error("No unique matching declared offer. Availability unknown. " + failure);
  }
  return matches[0];
}

// Keep the buyer's selection local. The existing paid URL pins the whole offer set.
export async function checkProduct(target, selection, {
  baseUrl = "https://fetchdelta.com", fetchImpl = fetch, maxUsdc = prices.resolve, network = "eip155:8453",
} = {}) {
  validateSelection(target, selection);
  if (validateBaseUrl(baseUrl).origin !== "https://fetchdelta.com" || network !== "eip155:8453") {
    throw Error("Product checks require the FetchDelta Base mainnet offer.");
  }
  const page = await previewPage(baseUrl, target, fetchImpl);
  const pin = page?.productPreview?.productSha256;
  if (!isHash(pin)) throw Error("No pinned product preview. No payment attempted.");
  checkProductPreview(page, target, pin);
  const { identities, count, currency, name, availabilityCount } = page.productPreview;
  if (!Array.isArray(identities) || identities.length !== count ||
      !identities.every(o => o && Object.keys(o).length === 2 && validIdentity(o, count)) ||
      new Set(identities.map(o => o.sku)).size !== count || new Set(identities.map(o => o.variant)).size !== count) {
    throw Error("Missing or ambiguous product identities. No payment attempted.");
  }
  const declared = selectOffer(identities, selection, currency, "No payment attempted.");
  const resolveArgs = [target, "--product-sha256", pin];
  const quote = await resolveQuote(baseUrl, resolveArgs, page, fetchImpl, maxUsdc, network);
  return { paid: false, requested: selection, declared, name, currency, count, availabilityCount,
    productSha256: pin, resolveArgs, quote,
    scope: "Page declarations only. Not a live selector, stock count or supplier confirmation." };
}

export function auditProduct(target, selection, receipt, expectedRequestSha256, { deliveryPublicKey } = {}) {
  validateSelection(target, selection);
  const { body, previewProductSha256: pin } = receipt || {};
  if (body?.url !== target || !verifyProductOffers(body, pin) || !isHash(expectedRequestSha256) ||
      expectedRequestSha256 !== requestSha256(buildEndpoint("https://fetchdelta.com", "resolve", [target, "--product-sha256", pin]))) {
    throw Error("Product receipt does not match the approved request. Do not repurchase.");
  }
  const proof = auditDelivery(receipt, { trustedKey: deliveryPublicKey, expectedRequestSha256 });
  if (proof.path !== "/api/resolve" || proof.status !== 200) throw Error("Unexpected product delivery. Do not repurchase.");
  const offer = selectOffer(body.product.offers, selection, body.product.offers[0].currency, "Do not repurchase.");
  return { requested: selection, offer, url: target, fetchedAt: body.fetchedAt, productSha256: pin,
    requestSha256: proof.requestSha256, deliveryVerified: true, finalityChecked: false,
    scope: "Signed FetchDelta delivery of a declared offer, not verification by a merchant or supplier." };
}

export async function checkPagePins(endpoint, preview) {
  const targets = endpoint.searchParams.getAll("url"), pins = endpoint.searchParams.getAll("tableSha256");
  const hashes = endpoint.searchParams.getAll("markdownSha256");
  const sources = endpoint.searchParams.getAll("sourceSha256");
  const profiles = endpoint.searchParams.getAll("companySha256");
  const publications = endpoint.searchParams.getAll("publicationSha256");
  const products = endpoint.searchParams.getAll("productSha256");
  if (endpoint.pathname === "/api/page-watch-30d") {
    if (!products.length && targets.length && endpoint.searchParams.size === targets.length) {
      for (const url of targets) {
        const page = await preview(url, false);
        if (page?.watchPreview?.fits !== true) throw Error("Page is not ready for a text watch. No payment attempted.");
      }
      return;
    }
    if (products.length !== 1 || endpoint.searchParams.size !== targets.length + 1) throw new Error("Invalid product watch parameters.");
    const list = productWatchPins(targets, products[0]);
    for (const [i, url] of targets.entries()) checkProductPreview(await preview(url, false), url, list[i], true);
    return;
  }
  const all = [...pins, ...hashes, ...sources, ...profiles, ...products, ...publications];
  const limit = endpoint.searchParams.get("maxResultBytes");
  if (targets.length !== 1 || pins.length > 1 || hashes.length > 1 || sources.length > 1 || profiles.length > 1 || products.length > 1 ||
      publications.length > 1 || (!all.length && !limit) || !all.every(isHash)) throw new Error("Invalid page pins or URL.");
  const include = endpoint.searchParams.getAll("includeSource");
  if (products.length) checkProductUrl(targets[0], endpoint.searchParams);
  if (publications.length) checkPublicationUrl(targets[0], endpoint.searchParams);
  if (profiles.length) {
    if (include.length) throw new Error("Use a regular page preview for company data.");
    checkCompanyHomepage(targets[0]);
  }
  if (include.length) {
    if (include.length !== 1 || include[0] !== "1" || !sources.length) throw new Error("Missing source pin or invalid includeSource.");
    checkSourceUrl(targets[0]);
  }
  const page = await preview(targets[0], include.length === 1);
  const size = previewSize(page, targets[0]);
  if (limit && (!size || size.resolveMinBytes > Number(limit))) {
    throw Error("Cannot confirm a page minimum within maxResultBytes. No payment attempted.");
  }
  if (products.length) checkProductPreview(page, targets[0], products[0]);
  if (publications.length && (page?.url !== targets[0] || !publicationMatches(page, publications[0]))) {
    throw Error("Article missing or changed. No payment attempted.");
  }
  if (profiles.length) {
    const info = page?.companyPreview;
    if (page?.url !== targets[0] || page.finalUrl !== page.url || page.status !== 200 ||
        info?.companySha256 !== profiles[0] || !Array.isArray(info.fields) || !info.fields.includes("name") ||
        info.fields.length < 2 || !info.fields.every(k => profileFields.includes(k)) || new Set(info.fields).size !== info.fields.length) {
      throw new Error("Company profile missing or changed. No payment attempted.");
    }
  }
  if (include.length && (page?.status !== 200 || page.finalUrl !== targets[0] || page.sourceBytes > sourceLimit ||
      page.sourcePreview?.encoding !== "base64" || page.sourcePreview?.limitBytes !== sourceLimit)) {
    throw new Error("Source attachment unavailable. Preview again before paying.");
  }
  if (sources.length && !sourceMatches(page, sources[0], targets[0])) {
    throw new Error("Source missing or changed. Preview again before paying.");
  }
  if (hashes.length && (page?.url !== targets[0] || page.markdownSha256 !== hashes[0] ||
      !Number.isInteger(page.fullMarkdownChars) || page.fullMarkdownChars < 1)) {
    throw new Error("Markdown missing or changed. Preview again before paying.");
  }
  const info = page?.tablePreview;
  if (pins.length && (page?.url !== targets[0] || info?.tableSha256 !== pins[0] || info.truncated !== false ||
      !Number.isInteger(info.count) || info.count < 1 || !info.sample?.rows?.length)) {
    throw new Error("Tables missing, incomplete or changed. Preview again before paying.");
  }
  return size;
}

export async function pinDiff(endpoint, preview) {
  const targets = endpoint.searchParams.getAll("url");
  const since = endpoint.searchParams.getAll("sinceSha256");
  const next = endpoint.searchParams.getAll("markdownSha256");
  if (!since.length && !next.length) return;
  if (targets.length !== 1 || since.length > 1 || next.length > 1 || ![...since, ...next].every(isHash)) {
    throw new Error("Invalid diff pins or URL.");
  }
  const page = await preview(targets[0]);
  if (page?.url !== targets[0] || !isHash(page.markdownSha256) ||
      !Number.isSafeInteger(page.fullMarkdownChars) || page.fullMarkdownChars < 1 ||
      (next.length && next[0] !== page.markdownSha256)) throw new Error("New Markdown missing or changed. No payment attempted.");
  if (since[0] === page.markdownSha256) throw new Error("Markdown unchanged. No payment attempted.");
  endpoint.searchParams.set("markdownSha256", page.markdownSha256);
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

// Price contexts, tables and currency strings are evidence, not normalized
// prices. Compare only like-for-like checksums in an authenticated source order.
export async function checkPrices(urls, {
  receipt, trustedKey, baseUrl = "https://fetchdelta.com", fetchImpl = fetch,
  maxUsdc = prices["pricing-snapshot"], network = "eip155:8453",
} = {}) {
  if (validateBaseUrl(baseUrl).origin !== "https://fetchdelta.com" || network !== "eip155:8453") {
    throw Error("Price checks require the FetchDelta Base mainnet offer.");
  }
  const endpoint = buildEndpoint(baseUrl, "pricing-snapshot", urls);
  const targets = endpoint.searchParams.getAll("url");
  if (new Set(targets).size !== targets.length) throw Error("Use distinct pricing URLs in the original order.");
  let prior;
  if (receipt !== undefined) {
    const pins = receipt?.previewEvidence;
    if (!Array.isArray(receipt?.previewUrls) || receipt.previewUrls.length !== targets.length ||
        receipt.previewUrls.some((url, i) => url !== targets[i]) || !verifyPriceEvidence(receipt.body, pins, targets)) {
      throw Error("Expected an intact pricing receipt for these URLs in order. Do not repurchase.");
    }
    const previous = new URL(endpoint);
    previous.searchParams.set("evidence", pins.join(","));
    const proof = auditDelivery(receipt, { trustedKey, expectedRequestSha256: requestSha256(previous) });
    prior = receipt.body.sources;
    if (proof.path !== endpoint.pathname || proof.status !== 200 || prior.some((row, i) =>
        row.priceMentionsTruncated !== false || row.tablesTruncated !== false || row.tablePricesTruncated !== false ||
        row.source.fetchedAt !== proof.asOf[i] || pins[i] !== (row.indexedSha256 ?? row.combinedSha256 ?? row.evidenceSha256))) {
      throw Error("Incomplete or incomparable pricing baseline. Do not repurchase.");
    }
  }
  const pages = [];
  await pinPriceEvidence(endpoint, async url => {
    const page = await previewPage(baseUrl, url, fetchImpl);
    const old = prior?.[pages.length];
    const { pricePreview: info, tablePreview: tables, finalUrl, fetchedAt } = page || {};
    if (page?.status !== 200 || typeof finalUrl !== "string" || !/^https?:\/\//.test(finalUrl) ||
        typeof fetchedAt !== "string" || !Number.isFinite(Date.parse(fetchedAt)) ||
        (old && (old.source.finalUrl !== finalUrl || Date.parse(fetchedAt) <= Date.parse(old.source.fetchedAt))) ||
        info?.truncated !== false || info.tableMentionsTruncated !== false || tables?.truncated !== false ||
        !Number.isInteger(tables.count) || tables.count < 0 || tables.count > 24 ||
        !Number.isInteger(info.tableMentions) || info.tableMentions < 0 || info.tableMentions > 512 ||
        (tables.count === 0 && (info.combinedSha256 !== null || info.tableMentions !== 0)) ||
        (info.tableMentions > 0 ? !isHash(info.indexedSha256) : info.indexedSha256 !== null)) {
      throw Error("Incomplete, stale or redirected pricing preview. No payment attempted.");
    }
    const evidence = info.indexedSha256 ?? info.combinedSha256 ?? info.evidenceSha256;
    pages.push({ url, fetchedAt, distinctMentions: info.distinctMentions, tableMentions: info.tableMentions,
      evidence, state: !old ? "initial" : evidence === receipt.previewEvidence[pages.length] ? "unchanged" : "changed" });
    return page;
  });
  const state = !prior ? "initial" : pages.some(p => p.state === "changed") ? "changed" : "unchanged";
  const result = { paid: false, state, pages, scope: "Price contexts and extracted tables, not verified prices or all page text." };
  if (state === "unchanged") return { ...result, quote: null };
  const check = quoteChecker(endpoint, maxUsdc, network);
  const quote = { ...check(await inspectPayment(endpoint, fetchImpl)), method: "GET", url: endpoint.href };
  return { ...result, quote };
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
  const committed = [edition, query, ranking, singleNode, benchmark, dailyIndex, provenance?.offersFile?.sha256 ?? null];
  if (query?.market === "both") committed.push(body.spot, body.matchedPairs);
  return expected === sha256(JSON.stringify(committed));
}

const gpuReadUsage = "Use read gpu-index --receipt <file> --request-sha256 <approved digest> --dates YYYY-MM-DD..YYYY-MM-DD (2 to 90 UTC closes).";

export function readGpuIndex(receipt, { expectedRequestSha256, trustedKey, dates } = {}) {
  const days = typeof dates === "string" && requiredCloses(dates);
  if (!isHash(expectedRequestSha256) || !(days?.length >= 2)) throw Error(gpuReadUsage);
  const proof = auditDelivery(receipt, { trustedKey, expectedRequestSha256 });
  const { body, previewComparisonSha256 } = receipt;
  const { query, dailyIndex: index, provenance, comparisonSha256 } = body;
  // A signed recovery can lack the separate preview digest. Always check the
  // commitment inside the signed body; never ignore a supplied preview digest.
  if (proof.path !== PRODUCTS["gpu-prices"].path || !isHash(proof.edition) ||
      !verifyGpuComparison(body, comparisonSha256) ||
      (previewComparisonSha256 !== undefined && previewComparisonSha256 !== comparisonSha256) ||
      !matchesDaily({ ...query, requireDaily: query?.requireDaily ?? "1" }, index, query?.requireDaily ?? "1", false) ||
      !validGpuRanking(body)) {
    throw Error("Expected a complete signed GPU comparison with a daily index matching the approved request.");
  }
  const selected = index.rows.filter(r => r.date >= days[0] && r.date <= days.at(-1));
  if (selected.length !== days.length || selected.some((r, i) => r.date !== days[i])) {
    throw Error("Missing UTC close in the saved range. No interpolation or repurchase.");
  }
  const change = (a, b) => {
    const pct = 100 * (b / a - 1);
    if (!Number.isFinite(pct)) throw Error("Invalid GPU index change.");
    return Number(pct.toFixed(3));
  };
  const rows = selected.map(({ date, close }, i) => ({ date, close,
    change1dPct: i ? change(selected[i - 1].close, close) : null }));
  const { daily, sources, license, changes } = provenance;
  return {
    savedGpuIndex: true, freshnessChecked: false, edition: proof.edition, requestSha256: proof.requestSha256,
    comparisonSha256, gpuId: index.gpuId, ticker: index.ticker, basis: index.basis,
    provenance: { daily, source: sources?.daily, license, changes },
    intervals: rows.length - 1, changePct: change(rows[0].close, rows.at(-1).close),
    lowestClose: rows.reduce((a, b) => b.close < a.close ? b : a),
    highestClose: rows.reduce((a, b) => b.close > a.close ? b : a), rows,
  };
}

async function readGpuIndexFile(args) {
  const [fileFlag, file, hashFlag, expectedRequestSha256, flag, dates] = args;
  if (args.length !== 6 || fileFlag !== "--receipt" || !file || file.startsWith("--") ||
      hashFlag !== "--request-sha256" || !isHash(expectedRequestSha256) || flag !== "--dates" ||
      !(requiredCloses(dates)?.length >= 2)) throw Error(gpuReadUsage);
  const bytes = await readBoundedFile(file, 1024 * 1024, "Expected one private GPU receipt up to 1 MiB.");
  let receipt;
  try { receipt = JSON.parse(bytes.toString("utf8")); }
  catch { throw Error("Invalid GPU receipt JSON. Keep the original file. Do not repurchase."); }
  return readGpuIndex(receipt, { expectedRequestSha256, dates });
}

export function verifyGpuIndex(body, expected, requestedDate) {
  if (!isHash(expected) || expected !== body?.indexSha256 || body.date !== requestedDate ||
      !Number.isFinite(utcDay(requestedDate)) || typeof body.basis !== "string" || !body.basis ||
      !Array.isArray(body.rows) || body.rows.length !== gpuPanel.length) return false;
  const { date, basis, rows } = body;
  const reference = rows[3]?.close;
  return gpuPanel.every(([ticker, id], i) => {
    const row = rows[i];
    return row?.ticker === ticker && row.gpuId === id && validClose(row) &&
      row.minusH100Usd === Number((row.close - reference).toFixed(6)) &&
      row.ratioToH100 === Number((row.close / reference).toFixed(6));
  }) && expected === sha256(JSON.stringify([date, basis, rows]));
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
  const { gpus, hours, market } = body.query ?? {};
  const rows = body.ranking ?? body.sample;
  const oneNode = body.singleNode?.ranking ?? [];
  const dualSample = market === "both" && !body.ranking;
  if (!Array.isArray(rows) || !(rows.length || (dualSample && body.spot?.sample?.length)) ||
      !Array.isArray(oneNode)) throw new Error("No GPU rows to check.");
  if (!body.query || !(body.ranking ? validGpuRanking(body) :
    (dualSample || (validGpuRows(body.query, rows) && validGpuCosts(body, rows))) && validSpotCoverage(body, true))) {
    throw new Error("GPU rows do not match the workload, costs or provider counts.");
  }
  const spot = body.spot?.ranking ?? body.spot?.sample ?? [];
  const spotNodes = body.spot?.singleNode?.ranking ?? [];
  const pairs = body.matchedPairs ?? [];
  for (const row of [...rows, ...oneNode, ...spot, ...spotNodes, ...pairs.flatMap(p => [p.onDemand, p.spot])]) {
    const p = offers.get(row.instance);
    if (!p || p.currency !== "USD" || p.pricing !== row.market || (market !== "both" && row.market !== market) ||
        p.fresh !== true || p.in_stock !== true || p.reseller !== false || p.via !== null ||
        p.cloud_type !== "datacenter" || !p.price_per_hour || p.gpu_id.includes("-mig-") ||
        !Number.isSafeInteger(p.vram_gb) || p.vram_gb < 1 || !p.gpu_id.endsWith("-" + p.vram_gb + "gb")) {
      throw new Error("GPU offer absent or ineligible in source.");
    }
    const model = p.gpu_id.replace(/-\d+gb$/, "").replace(/^(a100|v100)-(pcie|sxm)$/, "$1-$2-" + p.vram_gb);
    const units = Math.ceil(gpus / p.gpu_count);
    const rate = Number((p.gpu_count * p.price_per_hour).toFixed(8));
    if (!matchesGpuModel(body.query.model, row) || p.vram_gb < (body.query.minVram ?? 0) ||
        (body.query.placement === "single_node" && units !== 1) ||
        row.providerId !== p.provider_id || row.provider !== p.provider_name ||
        row.sourceUrl !== new URL(p.provider_url).href || row.confirmedAt !== new Date(p.checked_at).toISOString() ||
        row.region !== (p.regions.length === 1 ? p.regions[0].id : null) ||
        (row.location !== undefined && (p.regions.length !== 1 || row.location !== p.regions[0].location)) ||
        row.model !== model || row.vramGb !== p.vram_gb || row.unitGpus !== p.gpu_count ||
        row.unit !== (p.gpu_count === 1 ? "per_gpu" : "per_node") ||
        row.usdPerGpuHour !== p.price_per_hour || row.unitUsdPerHour !== rate ||
        row.units !== units || row.billedGpus !== units * p.gpu_count ||
        row.totalUsd !== Number((units * rate * hours).toFixed(6))) throw new Error("GPU row differs from source or cost calculation.");
  }
  return { edition: body.edition, pricesAsOf: body.pricesAsOf, sourceSha256: file.sha256,
    rowsChecked: rows.length, alternativeRowsChecked: oneNode.length,
    ...(market === "both" && { spotRowsChecked: spot.length, spotAlternativeRowsChecked: spotNodes.length,
      matchedPairsChecked: pairs.length }),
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
  return verifyGpuOffers(body, await boundedSource(response, file.bytes, "GPU source larger than expected."));
}

async function boundedSource(response, limit, message) {
  const bytes = new Uint8Array(limit);
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > bytes.length) throw new Error(message);
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes.subarray(0, offset);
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

function validEventTime(value) {
  return typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::00(?:\.000)?)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value) &&
    !value.endsWith("-00:00") && Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10);
}

function validDailyZone(zone) {
  if (typeof zone !== "string" || zone.length > 64 || !/^(?:UTC|[A-Za-z]+(?:\/[A-Za-z0-9_+-]+){1,2})$/.test(zone)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

function validLocalHours(value) {
  return typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) &&
    value.slice(0, 5) !== value.slice(6);
}

function localHourCheck(range, timeZone) {
  if (!validLocalHours(range) || !validDailyZone(timeZone)) return null;
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
  const minutes = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  const [start, end] = range.split("-").map(minutes);
  const span = (end - start + 1440) % 1440;
  return hour => {
    const until = Date.parse(hour?.end);
    if (!Number.isFinite(until) || until % 3600000) return false;
    const offset = stamp => (minutes(clock.format(stamp)) - start + 1440) % 1440;
    const a = offset(until - 3600000);
    return a + 60 <= span && offset(until - 60000) === a + 59;
  };
}

function forecastLocationMatches(data, endpoint) {
  const q = endpoint.searchParams;
  const { station, place } = data ?? {};
  const zone = q.get("timezone") ?? (q.has("city") ? place?.timezone : "UTC");
  if (!validDailyZone(zone) || data?.dailyTimezone !== zone || !station?.id ||
      !Number.isFinite(station.distanceKm) || station.distanceKm < 0 || station.distanceKm > 50) return false;
  if (q.has("city")) {
    const country = q.get("country")?.toUpperCase();
    return place?.matches === 1 && !!place.name && (!country || place.country === (country === "UK" ? "GB" : country));
  }
  if (place != null) return false;
  if (q.has("station")) {
    const requested = q.get("station").toUpperCase();
    return station.distanceKm === 0 && (requested === station.id || requested === station.icao);
  }
  if (!q.has("lat") || !q.has("lon")) return false;
  return stationInRange(station, Number(q.get("lat")), Number(q.get("lon")), 50);
}

function stationInRange(station, lat, lon, maxKm) {
  const { latitude, longitude } = station;
  if (![lat, lon, latitude, longitude].every(Number.isFinite) || Math.max(Math.abs(lat), Math.abs(latitude)) > 90 ||
      Math.max(Math.abs(lon), Math.abs(longitude)) > 180) return false;
  // The station radius is checked before rounding to tenths of a km.
  const rad = Math.PI / 180;
  const a = Math.sin((latitude - lat) * rad / 2) ** 2 +
    Math.cos(lat * rad) * Math.cos(latitude * rad) * Math.sin((longitude - lon) * rad / 2) ** 2;
  const km = 12742 * Math.asin(Math.sqrt(Math.min(1, a)));
  return km <= maxKm && Math.abs(station.distanceKm - km) <= 0.050001;
}

function observationMatches(data, endpoint, preview) {
  const q = endpoint.searchParams;
  const obs = data?.observation;
  if (!q.has("requireObservation")) return obs === undefined;
  const s = obs?.station;
  const time = Date.parse(obs?.observedAt);
  if (q.get("requireObservation") !== "1" || !Number.isFinite(time) || !s?.id ||
      ![s.distanceKm, s.latitude, s.longitude].every(Number.isFinite) || s.distanceKm < 0 || s.distanceKm > 30 ||
      !obs.provider || !obs.source || !obs.provenance?.license) return false;
  if (preview) {
    const age = Date.now() - time;
    if (age < 0 || age >= 90 * 60000 || !Array.isArray(obs.fields) || !obs.fields.includes("tempC")) return false;
  } else if (!Number.isFinite(obs.measurements?.tempC)) return false;
  if (q.has("city")) return !!s.country && s.country === data.place?.country;
  if (q.has("station")) {
    const dwd = data.station;
    return !!dwd?.id && (!s.mosmix || s.mosmix === dwd.id) && (!s.icao || !dwd.icao || s.icao === dwd.icao) &&
      (s.mosmix === dwd.id || (s.icao && s.icao === dwd.icao)) &&
      stationInRange(s, dwd.latitude, dwd.longitude, 5);
  }
  return stationInRange(s, Number(q.get("lat")), Number(q.get("lon")), 30);
}

function forecastLimitsMatch(data, endpoint) {
  const q = endpoint.searchParams;
  if (data?.units !== (q.get("units") ?? undefined)) return false;
  if (data?.dailyCount !== (q.has("days") ? Number(q.get("days")) : undefined)) return false;
  if (data?.hourlyCount !== (q.has("hours") ? Number(q.get("hours")) : undefined)) return false;
  if (data?.limits?.localHours !== (q.get("localHours") ?? undefined) ||
      (q.has("localHours") && (!validLocalHours(q.get("localHours")) || (!q.has("city") && !q.has("timezone"))))) return false;
  const defaults = { durationHours: 2, maxPrecipPct: 25, maxWindKph: 20, minTempC: null, maxTempC: null };
  if (Object.entries(defaults).some(([k, v]) => data.limits?.[k] !== (q.has(k) ? Number(q.get(k)) : v))) return false;
  const duration = data.limits.durationHours;
  if (!Number.isInteger(duration) || duration < 1 || duration > 48) return false;
  const e = data?.event;
  if (!q.has("eventStart")) return e === undefined;
  if (!validEventTime(q.get("eventStart")) || typeof e?.matches !== "boolean") return false;
  const start = Date.parse(q.get("eventStart"));
  const hour = 3600000;
  const end = start + duration * hour;
  const from = Math.floor(start / hour) * hour;
  const until = Math.ceil(end / hour) * hour;
  const first = Date.parse(data.forecastStart);
  return from >= first && until <= first + 168 * hour && e.hours === (until - from) / hour &&
    e.start === new Date(start).toISOString() && e.end === new Date(end).toISOString() &&
    e.coveredFrom === new Date(from).toISOString() && e.coveredUntil === new Date(until).toISOString();
}

function dailySpanMatches(data, start, firstDate) {
  const count = data.dailyCount;
  if (!Number.isInteger(count) || count < 1 || count > 7 || !validDailyZone(data.dailyTimezone) ||
      utcDay(data.lastDate) !== firstDate + (count - 1) * 86400000) return false;
  // Group by the local date of each UTC hour's start, including DST and
  // fractional offsets. The first and last hours must bound complete dates.
  const date = new Intl.DateTimeFormat("sv-SE", { timeZone: data.dailyTimezone, calendar: "iso8601", numberingSystem: "latn" });
  const hour = 3600000;
  const from = start + data.remainingHoursToday * hour;
  const end = Date.parse(data.forecastEnd);
  return end > from && end % hour === 0 && date.format(from) === data.firstDate &&
    date.format(from - hour) !== data.firstDate && date.format(end - hour) === data.lastDate && date.format(end) !== data.lastDate;
}

function forecastSpanMatches(data) {
  const start = Date.parse(data?.forecastStart);
  if (!Number.isFinite(start) || start % 3600000 || data.currentHour?.end !== data.forecastStart) return false;
  if (data.hourlyCount !== undefined) {
    const count = data.hourlyCount;
    return Number.isInteger(count) && count >= 1 && count <= 48 && validDailyZone(data.dailyTimezone) &&
      Date.parse(data.forecastEnd) === start + count * 3600000 &&
      !["dailyCount", "daily", "dailyBasis", "event", "firstDate", "lastDate", "remainingToday",
        "remainingHoursToday", "todayDate", "windowDates"].some(key => Object.hasOwn(data, key));
  }
  const date = utcDay(data?.firstDate);
  return Number.isFinite(date) && Number.isInteger(data.remainingHoursToday) && data.remainingHoursToday >= 0 && data.remainingHoursToday <= 25 &&
    (data.dailyCount !== undefined ? dailySpanMatches(data, start, date) :
      Date.parse(data.forecastEnd) === start + 48 * 3600000 && utcDay(data.lastDate) === date + 6 * 86400000);
}

function checkedForecastCoverage({ fieldCoverage, event, firstDate, lastDate, todayDate, remainingHoursToday, dailyCount, hourlyCount }) {
  if (fieldCoverage === undefined && !hourlyCount) return; // Older servers make no field-level promise.
  const counts = (fields, hours) => {
    const entries = ["tempC", "windKph", "precipPct", "dewPointC", "humidityPct", "pressureHpa",
      "windDeg", "gustKph", "cloudPct", "precipMm", "weatherCode", "condition"].map(field => {
      const count = fields?.[field];
      if (!Number.isInteger(count) || count < 0 || count > hours ||
          (["tempC", "windKph", "precipPct"].includes(field) && count !== hours)) {
        throw new Error("Invalid forecast field coverage.");
      }
      return [field, count];
    });
    return Object.fromEntries(entries);
  };
  const dates = field => {
    const values = fieldCoverage?.daily?.[field];
    const start = !dailyCount && remainingHoursToday ? todayDate : firstDate;
    if (!Array.isArray(values) || values.length > 8 || !values.every((date, i) =>
      typeof date === "string" && Number.isFinite(utcDay(date)) && date >= start && date <= lastDate &&
      (!i || date > values[i - 1]))) throw new Error("Invalid daily forecast coverage.");
    return values;
  };
  if (!event && fieldCoverage?.eventHourly !== undefined) throw new Error("Unexpected event coverage.");
  if (dailyCount && fieldCoverage?.hourly !== undefined) throw new Error("Unexpected hourly coverage.");
  if (hourlyCount && fieldCoverage?.daily !== undefined) throw new Error("Unexpected daily coverage.");
  return {
    ...(!dailyCount && { hourly: counts(fieldCoverage?.hourly, hourlyCount ?? 48) }),
    ...(!hourlyCount && { daily: { totalPrecipMm: dates("totalPrecipMm"), maxGustKph: dates("maxGustKph") } }),
    ...(event && { eventHourly: counts(fieldCoverage.eventHourly, event.hours) }),
  };
}

function weatherUnitsMatch(data, preview = false) {
  if (!data || ![undefined, "metric", "imperial"].includes(data.units)) return false;
  const fahrenheit = c => Number((c * 1.8 + 32).toFixed(1));
  const mph = kph => Number((kph / 1.609344).toFixed(1));
  const inches = mm => Number((mm / 25.4).toFixed(3));
  const same = (obj, metric, imperial, convert) => data.units !== "imperial" ? !Object.hasOwn(obj, imperial) :
    obj[metric] === null ? obj[imperial] === null :
    Number.isFinite(obj[metric]) && obj[imperial] === convert(obj[metric]);
  const measurement = r => r && same(r, "tempC", "tempF", fahrenheit) && same(r, "windKph", "windMph", mph);
  const hour = r => measurement(r) && same(r, "dewPointC", "dewPointF", fahrenheit) &&
    same(r, "gustKph", "gustMph", mph) && same(r, "precipMm", "precipIn", inches);
  const window = r => r && same(r, "minTempC", "minTempF", fahrenheit) &&
    same(r, "maxTempC", "maxTempF", fahrenheit) && same(r, "maxWindKph", "maxWindMph", mph);
  const summary = r => window(r) && same(r, "maxGustKph", "maxGustMph", mph) &&
    same(r, "totalPrecipMm", "totalPrecipIn", inches);
  if (!hour(data.currentHour)) return false;
  if (preview) {
    if (!data.observation) return true;
    const fields = data.observation.fields;
    const imperial = data.units === "imperial";
    return Array.isArray(fields) && fields.includes("tempF") === imperial &&
      fields.includes("windMph") === (imperial && fields.includes("windKph"));
  }
  return (!data.hourly || Array.isArray(data.hourly) && data.hourly.every(hour)) &&
    (!data.windows || Array.isArray(data.windows) && data.windows.every(window)) &&
    (!data.daily || Array.isArray(data.daily) && data.daily.every(summary)) &&
    (!data.remainingToday || summary(data.remainingToday)) &&
    (!data.event || summary(data.event) && Array.isArray(data.event.hourly) && data.event.hourly.every(hour)) &&
    (!data.observation || measurement(data.observation.measurements));
}

export function checkWeatherPreview(preview, endpoint) {
  if (preview?.place?.kind === "station" && preview.place.matches > 1) {
    throw new Error("Multiple station matches. Preview the intended DWD station ID from place.choices before payment.");
  }
  if (preview?.place?.matches > 1) throw new Error("Multiple city matches. Preview the intended place.choices entry with --country, US state, coordinates or --station before payment.");
  if (endpoint && !forecastLocationMatches(preview, endpoint)) throw new Error("Station, location or daily time zone does not match the request.");
  if (!weatherUnitsMatch(preview, true)) throw new Error("Invalid weather unit conversion. No payment attempted.");
  if (endpoint && !observationMatches(preview, endpoint, true)) throw new Error("Missing, stale or mismatched station observation. No payment attempted.");
  if (endpoint && !forecastLimitsMatch(preview, endpoint)) throw new Error("Event or forecast limit does not match the request.");
  if (endpoint?.searchParams.get("requireWindow") === "1" && !(preview?.event?.matches ?? preview?.windowCount)) {
    throw new Error("No matching weather window. No payment attempted.");
  }
  const daily = preview?.dailyCount !== undefined;
  const hourly = preview?.hourlyCount !== undefined;
  if (!preview?.station?.id || !Number.isFinite(preview.station.distanceKm) || preview.station.distanceKm > 50 ||
      !Number.isFinite(preview.currentHour?.tempC) || preview.offer?.hours !== (daily ? 0 : preview.hourlyCount ?? 48) ||
      preview.offer?.days !== (hourly ? 0 : preview.dailyCount ?? 7) || !isHash(preview.edition) ||
      (daily ? preview.windowCount !== undefined || preview.event !== undefined :
        !Number.isSafeInteger(preview.windowCount) || preview.windowCount < 0) ||
      !forecastSpanMatches(preview) || (!hourly && Date.parse(preview.todayDate + "T00:00:00Z") !== Date.parse(preview.firstDate) - 86400000)) {
    throw new Error(daily ? "No usable daily forecast." : hourly ? "No usable hourly forecast." : "No usable 48-hour weather forecast.");
  }
  const fieldCoverage = checkedForecastCoverage(preview);
  if (!endpoint) return;
  checkCutoff(endpoint, preview);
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
  const { station, place, issuedAt, settleBefore, edition, forecastStart, forecastEnd, dailyTimezone,
    todayDate, remainingHoursToday, firstDate, lastDate, limits, windowCount, event, observation, offer } = preview;
  return { station, place, issuedAt, settleBefore, edition, forecastStart, forecastEnd, hours: offer.hours,
    ...(preview.units && { units: preview.units }),
    dailyTimezone, todayDate, remainingHoursToday, firstDate, lastDate, days: offer.days, limits, windowCount,
    ...(fieldCoverage && { fieldCoverage }),
    ...(event && { event }), ...(observation && { observation: { station: observation.station,
      provider: observation.provider, observedAt: observation.observedAt, fields: observation.fields } }) };
}

export function verifyWeather(body, expected) {
  if (!isHash(expected) || body?.edition !== expected || !weatherUnitsMatch(body)) return false;
  const { edition, ...data } = body;
  const hourlyOnly = data.hourlyCount !== undefined;
  if (hourlyOnly && !forecastSpanMatches(data)) return false;
  if (data.dailyCount !== undefined) {
    if (!forecastSpanMatches(data) || !Array.isArray(data.daily) || data.daily.length !== data.dailyCount ||
        ["windowCount", "windows", "hourly", "event", "remainingToday"].some(k => Object.hasOwn(data, k))) return false;
    const date = new Intl.DateTimeFormat("sv-SE", { timeZone: data.dailyTimezone, calendar: "iso8601", numberingSystem: "latn" });
    const hour = 3600000;
    let start = Date.parse(data.forecastStart) + data.remainingHoursToday * hour;
    for (const [i, day] of data.daily.entries()) {
      const end = Date.parse(day?.end);
      if (!Number.isSafeInteger(day?.hours) || day.hours < 1 || day.hours > 25 ||
          Date.parse(day.start) !== start || end !== start + day.hours * hour ||
          utcDay(day.date) !== utcDay(data.firstDate) + i * 86400000 ||
          date.format(start) !== day.date || date.format(end - hour) !== day.date ||
          ![day.minTempC, day.maxTempC, day.maxWindKph, day.maxHourlyPrecipPct].every(Number.isFinite)) return false;
      start = end;
    }
    return start === Date.parse(data.forecastEnd) && sha256(JSON.stringify(data)) === edition;
  }
  const limits = data.limits;
  const allowed = limits?.localHours === undefined ? () => true : localHourCheck(limits.localHours, data.dailyTimezone);
  if (!allowed) return false;
  const matches = h => [h?.precipPct, h?.windKph, h?.tempC].every(Number.isFinite) &&
    h.precipPct <= limits.maxPrecipPct && h.windKph <= limits.maxWindKph &&
    (limits.minTempC === null || h.tempC >= limits.minTempC) &&
    (limits.maxTempC === null || h.tempC <= limits.maxTempC) && allowed(h);
  const count = data.hourlyCount ?? 48;
  if (hourlyOnly || limits?.localHours) {
    if (!Array.isArray(data.hourly) || data.hourly.length !== count || !Array.isArray(data.windows) ||
        !Number.isInteger(limits?.durationHours) || limits.durationHours < 1 || limits.durationHours > 48) return false;
    if (hourlyOnly && !data.hourly.every(h => [h?.precipPct, h?.windKph, h?.tempC].every(Number.isFinite))) return false;
    const runs = [];
    let hours = 0;
    for (let i = 0; i <= count; i++) {
      if (i < count && matches(data.hourly[i])) { hours++; continue; }
      if (hours >= limits.durationHours) runs.push([i - hours, i, hours]);
      hours = 0;
    }
    const start = Date.parse(data.forecastStart);
    if (data.windows.length !== runs.length || !data.hourly.every((h, i) => Date.parse(h?.end) === start + (i + 1) * 3600000) ||
        !runs.every(([a, b, count], i) => data.windows[i]?.hours === count &&
          Date.parse(data.windows[i].start) === start + a * 3600000 && Date.parse(data.windows[i].end) === start + b * 3600000)) return false;
  }
  if (data.event !== undefined) {
    const e = data.event;
    if (!limits || !Array.isArray(e?.hourly) || e.hourly.length !== e.hours || e.hours < 1 || e.hours > 49 ||
        !e.hourly.every((h, i) => h && Date.parse(h.end) === Date.parse(e.coveredFrom) + (i + 1) * 3600000 &&
          [h.precipPct, h.windKph, h.tempC].every(Number.isFinite) &&
          h.matches === matches(h)) ||
        e.matches !== e.hourly.every(h => h.matches)) return false;
  }
  return Array.isArray(data.windows) && data.windowCount === data.windows.length &&
    data.hourly?.length === count && (hourlyOnly || data.daily?.length === 7) && sha256(JSON.stringify(data)) === edition;
}

const weatherReadUsage = "Use read weather --receipt <file> --request-sha256 <approved digest> " +
  "(--hours N [--offset N] | --days N [--offset N] | --date YYYY-MM-DD | --windows | --event | --observation).";

// The signed receipt is historical evidence. Never advance offsets with the
// wall clock or turn a missing date/measurement into a new purchase.
export function readWeather(receipt, { expectedRequestSha256, trustedKey, hours, days, date, offset, section } = {}) {
  if (!isHash(expectedRequestSha256) || [hours, days, date, section].filter(v => v !== undefined).length !== 1 ||
      (offset !== undefined && hours === undefined && days === undefined) ||
      (section !== undefined && !["windows", "event", "observation"].includes(section))) throw Error(weatherReadUsage);
  const proof = auditDelivery(receipt, { trustedKey, expectedRequestSha256 });
  const { body } = receipt;
  if (proof.path !== PRODUCTS.weather.path || !verifyWeather(body, proof.edition) || !forecastSpanMatches(body)) {
    throw Error("Expected a complete signed weather delivery matching the approved request.");
  }
  const { station, place, issuedAt, edition, dailyTimezone, limits, timing, provenance, dailyBasis } = body;
  const base = { savedForecast: true, freshnessChecked: false, requestSha256: proof.requestSha256,
    ...(body.units && { units: body.units }),
    edition, issuedAt, station, place, dailyTimezone, limits, timing, provenance };
  if (section) {
    if (body[section] == null) throw Error("The saved forecast does not include that section.");
    if (section === "observation") {
      return { savedObservation: true, freshnessChecked: false, requestSha256: proof.requestSha256,
        ...(body.units && { units: body.units }),
        edition, place, observation: body.observation };
    }
    return { ...base, [section]: body[section] };
  }
  if (date !== undefined) {
    const partial = body.remainingToday?.date === date;
    const day = partial ? body.remainingToday : body.daily?.find(row => row.date === date);
    if (!day) throw Error("Date outside saved coverage. Use the forecast's local date (YYYY-MM-DD).");
    return { ...base, dailyBasis, partial, day };
  }
  const hourly = hours !== undefined;
  const rows = hourly ? body.hourly : body.daily;
  if (!rows) throw Error(hourly ? "The saved daily forecast does not include hourly data." :
    "The saved hourly forecast does not include daily data.");
  const count = hourly ? hours : days;
  const start = offset === undefined ? 0 : offset;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) || count < 1 ||
      start + count > rows.length) throw Error("Requested range exceeds saved coverage (" + rows.length +
        (hourly ? " full hours" : " full days") + ") or is invalid.");
  const selected = rows.slice(start, start + count);
  if (!hourly) return { ...base, dailyBasis, offset: start, daily: selected };
  return { ...base, offset: start, start: start ? rows[start - 1].end : body.forecastStart,
    end: selected.at(-1).end, hourly: selected };
}

async function readWeatherFile(args) {
  const [fileFlag, file, hashFlag, expectedRequestSha256, flag, value, offsetFlag, offset] = args;
  if (fileFlag !== "--receipt" || !file || hashFlag !== "--request-sha256" || !isHash(expectedRequestSha256)) {
    throw Error(weatherReadUsage);
  }
  let choice;
  if (args.length === 5 && ["--windows", "--event", "--observation"].includes(flag)) {
    choice = { section: flag.slice(2) };
  } else if (args.length === 6 && flag === "--date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    choice = { date: value };
  } else if (["--hours", "--days"].includes(flag) && /^[1-9]\d?$/.test(value) &&
      (args.length === 6 || (args.length === 8 && offsetFlag === "--offset" && /^(0|[1-9]\d?)$/.test(offset)))) {
    choice = { [flag.slice(2)]: Number(value), offset: Number(offset ?? 0) };
  } else throw Error(weatherReadUsage);
  const bytes = await readBoundedFile(file, 1024 * 1024, "Expected one private weather receipt up to 1 MiB.");
  let receipt;
  try { receipt = JSON.parse(bytes.toString("utf8")); }
  catch { throw Error("Invalid weather receipt JSON. Keep the original file. Do not repurchase."); }
  return readWeather(receipt, { expectedRequestSha256, ...choice });
}

function repeatRow(row) {
  const { host, payments7d: n, payers7d: p, topPayments7d: k, repeatMin, repeatMax } = row ?? {};
  if (!isHost(host) || ![n, p, k].every(x => Number.isSafeInteger(x) && x > 0) || n > 10000 ||
      p > n || k > n - p + 1 || n > p * k || (n >= 20 && k * 2 >= n)) return false;
  const { estimatedPayers7d, settlements30d, buyers30d, volumeUsd30d, independent30d: review } = row;
  if (!Number.isSafeInteger(estimatedPayers7d) || estimatedPayers7d < 0 || estimatedPayers7d > p ||
      !Number.isSafeInteger(settlements30d) || !Number.isSafeInteger(buyers30d) ||
      buyers30d < 1 || buyers30d > settlements30d || !Number.isFinite(volumeUsd30d) || volumeUsd30d < 1 ||
      row.evidence !== "https://x402apis.com/api/v1/providers/" + host) return false;
  if (review !== null && (typeof review?.estimated !== "boolean" || !Number.isSafeInteger(review.buyers) ||
      review.buyers < 0 || review.buyers > buyers30d || !Number.isFinite(review.usd) ||
      review.usd < 0 || review.usd > volumeUsd30d)) return false;
  return repeatMin === (k === 1 ? 0 : Math.ceil((n - p) / (k - 1))) &&
    repeatMax === (k === 1 ? 0 : Math.min(p, n - p - k + 2));
}

function repeatOrdered(a, b) {
  if (a.repeatMin !== b.repeatMin) return a.repeatMin > b.repeatMin;
  const delta = a.topPayments7d * b.payments7d - b.topPayments7d * a.payments7d;
  return delta === 0 ? a.host < b.host : delta < 0;
}

function repeatCoverage(data) {
  const c = data?.coverage;
  const rejected = ["shared", "unmatched", "truncated", "invalid", "outdated", "concentrated"].map(k => c?.rejected?.[k]);
  return data?.view === "repeat" && c?.screened === 30 && c.minimumRows === 5 &&
    Number.isSafeInteger(c.qualified) && c.qualified >= 5 && c.qualified <= c.screened &&
    rejected.every(n => Number.isSafeInteger(n) && n >= 0) && rejected.reduce((n, v) => n + v, c.qualified) === c.screened &&
    Number.isSafeInteger(c.reviewed) && c.reviewed >= 0 && c.reviewed <= c.qualified;
}

export function checkMarketPreview(endpoint, preview) {
  const q = endpoint.searchParams;
  if (q.has("view") || preview?.view !== undefined) {
    const edition = preview?.edition, offer = preview?.offers?.[0], checksum = preview?.scoutChecksums?.repeat;
    if (endpoint.pathname !== "/api/x402-scout" || q.get("view") !== "repeat" || q.has("category") || q.has("service") ||
        !repeatCoverage(preview) || !isHash(edition) || !isHash(checksum) || q.has("edition") && q.get("edition") !== edition ||
        !Array.isArray(preview.offers) || preview.offers.length !== 1 || offer?.mcpTool !== "x402_scout" ||
        offer.protocol !== "x402" || offer.method !== "GET" || offer.usdc !== prices["x402-scout"] ||
        offer.benchmarkServices !== preview.coverage.qualified ||
        offer.path !== "/api/x402-scout?view=repeat&edition=" + edition || !Array.isArray(preview.sample) ||
        preview.sample.length !== 1 || !repeatRow(preview.sample[0]) ||
        offer.rankingRows !== Math.min(10, preview.coverage.qualified) || offer.additionalRows !== offer.rankingRows - 1) {
      throw new Error("Missing or inconsistent repeat payer preview. No payment attempted.");
    }
    checkCutoff(endpoint, preview);
    q.set("edition", edition);
    return checksum;
  }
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
  checkCutoff(endpoint, preview);
  const pinned = endpoint.searchParams.get("edition");
  if (pinned && pinned !== preview.edition) throw new Error("Edition changed. Inspect the free market preview before paying.");
  const scout = endpoint.pathname === "/api/x402-scout" && !service;
  const checksum = scout ? preview.scoutChecksums?.[category] : undefined;
  if (scout && !isHash(checksum)) throw new Error("Missing category scout checksum. Check the free preview before paying.");
  endpoint.searchParams.set("edition", preview.edition);
  return checksum;
}

export function verifyMarket(body, pin) {
  if (!isHash(pin?.edition) || body?.edition !== pin.edition || !Array.isArray(body.ranking)) return false;
  if (pin.view !== undefined || body.view !== undefined) {
    const { edition, ranking, ...rest } = body;
    return pin.action === "x402-scout" && pin.view === "repeat" && repeatCoverage(body) &&
      ranking.length === Math.min(10, body.coverage.qualified) && ranking.every(repeatRow) &&
      new Set(ranking.map(row => row.host)).size === ranking.length &&
      ranking.every((row, i) => !i || repeatOrdered(ranking[i - 1], row)) &&
      sha256(JSON.stringify({ ...rest, ranking })) === edition && sha256(JSON.stringify(body)) === pin.scoutSha256;
  }
  if (pin.action === "x402-scout") {
    const group = body.benchmark;
    return isHash(pin.scoutSha256) && typeof pin.category === "string" && group?.category === pin.category &&
      Number.isSafeInteger(group.qualified) && group.qualified > 0 && body.ranking.length === Math.min(group.qualified, 10) &&
      sha256(JSON.stringify(body)) === pin.scoutSha256;
  }
  const { edition, ...data } = body;
  return pin.action === "x402-market" && data.market?.category === "All" &&
    data.market.qualified === data.ranking.length && data.ranking.length > 0 && Array.isArray(data.categories) &&
    sha256(JSON.stringify(data)) === edition;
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
  if (endpoint.pathname === "/api/x402-scout" && endpoint.searchParams?.get("view") === "repeat" &&
      !endpoint.searchParams.has("edition")) {
    checkMarketPreview(endpoint, await previewMarket(endpoint.origin, fetchImpl, { view: "repeat" }));
  }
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
  const unpaidMarket = [PRODUCTS["x402-market"].path, PRODUCTS["x402-scout"].path].includes(endpoint.pathname);
  return { status: response.status, body: await readJsonResponse(response, { unpaidMarket }) };
}

function paymentUnits(maxUsdc) {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(String(maxUsdc));
  if (!match) throw new Error("Invalid payment limit or unsupported payment network.");
  return BigInt(match[1]) * 1000000n + BigInt((match[2] || "").padEnd(6, "0"));
}

export function paymentPolicy(maxUsdc, network = "eip155:8453") {
  if (!Object.hasOwn(USDC, network)) throw new Error("Invalid payment limit or unsupported payment network.");
  const maximum = paymentUnits(maxUsdc);
  return (version, offers) => offers.filter((offer) => {
    if (version !== 2 || offer?.network !== network || offer.scheme !== "exact" || typeof offer.asset !== "string" || offer.asset.toLowerCase() !== USDC[network]) return false;
    if (typeof offer.payTo !== "string" || !/^0x[0-9a-f]{40}$/i.test(offer.payTo)) return false;
    if (network === "eip155:8453" && offer.payTo.toLowerCase() !== BASE_RECEIVER) return false;
    if (typeof offer.amount !== "string" || !/^[1-9]\d{0,77}$/.test(offer.amount)) return false;
    return BigInt(offer.amount) > 0n && BigInt(offer.amount) <= maximum;
  });
}

// Inspect only FetchDelta's wire types and literal choices. Never compile patterns
// or follow references from a seller's schema. MCP numeric options also accept strings.
function advertisesOption(field, type, value) {
  const allows = part => part && typeof part === "object" &&
    (!Object.hasOwn(part, "const") || part.const === value) &&
    (!Object.hasOwn(part, "enum") || (Array.isArray(part.enum) && part.enum.includes(value)));
  if (!allows(field) || (field.type !== undefined && field.type !== type)) return false;
  if (field.anyOf === undefined) return field.type === type;
  return Array.isArray(field.anyOf) && field.anyOf.some(part => part?.type === type && allows(part));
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
  const schema = mcp ? input?.inputSchema :
    paymentRequired.extensions?.bazaar?.schema?.properties?.input?.properties?.queryParams;
  const pages = PRODUCTS[expected.pathname.slice(5)]?.maxUrls > 0;
  for (const [key, raw] of expected.searchParams) {
    // Targets are checked separately. Only page routes accept these two link markers.
    if (pages && (key === "url" || key === "previewJourney" || key === "cta")) continue;
    const type = key === "maxResultBytes" ? "integer" : mcp && key === "includeSource" ? "boolean" : "string";
    const value = type === "integer" ? Number(raw) : type === "boolean" ? raw === "1" : raw;
    if (advertisesOption(schema?.properties?.[key], type, value)) continue;
    const reason = key === "hours" && expected.pathname === PRODUCTS.weather.path ? "hourly forecasts" :
      key === "days" ? "daily forecasts" : key === "maxResultBytes" ? key :
      key === "evidence" ? "pricing evidence checks" : key === "productSha256" ? "product offer checks" :
      key.endsWith("Sha256") ? "the required change checks" : "a requested option";
    throw new Error("Quote does not advertise " + reason + ". No payment attempted.");
  }
}

// JS callers may pass a directory URL directly, bypassing buildEndpoint.
// Such a URL is useful to inspect prices, not to authorize a purchase.
function purchaseProduct(endpoint) {
  const action = endpoint.pathname.slice("/api/".length);
  const product = PRODUCTS[action];
  if (!Object.hasOwn(PRODUCTS, action) || product.path !== endpoint.pathname) throw new Error("Unknown paid operation.");
  if (product.maxUrls) pageTargets(action, endpoint.searchParams.getAll("url"));
  if (action === "weather" || action.startsWith("gpu-") || action.startsWith("x402-")) {
    buildEndpoint(endpoint.origin, action, [...endpoint.searchParams].flatMap(([key, value]) => ["--" + key, value]));
  }
  return product;
}

function purchasePolicy(endpoint, maxUsdc, network) {
  const product = purchaseProduct(endpoint);
  const budget = paymentPolicy(maxUsdc, network);
  const ceiling = paymentPolicy(product.price, network);
  return (version, offers) => ceiling(version, budget(version, offers));
}

// Read-only checks also recognize the exact pre-0.31 archive price. Never
// register this as a buyer policy: new signatures require today's ceiling.
function validRecordedPayment(product, { network, asset, amount, payTo }) {
  const legacy = product === PRODUCTS["gpu-history"] && amount === "2000000";
  return paymentPolicy(legacy ? "2.00" : product.price, network)(2, [
    { scheme: "exact", network, asset, amount, payTo },
  ]).length === 1;
}

function checkAuthorization(endpoint, paymentRequired, offer, mcp) {
  if (paymentRequired.error?.startsWith("Price only.")) throw Error("Price only. Request a quote for the specific target before signing.");
  checkPaymentResource(endpoint, paymentRequired, mcp);
  const { extra, maxTimeoutSeconds } = offer;
  if (extra?.name !== (offer.network === "eip155:8453" ? "USD Coin" : "USDC") ||
      extra.version !== "2" || (extra.assetTransferMethod ?? "eip3009") !== "eip3009" ||
      (extra.paymentFlow !== undefined && extra.paymentFlow !== "authorization") ||
      !Number.isInteger(maxTimeoutSeconds) || maxTimeoutSeconds < 1 || maxTimeoutSeconds > 300) {
    throw new Error("Expected a short-lived USDC transfer authorization.");
  }
}

// ERC-3009 AuthorizationUsed(address,bytes32) and ERC-20 Transfer(address,address,uint256).
const AUTH_USED = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

// A local approval identifies the job. The on-chain nonce identifies the attempt.
function matchesApproval(authorization, expectedRequestSha256) {
  return expectedRequestSha256 === undefined ||
    (isHash(expectedRequestSha256) && authorization?.requestSha256 === expectedRequestSha256);
}

// Reconcile a locally supplied RPC receipt. Matching event bytes cannot
// establish that the node is trustworthy, the block is final or delivery worked.
export function matchPaymentReceipt(attempt, rpc, { expectedRequestSha256 } = {}) {
  const a = attempt?.authorization;
  if (!matchesApproval(a, expectedRequestSha256)) {
    throw Error("Checkpoint does not match the approved request. Outcome unknown; do not retry.");
  }
  const tx = rpc?.jsonrpc === "2.0" && !rpc.error ? rpc.result : rpc;
  const lower = s => typeof s === "string" ? s.toLowerCase() : "";
  const hash = s => /^0x[0-9a-f]{64}$/.test(lower(s));
  const quantity = s => typeof s === "string" && /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/i.test(s);
  const address = s => /^0x[0-9a-f]{40}$/.test(lower(s)) && !/^0x0+$/.test(lower(s));
  const product = Object.values(PRODUCTS).find(p => p.path === a?.operation);
  if (!product || !address(a.from) || !address(a.to) || !hash(a.nonce) || typeof a.network !== "string" ||
      !Object.hasOwn(USDC, a.network) ||
      !validRecordedPayment(product, { network: a.network, asset: a.asset, payTo: a.to, amount: a.value })) {
    throw new Error("Missing or invalid FetchDelta authorization record.");
  }
  const mismatch = () => { throw new Error("No matching authorization and transfer. Outcome unknown; do not retry."); };
  if (tx?.status !== "0x1" || !hash(tx.transactionHash) || !hash(tx.blockHash) || !quantity(tx.blockNumber) ||
      (tx.chainId !== undefined && (!quantity(tx.chainId) || BigInt(tx.chainId) !== BigInt(a.network.slice(7)))) ||
      (attempt.payment && lower(attempt.payment.transaction) !== lower(tx.transactionHash)) ||
      !Array.isArray(tx.logs)) mismatch();
  const topic = addr => "0x" + lower(addr).slice(2).padStart(64, "0");
  const event = (log, signature, second, data) => log?.removed === false &&
    lower(log.address) === USDC[a.network] && lower(log.transactionHash) === lower(tx.transactionHash) &&
    lower(log.blockHash) === lower(tx.blockHash) && log.blockNumber === tx.blockNumber && quantity(log.logIndex) &&
    Array.isArray(log.topics) && log.topics.length === 3 && lower(log.topics[0]) === signature &&
    lower(log.topics[1]) === topic(a.from) && lower(log.topics[2]) === second && lower(log.data) === data;
  const used = tx.logs.filter(log => event(log, AUTH_USED, lower(a.nonce), "0x"));
  if (used.length !== 1) mismatch();
  const next = BigInt(used[0].logIndex) + 1n;
  const transfer = tx.logs.filter(log => quantity(log?.logIndex) && BigInt(log.logIndex) === next);
  if (transfer.length !== 1 || !event(transfer[0], TRANSFER, topic(a.to),
    "0x" + BigInt(a.value).toString(16).padStart(64, "0"))) mismatch();
  return { matched: true, ...(expectedRequestSha256 !== undefined && { requestCompared: true }),
    network: a.network, transaction: tx.transactionHash, blockHash: tx.blockHash,
    blockNumber: tx.blockNumber, amount: a.value, finalityChecked: false, deliveryChecked: false };
}

// Same identity for HTTP and MCP. Stable sorting preserves repeated URL
// order for multi-page requests without retaining targets in the checkpoint.
export function requestSha256(endpoint, qaPin) {
  const url = new URL(endpoint);
  url.searchParams.sort();
  if (url.pathname === PRODUCTS["data-qa"].path) {
    if (!isHash(qaPin?.recordSha256) || !isHash(qaPin.edition)) throw new Error("Missing card request pin.");
    return sha256(JSON.stringify(["POST", url.href, qaPin.recordSha256, qaPin.edition]));
  }
  return sha256(JSON.stringify(["GET", url.href]));
}

const receiptKey = Object.freeze({
  kty: "EC", crv: "P-256", x: "wdoDj0qchl7Zn-jpNJDCHLzGErz2q568OYOyeXeJazQ", y: "T_SNFj9rNdXn9UF6ZLaYA_VtUZ5rxco0rLZk11d8I0s",
});

// Independent of object insertion order, including private MCP attachments
// restored to the JSON body before the receipt file was written.
function sortedJson(value) {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(sortedJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + sortedJson(value[k])).join(",") + "}";
}

// No network calls. The signer is the seller, not the facilitator or the
// chain. A trusted RPC receipt can be checked separately against the attempt.
export function auditDelivery(receipt, { sample = false, trustedKey = receiptKey, expectedRequestSha256 } = {}) {
  const invalid = () => { throw Error("Delivery receipt did not verify. Keep the original file. Do not repurchase."); };
  const { deliveryJws, body, payment, status, authorization: a } = receipt || {};
  const { crv, kty, x, y } = trustedKey;
  const kid = createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
  if (typeof deliveryJws !== "string" || deliveryJws.length > 3072 || crv !== "P-256" || kty !== "EC" ||
      !body || typeof body !== "object" || Array.isArray(body) || receipt.deliveryError) invalid();
  const [header, payload, sig] = deliveryJws.split(".");
  const encode = v => Buffer.from(JSON.stringify(v)).toString("base64url");
  const signature = Buffer.from(sig ?? "", "base64url");
  const input = header + "." + payload;
  if (header !== encode({ alg: "ES256", typ: "fetchdelta-receipt+jws", kid }) ||
      signature.length !== 64 || deliveryJws !== input + "." + signature.toString("base64url") ||
      !verify("sha256", Buffer.from(input), {
        key: createPublicKey({ format: "jwk", key: { crv, kty, x, y } }), dsaEncoding: "ieee-p1363",
      }, signature)) invalid();
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  const { iss, v, method, path, requestSha256: request, network, asset, amount, payTo,
    asOf, edition, bodySha256, settleBefore, submittedAt, settledAt, transaction } = claims;
  const product = Object.values(PRODUCTS).find(p => p.path === path);
  const main = trustedKey === receiptKey;
  const until = dataCutoff(path, body);
  if (payload !== encode(claims) || v !== 1 || !product || method !== (product.method || "GET") ||
      (main && (iss !== "https://fetchdelta.com" || network !== "eip155:8453")) ||
      !validRecordedPayment(product, { network, asset, amount, payTo }) ||
      !isHash(request) || (expectedRequestSha256 !== undefined && request !== expectedRequestSha256) ||
      (method === "POST" && request !== requestSha256(new URL(path, iss), body)) ||
      !Array.isArray(asOf) || !asOf.length || !asOf.every(t => typeof t === "string" && Number.isFinite(Date.parse(t))) ||
      (until === null ? settleBefore !== null : !Number.isFinite(until) || settleBefore !== new Date(until).toISOString()) ||
      status !== claims.status || !(status === 200 || status === 202 && path === "/api/page-watch-30d") ||
      edition !== (body.edition ?? null) || (edition !== null && !isHash(edition)) ||
      bodySha256 !== sha256(sortedJson(body))) invalid();
  if (sample) {
    if (claims.sample !== true || receipt.synthetic !== true || payment || a ||
        transaction !== undefined || submittedAt !== undefined || settledAt !== undefined) invalid();
  } else {
    if (claims.attemptSha256 !== undefined || a?.recoverable) {
      if (!isHash(claims.attemptSha256) || (a && (!/^0x[0-9a-f]{40}$/i.test(a.from) ||
          !/^0x[0-9a-f]{64}$/i.test(a.nonce) ||
          claims.attemptSha256 !== sha256([network, a.from.toLowerCase(), a.nonce.toLowerCase()].join(":"))))) invalid();
    }
    if (receipt.synthetic || claims.sample !== undefined || !payment || payment.success !== true ||
        typeof transaction !== "string" || !/^0x[0-9a-f]{64}$/.test(transaction) ||
        typeof payment.transaction !== "string" || transaction !== payment.transaction.toLowerCase() ||
        payment.network !== network || !Number.isFinite(Date.parse(settledAt)) || !Number.isFinite(Date.parse(submittedAt)) ||
        new Date(submittedAt).toISOString() !== submittedAt || submittedAt > settledAt ||
        (settleBefore && submittedAt >= settleBefore) ||
        new Date(settledAt).toISOString() !== settledAt ||
        (payment.amount !== undefined && payment.amount !== amount) ||
        (a !== undefined && (!a || a.network !== network || a.operation !== path || a.requestSha256 !== request ||
          a.value !== amount || a.to?.toLowerCase() !== payTo || a.asset?.toLowerCase() !== asset ||
          (payment.payer && a.from?.toLowerCase() !== payment.payer.toLowerCase())))) invalid();
  }
  return { signatureValid: true, sellerStatement: true, sample, method, path, network, amount, asset, payTo,
    status, asOf, settleBefore, edition, requestSha256: request, requestCompared: expectedRequestSha256 !== undefined,
    bodySha256, ...(!sample && { transaction, submittedAt, settledAt }), finalityChecked: false, kid };
}

// Check the fully pinned request, after free previews but before the wallet
// or receipt file is touched. Price and network limits still apply separately.
export function checkRequestPin(endpoint, qaPin, expectedRequestSha256) {
  if (expectedRequestSha256 !== undefined &&
      (!isHash(expectedRequestSha256) || expectedRequestSha256 !== requestSha256(endpoint, qaPin))) {
    throw new Error("Request does not match the prepared requestSha256. No payment attempted.");
  }
}

export function purchaseArgs(mode, args, action) {
  const summary = args.at(-1) === "--summary-only";
  if (summary) args = args.slice(0, -1);
  const index = args.findIndex(v => v === "--receipt" || v === "--request-sha256");
  if (args.includes("--summary-only") || (summary &&
      (mode !== "pay" || !["resolve", "weather"].includes(action) || index < 0 || !args.includes("--receipt")))) {
    throw new Error("Use --summary-only once after --receipt <file> on pay resolve or pay weather.");
  }
  if (index < 0) return { urls: args };
  const options = { urls: args.slice(0, index) };
  for (let i = index; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (mode === "pay" && flag === "--request-sha256" && !options.expectedRequestSha256 && isHash(value)) {
      options.expectedRequestSha256 = value;
    } else if (mode === "pay" && flag === "--receipt" && !options.receiptPath && value && !value.startsWith("--")) {
      options.receiptPath = value;
    } else {
      throw new Error("Only pay accepts --request-sha256 <64 lowercase hex> and --receipt <file>, once each at the end.");
    }
  }
  if (summary && action === "weather" && !options.expectedRequestSha256) {
    throw Error("Weather --summary-only requires --request-sha256 <approved digest from prepare>.");
  }
  if (summary) options.summary = true;
  return options;
}

export function pageReceiptSummary(receipt, receiptPath) {
  return { receiptFile: receiptPath, status: receipt.status, transaction: receipt.payment.transaction,
    markdownSha256: receipt.body.markdownSha256, totalChars: receipt.body.markdown?.length,
    ...(receipt.previewTableSha256 && { tableSha256: receipt.body.tableSha256, tableCount: receipt.body.tables.length }) };
}

export function purchaseSummary(action, receipt, receiptPath) {
  if (action === "resolve") return pageReceiptSummary(receipt, receiptPath);
  if (action !== "weather") throw Error("Unsupported receipt summary.");
  const { edition, issuedAt, forecastStart, forecastEnd, dailyTimezone, firstDate, lastDate } = receipt.body;
  return { receiptFile: receiptPath, status: receipt.status, edition, issuedAt, forecastStart, forecastEnd,
    dailyTimezone, ...(receipt.body.hourlyCount ? { hourlyCount: receipt.body.hourlyCount } : { firstDate, lastDate }) };
}

// A signed request can settle even when the response never reaches us. Sync
// its correlation fields before releasing the signature, then replace the
// pending record only once we have a complete receipt on the same filesystem.
export async function reserveReceipt(path, recovery) {
  if (!path) return null;
  const file = await open(path, "wx", 0o600);
  return {
    async checkpoint(operation, network, { domain, message }, requestHash) {
      const { from, to, value, validAfter, validBefore, nonce } = message;
      this.authorization = { operation, requestSha256: requestHash, network, asset: domain.verifyingContract,
        from, to, value: String(value), validAfter: String(validAfter), validBefore: String(validBefore), nonce };
      if (recovery) this.authorization.recoverable = true;
      await file.writeFile(JSON.stringify({ settlement: "unknown", authorization: this.authorization, recovery }, null, 2) + "\n");
      await file.sync();
    },
    async save(receipt) {
      const temp = path + "." + randomUUID() + ".tmp";
      const next = await open(temp, "wx", 0o600);
      try {
        try {
          // A damaged delivery is still a recovery checkpoint. Indentation
          // can expand a valid server-sized body beyond the reader's limit.
          const pending = recovery && receipt.deliveryError;
          const saved = JSON.stringify({ ...receipt, authorization: this.authorization,
            ...(pending && { recovery }) }, null, pending ? 0 : 2) + "\n";
          if (pending && Buffer.byteLength(saved) > checkpointLimit) throw Error("Oversized checkpoint");
          await next.writeFile(saved);
          await next.sync();
        } finally {
          await next.close();
        }
        const reserved = await file.stat({ bigint: true });
        const current = await lstat(path, { bigint: true });
        if (reserved.ino !== current.ino || reserved.dev !== current.dev) throw new Error("Receipt path changed.");
        await rename(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => {});
        throw error;
      }
    },
    close: () => file.close(),
  };
}

// Pass only the typed-data capability to the SDK, never a wallet's transaction methods.
export async function createBuyer(endpoint, { signer, privateKey, maxUsdc, network = "eip155:8453", qaPin }, mcp = false, file) {
  if (signer != null && privateKey != null) throw new Error("Supply either signer or privateKey, not both.");
  const policy = purchasePolicy(endpoint, maxUsdc, network);
  const requestHash = file && requestSha256(endpoint, qaPin);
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
    async signTypedData(data) {
      if (signed || data.primaryType !== "TransferWithAuthorization") throw new Error("Unexpected payment signature request.");
      signed = true;
      const signature = await signer.signTypedData(data);
      if (file) await file.checkpoint(endpoint.pathname, network, data, requestHash);
      return signature;
    },
  });
  return new x402Client().register(network, scheme).registerPolicy(policy)
    .onBeforePaymentCreation(({ paymentRequired, selectedRequirements }) =>
      checkAuthorization(endpoint, paymentRequired, selectedRequirements, mcp));
}

// A successful settlement and a usable result are separate facts. Preserve
// the private receipt even if the returned edition, archive or token is bad.
function validWatchProduct(row, url, pin) {
  return verifyProductOffers({ ...row, url, finalUrl: url, status: 200 }, pin) &&
    row.product.offers.every(o => o.availability && (o.variant || o.sku));
}

function validWatchActivation(endpoint, { body, status }) {
  const { watch, access, initialResults } = body;
  const urls = endpoint.searchParams.getAll("url");
  return body.ok === true && body.product === "page-watch-30d" &&
    typeof watch?.id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(watch.id) &&
    watch.statusUrl === endpoint.origin + "/api/page-watch-30d/" + watch.id &&
    (status === 200 && watch.status === "active" || status === 202 && watch.status === "pending") &&
    watch.cadence === "daily" && watch.durationDays === 30 &&
    watch.mode === (endpoint.searchParams.has("productSha256") ? "product" : undefined) &&
    access?.scheme === "Bearer" && access.authorization === "Bearer " + access.token &&
    Array.isArray(watch.urls) && watch.urls.length === urls.length &&
    Array.isArray(initialResults) && initialResults.length === urls.length && urls.every((url, i) =>
      watch.urls[i] === url && initialResults[i]?.url === url && initialResults[i].ok === true &&
      initialResults[i].baselineCreated === true && initialResults[i].hasChanges === false);
}

export function verifyProductWatch({ body, previewProductWatch: pins }) {
  const { watch, initialResults } = body || {};
  return watch?.mode === "product" && ["active", "pending"].includes(watch.status) && watch.cadence === "daily" &&
    watch.durationDays === 30 && Array.isArray(pins) && pins.length > 0 && pins.length <= 5 &&
    Array.isArray(initialResults) && initialResults.length === pins.length &&
    Array.isArray(watch.urls) && watch.urls.length === pins.length && pins.every((pin, i) => {
      const row = initialResults[i];
      return pin?.url === watch.urls[i] && row?.url === pin.url && row.ok === true && row.baselineCreated === true &&
        row.hasChanges === false && validWatchProduct(row, pin.url, pin.productSha256);
    });
}

const watchOffer = (rows, item) => rows.find(o => o.sku === item?.sku && o.variant === item?.variant);
const watchTime = v => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;

function validOmissions(comparison, offers, failures) {
  if (comparison === undefined) return true; // Network errors have no comparable declaration.
  if (comparison?.status !== "incomparable" || comparison.source !== "json-ld" || comparison.baseline !== "stale") return false;
  const { reason, missing } = comparison;
  if (reason !== "missing-offers") return missing === undefined && ["currency-changed", "identity-changed"].includes(reason);
  if (!Array.isArray(missing) || !missing.length || missing.length >= offers.length) return false;
  const remaining = new Set(offers);
  return missing.every(m => remaining.delete(watchOffer(offers, m)) && Number.isSafeInteger(m.consecutiveOmissions) &&
    m.consecutiveOmissions > 0 && m.consecutiveOmissions <= failures);
}

// Walk each page's changes back from its last good declarations. With 50
// events retained, the oldest edge may no longer be the activation.
function validProductHistory(initial, item, row, watch) {
  const last = row.ok ? row : item.lastGoodProduct;
  const { url, consecutiveFailures: failures } = item;
  if (!validWatchProduct(last, url, last?.productSha256) || last.product.name !== initial.product.name ||
      item.lastCheckedAt !== watch.lastRunAt || item.lastError !== row.error || typeof row.hasChanges !== "boolean" ||
      !Number.isSafeInteger(failures) || failures < 0 || row.ok !== (failures === 0)) return false;
  const offers = last.product.offers;
  const original = initial.product.offers;
  if (offers.length !== original.length || !offers.every(o => {
    const first = watchOffer(original, o);
    return first?.name === o.name && first.currency === o.currency;
  })) return false;
  if (row.ok) {
    if (row.error !== null || item.lastGoodProduct !== undefined || row.comparison !== undefined ||
        !Array.isArray(row.productChanges) || row.hasChanges !== !!row.productChanges.length) return false;
  } else if (typeof row.error !== "string" || row.hasChanges || row.product !== undefined || row.productSha256 !== undefined ||
      row.productChanges !== undefined || !validOmissions(row.comparison, offers, failures)) return false;

  const history = watch.events.filter(e => e.url === url);
  const latest = history[0];
  const lastChange = history.findIndex(e => e.type === "changed");
  if (lastChange >= 0) {
    if (history[lastChange].at !== item.lastChangedAt) return false;
  } else if (item.lastChangedAt !== null && watch.events.length < 50) return false;
  const consecutiveErrors = lastChange < 0 ? history.length : lastChange;
  if (failures > consecutiveErrors && (lastChange >= 0 || watch.events.length < 50)) return false;
  if (!row.ok || row.hasChanges) {
    if (latest?.at !== watch.lastRunAt || latest.type !== (row.ok ? "changed" : "error") ||
        latest.error !== row.error || !isDeepStrictEqual(latest.productChanges, row.productChanges)) return false;
  } else if (latest?.at === watch.lastRunAt) return false;
  const state = offers.map(o => ({ ...o }));
  for (const event of history) {
    if (event.type === "error") {
      if (event.productChanges !== undefined || typeof event.error !== "string") return false;
      continue;
    }
    const changes = event.productChanges;
    if (event.type !== "changed" || event.error !== null || !Array.isArray(changes) ||
        !changes.length || changes.length > offers.length) return false;
    const untouched = new Set(state);
    for (const change of changes) {
      const current = watchOffer(state, change);
      if (!untouched.delete(current) || change.currency !== current.currency ||
          !offerAmount(change.priceAfter) || Number(change.priceAfter) !== Number(current.price) ||
          change.availabilityAfter !== current.availability || !offerAmount(change.priceBefore) ||
          !availabilityStates.has(change.availabilityBefore) ||
          (Number(change.priceBefore) === Number(current.price) && change.availabilityBefore === current.availability)) return false;
      current.price = change.priceBefore;
      current.availability = change.availabilityBefore;
    }
  }
  return watch.events.length === 50 || state.every(o => {
    const first = watchOffer(original, o);
    return Number(o.price) === Number(first.price) && o.availability === first.availability;
  });
}

export function checkWatchPoll(receipt, status) {
  if (!receipt.previewProductWatch && receipt.body.watch.mode !== "product") return status;
  const { watch } = status || {}, saved = receipt.body.watch;
  if (!verifyProductWatch(receipt) || status?.ok !== true || status.product !== "page-watch-30d" ||
      !watch || watch.id !== saved.id || watch.mode !== "product" || watch.cadence !== saved.cadence ||
      watch.createdAt !== saved.createdAt || watch.expiresAt !== saved.expiresAt ||
      !["active", "expired"].includes(watch.status) || !watchTime(watch.lastRunAt) ||
      !watchTime(saved.createdAt) || !watchTime(saved.expiresAt) || watch.lastRunAt < saved.createdAt ||
      watch.lastRun?.checkedAt !== watch.lastRunAt || watch.lastRun.checkedUrls !== saved.urls.length ||
      !Array.isArray(watch.events) || watch.events.length > 50 ||
      !watch.events.every((e, i) => saved.urls.includes(e?.url) && watchTime(e.at) &&
        e.at <= (i ? watch.events[i - 1].at : watch.lastRunAt) && e.at >= saved.createdAt) ||
      !Array.isArray(watch.urls) || watch.urls.length !== saved.urls.length ||
      !Array.isArray(watch.lastResults) || watch.lastResults.length !== saved.urls.length ||
      watch.lastRun.failedUrls !== watch.lastResults.filter(r => r?.ok === false).length ||
      watch.lastRun.changedUrls !== watch.lastResults.filter(r => r?.hasChanges === true).length ||
      !saved.urls.every((url, i) => {
        const row = watch.lastResults[i], item = watch.urls[i];
        return row?.url === url && item?.url === url && typeof row.ok === "boolean" &&
          validProductHistory(receipt.body.initialResults[i], item, row, watch);
      })) throw new Error("Invalid product watch status. Keep the receipt and do not repurchase.");
  return status;
}

// Compare the latest declaration to the pinned activation, not to the
// last event. A failed page has no current offers, including its siblings.
export function readProductWatch(receipt, status) {
  if (!receipt || receipt.deliveryError || !receipt.previewProductWatch || !receipt.body?.watch) {
    throw Error("Missing product watch. Keep the receipt and do not repurchase.");
  }
  const { watch } = checkWatchPoll(receipt, status);
  const pages = receipt.body.initialResults.map((initial, i) => {
    const row = watch.lastResults[i];
    const offers = initial.product.offers.map(first => {
      const { sku, variant, currency } = first;
      const current = row.ok ? watchOffer(row.product.offers, first) : null;
      const omitted = watchOffer(row.comparison?.missing ?? [], first);
      return {
        sku, variant, currency, activation: { price: first.price, availability: first.availability },
        latest: current && { price: current.price, availability: current.availability, priceValidUntil: current.priceValidUntil },
        changedOnLastCheck: row.ok ? !!watchOffer(row.productChanges, first) : null,
        sinceActivation: current && { priceChanged: Number(current.price) !== Number(first.price),
          availabilityChanged: current.availability !== first.availability },
        ...(omitted && { consecutiveOmissions: omitted.consecutiveOmissions }),
      };
    });
    return { page: i + 1, fetchedAt: row.ok ? row.fetchedAt : null, comparable: row.ok,
      ...(!row.ok && { reason: row.comparison?.reason ?? "check-failed" }), offers };
  });
  return { watchStatus: watch.status, checkedAt: watch.lastRunAt, eventWindowFull: watch.events.length === 50,
    pages, note: "Offline consistency only. Poll results are unsigned. Page declarations at fetch time, not live stock or selector checks. Null means unknown. Do not act on omissions." };
}

function readProductWatchSample(data) {
  const body = data?.example_output, input = data?.paid?.example_input;
  if (data?.sample !== true || data.synthetic !== true || data.tool !== "page-watch-30d" ||
      !body || !input || !data.example_status || !data.example_incomparable ||
      data.output_sha256 !== sha256(JSON.stringify(body)) ||
      data.status_sha256 !== sha256(JSON.stringify(data.example_status)) ||
      data.incomparable_sha256 !== sha256(JSON.stringify(data.example_incomparable))) {
    throw Error("Expected the complete synthetic product-watch example.");
  }
  const receipt = { body, previewProductWatch: [input] };
  return { sample: true, changed: readProductWatch(receipt, data.example_status),
    incomparable: readProductWatch(receipt, data.example_incomparable) };
}

export async function finishPurchase(endpoint, receipt, file, deliveryError, expectedComparison, qaPin, authorization = file?.authorization) {
  const { payment, body } = receipt;
  const tx = payment?.transaction;
  if (payment?.success !== true || typeof tx !== "string" || !/^0x[0-9a-f]{64}$/i.test(tx)) {
    throw new Error("The server did not confirm settlement. Do not retry an uncertain payment.");
  }
  const edition = endpoint.searchParams.get("edition");
  if (qaPin) receipt.previewQa = qaPin;
  if (endpoint.pathname === "/api/diff" && endpoint.searchParams.has("markdownSha256")) {
    receipt.previewDiff = {
      url: endpoint.searchParams.get("url"), previousHash: endpoint.searchParams.get("sinceSha256"),
      currentHash: endpoint.searchParams.get("markdownSha256"),
    };
  }
  if (endpoint.pathname === "/api/x402-scout" && endpoint.searchParams.has("service")) {
    receipt.previewSeller = { service: endpoint.searchParams.get("service"), edition };
  } else if (endpoint.pathname === "/api/x402-scout") {
    receipt.previewMarket = {
      action: "x402-scout", edition, scoutSha256: expectedComparison,
      ...(endpoint.searchParams.has("view") ? { view: endpoint.searchParams.get("view") } :
        { category: endpoint.searchParams.get("category") || "All" }),
    };
  } else if (endpoint.pathname === "/api/x402-market") {
    receipt.previewMarket = { action: "x402-market", edition };
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("tableSha256")) {
    receipt.previewTableSha256 = endpoint.searchParams.get("tableSha256");
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("companySha256")) {
    receipt.previewCompanySha256 = endpoint.searchParams.get("companySha256");
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("productSha256")) {
    receipt.previewProductSha256 = endpoint.searchParams.get("productSha256");
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("publicationSha256")) {
    receipt.previewPublicationSha256 = endpoint.searchParams.get("publicationSha256");
  }
  if (endpoint.pathname === "/api/page-watch-30d" && endpoint.searchParams.has("productSha256")) {
    const pins = endpoint.searchParams.get("productSha256").split(",");
    receipt.previewProductWatch = endpoint.searchParams.getAll("url").map((url, i) => ({ url, productSha256: pins[i] }));
    if (!verifyProductWatch(receipt)) deliveryError ||= "Product watch does not match previewed offers";
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("markdownSha256")) {
    receipt.previewMarkdownSha256 = endpoint.searchParams.get("markdownSha256");
  }
  if (endpoint.pathname === "/api/resolve" && endpoint.searchParams.has("sourceSha256")) {
    receipt.previewSourceSha256 = endpoint.searchParams.get("sourceSha256");
    if (endpoint.searchParams.has("includeSource")) receipt.includeSource = true;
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
  } else if (receipt.previewMarket && !verifyMarket(body, receipt.previewMarket)) {
    deliveryError ||= "Market report does not match the preview";
  } else if (receipt.previewDiff && (body.url !== receipt.previewDiff.url || body.currentHash !== receipt.previewDiff.currentHash ||
      (receipt.previewDiff.previousHash && (body.previousHash !== receipt.previewDiff.previousHash || body.previousHash === body.currentHash ||
        body.baselineCreated !== false || body.hasChanges !== true)))) {
    deliveryError ||= "Diff does not match the requested versions";
  } else if (endpoint.pathname === "/api/weather" && (!verifyWeather(body, edition) || !forecastLocationMatches(body, endpoint) ||
      !forecastLimitsMatch(body, endpoint) || !observationMatches(body, endpoint, false) ||
      (endpoint.searchParams.has("requireWindow") && !(body.event?.matches ?? body.windowCount)))) {
    deliveryError ||= "Forecast does not match the preview";
  } else if (receipt.previewSourceSha256 && !sourceMatches(body, receipt.previewSourceSha256, endpoint.searchParams.get("url"))) {
    deliveryError ||= "Source does not match the preview";
  } else if (receipt.includeSource && !checkedSource(body)) {
    deliveryError ||= "Source attachment missing or inconsistent with the preview";
  } else if (receipt.previewMarkdownSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyMarkdown(body, receipt.previewMarkdownSha256))) {
    deliveryError ||= "Markdown does not match the preview";
  } else if (receipt.previewPublicationSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyPublication(body, receipt.previewPublicationSha256))) {
    deliveryError ||= "Publication does not match the preview";
  } else if (receipt.previewCompanySha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyCompanyProfile(body, receipt.previewCompanySha256))) {
    deliveryError ||= "Company profile does not match the preview";
  } else if (receipt.previewProductSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyProductOffers(body, receipt.previewProductSha256))) {
    deliveryError ||= "Product offers do not match the preview";
  } else if (receipt.previewTableSha256 && (body.url !== endpoint.searchParams.get("url") ||
      !verifyTables(body, receipt.previewTableSha256))) {
    deliveryError ||= "Tables do not match the preview";
  } else if (endpoint.pathname === "/api/pricing-snapshot" &&
      !verifyPriceEvidence(body, receipt.previewEvidence, receipt.previewUrls)) {
    deliveryError ||= "Pricing evidence does not match the preview";
  } else if (endpoint.pathname === "/api/gpu-history") {
    try { decodeGpuArchive(body, edition); } catch { deliveryError ||= "GPU archive verification failed"; }
  } else if (endpoint.pathname === "/api/gpu-index" &&
      !verifyGpuIndex(body, expectedComparison, endpoint.searchParams.get("date"))) {
    deliveryError ||= "GPU index does not match the selected date and preview";
  } else if (endpoint.pathname === "/api/gpu-series" &&
      (body.model !== endpoint.searchParams.get("model") || !verifyGpuSeries(body, expectedComparison))) {
    deliveryError ||= "GPU series does not match the preview";
  } else if (endpoint.pathname === "/api/gpu-prices" &&
      (!matchesGpuWorkload(endpoint, body, body.ranking) || body.providers < 2 || body.ranking.length !== body.providers)) {
    deliveryError ||= "GPU comparison does not match the requested workload";
  } else if (endpoint.pathname === "/api/gpu-prices" && !verifyGpuComparison(body, expectedComparison)) {
    deliveryError ||= "GPU comparison checksum differs from the preview";
  } else if (endpoint.pathname === "/api/gpu-prices" && !validGpuRanking(body)) {
    deliveryError ||= "GPU comparison has inconsistent rates, totals or provider rankings";
  } else if (endpoint.pathname === "/api/page-watch-30d" &&
      (typeof body.access?.token !== "string" || !/^[0-9a-f]{64}$/i.test(body.access.token))) {
    deliveryError ||= "Paid watch response has no valid access token";
  } else if (authorization?.recoverable && endpoint.pathname === "/api/page-watch-30d" &&
      !validWatchActivation(endpoint, receipt)) {
    deliveryError ||= "Watch activation does not match the purchase";
  }
  if (!deliveryError && authorization?.recoverable && (endpoint.pathname === "/api/resolve"
    ? body.status !== 200 || body.finalUrl !== endpoint.searchParams.get("url")
    : receipt.previewUrls?.some((url, i) => body.sources[i]?.source?.finalUrl !== url))) {
    deliveryError = "Recovery requires direct pages";
  }
  if (!deliveryError && endpoint.origin === "https://fetchdelta.com" && endpoint.pathname === "/api/resolve") {
    try { auditPageObservation(body, endpoint.searchParams.get("url")); }
    catch { deliveryError = "Missing or invalid signed page observation"; }
  }
  if (!deliveryError && endpoint.origin === "https://fetchdelta.com" && "deliveryJws" in receipt) {
    try {
      auditDelivery({ ...receipt, authorization },
        { expectedRequestSha256: requestSha256(endpoint, qaPin) });
    } catch { deliveryError = "Missing or invalid signed delivery receipt"; }
  }
  if (expectedComparison && endpoint.pathname.startsWith("/api/gpu-")) {
    if (endpoint.pathname === "/api/gpu-series") receipt.previewSeriesSha256 = expectedComparison;
    else if (endpoint.pathname === "/api/gpu-index") receipt.previewIndexSha256 = expectedComparison;
    else receipt.previewComparisonSha256 = expectedComparison;
  }
  if (deliveryError) {
    receipt.deliveryError = deliveryError;
    if (edition) receipt.expectedEdition = edition;
  }
  if (file) {
    try {
      if (file.save) await file.save(receipt);
      else {
        await file.writeFile(JSON.stringify(receipt, null, 2) + "\n");
        await file.sync();
      }
    } catch (error) {
      const disk = ["ENOSPC", "EDQUOT"].includes(error?.code) ? " Insufficient disk space." : "";
      throw new Error(`Could not save the receipt for transaction ${tx}.${disk} Keep the original file. Do not repurchase.`);
    }
  }
  if (deliveryError) throw new Error(`${deliveryError}. Transaction ${tx}. Do not repurchase.`);
  return receipt;
}

export function checkRecoveryPreview(page, url, recoverable) {
  if (recoverable && (page?.status !== 200 || page.url !== url || page.finalUrl !== url)) {
    throw Error("Recovery needs direct HTTPS 200 pages. No payment attempted.");
  }
  return page;
}

async function pinPurchase(endpoint, fetchImpl, recoverable = false) {
  const preview = async (target, include) => checkRecoveryPreview(
    await previewPage(endpoint.origin, target, fetchImpl, include), target, recoverable);
  if (endpoint.pathname === "/api/diff") {
    await pinDiff(endpoint, target => previewPage(endpoint.origin, target, fetchImpl));
  }
  if ((endpoint.pathname === "/api/page-watch-30d" && (recoverable || endpoint.searchParams.has("productSha256"))) ||
      (endpoint.pathname === "/api/resolve" && [...Object.keys(resolvePinFlags), "includeSource", "maxResultBytes"].some(k => endpoint.searchParams.has(k)))) {
    return await checkPagePins(endpoint, preview) ?? {};
  }
  if (endpoint.pathname === "/api/pricing-snapshot") {
    await pinPriceEvidence(endpoint, preview);
  }
  if (endpoint.pathname.startsWith("/api/gpu-")) {
    return { expectedComparison: checkGpuPreview(endpoint, await previewGpu(endpoint, fetchImpl)) };
  }
  if (endpoint.pathname === "/api/weather") {
    return { weather: checkWeatherPreview(await previewWeather(endpoint, fetchImpl), endpoint) };
  }
  if (["/api/x402-scout", "/api/x402-market"].includes(endpoint.pathname)) {
    const preview = await previewMarket(endpoint.origin, fetchImpl, endpoint.searchParams.has("view") ?
      { view: endpoint.searchParams.get("view") } : endpoint.searchParams.get("service"));
    return { expectedComparison: checkMarketPreview(endpoint, preview) };
  }
  return {};
}

// Check the budget before previewing. The preview then pins the same
// endpoint whose request digest both HTTP and MCP buyers approve.
export function quoteChecker(endpoint, maxUsdc, network = "eip155:8453", mcp = false) {
  const policy = purchasePolicy(endpoint, maxUsdc, network);
  const action = endpoint.pathname.slice("/api/".length);
  return ({ status, paymentRequired }, qaPin, comparisonSha256) => {
    if (status !== 402 || !Array.isArray(paymentRequired?.accepts) || paymentRequired.accepts.length !== 1) {
      throw new Error("Expected one unpaid FetchDelta quote.");
    }
    const [offer] = policy(paymentRequired.x402Version, paymentRequired.accepts);
    if (!offer) throw new Error("Offer does not match the authorized budget or catalog terms.");
    checkAuthorization(endpoint, paymentRequired, offer, mcp);
    const { asset, amount, payTo, scheme, maxTimeoutSeconds } = offer;
    return {
      action, requestSha256: requestSha256(endpoint, qaPin), paid: false, x402Version: 2,
      scheme, network, asset, payTo, amount, usdc: String(Number(amount) / 1e6), maxTimeoutSeconds,
      ...(endpoint.searchParams.has("maxResultBytes") && { maxResultBytes: Number(endpoint.searchParams.get("maxResultBytes")) }),
      ...(qaPin ? { previewQa: qaPin } : {}),
      ...(action === "gpu-index" ? { date: endpoint.searchParams.get("date"), indexSha256: comparisonSha256 } :
        action === "gpu-series" ? { seriesSha256: comparisonSha256 } :
        comparisonSha256 && action === "x402-scout" ? { scoutSha256: comparisonSha256 } :
        comparisonSha256 ? { comparisonSha256 } : {}),
      requiresPrivateReceipt: action === "page-watch-30d" || action === "gpu-history" || endpoint.searchParams.has("includeSource"),
    };
  };
}

// Build the destination locally; a server-supplied link must never redirect a payment.
export async function preparePurchase(baseUrl, action, args = [], {
  maxUsdc = prices[action], network = "eip155:8453", fetchImpl = fetch,
} = {}) {
  const body = action === "data-qa" ? qaRequest(args) : undefined;
  const endpoint = buildEndpoint(baseUrl, action, body ? [] : args);
  const check = quoteChecker(endpoint, maxUsdc, network);
  const qaPin = body && pinQa(body, await previewQa(baseUrl, body, fetchImpl));
  const { expectedComparison, weather, resolveMinBytes } = body ? {} : await pinPurchase(endpoint, fetchImpl);
  const quote = await inspectPayment(endpoint, fetchImpl, body);
  return {
    ...check(quote, qaPin, expectedComparison), method: body ? "POST" : "GET", url: endpoint.href,
    ...(resolveMinBytes && { resolveMinBytes }),
    ...(weather && { weather }),
    ...(body ? { body, contentType: "application/json" } : {}),
  };
}

export function checkRecoveryOptions(endpoint, { recoverable = false, receiptPath, network }) {
  if (typeof recoverable !== "boolean" || (recoverable && (!receiptPath || endpoint.origin !== recoveryOrigin ||
      endpoint.hash || (network ?? "eip155:8453") !== "eip155:8453" ||
      !recoverableActions.some(action => PRODUCTS[action].path === endpoint.pathname)))) {
    throw Error("Recovery needs an eligible FetchDelta Base purchase with --receipt.");
  }
  if (recoverable && ["/api/resolve", "/api/pricing-snapshot", "/api/page-watch-30d"].includes(endpoint.pathname)) {
    const q = endpoint.searchParams, targets = q.getAll("url");
    if (!targets.length || new Set(targets).size !== targets.length || targets.some(raw => {
      const url = new URL(raw);
      return raw !== url.href || url.protocol !== "https:" || url.port || url.username || url.password || /[?#]/.test(raw);
    }) || endpoint.pathname === "/api/resolve" && !Object.keys(resolvePinFlags).some(k => isHash(q.get(k)))) {
      throw Error("Recovery needs distinct direct HTTPS URLs without queries and a preview pin for resolve.");
    }
  }
}

function recoveryEndpoint(action, recovery) {
  const endpoint = buildEndpoint(recoveryOrigin, action, recovery.args);
  if (action === "pricing-snapshot") {
    const pins = recovery.evidence?.split(",");
    if (!pins || pins.length !== endpoint.searchParams.getAll("url").length || !pins.every(isHash)) throw Error("Invalid price evidence.");
    endpoint.searchParams.set("evidence", recovery.evidence);
  } else if (recovery.evidence !== undefined || (!PRODUCTS[action].maxUrls && !isHash(endpoint.searchParams.get("edition")))) {
    throw Error("Invalid recovery pins.");
  }
  checkRecoveryOptions(endpoint, { recoverable: true, receiptPath: true });
  return endpoint;
}

// Both transports recover the same pinned HTTP result. No payment, tool
// metadata or signer belongs in the private recovery parameters.
export function newRecovery(endpoint, expectedComparison) {
  const action = endpoint.pathname.slice(5), q = endpoint.searchParams;
  const args = PRODUCTS[action].maxUrls ? q.getAll("url") : [...q].flatMap(([k, v]) => ["--" + k, v]);
  if (action === "page-watch-30d" && q.has("productSha256")) args.push("--product-sha256", q.get("productSha256"));
  if (PRODUCTS[action].maxUrls && q.has("maxResultBytes")) args.push("--max-result-bytes", q.get("maxResultBytes"));
  if (action === "resolve") {
    if (q.has("includeSource")) args.push("--include-source");
    for (const [field, flag] of Object.entries(resolvePinFlags)) if (q.has(field)) args.push(flag, q.get(field));
  }
  const recovery = { key: randomBytes(32).toString("hex"), args, expectedComparison,
    ...(action === "pricing-snapshot" && { evidence: q.get("evidence") }) };
  const rebuilt = recoveryEndpoint(action, recovery);
  if (args.length > 32 ||
      requestSha256(rebuilt) !== requestSha256(endpoint) || Buffer.byteLength(JSON.stringify(recovery)) > 8192) {
    throw Error("Invalid recovery parameters. No payment attempted.");
  }
  return recovery;
}

export async function payForRequest(endpoint, {
  signer, privateKey, maxUsdc, network, fetchImpl = fetch, receiptPath, input, expectedRequestSha256,
  recoverable = false,
} = {}) {
  if (!signer && !privateKey) throw new Error("An authorized signer or privateKey is required for pay mode.");
  endpoint = validateBaseUrl(endpoint);
  purchaseProduct(endpoint);
  checkRecoveryOptions(endpoint, { recoverable, receiptPath, network });
  if (endpoint.searchParams.has("includeSource") && !receiptPath) throw new Error("Source purchases require a private receipt file.");
  if (endpoint.pathname === "/api/page-watch-30d" && endpoint.searchParams.has("productSha256") && !receiptPath) {
    throw new Error("Product watches require a private receipt file.");
  }
  const qa = endpoint.pathname === PRODUCTS["data-qa"].path;
  if (qa && (endpoint.search || endpoint.hash) || !qa && input !== undefined) throw new Error("Unexpected payment parameters.");
  const requestBody = qa ? qaRequest(input) : undefined;
  const qaPin = qa && pinQa(requestBody, await previewQa(endpoint.origin, requestBody, fetchImpl));
  const { expectedComparison } = qa ? {} : await pinPurchase(endpoint, fetchImpl, recoverable);
  checkRequestPin(endpoint, qaPin, expectedRequestSha256);
  const recovery = recoverable ? newRecovery(endpoint, expectedComparison) : undefined;
  const file = await reserveReceipt(receiptPath, recovery);
  try {
    const wallet = await createBuyer(endpoint, { signer, privateKey, maxUsdc, network, qaPin }, false, file);
    const { wrapFetchWithPayment } = await import("@x402/fetch");
    const paidFetch = wrapFetchWithPayment(recovery ? async request => {
      const signed = request.headers.has("payment-signature");
      if (request.url !== endpoint.href || request.redirect !== "error" || request.method !== "GET" ||
          (signed && !file.authorization)) throw Error("Unexpected recovery target. Do not retry.");
      request.headers.set(recoveryHeader, "v1");
      if (signed) request.headers.set("Authorization", "Bearer fd1_" + recovery.key);
      let response;
      try { response = await fetchImpl(request); }
      catch {
        throw Error(signed ? "Delivery interrupted. Keep the pending file and use recover. Do not repurchase."
          : "Quote unavailable. No payment attempted.");
      }
      if (!signed && (response.status !== 402 || response.headers.get(recoveryHeader) !== "v1")) {
        await response.body?.cancel();
        throw Error("No recoverable offer. No payment attempted.");
      }
      return response;
    } : fetchImpl, wallet);
    const response = await paidFetch(endpoint, {
      headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(90000),
      ...(qa ? qaInit(requestBody) : {}),
    });
    let payment;
    try { payment = decodeHeader(response.headers.get("PAYMENT-RESPONSE")); } catch {
      throw new Error("Invalid settlement header. Do not retry an uncertain payment.");
    }
    if (!response.ok && !payment?.success) {
      if (recovery) throw Error(`HTTP ${response.status}. Keep the pending file. Do not retry an uncertain payment.`);
      return await readJsonResponse(response);
    }
    const body = await response.json().catch(() => null);
    if (recovery && !body) throw Error("Delivery interrupted. Keep the pending file and use recover. Do not repurchase.");
    const deliveryJws = response.headers.get("X-FetchDelta-Receipt");
    const receipt = { status: response.status, payment, body, deliveryJws };
    if (recovery) receipt.recoveryStatus = response.headers.get(recoveryHeader) === "saved-v1" ? "saved-v1" : "unconfirmed";
    return await finishPurchase(endpoint, receipt, file,
      response.ok ? undefined : "Delivery returned HTTP " + response.status, expectedComparison, qaPin);
  } finally {
    await file?.close();
  }
}

function recoveryError(code, reason) {
  return Object.assign(new Error(reason + " Keep the pending file. Do not repurchase."), { code });
}

// Recovery reads one confirmed result, never a quote. Ignore API_BASE_URL,
// wallet configuration and any destinations supplied by the pending file.
export async function recoverPurchase(path, output, fetchImpl = fetch, { expectedRequestSha256 } = {}) {
  const invalid = () => { throw recoveryError("RECOVERY_INPUT", "Expected a private pending recovery file."); };
  let pending;
  try { pending = JSON.parse(await readBoundedFile(path, checkpointLimit, "Invalid checkpoint.")); }
  catch { invalid(); }
  const { authorization: auth, recovery } = pending || {};
  if (!matchesApproval(auth, expectedRequestSha256)) {
    throw recoveryError("RECOVERY_INPUT", "Checkpoint does not match the approved request.");
  }
  const action = recoverableActions.find(name => PRODUCTS[name].path === auth?.operation);
  const interrupted = pending?.settlement === "unknown" && !pending.payment && !pending.body;
  const damaged = pending?.deliveryError && pending.payment?.success === true;
  if ((!interrupted && !damaged) || !output || !action ||
      auth?.recoverable !== true || auth.network !== "eip155:8453" || !/^0x[a-f0-9]{64}$/i.test(auth.nonce) ||
      !/^0x[a-f0-9]{40}$/i.test(auth.from) || !isHash(recovery?.key) || !Array.isArray(recovery.args) ||
      recovery.args.length > 32 || !recovery.args.every(a => typeof a === "string")) invalid();
  let endpoint;
  try { endpoint = recoveryEndpoint(action, recovery); } catch { invalid(); }
  if (auth.requestSha256 !== requestSha256(endpoint) ||
      !validRecordedPayment(PRODUCTS[action], { network: auth.network, amount: auth.value, asset: auth.asset, payTo: auth.to }) ||
      (["gpu-prices", "gpu-series", "gpu-index"].includes(action) || action === "x402-scout" && !endpoint.searchParams.has("service")
        ? !isHash(recovery.expectedComparison) : recovery.expectedComparison !== undefined)) invalid();
  let receipt, response;
  try {
    response = await fetchImpl(recoveryOrigin + "/api/purchases/recover", {
      method: "GET", headers: { accept: "application/json", authorization: "Bearer fd1_" + recovery.key },
      redirect: "error", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(30000),
    });
    if (!(response.status === 200 || response.status === 202 && action === "page-watch-30d") ||
        response.headers.get(recoveryHeader) !== "recovered-v1") {
      await response.body?.cancel();
      throw Error();
    }
  } catch {
    throw recoveryError("RECOVERY_UNAVAILABLE", "No verified recovery available. No delivery check ran. Outcome uncertain.");
  }
  try {
    receipt = { status: response.status, payment: decodeHeader(response.headers.get("Payment-Response")),
      body: await response.json(), deliveryJws: response.headers.get("X-FetchDelta-Receipt") };
    if (damaged && receipt.payment?.transaction?.toLowerCase() !== pending.payment.transaction.toLowerCase()) throw Error();
    await finishPurchase(endpoint, receipt, null, undefined, recovery.expectedComparison, undefined, auth);
  } catch {
    throw recoveryError("RECOVERY_REJECTED", "No verified recovery available. Returned delivery did not pass validation.");
  }
  try {
    const file = await open(output, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify({ ...receipt, authorization: auth }, null, 2) + "\n");
      await file.sync();
    } finally { await file.close(); }
  } catch {
    throw recoveryError("RECOVERY_OUTPUT", "Delivery verified but could not be saved. Recover to a new private file.");
  }
  return { recovered: true, paidAgain: false, action, transaction: receipt.payment.transaction, receiptFile: output,
    ...(expectedRequestSha256 !== undefined && { requestCompared: true }),
    ...(action === "page-watch-30d" && { activation: receipt.body.watch.status,
      ...(receipt.status === 202 && { warning: "Poll privately now. Activation may expire 15 minutes after purchase. Do not repurchase." }) }) };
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
  return checkWatchPoll(receipt, await readJsonResponse(response));
}

function approvalArgs(extra, usage) {
  if (!extra.length) return {};
  if (extra.length !== 2 || extra[0] !== "--request-sha256" || !isHash(extra[1])) throw Error(usage);
  return { expectedRequestSha256: extra[1] };
}

export async function main(argv = process.argv.slice(2)) {
  try {
    const [mode, action, ...args] = argv;
    if (!mode || mode === "--help" || mode === "-h") {
      console.log(`FetchDelta client ${CLIENT_VERSION} (Node.js 22+)
  discover [--max-usdc <amount>] (local price filter; 0 for previewOnly examples, no payment)
  preview <url> [--include-source]
  check page <url> [--receipt <previous-resolve-file>] (unpaid, quote only for initial or changed Markdown)
  check prices <url> [url...] [--receipt <previous-pricing-file>] (unpaid, compares price evidence)
  check ecb [--receipt <previous-resolve-file>] (unpaid, latest euro reference rate table)
  read ecb --receipt <resolve-file> (offline, published units per EUR, not transaction rates)
  check product <url> [--variant <id>] [--sku <sku>] [--currency <code>] (require ID or SKU, unpaid)
  audit product <url> <same selection> --receipt <file> --request-sha256 <approved quote digest> (offline)
  check lei <LEI> (free public record, byte comparison and unpaid resolve quote)
  check lei-name "<company name>" [--jurisdiction <code>] [--quote] (free, up to 64 public hits)
  audit lei-name "<company name>" [--jurisdiction <code>] --receipt <file> --request-sha256 <approved digest> (offline)
  check job-form <board> <post id> [--if-changed <formSha256>] [--quote] (public Greenhouse questions only; no submission)
  audit job-form <board> <post id> --receipt <file> --request-sha256 <approved quote digest> (offline)
  check github <owner/repo> <commit> <path> [--quote] (public file or directory; . for root)
  audit github <owner/repo> <commit> <path> --receipt <file> --request-sha256 <approved quote digest> (offline)
  check citations --example (free Crossref title, authors and year check)
  check citations --refs <file.json> [--quote] (1-5 public Crossref DOIs, local title/author/year comparison)
  audit citations --refs <file.json> --receipt <file> --request-sha256 <approved quote digest> (offline)
  audit lei <LEI> --receipt <file> --request-sha256 <approved quote digest> (offline)
  check acn|abn <digits> (free weekly ASIC company snapshot and unpaid resolve quote)
  audit acn|abn <digits> --receipt <file> --request-sha256 <approved quote digest> (offline)
  preview market [--view repeat | --service fetchdelta | --host fetchdelta.com [--pay-to <address>]]
  check listing <x402apis id> GET|POST <public endpoint> --challenge <file | -> [--network eip155:8453] [--quote]
  audit listing <x402apis id> GET|POST <public endpoint> --challenge <file | -> [--network eip155:8453] --receipt <file> --request-sha256 <approved digest>
  inspect|check seller --host <expected API hostname> --quote <file | -> [--network eip155:8453] [--listed-usdc <amount>]
    A different price prints JSON and exits 2 before any payout lookup.
    Unpaid JSON or PAYMENT-REQUIRED. Inspect offline; check sends only host to FetchDelta.
  shortlist data-qa --records <directory.json> [--limit 1..10] (T1 only, offline)
  shortlist gpu --hf-mem <estimate.json | -> --hours 24 [--market on_demand|spot] [--area ${Object.keys(gpuLocations).join("|")}] [--budgetUsd 50]
    Reads a local inference estimate. Free single-node family previews only, no wallet or booking.
  preview|inspect|prepare|pay data-qa (--record <file> | --records <file> --pick <recordSha256>) [--edition <hash>] [--receipt <file> for pay]
  audit data-qa --receipt <file> [--a2a-card <file>] [--mcp-card <file>] (offline)
  audit delivery --receipt <file> [--request-sha256 <hash from prepare>] [--sample] (offline)
  audit seller --receipt <file> (offline)
  audit market --receipt <file> (offline, full report or category scout)
  preview gpu [--model h100] [--gpus 8] [--hours 24] [--market on_demand|spot|both] [--minVram 80] [--placement single_node] [--area ${Object.keys(gpuLocations).join("|")}]
  preview gpu --model h100 --requireDaily 1|YYYY-MM-DD|YYYY-MM-DD..YYYY-MM-DD
  read gpu-index --receipt <file> --request-sha256 <approved digest> --dates YYYY-MM-DD..YYYY-MM-DD (offline)
  audit gpu [same options, or --receipt <gpu-prices-receipt>] (read-only)
  preview gpu --model h100 --hours 24 --budgetUsd 500 (free sizing only, no --gpus)
  audit pricing-snapshot --receipt <file> (offline)
  compare pricing-snapshot --receipt <file> (offline)
  audit tables --receipt <pinned-resolve-receipt> (offline)
  audit company-profile --receipt <pinned-resolve-receipt> (offline, website claims only)
  audit publication --receipt <pinned-resolve-receipt> --publication-sha256 <approved digest> (offline)
  audit product-offers --receipt <pinned-resolve-receipt> (offline, page-declared prices only)
  audit product-watch --receipt <private-watch-receipt> (offline, initial offers only)
  read product-watch --receipt <private-watch-receipt> --status <poll.json | -> (offline)
  read product-watch --sample <product-watch.json> (offline, two synthetic outcomes)
  audit markdown --receipt <pinned-resolve-receipt> (offline)
  read page --receipt <file> --url <requested-url> [--start N] [--chars N] [--find <literal>] [--sample] (offline)
  read prices --receipt <file> --url <requested-url> [--kind amount|free|contact] [--start N] [--sample] (offline)
  read table --receipt <file> --url <requested-url> --table N [--start N] [--rows N] [--column N] [--sample] (offline)
  ${weatherReadUsage.slice(4)} (offline)
  pay resolve: append --summary-only after --receipt <file> to omit page content from stdout.
  resolve and pricing-snapshot: --max-result-bytes N caps HTTP JSON before settlement, not headers or MCP framing.
  pay weather: append --request-sha256 <approved digest> --receipt <file> --summary-only [--recoverable].
  audit page --receipt <file> --url <requested-url> [--source <original-bytes> | --extract-source <new-file>] [--sample] (offline)
    observationSha256 covers the compact signed JWS, with no trailing newline. No timestamp request is sent.
  inspect|prepare|pay resolve <url> [--source-sha256 <hash>] [--include-source] [--markdown-sha256 <hash>] [--table-sha256 <hash>] [--company-sha256 <hash> | --product-sha256 <hash> | --publication-sha256 <hash>] [--receipt <file>]
  --include-source requires a matching --source-sha256 for resolve and --receipt for pay.
  inspect|pay gpu-prices [fixed-count options only] [--edition <hash>]
  inspect|pay gpu-series [--model nvidia-h100] [--edition <hash>]
  preview gpu --date latest|YYYY-MM-DD
  inspect|pay gpu-index --date YYYY-MM-DD [--edition <hash>]
  inspect|pay gpu-history [--edition <hash>] [--receipt <file> required for pay]
  unpack <receipt-file> <new-json-file> (offline)
  preview|inspect|pay weather --city <name> [--country GB] [--units metric|imperial] [--hours 1-48 (hourly only) | --days 1-7 (daily only)] [--localHours 08:00-17:00] [--eventStart <ISO-minute-with-Z-or-offset>] [--durationHours 3] [--maxPrecipPct 20] [--maxWindKph 15] [--requireWindow 1] [--requireObservation 1]
  For multiple matches use a covered place.choices previewPath. US cities: --city "City, ST" --country US.
  Alternative location: --lat 59.44 --lon 24.75 or --station EETN. Optional: --timezone Europe/Tallinn --minTempC 10 --maxTempC 25 --requireWindow 1 --edition <hash>
  inspect|pay x402-scout [--view repeat | --category Data | --service fetchdelta] [--edition <hash>]
  inspect|pay x402-market [--edition <hash>]
  inspect|prepare|pay diff <url> [--since-sha256 <prior diff currentHash>] [--markdown-sha256 <new hash>]
  inspect <pricing-snapshot|page-watch-30d> <url> [url...]
  inspect page-watch-30d <url> [url...] --product-sha256 <hash[,hash...]>
  prepare <action> [same arguments as inspect] (unpaid, checked URL and amount)
  reconcile <private-receipt-file> <rpc-transaction-receipt-file> [--request-sha256 <approved digest>] (offline, no finality check)
  pay <action> [same arguments as inspect] [--request-sha256 <hash from prepare>] [--receipt <file>] [--recoverable]
  --recoverable (last): GPU, weather, market, pinned resolve, pricing-snapshot or page-watch-30d on FetchDelta Base. Requires --receipt.
  Pages: distinct direct public HTTPS URLs without query strings. Keeps private URLs locally and an encrypted seller copy.
  recover --receipt <pending-file> --out <new-file> [--request-sha256 <approved digest>] (up to 24h, no wallet or new payment)
  poll <receipt-file>

Watch purchases require --receipt. The private token is stored with mode 0600.
Paid calls need: npm install --ignore-scripts @x402/fetch@2.34.0 @x402/evm@2.34.0 viem@2.58.14
Environment: API_BASE_URL (default https://fetchdelta.com), EVM_PRIVATE_KEY,
MAX_PAYMENT_USDC (default product price), PAYMENT_NETWORK (default eip155:8453).`);
      return;
    }
    if (mode === "read" && action === "gpu-index") {
      console.log(JSON.stringify(await readGpuIndexFile(args)));
      return;
    }
    if (mode === "read" && action === "weather") {
      console.log(JSON.stringify(await readWeatherFile(args)));
      return;
    }
    const baseUrl = process.env.API_BASE_URL || "https://fetchdelta.com";
    if (action === "lei-name" && (mode === "check" || mode === "audit")) {
      const [name, ...options] = args;
      const jurisdiction = options[0] === "--jurisdiction" ? options.splice(0, 2)[1] ?? "" : undefined;
      if (!name || (mode === "check"
        ? options.length > 0 && !(options.length === 1 && options[0] === "--quote")
        : options.length !== 4 || options[0] !== "--receipt" || !options[1] || options[1].startsWith("--") ||
          options[2] !== "--request-sha256" || !isHash(options[3]))) {
        throw Error("Use check lei-name <name> [--jurisdiction <code>] [--quote] or audit with --receipt <file> --request-sha256 <approved digest>.");
      }
      const result = mode === "audit" ? auditLeiName(name, await pageReceiptFile(options[1]), options[3], { jurisdiction })
        : await checkLeiName(name, { jurisdiction, quote: options.length === 1, baseUrl,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (action === "job-form" && (mode === "check" || mode === "audit")) {
      const [board, id, ...options] = args;
      const compare = mode === "check" && options[0] === "--if-changed";
      const ifChanged = compare ? options.splice(0, 2)[1] : undefined;
      if (!id || id.startsWith("--") || (compare && !isHash(ifChanged)) || (mode === "check"
        ? options.length > 0 && !(options.length === 1 && options[0] === "--quote")
        : options.length !== 4 || options[0] !== "--receipt" || !options[1] || options[1].startsWith("--") ||
          options[2] !== "--request-sha256" || !isHash(options[3]))) {
        throw Error("Use check job-form <board> <post id> [--if-changed <formSha256>] [--quote] or audit with --receipt <file> --request-sha256 <approved digest>.");
      }
      const result = mode === "audit" ? auditJobForm(board, id, await pageReceiptFile(options[1]), options[3])
        : await checkJobForm(board, id, { quote: options.length === 1, ifChanged, baseUrl,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (action === "github" && (mode === "check" || mode === "audit")) {
      const [repo, revision, path, ...options] = args;
      if (!path || path.startsWith("--") || (mode === "check"
        ? options.length > 0 && !(options.length === 1 && options[0] === "--quote")
        : options.length !== 4 || options[0] !== "--receipt" || !options[1] || options[1].startsWith("--") ||
          options[2] !== "--request-sha256" || !isHash(options[3]))) {
        throw Error("Use check github <owner/repo> <commit> <path> [--quote] or audit github with --receipt <file> --request-sha256 <approved digest>.");
      }
      const result = mode === "audit" ? auditGithub(repo, revision, path, await pageReceiptFile(options[1]), options[3])
        : await checkGithub(repo, revision, path, { quote: options.length === 1, baseUrl,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (action === "citations" && (mode === "check" || mode === "audit")) {
      if (mode === "check" && args.length === 1 && args[0] === "--example") {
        console.log(JSON.stringify(await checkCitations([exampleCitation]), null, 2));
        return;
      }
      if (args[0] !== "--refs" || !args[1] || args[1].startsWith("--") || (mode === "check"
        ? !(args.length === 2 || (args.length === 3 && args[2] === "--quote"))
        : args.length !== 6 || args[2] !== "--receipt" || !args[3] || args[3].startsWith("--") ||
          args[4] !== "--request-sha256" || !isHash(args[5]))) {
        throw Error("Use check citations --refs <file> [--quote] or audit citations --refs <file> --receipt <file> --request-sha256 <approved digest>.");
      }
      const bytes = await readBoundedFile(args[1], 64 * 1024, "Expected a reference list up to 64 KiB.");
      let refs;
      try { refs = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch { throw Error("Invalid citation JSON."); }
      const result = mode === "audit" ? auditCitations(refs, await pageReceiptFile(args[3]), args[5])
        : await checkCitations(refs, { quote: args.length === 3, baseUrl,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if ((mode === "check" || mode === "read") && action === "ecb") {
      if ((args.length || mode === "read") && (args.length !== 2 || args[0] !== "--receipt" ||
          !args[1] || args[1].startsWith("--"))) {
        throw Error("Use check ecb [--receipt <file>] or read ecb --receipt <file>.");
      }
      const receipt = args.length ? await pageReceiptFile(args[1]) : undefined;
      const result = mode === "read" ? readEcb(receipt) : await checkEcb({ receipt, baseUrl,
        maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (mode === "check" && action === "prices") {
      const index = args.indexOf("--receipt");
      if (index >= 0 && (!index || index !== args.length - 2 || !args.at(-1) || args.at(-1).startsWith("--"))) {
        throw Error("Use check prices <url> [url...] [--receipt <previous-pricing-file>].");
      }
      const receipt = index < 0 ? undefined : await pageReceiptFile(args.at(-1));
      console.log(JSON.stringify(await checkPrices(index < 0 ? args : args.slice(0, index), { receipt, baseUrl,
        maxUsdc: process.env.MAX_PAYMENT_USDC || prices["pricing-snapshot"], network: process.env.PAYMENT_NETWORK || "eip155:8453",
      }), null, 2));
      return;
    }
    if (mode === "check" && action === "page") {
      if (args.length !== 1 && !(args.length === 3 && args[1] === "--receipt" && args[2] && !args[2].startsWith("--"))) {
        throw Error("Use check page <url> [--receipt <previous-resolve-file>].");
      }
      const receipt = args.length === 3 ? await pageReceiptFile(args[2]) : undefined;
      console.log(JSON.stringify(await checkPage(args[0], { receipt, baseUrl,
        maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453",
      }), null, 2));
      return;
    }
    if (mode === "read" && ["page", "table", "prices"].includes(action)) {
      console.log(JSON.stringify(await readPageFile(args, action), null, action === "page" ? 2 : 0));
      return;
    }
    if (mode === "recover") {
      const usage = "Use recover --receipt <pending-file> --out <new-file> [--request-sha256 <approved digest>].";
      if (action !== "--receipt" || args[1] !== "--out" || !args[0] || !args[2] ||
          args[0].startsWith("--") || args[2].startsWith("--")) throw Error(usage);
      const options = approvalArgs(args.slice(3), usage);
      console.log(JSON.stringify(await recoverPurchase(args[0], args[2], fetch, options), null, 2));
      return;
    }
    if (mode === "reconcile") {
      const usage = "Use reconcile <private-receipt-file> <rpc-transaction-receipt-file> [--request-sha256 <approved digest>].";
      if (!action || !args[0] || action.startsWith("--") || args[0].startsWith("--")) throw Error(usage);
      const options = approvalArgs(args.slice(1), usage);
      const read = async path => {
        const content = await readFile(path, "utf8");
        try { return JSON.parse(content); }
        catch { throw new Error("Invalid receipt JSON. Outcome unknown; do not retry."); }
      };
      console.log(JSON.stringify(matchPaymentReceipt(await read(action), await read(args[0]), options), null, 2));
      return;
    }
    if ((mode === "check" || mode === "audit") && action === "listing") {
      const [id, method, url, flag, path, ...rest] = args;
      const network = rest[0] === "--network" && rest[1] === "eip155:8453" ? rest[1] : undefined;
      const options = network ? rest.slice(2) : rest;
      if (flag !== "--challenge" || !path || path.startsWith("--") || (mode === "check"
        ? options.length > 0 && !(options.length === 1 && options[0] === "--quote")
        : options.length !== 4 || options[0] !== "--receipt" || !options[1] || options[1].startsWith("--") ||
          options[2] !== "--request-sha256" || !isHash(options[3]))) {
        throw Error("Use check listing <id> GET|POST <public endpoint> --challenge <file | -> [--network eip155:8453] [--quote] or audit with --receipt <file> --request-sha256 <approved digest>.");
      }
      if (mode === "check" && options.length) checkRecordOrigin(baseUrl, process.env.PAYMENT_NETWORK, "x402apis");
      const raw = await readChallenge(path);
      const result = mode === "audit"
        ? auditListing(id, method, url, raw, await pageReceiptFile(options[1]), options[3], { network })
        : await checkListing(id, method, url, raw, { quote: options.length === 1, baseUrl, network,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve });
      console.log(JSON.stringify(result, null, 2));
      if (!result.matches) process.exitCode = 2;
      return;
    }
    if ((mode === "check" || mode === "inspect") && action === "seller") {
      const usage = "Use inspect|check seller --host <expected API hostname> --quote <file | -> [--network eip155:8453] [--listed-usdc <amount>].";
      if (args[0] !== "--host" || !args[1] || args[2] !== "--quote" || !args[3]) throw new Error(usage);
      const options = {};
      for (let i = 4; i < args.length; i += 2) {
        const value = args[i + 1];
        if (args[i] === "--network" && !options.network && value === "eip155:8453") options.network = value;
        else if (args[i] === "--listed-usdc" && !options.listedUsdc && value) options.listedUsdc = value;
        else throw new Error(usage);
      }
      const raw = await readChallenge(args[3]);
      const summary = mode === "inspect" ? inspectSellerQuote(args[1], raw, options)
        : await checkSellerQuote(args[1], raw, fetch, options);
      console.log(JSON.stringify(summary, null, 2));
      if (summary.matchesListedPrice === false) process.exitCode = 2;
      return;
    }
    if (mode === "shortlist" && action === "gpu") {
      if (args[0] !== "--hf-mem" || !args[1]) throw Error("Use shortlist gpu --hf-mem <file | -> --hours 24.");
      const bytes = await readLocalInput(args[1], 64 * 1024,
        "Expected one hf-mem result up to 64 KiB.", "Pipe one hf-mem result to --hf-mem -.");
      let estimate;
      try { estimate = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch { throw Error("Invalid hf-mem JSON. Use a single estimate with -o json."); }
      console.log(JSON.stringify(await shortlistGpu(baseUrl, estimate, args.slice(2)), null, 2));
      return;
    }
    if (mode === "shortlist" && action === "data-qa") {
      console.log(JSON.stringify(await shortlistQa(args), null, 2));
      return;
    }
    if (action === "product" && (mode === "check" || mode === "audit")) {
      const [target, ...flags] = args;
      const options = new Map();
      const allowed = ["--variant", "--sku", "--currency", ...(mode === "audit" ? ["--receipt", "--request-sha256"] : [])];
      for (let i = 0; i < flags.length; i += 2) {
        const key = flags[i], value = flags[i + 1];
        if (!allowed.includes(key) || options.has(key) || !value || value.startsWith("--")) throw Error("Invalid product arguments.");
        options.set(key, value);
      }
      const selection = {};
      for (const key of ["variant", "sku", "currency"]) {
        if (options.has("--" + key)) selection[key] = options.get("--" + key);
      }
      if (mode === "audit") {
        if (!options.has("--receipt") || !isHash(options.get("--request-sha256"))) {
          throw Error("Product audit requires --receipt and the approved --request-sha256.");
        }
        const receipt = JSON.parse(await readFile(options.get("--receipt"), "utf8"));
        console.log(JSON.stringify(auditProduct(target, selection, receipt, options.get("--request-sha256")), null, 2));
      } else {
        console.log(JSON.stringify(await checkProduct(target, selection, { baseUrl,
          maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve, network: process.env.PAYMENT_NETWORK || "eip155:8453" }), null, 2));
      }
      return;
    }
    const company = ["lei", "acn", "abn"].includes(action);
    if (mode === "check" && company) {
      if (args.length !== 1) throw Error("Use check lei|acn|abn <identifier>.");
      const result = await checkCompany(action, args[0], { baseUrl, maxUsdc: process.env.MAX_PAYMENT_USDC || prices.resolve,
        network: process.env.PAYMENT_NETWORK || "eip155:8453" });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (mode === "audit" && company) {
      if (args.length !== 5 || args[1] !== "--receipt" || !args[2] || args[3] !== "--request-sha256" || !isHash(args[4])) {
        throw Error("Use audit lei|acn|abn <identifier> --receipt <file> --request-sha256 <approved quote digest>.");
      }
      const bytes = await readBoundedFile(args[2], 1024 * 1024, "Expected one private company receipt up to 1 MiB.");
      console.log(JSON.stringify(auditCompany(action, args[0], JSON.parse(bytes.toString("utf8")), args[4]), null, 2));
      return;
    }
    if (mode === "audit" && action === "delivery") {
      const usage = "Use audit delivery --receipt <file> [--request-sha256 <hash>] [--sample].";
      if (args[0] !== "--receipt" || !args[1]) throw Error(usage);
      const sample = args.at(-1) === "--sample";
      const extra = args.slice(2, sample ? -1 : undefined);
      const options = approvalArgs(extra, usage);
      const receipt = JSON.parse(await readFile(args[1], "utf8"));
      console.log(JSON.stringify(auditDelivery(receipt, { sample, ...options }), null, 2));
      return;
    }
    if (mode === "audit" && action === "data-qa") {
      const usage = "Use audit data-qa --receipt <file> [--a2a-card <file>] [--mcp-card <file>].";
      if (!args[1] || args.length > 6 || args.length % 2 || args[0] !== "--receipt") throw new Error(usage);
      const { body, deliveryError, previewQa: pin } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyQaReport(body, pin)) throw new Error("Invalid card comparison. Do not repurchase.");
      const cards = {};
      for (let i = 2; i < args.length; i += 2) {
        const kind = args[i] === "--mcp-card" ? "mcp" : args[i] === "--a2a-card" ? "a2a" : null;
        if (!kind || cards[kind] || !args[i + 1]) throw new Error(usage);
        cards[kind] = await readBoundedFile(args[i + 1], 262144, "Expected card bytes up to 256 KiB.");
      }
      const evidence = args.length > 2 ? auditQaEvidence(body, pin, cards) : undefined;
      console.log(JSON.stringify({ matchesSavedPreview: true, edition: pin.edition, totals: body.totals, evidence }));
      return;
    }
    if (mode === "audit" && action === "page") {
      const sample = args.at(-1) === "--sample";
      if (sample) args.pop();
      if (args[0] !== "--receipt" || !args[1] || args[2] !== "--url" || !args[3] ||
          !(args.length === 4 || (args.length === 6 && ["--source", "--extract-source"].includes(args[4]) && args[5]))) {
        throw new Error("Use audit page --receipt <file> --url <requested-url> [--source <file> | --extract-source <new-file>] [--sample].");
      }
      const { body, deliveryError, previewSourceSha256, includeSource } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError) throw new Error("Receipt records a delivery error. Do not repurchase.");
      if (previewSourceSha256 !== undefined && (!isHash(previewSourceSha256) || previewSourceSha256 !== body?.sourceSha256)) {
        throw new Error("Source does not match the saved preview. Do not repurchase.");
      }
      const source = args[4] === "--source" ? await readFile(args[5]) : undefined;
      const result = auditPageObservation(body, args[3], { source, sample });
      if ((includeSource || args[4] === "--extract-source") && !result.bundledSourceVerified) {
        throw new Error("No verified source attachment. Do not repurchase.");
      }
      if (args[4] === "--extract-source") {
        const out = await open(args[5], "wx", 0o600);
        try { await out.writeFile(checkedSource(body)); } finally { await out.close(); }
      }
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (mode === "audit" && action === "markdown") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit markdown --receipt <file>.");
      const { body, deliveryError, previewMarkdownSha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyMarkdown(body, previewMarkdownSha256)) throw new Error("Invalid Markdown evidence. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedMarkdown: true, chars: body.markdown.length, markdownSha256: previewMarkdownSha256 }));
      return;
    }
    if (mode === "audit" && action === "market") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit market --receipt <file>.");
      const { body, deliveryError, previewMarket } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyMarket(body, previewMarket)) {
        throw new Error("Market report does not match the saved preview. Do not repurchase.");
      }
      const { action: product, category, view, edition } = previewMarket;
      console.log(JSON.stringify({ matchesSavedPreview: true, product, category, view, edition, rows: body.ranking.length }));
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
    if (mode === "read" && action === "product-watch") {
      const sample = args.length === 2 && args[0] === "--sample";
      if ((!sample && (args.length !== 4 || args[0] !== "--receipt" || args[2] !== "--status" || !args[3])) ||
          !args[1] || args[1] === "-") {
        throw Error("Use read product-watch --receipt <file> --status <file | -> or read product-watch --sample <file>.");
      }
      const read = async path => {
        const bytes = await readLocalInput(path, 2 * 1024 * 1024, "Expected one file up to 2 MiB.", "Pipe one poll result to --status -.");
        try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
        catch { throw Error("Invalid watch JSON. Keep the receipt and do not repurchase."); }
      };
      const receipt = await read(args[1]);
      const review = sample ? readProductWatchSample(receipt) : readProductWatch(receipt, await read(args[3]));
      console.log(JSON.stringify(review, null, 2));
      return;
    }
    if (mode === "audit" && action === "product-watch") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit product-watch --receipt <file>.");
      const receipt = JSON.parse(await readFile(args[1], "utf8"));
      if (receipt.deliveryError || !verifyProductWatch(receipt)) throw new Error("Invalid product watch. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedOffers: true, pages: receipt.previewProductWatch.length,
        offers: receipt.body.initialResults.reduce((n, row) => n + row.product.offers.length, 0) }));
      return;
    }
    if (mode === "audit" && action === "product-offers") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit product-offers --receipt <file>.");
      const { body, deliveryError, previewProductSha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyProductOffers(body, previewProductSha256)) throw new Error("Invalid product offers. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedOffers: true, productSha256: previewProductSha256, count: body.product.offers.length }));
      return;
    }
    if (mode === "audit" && action === "publication") {
      if (args.length !== 4 || args[0] !== "--receipt" || args[2] !== "--publication-sha256" || !isHash(args[3])) {
        throw new Error("Use audit publication --receipt <file> --publication-sha256 <approved digest>.");
      }
      const { body, deliveryError, previewPublicationSha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || previewPublicationSha256 !== args[3] || !verifyPublication(body, args[3])) {
        throw new Error("Publication mismatch. Do not repurchase.");
      }
      console.log(JSON.stringify({ matchesPublication: true, publicationSha256: args[3],
        url: body.url, title: body.title, publication: body.publication, verifiedAuthorship: false }));
      return;
    }
    if (mode === "audit" && action === "company-profile") {
      if (args.length !== 2 || args[0] !== "--receipt") throw new Error("Use audit company-profile --receipt <file>.");
      const { body, deliveryError, previewCompanySha256 } = JSON.parse(await readFile(args[1], "utf8"));
      if (deliveryError || !verifyCompanyProfile(body, previewCompanySha256)) throw new Error("Invalid company profile. Do not repurchase.");
      console.log(JSON.stringify({ matchesSavedProfile: true, companySha256: previewCompanySha256, fields: Object.keys(body.company) }));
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
      if (action !== undefined && (action !== "--max-usdc" || args.length !== 1)) {
        throw new Error("Use discover [--max-usdc <amount>].");
      }
      console.log(JSON.stringify(await discoverServices(baseUrl, fetch, { maxUsdc: args[0] }), null, 2));
      return;
    }
    if (mode === "preview") {
      if (action === "data-qa") {
        console.log(JSON.stringify(await previewQa(baseUrl, await readQaRecord(args)), null, 2));
        return;
      }
      if (action === "gpu") {
        console.log(JSON.stringify(await previewGpu(gpuPreviewEndpoint(baseUrl, args)), null, 2));
        return;
      }
      if (action === "weather") {
        console.log(JSON.stringify(await previewWeather(buildEndpoint(baseUrl, action, args)), null, 2));
        return;
      }
      if (action === "market") {
        const query = marketPreviewArgs(args);
        console.log(JSON.stringify(await previewMarket(baseUrl, fetch, query.host || query.view ? query : query.service), null, 2));
        return;
      }
      const { url, includeSource } = pagePreviewArgs(action, args);
      console.log(JSON.stringify(await previewPage(baseUrl, url, fetch, includeSource), null, 2));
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
    const recoverable = mode === "pay" && args.at(-1) === "--recoverable";
    if (recoverable) args.pop();
    if (args.includes("--recoverable")) throw Error("Use --recoverable only once, last on an eligible HTTP pay command.");
    const { urls, receiptPath, expectedRequestSha256, summary } = purchaseArgs(mode, args, action);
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
      receiptPath, input, expectedRequestSha256, recoverable,
      privateKey: process.env.EVM_PRIVATE_KEY,
      maxUsdc: process.env.MAX_PAYMENT_USDC || PRODUCTS[action].price,
      network: process.env.PAYMENT_NETWORK || "eip155:8453",
    });
    if (summary) {
      console.log(JSON.stringify(purchaseSummary(action, receipt, receiptPath), null, 2));
      return;
    }
    const { access, sourceBase64, ...body } = receipt.body;
    if (action === "gpu-history") delete body.archive.data;
    console.log(JSON.stringify({ ...receipt, body, ...(receiptPath ? { receiptFile: receiptPath } : {}) }, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

const entrypoint = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) await main();
