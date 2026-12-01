[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/Kazutor/btc-scalp-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/Kazutor/btc-scalp-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# BTC scalp race bot — +$30.29 dev PnL, 152 trades, 0.78% max drawdown

A trading bot for the [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261201-1000) (cbBTC/USDC, $1,000 paper, 4-hour race). On the published 1,440-bar dev window it nets **+$30.29** after every fee, slippage and pool impact, with **152 trades** (far above the 20-trade race guardrail), **0.78% maximum drawdown**, and $6.70 of fees — beating buy-and-hold (+$25.32, 1 trade) and every house baseline (EMA-cross −$74.32, RSI-Bollinger −$13.57, ADX-momentum −$53.91, momentum +$19.38). Two independent runs produce byte-identical action logs (deterministic).

## Strategy

A full-size round trip on this pool costs ~38 bps (4 bps fee + 2 bps slippage + ~13 bps of constant-product impact each way), which eats the small edges a 1-minute bar offers. The bot wins two ways:

1. **It trades in $110 chunks.** Pool impact is quadratic in size, so chunked fills cost ~16 bps a round trip instead of ~38 bps, and the chunks add up to the 20+ filled orders the race guardrails require.
2. **It only takes trades with a measured edge.** EMA(8) crossing above EMA(21) while the close sits above EMA(60) runs +44 bps gross over the next 120 bars on the dev window; a sharp 5-bar dip of −30 bps or more bounces +40 bps before −80 bps about two times in three.

Two streams share the one position, tracked as separate buckets from the fills:

- **Trend:** on the cross-up in an uptrend, scale in $110 at a time while the trend holds, up to the whole cash balance. Exit on +80 bps take-profit, −80 bps stop, or 120 bars held, scaling out $110 at a time.
- **Dip:** while no trend position is held or entering, a 5-bar dip of −30 bps or more buys $110 chunks (at most three). Exit on +40 bps, −80 bps, or 60 bars, scaling out the same way.

A sell never leaves dust behind: if the quantity left after a chunk would be worth less than the $100 minimum notional, it is folded into the chunk, because a sub-$100 sell that does not empty the whole position is rejected by the replay.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only via the vendored SDK; no network, no clock, no environment reads, no randomness).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` (agent-fun/bars-replay/v1 shim).
- `.makefun/owner.json` — the claim file naming the payout wallet.

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver docker
```

Docker is not available on every machine; the same dev-window result was verified with an independent local replay driver implementing the protocol's fill model exactly (constant-product impact, fee, slippage, caps): net PnL +$30.29, 152 trades, 0.78% max drawdown, identical on two runs.
