#!/usr/bin/env node
// Northstar Steady — live paper-trading bot for predicted-stocks-week-01.
//
// The race is scored with MPPM at gamma = 10, which punishes volatility
// hard, so this bot is built to be boring on purpose:
//   * a diversified basket (broad equity, dividend + low-volatility equity,
//     defensive sectors, gold, short-term Treasuries) at 90% invested,
//     keeping a permanent 10% cash buffer;
//   * no shorting, no leverage, nothing outside the basket;
//   * a wide 1.5%-of-equity rebalance band so it does not churn on noise;
//   * every single order capped at 20% of equity (under the 25% size cap)
//     and floored at a $200 minimum notional;
//   * orders only inside NYSE hours, tagged mf1.<commit8>.<n> so the race
//     can attribute fills to this entry.
//
// Node 22 standard library only (global fetch). Configuration via env:
//   CT_API_KEY         (required) API key for predicted.gg
//   RACE_COMMIT8       (required) 8 hex chars identifying this entry commit
//   PREDICTED_API_URL  API base URL (default https://api.predicted.gg)
//   CT_API_URL         alias for PREDICTED_API_URL
//   SESSION_MODE       "open" (default) | "trim" | "close"
//   ONCE=1             run a single pass and exit (otherwise loop in-hours)
//   DRY_RUN=1          plan orders and print them, but place nothing
//   FORCE=1            bypass the market-hours guard (use with care)
//   POLL_SECONDS       loop interval when ONCE is not set (default 900)

import { pathToFileURL } from "node:url";

// Target weights as a fraction of total equity. Sums to 0.90; the other
// 10% stays in cash as a shock absorber for the gamma = 10 score.
export const TARGET_WEIGHTS = {
  SPY: 0.18, // broad US equity
  QQQ: 0.10, // large-cap growth
  SCHD: 0.12, // dividend quality
  USMV: 0.12, // minimum volatility
  XLP: 0.08, // consumer staples (defensive)
  XLU: 0.08, // utilities (defensive)
  GLD: 0.08, // gold hedge
  SHY: 0.14, // 1-3y Treasuries (ballast)
};

const BAND = 0.015; // ignore weight drift within 1.5% of equity
const MAX_ORDER_FRACTION = 0.20; // per-order cap, below the 25% size cap
const MIN_NOTIONAL_USD = 200;
const MAX_ORDERS_PER_RUN = 8; // one order per basket symbol at most: no churn loops
const TRIM_FRACTION = 0.25; // "trim" mode sells this share of each position
const DEFAULT_API_URL = "https://api.predicted.gg";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

// Round a quantity DOWN to 6 decimals so a sell can never exceed the held
// position (no accidental shorts) and a buy never exceeds its notional cap.
export function floor6(value) {
  return Math.floor(value * 1e6) / 1e6;
}

