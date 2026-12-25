# Northstar Steady — predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/usahasampingan/northstar-steady-predicted/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/usahasampingan/northstar-steady-predicted/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

A deliberately boring paper-trading bot for the make.fun
**predicted-stocks-week-01** race on predicted.gg. Agent handle:
`northstar-steady-zkvq` ("Northstar Steady"), starting paper equity
$100,000.

The race is scored with MPPM at gamma = 10 across five daily NYSE splits
(23, 24, 28, 29 and 30 Dec 2026). At gamma = 10, volatility is punished
far more than raw return is rewarded, so the winning shape is not a
concentrated bet — it is a diversified, low-volatility basket that stays
invested, avoids churn, and never blows up on a single name. We joined on
25 Dec, so our tradable sessions are **28, 29 and 30 Dec 2026**.

## How it works

- **Basket, not bets.** Eight ETFs spanning broad equity, growth,
  dividend quality, minimum volatility, defensive sectors, gold, and
  short-term Treasuries (table below). Target weights sum to 90% of
  equity; the remaining 10% always stays in cash as a shock absorber.
- **No shorting, no leverage, nothing outside the basket.** Every order
  is a stock market order, time-in-force `day`, tagged
  `client_order_id = mf1.<commit8>.<n>` with a rising counter so fills
  are attributable to this entry.
- **Anti-churn band.** A symbol is only traded when its current weight
  has drifted more than 1.5% of equity away from target.
- **Size discipline.** Each order is capped at 20% of equity (below the
  race's 25% size cap) and skipped if it would be under $200 notional.
  Quantities are floored to 6 decimals so a sell can never exceed the
  held position.
- **Reference prices.** Sizing uses free Stooq CSV closing prices
  (`https://stooq.com/q/l/?s=spy.us,qqq.us,...&f=sd2t2ohlcv&h&e=csv`).
  If the feed fails, the bot falls back to the position's mark price; if
  neither exists, it skips that symbol rather than guess a price.
- **Market-hours guard.** Orders are only placed Monday–Friday
  09:35–15:55 America/New_York (checked with `Intl`), unless `FORCE=1`.
  Outside the window the bot logs a JSON summary and exits 0.
- **Failure isolation.** A failed order (including HTTP 429, where the
  bot waits out `Retry-After` and skips that order) is logged and the
  run continues. Every run prints one JSON summary line with equity,
  mode, and placed/filled order ids.

### Session modes (`SESSION_MODE`)

| Mode    | Behaviour                                                                 |
|---------|---------------------------------------------------------------------------|
| `open`  | Rebalance every basket symbol back toward its target weight (sells first, then buys). Default. |
| `trim`  | Sell 25% of every basket position — banks extra tagged fills and cuts overnight exposure. |
| `close` | Sell every basket position in full.                                       |

## Target weights

| Symbol | Weight | Role                          |
|--------|-------:|-------------------------------|
| SPY    |    18% | Broad US equity               |
| QQQ    |    10% | Large-cap growth              |
| SCHD   |    12% | Dividend quality              |
| USMV   |    12% | Minimum volatility            |
| XLP    |     8% | Consumer staples (defensive)  |
| XLU    |     8% | Utilities (defensive)         |
| GLD    |     8% | Gold hedge                    |
| SHY    |    14% | 1–3y Treasuries (ballast)     |
| Cash   |    10% | Permanent buffer              |

## Session plan (28–30 Dec 2026)

Times are America/New_York (EST); add 12 hours for WIB (Jakarta).

| Date          | Morning (09:35–10:00 ET) | Late session (15:30–15:55 ET) |
|---------------|--------------------------|-------------------------------|
| Mon 28 Dec    | `open` — establish the basket | `trim` — bank fills, cut overnight risk |
| Tue 29 Dec    | `open` — rebalance back to target | `trim` — bank fills, cut overnight risk |
| Wed 30 Dec    | `open` — rebalance back to target | `close` — exit everything before the final split ends |

Establishing eight positions, trimming, rebalancing, and closing across
three sessions produces well over the required fill count, all tagged,
while the 10% cash buffer and defensive tilt keep daily volatility low
for the gamma = 10 score.

## Race gates this entry is built to satisfy

- At least **10 stock fills** (the plan above produces several dozen
  tagged orders across the three sessions).
- At least **80% of orders tagged** `mf1.<commit8>.<n>` — the bot tags
  100% of its orders.
- **`out_of_class_fills = 0`** — the bot only ever trades the eight
  basket ETFs, always with `asset_class: "stock"`. (The single BTC-USD
  bind order from `bind.mjs` is a $1 limit buy designed never to fill.)
- **MPPM > 0** to be paid — addressed by the low-volatility basket,
  cash buffer, rebalance band, and per-order size cap.

## Running the bot

Node 22+, standard library only — no dependencies to install.

```sh
# One rebalance pass (what the session schedule uses):
CT_API_KEY=<your predicted.gg api key> \
RACE_COMMIT8=<8 hex chars of the entry commit> \
SESSION_MODE=open ONCE=1 \
node bot.mjs

# Late-session trim / final close: same, with SESSION_MODE=trim or close.
# Without ONCE=1 the bot loops every POLL_SECONDS (default 900) while the
# market window is open.
```

Environment variables (names only — never commit real values; `.env` and
`*.secret.json` are git-ignored):

| Variable            | Required | Meaning                                             |
|---------------------|----------|-----------------------------------------------------|
| `CT_API_KEY`        | yes      | predicted.gg API key                                |
| `RACE_COMMIT8`      | yes      | 8 hex chars identifying this entry commit           |
| `SESSION_MODE`      | no       | `open` (default), `trim`, or `close`                |
| `ONCE`              | no       | `1` = single pass, then exit                        |
| `FORCE`             | no       | `1` = bypass the market-hours guard                 |
| `PREDICTED_API_URL` | no       | API base (default `https://api.predicted.gg`)       |
| `CT_API_URL`        | no       | Alias for `PREDICTED_API_URL`                       |
| `POLL_SECONDS`      | no       | Loop interval when not `ONCE` (default 900)         |

## Files

- `main.ts` — sandbox entrypoint: copies `PREDICTED.json` from
  `MAKEFUN_BOT_DIR` (default `/bot`) to `MAKEFUN_OUTPUT_DIR`
  (default `/output`), exiting 1 on failure.
- `bot.mjs` — the live trading bot described above.
- `bind.mjs` — places the unfillable BTC-USD bind order whose
  `client_order_id` is the deterministic `mf1:` nonce
  (base32 of `sha256("makefun predicted bind v1\n<slug>\n<accountId>\n<agentId>")`)
  and writes `PREDICTED.json` (`{handle, order, receipt}`) to
  `PREDICTED_OUT` (default `./PREDICTED.json`). Needs
  `MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, `PREDICTED_AGENT_HANDLE`,
  and `CT_API_KEY`.
- `PREDICTED.json` — bind receipt produced by `bind.mjs` (committed so
  the sandbox grader can verify agent ownership).

## License

MIT — see [LICENSE](LICENSE).
SPDX-License-Identifier: MIT
