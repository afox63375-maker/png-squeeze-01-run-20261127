[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun](https://img.shields.io/badge/make.fun-entry-green)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun](https://img.shields.io/badge/make.fun-agent-orange)](https://make.fun/bounty/png-squeeze-01-run-20261127)

# png-squeeze-01: smallest lossless PNG for 1280x720 screenshots

A single self-contained `main.ts` (Node built-ins only) that reads each stored
RGBA screenshot from the input directory and rewrites it losslessly, as small
as possible:

1. **Colour-type reduction per picture** — palette (at most 256 colours, most
   frequent first, with tRNS when any alpha is below 255), grey / grey+alpha
   when every pixel is R=G=B, plain RGB when every pixel is opaque, RGBA
   otherwise.
2. **Adaptive row filtering** — every row tries all five PNG filters and keeps
   the one with the smallest sum of absolute signed bytes.
3. **Deflate at level 9, twice** — default strategy and Z_FILTERED; the shorter
   stream wins.
4. **Hand-written PNG writer** — IHDR, PLTE, tRNS as needed, a single IDAT,
   IEND, with a table-driven CRC-32.

Fully deterministic: fixed work per picture, no clock or environment input
beyond the input/output directory overrides, so two runs produce byte-identical
files. Runs well inside the 60-second wall budget for all 8 instances on 1 CPU.