export function formatQty(value) {
  return floor6(value).toFixed(6);
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function firstNumber(source, keys) {
  if (!source || typeof source !== "object") return null;
  for (const key of keys) {
    const n = toNumber(source[key]);
    if (n !== null) return n;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Market-hours guard (America/New_York, Mon-Fri 09:35-15:55)
// ---------------------------------------------------------------------------

export function newYorkClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  return {
    weekday: get("weekday"),
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

export function isMarketOpen(date = new Date()) {
  const { weekday, minutes } = newYorkClock(date);
  if (weekday === "Sat" || weekday === "Sun") return false;
  return minutes >= 9 * 60 + 35 && minutes <= 15 * 60 + 55;
}

// ---------------------------------------------------------------------------
// Reference prices from Stooq (free CSV feed, no key needed)
// ---------------------------------------------------------------------------

export function parseStooqCsv(text) {
  const prices = new Map();
  const lines = String(text).trim().split(/\r?\n/);
  if (lines.length < 2) return prices;
  const header = lines[0].split(",").map((h) => h.trim().toLowerCase());
  const symbolIdx = header.indexOf("symbol");
  const closeIdx = header.indexOf("close");
  if (symbolIdx === -1 || closeIdx === -1) return prices;
  for (const line of lines.slice(1)) {
    const cols = line.split(",");
    const rawSymbol = (cols[symbolIdx] ?? "").trim().toUpperCase();
    const symbol = rawSymbol.replace(/\.US$/, "");
    const close = toNumber((cols[closeIdx] ?? "").trim());
    if (symbol && close !== null && close > 0) prices.set(symbol, close);
  }
  return prices;
}

async function fetchStooqPrices(symbols) {
  const query = symbols.map((s) => `${s.toLowerCase()}.us`).join(",");
  const url = `https://stooq.com/q/l/?s=${query}&f=sd2t2ohlcv&h&e=csv`;
  const response = await fetch(url, {
    headers: { accept: "text/csv" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Stooq HTTP ${response.status}`);
  return parseStooqCsv(await response.text());
}

// Stooq started answering this host with HTTP 404 / a JavaScript browser
// check (28 Dec 2026), which left the first live run with no reference
// prices at all. Yahoo's public chart endpoint is the fallback: one
// request per symbol, regularMarketPrice from the chart metadata.
export function parseYahooChart(data) {
  const meta = data?.chart?.result?.[0]?.meta;
  const price = firstNumber(meta, ["regularMarketPrice", "previousClose"]);
  return price !== null && price > 0 ? price : null;
}

async function fetchYahooPrice(symbol) {
  let lastError = null;
  for (const host of ["query1.finance.yahoo.com", "query2.finance.yahoo.com"]) {
    try {
      const url =
        `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}` +
        `?interval=1m&range=1d`;
      const response = await fetch(url, {
        headers: { accept: "application/json", "user-agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Yahoo HTTP ${response.status}`);
      const price = parseYahooChart(await response.json());
      if (price !== null) return price;
      throw new Error("Yahoo chart carried no usable price");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError ?? new Error("Yahoo price fetch failed");
}

// Reference prices for sizing only (orders are market orders; the venue
// fills at its own quote). Stooq first, Yahoo fills whatever is missing,
// so one dead feed can no longer zero out a whole session.
export async function fetchReferencePrices(symbols) {
  const prices = new Map();
  try {
    for (const [symbol, price] of await fetchStooqPrices(symbols)) {
      prices.set(symbol, price);
    }
  } catch (error) {
    console.error(`Stooq reference feed failed (${error.message}); trying Yahoo.`);
  }
  const missing = symbols.filter((s) => !prices.has(s));
  const fetched = await Promise.allSettled(missing.map((s) => fetchYahooPrice(s)));
  fetched.forEach((result, i) => {
    if (result.status === "fulfilled") prices.set(missing[i], result.value);
    else console.error(`Yahoo reference price failed for ${missing[i]}: ${result.reason.message}`);
  });
  return prices;
}

// ---------------------------------------------------------------------------
// predicted.gg API client
// ---------------------------------------------------------------------------

function loadConfig(env = process.env) {
  const apiKey = env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error("CT_API_KEY is required");
  const commit8 = env.RACE_COMMIT8?.trim().toLowerCase();
  if (!commit8 || !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8 is required and must be 8 hex characters");
  }
  const mode = (env.SESSION_MODE ?? "open").trim().toLowerCase();
  if (!["open", "trim", "close"].includes(mode)) {
    throw new Error(`SESSION_MODE must be open, trim or close (got "${mode}")`);
  }
  const apiUrl = (env.PREDICTED_API_URL ?? env.CT_API_URL ?? DEFAULT_API_URL)
    .trim()
    .replace(/\/+$/, "");
  return {
    apiKey,
    commit8,
    mode,
    apiUrl,
    once: env.ONCE === "1",
    dryRun: env.DRY_RUN === "1",
    force: env.FORCE === "1",
    pollSeconds: Math.max(60, toNumber(env.POLL_SECONDS) ?? 900),
  };
}

async function apiRequest(config, method, path, body) {
  const response = await fetch(`${config.apiUrl}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${config.apiKey}`,
      "x-api-key": config.apiKey,
      accept: "application/json",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 500) };
  }
  return { response, data };
}

async function getEquity(config) {
  const { response, data } = await apiRequest(config, "GET", "/v1/account");
  if (!response.ok) {
    throw new Error(`GET /v1/account failed: HTTP ${response.status}`);
  }
  const equity =
    firstNumber(data, ["equity", "account_equity", "total_equity", "portfolio_value", "net_liquidation_value"]) ??
    firstNumber(data?.account, ["equity", "account_equity", "total_equity", "portfolio_value"]) ??
    firstNumber(data?.data, ["equity", "account_equity", "total_equity", "portfolio_value"]);
  if (equity === null || equity <= 0) {
    throw new Error("GET /v1/account returned no usable equity value");
  }
  return equity;
}

async function getPositions(config) {
  const { response, data } = await apiRequest(config, "GET", "/v1/positions");
  if (!response.ok) {
    throw new Error(`GET /v1/positions failed: HTTP ${response.status}`);
  }
  // The venue returns { as_of, items: [...] }; older shapes kept as fallback.
  const rows = Array.isArray(data)
    ? data
    : Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.positions)
        ? data.positions
        : Array.isArray(data?.data)
          ? data.data
          : [];
  const positions = new Map();
  for (const row of rows) {
    const symbol = String(row?.symbol ?? "").trim().toUpperCase();
    if (!symbol) continue;
    const qty = firstNumber(row, ["qty", "quantity", "shares", "position_qty"]) ?? 0;
    const markPrice = firstNumber(row, [
      "mark_price",
      "current_price",
      "market_price",
      "last_price",
      "price",
    ]);
    const existing = positions.get(symbol);
    if (existing) {
      existing.qty += qty;
      existing.markPrice = existing.markPrice ?? markPrice;
    } else {
      positions.set(symbol, { qty, markPrice });
    }
  }
  return positions;
}

// ---------------------------------------------------------------------------
// Order placement
// ---------------------------------------------------------------------------

// Counter starts at the current epoch second and only ever rises, so
// client_order_ids stay unique across runs while keeping the mf1 tag shape.
let orderCounter = Math.floor(Date.now() / 1000);

function nextClientOrderId(commit8) {
  const id = `mf1.${commit8}.${orderCounter}`;
  orderCounter += 1;
  return id;
}

function retryAfterMs(response) {
  const header = response.headers.get("retry-after");
  if (!header) return 5_000;
  const seconds = toNumber(header);
  if (seconds !== null) return Math.min(Math.max(seconds, 0), 60) * 1000;
  const when = Date.parse(header);
  if (Number.isFinite(when)) {
    return Math.min(Math.max(when - Date.now(), 0), 60_000);
  }
  return 5_000;
}

// Places one market order. Never throws: HTTP errors are logged into the
// returned record so one bad order cannot crash the whole run.
async function placeOrder(config, { symbol, side, qty }) {
  const clientOrderId = nextClientOrderId(config.commit8);
  const payload = {
    symbol,
    asset_class: "stock",
    side,
    type: "market",
    time_in_force: "day",
    qty: formatQty(qty),
    client_order_id: clientOrderId,
  };
  const record = { symbol, side, qty: payload.qty, client_order_id: clientOrderId };
  try {
    const { response, data } = await apiRequest(config, "POST", "/v1/orders", payload);
    if (response.status === 429) {
      const waitMs = retryAfterMs(response);
      console.error(`Rate limited placing ${symbol}; waiting ${waitMs}ms, then skipping this order.`);
      await sleep(waitMs);
      return { ...record, status: "skipped_rate_limited" };
    }
    if (!response.ok) {
      console.error(`Order ${clientOrderId} (${side} ${symbol}) failed: HTTP ${response.status}`);
      return { ...record, status: "error", http_status: response.status, error: data };
    }
    const order = data?.order ?? data ?? {};
    return {
      ...record,
      status: String(order.status ?? "placed"),
      id: order.id ?? order.order_id ?? null,
    };
  } catch (error) {
    console.error(`Order ${clientOrderId} (${side} ${symbol}) threw: ${error.message}`);
    return { ...record, status: "error", error: String(error.message) };
  }
}

// ---------------------------------------------------------------------------
// Planning: decide what (if anything) to trade this pass
// ---------------------------------------------------------------------------

export function planOrders({ mode, equity, positions, prices }) {
  const plans = [];
  const skipped = [];

  for (const [symbol, targetWeight] of Object.entries(TARGET_WEIGHTS)) {
    const position = positions.get(symbol) ?? { qty: 0, markPrice: null };
    const heldQty = Math.max(position.qty, 0); // long only; never short
    // Reference price: external feed first, then the position's mark price.
    // No price at all means we skip the symbol rather than guess.
    const price =
      prices.get(symbol) ??
      (position.markPrice !== null && position.markPrice > 0 ? position.markPrice : null);

    if (mode === "close") {
      // Exit everything we hold in the basket, dust included.
      const qty = floor6(heldQty);
      if (qty > 0) plans.push({ symbol, side: "sell", qty });
      continue;
    }

    if (mode === "trim") {
      // Sell a quarter of each position: banks extra tagged fills and
      // cuts overnight exposure before the next session.
      const qty = floor6(heldQty * TRIM_FRACTION);
      if (qty <= 0) continue;
      if (price !== null && qty * price < MIN_NOTIONAL_USD) {
        skipped.push({ symbol, reason: "trim below minimum notional" });
        continue;
      }
      plans.push({ symbol, side: "sell", qty });
      continue;
    }

    // mode === "open": rebalance toward the target weight.
    if (price === null) {
      skipped.push({ symbol, reason: "no reference or mark price" });
      continue;
    }
    const currentValue = heldQty * price;
    const targetValue = equity * targetWeight;
    const diff = targetValue - currentValue;
    if (Math.abs(diff) <= BAND * equity) {
      skipped.push({ symbol, reason: "inside rebalance band" });
      continue;
    }
    let notional = Math.min(Math.abs(diff), MAX_ORDER_FRACTION * equity);
    if (diff < 0) notional = Math.min(notional, currentValue); // sell only what we hold
    if (notional < MIN_NOTIONAL_USD) {
      skipped.push({ symbol, reason: "below minimum notional" });
      continue;
    }
    let qty = floor6(notional / price);
    if (diff < 0) qty = Math.min(qty, floor6(heldQty));
    if (qty <= 0 || qty * price < MIN_NOTIONAL_USD) {
      skipped.push({ symbol, reason: "rounded quantity below minimum notional" });
      continue;
    }
    plans.push({ symbol, side: diff > 0 ? "buy" : "sell", qty });
  }

  if (mode === "close") {
    // Also exit any long position outside the basket (e.g. a symbol left
    // over from an earlier basket version): "close" must end flat, or a
    // stray holding keeps scoring risk after the final session.
    for (const [symbol, position] of positions) {
      if (symbol in TARGET_WEIGHTS) continue;
      const qty = floor6(Math.max(position.qty, 0));
      if (qty > 0) plans.push({ symbol, side: "sell", qty });
    }
  }

  // Sells first so buys can use the freed cash in the same pass.
  plans.sort((a, b) => (a.side === b.side ? 0 : a.side === "sell" ? -1 : 1));
  return { plans, skipped };
}

// ---------------------------------------------------------------------------
// One trading pass
// ---------------------------------------------------------------------------

async function runOnce(config) {
  const summary = {
    ts: new Date().toISOString(),
    mode: config.mode,
    equity: null,
    orders: [],
    placed_order_ids: [],
    filled_order_ids: [],
    skipped: [],
  };
  try {
    summary.equity = await getEquity(config);
    const positions = await getPositions(config);

    // Stooq, then Yahoo for whatever is missing; position mark prices
    // remain the last fallback inside planOrders.
    const prices = await fetchReferencePrices(Object.keys(TARGET_WEIGHTS));
    summary.reference_prices = Object.fromEntries(prices);

    const { plans, skipped } = planOrders({
      mode: config.mode,
      equity: summary.equity,
      positions,
      prices,
    });
    summary.skipped = skipped;

    // The per-run cap stops churn in open/trim; close must place every
    // exit order, including non-basket leftovers, so it is not capped.
    const capped =
      config.mode === "close" ? plans : plans.slice(0, MAX_ORDERS_PER_RUN);
    summary.dry_run = config.dryRun;
    for (const plan of capped) {
      const record = config.dryRun
        ? { ...plan, qty: formatQty(plan.qty), status: "dry_run" }
        : await placeOrder(config, plan);
      summary.orders.push(record);
      if (record.id) {
        summary.placed_order_ids.push(record.id);
        if (/fill/i.test(record.status)) summary.filled_order_ids.push(record.id);
      }
    }
  } catch (error) {
    summary.error = String(error.message);
    console.log(JSON.stringify(summary));
    throw error;
  }
  console.log(JSON.stringify(summary));
  return summary;
}

async function main() {
  const config = loadConfig();

  if (!config.force && !isMarketOpen()) {
    const { weekday, minutes } = newYorkClock();
    const hh = String(Math.floor(minutes / 60)).padStart(2, "0");
    const mm = String(minutes % 60).padStart(2, "0");
    console.log(
      JSON.stringify({
        ts: new Date().toISOString(),
        mode: config.mode,
        equity: null,
        orders: [],
        placed_order_ids: [],
        filled_order_ids: [],
        note: `Outside NYSE trading window (New York ${weekday} ${hh}:${mm}); no orders placed.`,
      }),
    );
    return;
  }
  if (config.force && !isMarketOpen()) {
    console.error("FORCE=1 set: trading outside the usual NYSE window.");
  }

  for (;;) {
    await runOnce(config);
    if (config.once) return;
    await sleep(config.pollSeconds * 1000);
    if (!config.force && !isMarketOpen()) {
      console.log("Market window closed; exiting loop.");
      return;
    }
  }
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`Northstar Steady bot failed: ${error.message}`);
    process.exit(1);
  });
}
