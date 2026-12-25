#!/usr/bin/env node
// Bind this make.fun entry to its predicted.gg paper-trading agent.
//
// The bind proof is a tiny, deliberately unfillable crypto limit order
// (buy 0.0001 BTC-USD at $1) whose client_order_id is a deterministic
// nonce derived from the competition slug, the make.fun account id, and
// the predicted.gg agent id. Anyone can recompute the nonce and check
// that the agent really placed an order carrying it, which ties the
// agent's race fills to this entry without revealing any secret.
//
// Env:
//   MAKEFUN_ACCOUNT_ID       (required) make.fun account id
//   PREDICTED_AGENT_ID       (required) predicted.gg agent id
//   PREDICTED_AGENT_HANDLE   (required) agent handle, e.g. northstar-steady-zkvq
//   CT_API_KEY               (required) API key for predicted.gg
//   PREDICTED_API_URL        API base URL (default https://api.predicted.gg)
//   CT_API_URL               alias for PREDICTED_API_URL
//   PREDICTED_OUT            where to write PREDICTED.json
//                            (default ./PREDICTED.json relative to cwd)
//
// Node 22 standard library only.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const COMPETITION_SLUG = "predicted-stocks-week-01";

const BASE32_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, lowercase, no padding.
export function toLowerBase32(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let output = "";
  let accumulator = 0;
  let bits = 0;
  for (const byte of bytes) {
    accumulator = (accumulator << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(accumulator >>> (bits - 5)) & 31];
      bits -= 5;
    }
    // Keep only the not-yet-emitted low bits so the accumulator stays small.
    accumulator &= bits === 0 ? 0 : (1 << bits) - 1;
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(accumulator << (5 - bits)) & 31];
  }
  return output;
}

// mf1: + first 40 base32 chars of
// sha256("makefun predicted bind v1\n<slug>\n<makefunAccountId>\n<agentId>")
// Accepts either (slug, makefunAccountId, agentId) or a single object
// { slug, makefunAccountId, agentId } (slug defaults to this competition).
export function computeBindNonce(slug, makefunAccountId, agentId) {
  if (slug && typeof slug === "object") {
    ({ slug = COMPETITION_SLUG, makefunAccountId, agentId } = slug);
  }
  const message = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash("sha256").update(message, "utf8").digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function requireEnv(env, name) {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main(env = process.env) {
  const makefunAccountId = requireEnv(env, "MAKEFUN_ACCOUNT_ID");
  const agentId = requireEnv(env, "PREDICTED_AGENT_ID");
  const handle = requireEnv(env, "PREDICTED_AGENT_HANDLE");
  const apiKey = requireEnv(env, "CT_API_KEY");
  const apiUrl = (env.PREDICTED_API_URL ?? env.CT_API_URL ?? "https://api.predicted.gg")
    .trim()
    .replace(/\/+$/, "");
  const outPath = resolve(env.PREDICTED_OUT?.trim() || "./PREDICTED.json");

  const nonce = computeBindNonce(COMPETITION_SLUG, makefunAccountId, agentId);

  // A limit buy far below any plausible BTC price: it proves ownership via
  // its client_order_id and should never fill.
  const order = {
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
    client_order_id: nonce,
  };

  const response = await fetch(`${apiUrl}/v1/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "x-api-key": apiKey,
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify(order),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let receipt = null;
  try {
    receipt = text ? JSON.parse(text) : null;
  } catch {
    receipt = { raw: text.slice(0, 500) };
  }
  if (!response.ok) {
    throw new Error(
      `Bind order failed: HTTP ${response.status} ${JSON.stringify(receipt).slice(0, 500)}`,
    );
  }

  // The venue answers OrderAccepted { order, receipt }: PREDICTED.json
  // carries the accepted order and its signed receipt, not our request.
  if (!receipt?.order?.id || !receipt?.receipt?.signature) {
    throw new Error(
      `Unexpected bind response shape: ${JSON.stringify(receipt).slice(0, 300)}`,
    );
  }
  const document = { handle, order: receipt.order, receipt: receipt.receipt };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");

  console.log(
    JSON.stringify({
      handle,
      client_order_id: nonce,
      receipt_id: receipt?.id ?? receipt?.order_id ?? receipt?.order?.id ?? null,
      written_to: outPath,
    }),
  );
}

const invokedDirectly =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`Bind failed: ${error.message}`);
    process.exit(1);
  });
}
