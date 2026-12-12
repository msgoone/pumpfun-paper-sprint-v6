# Seasoned-Crowd Pyramid — Pump.fun Paper Sprint

[![make.fun](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c?utm_source=badge&utm_medium=readme)
[![rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/msgoone/pumpfun-paper-sprint-v6/rank.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=badge&utm_medium=readme)
[![reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/msgoone/pumpfun-paper-sprint-v6/reward.svg)](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/leaderboard?utm_source=badge&utm_medium=readme)

Paper-trading bot for the make.fun Pump.fun Paper Sprint replay (10 SOL,
pump.fun bonding curves, deterministic).

## Layers

- **Wallet ledger**: every trade updates a per-wallet record (first seen,
  trade count, distinct coins). A buyer is "seasoned" when old on the tape
  or active across several coins.
- **Soft crowd scoring**: candidates are ranked by growth plus seasoned
  buyer count and seasoned volume share. A hard seasoned threshold was
  swept and rejected — it raised sim dev but collapsed stress.
- **Capped-growth entry**: 5–30 SOL reserve band, 10–60% growth over
  160 slots, ≥6 buyers, ≥62% buy share, seller cap 25%, holder veto >30%.
- **Earned pyramid**: up to 14 adds at +4% reserve steps while working,
  cost budget grows with profit.
- **Clip harvest**: bank 40% at +50%, runner behind a 20% trail.
- **Exits**: 16% shock, 83.5 SOL graduation door, +200% TP, 15% hard stop,
  600-slot time, stale recycle. Creator shield + drawdown ladder bound loss.

## Validation (grade-local, dev kit)

- Dev: **+1.439 SOL**, 74 fills, 25 mints, max drawdown 4.4%
  (incumbent V3: +1.085 SOL).
- Stress-8: median **+0.718 SOL**, p10 −0.841, p90 +1.518, 3/8 below zero
  (incumbent stress median +0.30).
- 408 sim variants swept; final decisions on grade-local + stress only.

## Run

`node main.ts` (Node ≥ 22.18, zero dependencies; vendor shim included).
