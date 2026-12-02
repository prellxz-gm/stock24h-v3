# stock24h-v3

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/prellxz-gm/stock24h-v3/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/prellxz-gm/stock24h-v3/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

An adaptive two-sleeve portfolio bot: a slow momentum rotation core that holds the drift with very low turnover, plus a volatility-filtered mean-reversion sleeve that only fades stretched moves big enough to pay the ~42 bp round trip, with a regime allocator shifting capital between the sleeves and a drawdown guard cutting exposure.

## Run it

From this repo's root — the paths are relative to the bounty workdir layout,
where the kit sits alongside `repos/` (pass your own `--kit` path if yours
differs):

```sh
node ../kit/stocks-race-24h-20261202-0400-kit/cli/makefun.mjs grade-local \
  --kit ../kit/stocks-race-24h-20261202-0400-kit \
  --bot . --driver process --json
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=jyrqfb5w&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
