# pump-sprint-dec15-bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/WaterRainCat/pump-sprint-dec15-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/WaterRainCat/pump-sprint-dec15-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

An entry for the make.fun **Pump.fun 6H Paper Sprint (Dec 15)**: a
deterministic paper-trading bot for the `pumpfun-replay` harness - 10 SOL
paper capital over a live 6-hour Pump.fun replay, ranked by net PnL. Paper
money only; no real funds are traded.

## Strategy

Entries only come from curves already holding roughly 14-72 SOL of real
reserve (the 1%-of-reserve order cap makes smaller curves untradeable at
meaningful size, and the band screens out the freshest rugs), with broad
net buy flow over the last ~200 slots: several distinct buyers, nobody
dominating, trending up without going vertical. Exits are mechanical -
take-profit, trailing stop, stop-loss, momentum decay and time stops,
plus a rebuy cooldown after any sale. A pacing controller relaxes entry
filters if distinct-coin round trips lag the clock (guardrail: 20+
distinct coins, drawdown under 50%), and flattens before the end. A
drawdown brake shrinks size, then stops normal entries, well below the
guardrail.

Fully deterministic: no clock, no environment, no randomness - batch
slots are the only time, and candidates sort by (score desc, mint asc).

`main.ts` is the bot, run by the grader as `node main.ts`;
`vendor/makefun-bot.ts` is the kit's SDK shim. See `IDEA.md` for details.

## Risk notes

Position size is deliberately small against 10 SOL of paper capital: at
most five positions of 0.12-0.30 SOL, so even a full stop-loss streak
cannot threaten the 50% drawdown guardrail, and the brake cuts size long
before that. The main risk is opportunity cost - filters strict enough to
avoid rugs may sit out a hot window - which is why the pacing controller
relaxes them in tiers rather than letting the distinct-coin guardrail
fail. Slippage caps (600 bps buys, 800 bps sells) reject fills that move
too far from decision-time reserves during the latency gap.
