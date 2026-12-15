# Pump.fun 6H Paper Sprint (Dec 15) - idea notes

Same house template as the Dec 14 sprint, fresh implementation:

- Reserve band 14-72 SOL real: the 100 bps order cap then allows
  0.14-0.72 SOL tickets; 0.12-0.30 SOL sizing stays meaningful without
  moving the curve much.
- Flow filter over ~200 slots: >= 4 distinct buyers, top buyer <= 50% of
  buy volume, net buy flow positive, buys >= sells, trend +2%..+45%.
- Mechanical exits: +35% take-profit, trailing stop armed at +15% with a
  12% drop, -18% stop-loss, ~1h time stop, momentum-decay exit, 10-minute
  rebuy cooldown after a sale.
- Pacing tiers relax filters when distinct-coin round trips lag the
  20-coin guardrail pace; drawdown brake at 15/25/35%.
- Flatten at 96% of the window; deterministic ordering throughout.

Verified locally on a synthetic harness stream: replies are
byte-identical across runs and the bot buys only when every filter
passes.

Parameter rationale: the +35% take-profit is set where pump.fun momentum
typically stalls against the bonding curve's own price impact; the
trailing stop arms at +15% so ordinary noise does not shake the bot out
of a working trade; the -18% stop-loss is wide enough to survive one
whale sell wick inside the reserve band but tight enough that five
simultaneous stops cost under 3% of capital. The 200-slot flow window
(~80 seconds) is long enough to see breadth, short enough that the flow
still describes the present.
