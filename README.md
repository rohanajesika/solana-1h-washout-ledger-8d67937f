# solana-1h-washout-ledger-8d67937f

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/rohanajesika/solana-1h-washout-ledger-8d67937f/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/rohanajesika/solana-1h-washout-ledger-8d67937f/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Eight-Hour Washout Ledger: a cash-default paper-trading bot for make.fun's
`solana-bars-1h` template (`bars-replay/v1`, hourly bars, paper money only).

It sits in cash until a symbol has fallen at least 3.3% over eight hours
(unusual for that symbol's own volatility) or capitulated over twenty-four,
buys up to four such names near the 25% weight cap, and banks the bounce with
a 3% take-profit, a trailing stop, a hard stop, and an 18-hour time stop. A
quieter sleeve buys pullbacks inside a broad uptrend, and small late probes
keep a quiet window above the minimum-trades guardrail.

Entrypoint: `main.ts` (Node 22, erasable TypeScript), speaking the kit's
vendored `vendor/makefun-bars.ts` shim. Deterministic: no clock, no network,
no randomness, no environment reads.
