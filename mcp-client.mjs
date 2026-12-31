#!/usr/bin/env node
import { readFile, realpath } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  buildEndpoint, checkGpuPreview, checkMarketPreview, checkPaymentResource, checkPagePins, checkWeatherPreview, checkWatchPoll,
  CLIENT_VERSION, checkRequestPin, checkSellerHost, createBuyer, finishPurchase, marketPreviewArgs, marketPreviewWait, pinPriceEvidence,
  checkRecoveryOptions, checkRecoveryPreview, gpuPreviewEndpoint, newRecovery, purchaseSummary,
  pagePreviewArgs, pinDiff, pinQa, prices, purchaseArgs, qaRequest, quoteChecker, readQaRecord, reserveReceipt, unpackGpu,
} from "./agent-client.mjs";

const watchAccessMeta = "com.fetchdelta/watch-access";
const recoveryMeta = "com.fetchdelta/recovery";
const directOrigins = new WeakMap();

export async function connectMcp(baseUrl = "https://fetchdelta.com", fetchImpl = fetch) {
  const endpoint = buildEndpoint(baseUrl, "resolve", ["https://example.com"]);
  endpoint.pathname = "/mcp";
  endpoint.search = "";
  const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
  ]);
  const client = new Client({ name: "fetchdelta-client", version: CLIENT_VERSION });
  const transport = new StreamableHTTPClientTransport(endpoint, {
    fetch: (input, init) => {
      const request = new Request(input, init);
      if (request.url !== endpoint.href) throw new Error("MCP transport changed its destination.");
      return fetchImpl(request, { redirect: "error" });
    },
  });
  try {
    await client.connect(transport, { timeout: 30000 });
    directOrigins.set(client, endpoint.origin);
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function callParams(baseUrl, action, urls, retainAccess = false) {
  const qa = action === "data-qa";
  const endpoint = buildEndpoint(baseUrl, action, qa ? [] : urls);
  return {
    name: action.replaceAll("-", "_"), arguments: qa ? qaRequest(urls) :
      action.startsWith("x402-") || action.startsWith("gpu-") || action === "weather"
      ? Object.fromEntries(endpoint.searchParams) : { urls: endpoint.searchParams.getAll("url"),
        ...(endpoint.searchParams.has("includeSource") ? { includeSource: true } : {}),
        ...(endpoint.searchParams.has("maxResultBytes") ? { maxResultBytes: Number(endpoint.searchParams.get("maxResultBytes")) } : {}),
        ...(endpoint.searchParams.has("sourceSha256") ? { sourceSha256: endpoint.searchParams.get("sourceSha256") } : {}),
        ...(endpoint.searchParams.has("sinceSha256") ? { sinceSha256: endpoint.searchParams.get("sinceSha256") } : {}),
        ...(endpoint.searchParams.has("tableSha256") ? { tableSha256: endpoint.searchParams.get("tableSha256") } : {}),
        ...(endpoint.searchParams.has("companySha256") ? { companySha256: endpoint.searchParams.get("companySha256") } : {}),
        ...(endpoint.searchParams.has("productSha256") ? { productSha256: endpoint.searchParams.get("productSha256") } : {}),
        ...(endpoint.searchParams.has("publicationSha256") ? { publicationSha256: endpoint.searchParams.get("publicationSha256") } : {}),
        ...(endpoint.searchParams.has("markdownSha256") ? { markdownSha256: endpoint.searchParams.get("markdownSha256") } : {}) },
    ...(retainAccess ? { _meta: {
      "com.fetchdelta/mcp-discovery": true,
      ...(endpoint.searchParams.has("includeSource") ? { "com.fetchdelta/retain-page-source": true } : {}),
      ...(action === "gpu-history" ? { "com.fetchdelta/retain-gpu-archive": true } : {}),
      ...(action === "page-watch-30d" ? { "com.fetchdelta/retain-watch-access": true } : {}),
    } } : {}),
  };
}

export async function inspectMcp(client, baseUrl, action, urls) {
  if (action === "x402-scout" && urls?.includes("--view") && !urls.includes("--edition")) {
    const expected = buildEndpoint(baseUrl, action, urls);
    const { params } = await pinMcp(client, baseUrl, action, urls, expected);
    return quoteMcp(client, params);
  }
  return quoteMcp(client, callParams(baseUrl, action, urls, true));
}

async function quoteMcp(client, params) {
  const recovering = params._meta?.[recoveryMeta] === "v1";
  const result = await client.callTool(params);
  if (result.isError && params.name.startsWith("x402_")) {
    const wait = marketPreviewWait(result.structuredContent);
    if (wait) throw wait;
  }
  if (recovering && result._meta?.[recoveryMeta] !== "v1") {
    throw Error("No recoverable offer. No payment attempted.");
  }
  const body = result.structuredContent;
  if (result.isError && body?.x402Version === 2 && Array.isArray(body.accepts)) {
    return { status: 402, paymentRequired: body };
  }
  throw new Error(body?.error || "Expected an unpaid x402 challenge.");
}

async function pinMcp(client, baseUrl, action, urls, expected, recoverable = false) {
  let expectedComparison, weather, resolveMinBytes;
  if (action.startsWith("gpu-")) {
    const preview = await client.callTool({ name: "preview_gpu", arguments: Object.fromEntries(expected.searchParams) });
    if (preview.isError) throw new Error(preview.structuredContent?.error || "GPU preview unavailable.");
    expectedComparison = checkGpuPreview(expected, preview.structuredContent);
    urls = [...expected.searchParams].flatMap(([key, value]) => ["--" + key, value]);
  }
  if (action.startsWith("x402-")) {
    const service = expected.searchParams.get("service");
    const view = expected.searchParams.get("view");
    const preview = await client.callTool({ name: "preview_market", arguments: service ? { service } : view ? { view } : {} });
    if (preview.isError) throw marketPreviewWait(preview.structuredContent) || new Error("Market preview unavailable.");
    expectedComparison = checkMarketPreview(expected, preview.structuredContent);
    urls = [...expected.searchParams].flatMap(([key, value]) => ["--" + key, value]);
  }
  const params = callParams(baseUrl, action, urls, true);
  let qaPin;
  if (action === "data-qa") {
    const preview = await client.callTool({ name: "preview_data_qa", arguments: structuredClone(params.arguments) });
    if (preview.isError) throw new Error("Card preview unavailable. No payment attempted.");
    qaPin = pinQa(params.arguments, preview.structuredContent);
  }
  if (action === "pricing-snapshot" || action === "diff" || (action === "page-watch-30d" && (recoverable || params.arguments.productSha256)) || (action === "resolve" &&
      (params.arguments.sourceSha256 || params.arguments.tableSha256 || params.arguments.markdownSha256 ||
       params.arguments.companySha256 || params.arguments.productSha256 || params.arguments.publicationSha256 || params.arguments.maxResultBytes))) {
    const check = action === "pricing-snapshot" ? pinPriceEvidence : action === "diff" ? pinDiff : checkPagePins;
    const checked = await check(expected, async url => {
      const preview = await client.callTool({ name: "preview_page", arguments: {
        url, ...(params.arguments.includeSource && { includeSource: true }),
      } });
      if (preview.isError) throw new Error("Page preview unavailable. No payment attempted.");
      return checkRecoveryPreview(preview.structuredContent, url, recoverable);
    });
    if (action === "resolve") resolveMinBytes = checked?.resolveMinBytes;
    if (action === "pricing-snapshot") params.arguments.evidence = expected.searchParams.get("evidence");
    if (action === "diff" && expected.searchParams.has("markdownSha256")) {
      params.arguments.markdownSha256 = expected.searchParams.get("markdownSha256");
    }
  }
  if (action === "weather") {
    const preview = await client.callTool({ name: "preview_weather", arguments: structuredClone(params.arguments) });
    if (preview.isError) throw new Error(preview.structuredContent?.error || "Weather preview unavailable.");
    weather = checkWeatherPreview(preview.structuredContent, expected);
    params.arguments.edition = expected.searchParams.get("edition");
  }
  return { params, qaPin, expectedComparison, weather, resolveMinBytes };
}

// Require a plain, non-auto-paying MCP transport, as for inspectMcp.
export async function prepareMcp(client, baseUrl, action, urls = [], {
  maxUsdc = prices[action], network = "eip155:8453",
} = {}) {
  const expected = buildEndpoint(baseUrl, action, action === "data-qa" ? [] : urls);
  const check = quoteChecker(expected, maxUsdc, network, true);
  const { params, qaPin, expectedComparison, weather, resolveMinBytes } = await pinMcp(client, baseUrl, action, urls, expected);
  const quote = await quoteMcp(client, structuredClone(params));
  return {
    ...check(quote, qaPin, expectedComparison), url: new URL("/mcp", expected.origin).href,
    method: "tools/call", params, ...(weather && { weather }), ...(resolveMinBytes && { resolveMinBytes }),
  };
}

export async function payMcp(client, baseUrl, action, urls, {
  signer, privateKey, maxUsdc = prices[action], network, receiptPath, expectedRequestSha256, recoverable = false,
} = {}) {
  let receiptFile;
  try {
    if (!signer && !privateKey) throw new Error("An authorized signer or privateKey is required for pay mode.");
    const expected = buildEndpoint(baseUrl, action, action === "data-qa" ? [] : urls);
    checkRecoveryOptions(expected, { recoverable, receiptPath, network });
    if (recoverable && directOrigins.get(client) !== expected.origin) {
      throw Error("Recovery requires a direct connectMcp client on FetchDelta. No payment attempted.");
    }
    if (action === "gpu-history" && !receiptPath) throw new Error("Dataset purchases require a private receipt file.");
    if (expected.searchParams.has("includeSource") && !receiptPath) throw new Error("Source purchases require a private receipt file.");
    if (action === "page-watch-30d" && !receiptPath) throw new Error("Watch purchases require a private receipt file.");
    const { params, qaPin, expectedComparison } = await pinMcp(client, baseUrl, action, urls, expected, recoverable);
    checkRequestPin(expected, qaPin, expectedRequestSha256);
    const recovery = recoverable ? newRecovery(expected, expectedComparison) : undefined;
    if (recovery) params._meta[recoveryMeta] = "v1";
    receiptFile = await reserveReceipt(receiptPath, recovery);
    const wallet = await createBuyer(expected, { signer, privateKey, maxUsdc, network, qaPin }, true, receiptFile);
    const quote = await quoteMcp(client, structuredClone(params));
    checkPaymentResource(expected, quote.paymentRequired, true);
    const payload = await wallet.createPaymentPayload(quote.paymentRequired);
    params._meta["x402/payment"] = payload;
    if (recovery) {
      if (!receiptFile.authorization?.recoverable) throw Error("Missing recovery checkpoint. Do not retry.");
      params._meta[recoveryMeta] = "fd1_" + recovery.key;
    }
    // Exactly one signed attempt. Never propagate transport errors that
    // could include private request metadata or a payment authorization.
    let result;
    try {
      result = await client.callTool(params, undefined, { timeout: 90000 });
    } catch (error) {
      if (!recovery) throw error;
      throw Error("Delivery interrupted. Keep the pending file and use recover. Do not repurchase.");
    }
    const payment = result._meta?.["x402/payment-response"];
    const structured = result.structuredContent;
    const valid = structured && typeof structured === "object" && !Array.isArray(structured);
    const { access: ignoredAccess, sourceBase64: ignoredSource, ...body } = valid ? structured : {};
    const access = result._meta?.[watchAccessMeta];
    const receipt = { status: result._meta?.["com.fetchdelta/http-status"] ?? 200,
      deliveryJws: result._meta?.["com.fetchdelta/receipt"] ?? null, payment,
      body: { ...body, ...(access ? { access } : {}) } };
    if (recovery) receipt.recoveryStatus = result._meta?.[recoveryMeta] === "saved-v1" ? "saved-v1" : "unconfirmed";
    if (params.arguments.includeSource) receipt.body.sourceBase64 = result._meta?.["com.fetchdelta/page-source"];
    if (action === "gpu-history") {
      body.archive = { ...body.archive };
      delete body.archive.data;
      receipt.body.archive = { ...body.archive, data: result._meta?.["com.fetchdelta/gpu-archive"] };
    }
    await finishPurchase(expected, receipt, receiptFile,
      result.isError ? "Paid MCP tool returned an error" : valid ? undefined : "Missing structured result", expectedComparison, qaPin);
    return { ...receipt, body, ...(receiptPath ? { receiptFile: receiptPath } : {}) };
  } finally {
    await receiptFile?.close();
  }
}

export async function pollMcp(client, receipt, baseUrl) {
  const expectedOrigin = buildEndpoint(baseUrl, "resolve", ["https://example.com"]).origin;
  const url = new URL(receipt?.body?.watch?.statusUrl);
  const match = /^\/api\/page-watch-30d\/([0-9a-f-]{36})$/i.exec(url.pathname);
  if (url.origin !== expectedOrigin || url.search || url.hash || !match) throw new Error("Watch receipt belongs to a different API.");
  const token = receipt?.body?.access?.token;
  if (!/^[0-9a-f]{64}$/i.test(String(token || ""))) throw new Error("The receipt has no valid watch token.");
  const result = await client.callTool({
    name: "poll_watch", arguments: { id: match[1] }, _meta: { "com.fetchdelta/watch-token": token },
  });
  if (result.isError) throw new Error(result.structuredContent?.error || "Watch poll failed.");
  return checkWatchPoll(receipt, result.structuredContent);
}

export async function main(argv = process.argv.slice(2)) {
  let client;
  try {
    const [mode, action, ...args] = argv;
    if (!mode || ["--help", "-h"].includes(mode)) {
      console.log(`FetchDelta MCP client ${CLIENT_VERSION} (Node.js 22+)
  tools
  preview <url> [--include-source]
  preview market [--view repeat | --service fetchdelta | --host fetchdelta.com [--pay-to <address>]]
  preview|inspect|pay data-qa (--record <file> | --records <file> --pick <recordSha256>) [--edition <hash>] [--receipt <file> for pay]
  preview gpu [--model h100] [--gpus 8] [--hours 24] [--market spot] [--minVram 80] [--placement single_node] [--area eu|us|au|ca|de|fi|fr|gb|id|in|jp|no]
  preview gpu --model h100 --requireDaily 1|YYYY-MM-DD|YYYY-MM-DD..YYYY-MM-DD
  preview gpu --model h100 --hours 24 --budgetUsd 500 (free sizing only, no --gpus)
  inspect|pay gpu-prices [fixed-count options only] [--edition <hash>]
  inspect|pay gpu-series [--model nvidia-h100] [--edition <hash>]
  preview gpu --date latest|YYYY-MM-DD
  inspect|pay gpu-index --date YYYY-MM-DD [--edition <hash>]
  inspect|pay gpu-history [--edition <hash>] [--receipt <file> required for pay]
  unpack <receipt-file> <new-json-file> (offline)
  For US states use --city "City, ST" --country US. Resolve multiple matches with place.choices before paying.
  preview|inspect|pay weather --city <name> [--country GB] [--units metric|imperial] [--hours 1-48 (hourly only) | --days 1-7 (daily only)] [--localHours 08:00-17:00] [--durationHours 3] [--maxPrecipPct 20] [--maxWindKph 15] [--requireWindow 1] [--requireObservation 1] [--edition <hash>]
  Alternative location: --lat 59.44 --lon 24.75 or --station EETN. Optional: --timezone Europe/Tallinn --eventStart <ISO-minute-with-Z-or-offset> --minTempC 10 --maxTempC 25
  inspect|pay x402-scout [--view repeat | --category Data | --service fetchdelta] [--edition <hash>]
  inspect|pay x402-market [--edition <hash>]
  inspect|pay diff <url> [--since-sha256 <prior diff currentHash>] [--markdown-sha256 <new hash>]
  inspect <pricing-snapshot|page-watch-30d> <url> [url...]
  inspect page-watch-30d <url> [url...] --product-sha256 <hash[,hash...]>
  inspect|pay resolve <url> [--source-sha256 <hash>] [--include-source] [--markdown-sha256 <hash>] [--table-sha256 <hash>] [--company-sha256 <hash> | --product-sha256 <hash>] [--receipt <file>]
  --include-source requires a matching --source-sha256 for resolve and --receipt for pay.
  pay resolve: append --summary-only after --receipt <file>. Use fetchdelta read page or read table offline.
  resolve and pricing-snapshot: --max-result-bytes N caps HTTP JSON before settlement, not headers or MCP framing.
  pay weather: append --request-sha256 <approved digest> --receipt <file> --summary-only [--recoverable].
  Use fetchdelta read weather to read the saved forecast offline.
  prepare <action> [same arguments as inspect] (unpaid, checked MCP tool, arguments and amount)
  pay <action> [same arguments as inspect] [--request-sha256 <hash from prepare>] [--receipt <file>] [--recoverable]
  --recoverable requires a private receipt; GPU, weather, market, pinned resolve, pricing-snapshot or page-watch-30d on FetchDelta Base.
  Pages: distinct direct public HTTPS URLs without query strings. Keeps private URLs locally and an encrypted seller copy.
  If interrupted, use fetchdelta recover --receipt <pending-file> --out <new-file>. Do not repurchase.
  poll <receipt-file>

Only pay can sign. Watch purchases require --receipt; tokens are never printed.
Environment: API_BASE_URL (default https://fetchdelta.com), EVM_PRIVATE_KEY,
MAX_PAYMENT_USDC (default product price), PAYMENT_NETWORK (default eip155:8453).`);
      return;
    }
    if (mode === "unpack") {
      if (args.length !== 1) throw new Error("Use unpack <receipt-file> <new-json-file>.");
      console.log(JSON.stringify(await unpackGpu(action, args[0]), null, 2));
      return;
    }
    if (!["tools", "preview", "inspect", "prepare", "pay", "poll"].includes(mode)) throw new Error("Unknown MCP command.");
    const baseUrl = process.env.API_BASE_URL || "https://fetchdelta.com";
    client = await connectMcp(baseUrl);
    let result;
    if (mode === "tools") {
      if (action || args.length) throw new Error("Use tools without arguments.");
      result = await client.listTools();
    } else if (mode === "preview" && action === "data-qa") {
      result = await client.callTool({ name: "preview_data_qa", arguments: await readQaRecord(args) });
    } else if (mode === "preview" && action === "gpu") {
      result = await client.callTool({ name: "preview_gpu", arguments: Object.fromEntries(gpuPreviewEndpoint(baseUrl, args).searchParams) });
    } else if (mode === "preview" && action === "weather") {
      result = await client.callTool({ name: "preview_weather", arguments: callParams(baseUrl, action, args).arguments });
    } else if (mode === "preview" && action === "market") {
      const { payTo, ...input } = marketPreviewArgs(args);
      result = await client.callTool({ name: "preview_market", arguments: input });
      if (result.isError) throw marketPreviewWait(result.structuredContent) || new Error("Market preview unavailable.");
      if (input.host) checkSellerHost(result.structuredContent, input.host, payTo, baseUrl);
    } else if (mode === "preview") {
      result = await client.callTool({ name: "preview_page", arguments: pagePreviewArgs(action, args) });
    } else if (mode === "poll") {
      if (!action || args.length) throw new Error("Use poll <receipt-file>.");
      result = await pollMcp(client, JSON.parse(await readFile(action, "utf8")), baseUrl);
    } else {
      const recoverable = mode === "pay" && args.at(-1) === "--recoverable";
      if (recoverable) args.pop();
      if (args.includes("--recoverable")) throw Error("Use --recoverable only once, last on an eligible MCP pay command.");
      const { urls: options, receiptPath, expectedRequestSha256, summary } = purchaseArgs(mode, args, action);
      const urls = action === "data-qa" ? await readQaRecord(options) : options;
      const limits = { maxUsdc: process.env.MAX_PAYMENT_USDC || prices[action], network: process.env.PAYMENT_NETWORK || "eip155:8453" };
      if (mode === "inspect") result = await inspectMcp(client, baseUrl, action, urls);
      else if (mode === "prepare") result = await prepareMcp(client, baseUrl, action, urls, limits);
      else result = await payMcp(client, baseUrl, action, urls, {
        ...limits, privateKey: process.env.EVM_PRIVATE_KEY, receiptPath, expectedRequestSha256, recoverable,
      });
      if (summary) result = purchaseSummary(action, result, receiptPath);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    await client?.close();
  }
}

const entrypoint = process.argv[1] ? await realpath(process.argv[1]).catch(() => null) : null;
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) await main();
