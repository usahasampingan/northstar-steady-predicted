// Northstar Steady — sandbox entrypoint for predicted-stocks-week-01.
//
// Strategy in one breath: a deliberately boring, diversified paper-trading
// basket (broad equity, dividend/low-volatility equity, defensive sectors,
// gold, and short-term Treasuries) with a permanent cash buffer, wide
// rebalance bands, and no shorting or leverage. The live trading logic
// lives in bot.mjs and runs outside the sandbox; this file only has one
// job inside the sandbox: hand the bind receipt (PREDICTED.json) from the
// bot directory to the output directory so the grader can verify that the
// paper-trading agent belongs to this entry.
//
// Plain Node.js standard library only, written so Node 22 can run it as-is.

import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const botDir = process.env.MAKEFUN_BOT_DIR ?? "/bot";
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";

try {
  mkdirSync(outputDir, { recursive: true });
  copyFileSync(join(botDir, "PREDICTED.json"), join(outputDir, "PREDICTED.json"));
  console.log(`PREDICTED.json copied from ${botDir} to ${outputDir}`);
} catch (error) {
  console.error(`Failed to copy PREDICTED.json: ${error.message}`);
  process.exit(1);
}
