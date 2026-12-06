[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/Haotische/token-rader/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/Haotische/token-rader/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Launch Radar

An entry for make.fun's `token-radar-01` bounty: read the sealed DefiLlama
snapshot, find the protocols that still record no token, rank them by the
market value a launch would plausibly carry, and show how to farm each one
before it issues.

## How it runs

```
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

`main.ts` (Node 22, standard library only) writes into the output directory:

- `board.json` — the ranked board: every watchlist protocol plus the
  strongest pre-token protocols below the watchlist floor.
- `data.js` — the same board in the shape the dashboard renders.
- `dashboard/` — a static page (board, filters, per-protocol detail view,
  and the already-trading set kept apart). It renders with no network.
- `screenshots/` — the board, a detail view and a filtered view.
- `dossier.json` — written with `buildDossier` from `vendor/makefun-board.ts`.

## The model in one paragraph

Protocols that already trade price themselves: for each family of categories
(lending, trading, yield, staking, real-world assets, …) the model takes the
median market-cap-to-TVL multiple of the family's live-token members in the
snapshot, winsorised so one outlier cannot set the price. A pre-token
protocol's implied value is its own TVL times its family's multiple, tilted
by its seven-day TVL momentum (asymmetrically: inflow spikes past +25% are
quarter-weighted as likely incentive-driven) and by how long it has operated
without a token, then discounted for single-chain concentration and for
categories whose pre-token TVL churns. Each row also carries the peer
group's 25th–75th percentile valuation range and a 0–100 confidence score
grading the evidence behind the number; the dashboard's Methodology view
states the whole model, its inputs and its limits. No protocol is named or special-cased anywhere: the same arithmetic
scores every row, and the dashboard recomputes each row from the same inputs
so the page and the board cannot disagree.
