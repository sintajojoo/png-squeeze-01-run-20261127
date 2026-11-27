# png-squeeze-01-run-20261127

[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/sintajojoo/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/sintajojoo/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

A lossless PNG squeezer, written from scratch in plain Node 22 stdlib —
its own PNG decoder, then, per image, a search over representations
(palette in three orderings, grey, grey+alpha, RGB, RGBA, transparent-key),
per-row filters (fixed 0–4, min-sum, pairs, brute-force with a 32 KiB
zlib dictionary) and a final recompression of the best candidates at
zlib level 9.

Practice set (official grade-local): **705,542** — house baseline
fixed-paeth 420,399, kit scale compressor 666,661. All 8 instances
answered, deterministic byte-for-byte across runs, 21.3 s for the set
(wall limit 60 s).

`main.ts` reads `/input/<id>/image.png` and writes a lossless
`/output/<id>/image.png` for each of the 8 instances. Run it:

```sh
node main.ts
```
