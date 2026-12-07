# Benchmark methodology

`scripts/bench/nowplaying.mjs` compares the original and transformed `NowPlayingStore` factory on
seeded synthetic presence batches.

```powershell
node scripts/bench/nowplaying.mjs
```

It runs the synthetic fixture by default, or a locally extracted factory given as an argument.
The fixture is written independently except for the statements the patcher must match, which
mirror the client's structure. Extracted client files are never committed.

These are Node microbenchmarks. They say nothing about frame time, CPU use, memory or latency in a
running client, and results are noisy. A performance claim requires repeated A/B sessions on the
same host and account state, reporting median and spread, with the protected workloads checked for
regressions. No such measurement exists.

Correctness is checked separately by differential tests comparing state, return values, ordering,
object identity and previously held references.
