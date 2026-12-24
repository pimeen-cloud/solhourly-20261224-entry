# Lightly In, Then Follow the Strong — Hourly Solana Momentum Rotation

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/pimeen-cloud/solhourly-20261224-entry/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/pimeen-cloud/solhourly-20261224-entry/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

A deterministic TypeScript bot for the hourly Solana bars replay
(`agent-fun/bars-replay/v1`) across FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH
and WIF, ranked by net PnL over the final 72-hour window against a
buy-and-hold baseline.

## The problem with 72 bars

The scored window is three days of hourly bars with no warm-up history
guaranteed. That creates a tension: waiting for a trustworthy signal means
sitting out a third of the window, but rotating on a handful of bars is
mostly trading noise — in backtests on the kit's dev window, rotations that
started after only 6 bars of history churned away their edge in fees and bad
fills, while waiting a full day before the first rotation kept it.

## Strategy

1. **Lightly in, evenly.** On the first tradable bar the bot deploys 40% of
   capital in equal slices across all seven assets and keeps 60% in cash.
   It shares buy-and-hold's early exposure at reduced size instead of betting
   the first day on a signal that does not exist yet.
2. **Rank by risk-adjusted momentum.** Once 24 bars of closes exist, and
   every 12 bars after that, each asset is scored by its mean log return over
   6/12/24-bar lookbacks divided by its trailing 24-bar hourly volatility
   (floored, so a quiet asset cannot win on a tiny denominator alone).
3. **Hold the strongest, sized by volatility.** Only the top 3 assets with a
   positive score are held, weighted inversely to volatility and capped at
   the venue's 25% max weight. Total deployment scales with breadth — the
   share of the universe scoring positive maps deployment from 40% to 100%.
   If nothing scores positive, the target is all cash: in a broad sell-off,
   not losing is the trade.
4. **Respect the fill mechanics.** Orders decided on bar *k* fill at bar
   *k+1*'s open, and a sell's proceeds cannot fund a same-reply buy, so a
   rotation that needs sells sends them first and the buys one bar later,
   once the cash is actually in. Rotations that only add exposure buy
   immediately.

Everything is a pure function of the bars received — no clock, no
environment, no randomness, ties broken by symbol name — so two runs
produce byte-identical action logs.

## Backtest

On the kit's 136-bar dev window the bot's net PnL was about -$635 on $10,000
against buy-and-hold's about -$869 (a falling window; losing less is the
point), with max drawdown about 6.4% against buy-and-hold's 10.9%. On
rolling 72-bar slices of the same window it beat buy-and-hold in 12 of 17
slices with a median margin near +$164. The same rotation run every 6 bars
instead of 12, or started after only 6 bars of history, gave the edge back
in fees and churn. Parameters are round numbers chosen for robustness across
slices, not fitted to any single window; a 72-bar crypto window can still
go against any momentum rule, and this bot's edge, if any, is avoiding the
worst of a falling market rather than predicting the best of a rising one.

## Run

The grader runs `node main.ts` (Node 22.18+, TypeScript as-is);
`vendor/makefun-bars.ts` is the kit SDK, copied unchanged. Locally:

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```

## License

MIT — see [LICENSE](LICENSE).
