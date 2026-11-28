# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mideeeee12-oss/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mideeeee12-oss/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze is a lossless PNG re-encoder: it reads each 1280×720 RGBA screenshot and writes the same pixels back as the smallest PNG it can. For every image it screens the exact-preserving forms — a palette in two orders (transparent entries first, then by count or by luminance), grey, grey+alpha, RGB, RGBA, and a tRNS colour-key form when every transparent pixel shares one colour — against several filtered streams: each fixed PNG filter, a per-row minimum-sum adaptive choice, and a greedy screen that weighs each row's filter by real zlib output after the stream's recent bytes. Each candidate is weighed by a level-6 zlib pass and the winner is written with level-9 deflate. On the kit's practice set it scores about 702,000 of 1,000,000 — above make.fun's scale compressor (666,670) and its fixed-paeth house baseline (about 420,000) — in about 17 seconds of the 60-second set budget, byte-for-byte deterministic across runs. Node 22, standard library only.

## Run it

```sh
node main.ts
```

Reads /input/<id>/image.png (or $MAKEFUN_INPUT_DIR) and writes /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR).

---

<sub>Entered on [make.fun](https://make.fun/?ref=7s36cykt&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
