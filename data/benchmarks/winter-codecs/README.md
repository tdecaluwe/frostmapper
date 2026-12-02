# Winter codec prototypes

These prototypes test whether a winter tile (one chunk, one September–August winter, 111×111 cells × five nested depth intervals) could be stored or decoded better than the current format, which is packed 9-bit endpoints compressed with deflate (`src/map/snow-season/packed-winter.js`). The tests also check whether the GPU can decode winters, or compute the displayed statistics directly from them.

None of this is used by the app.

## Running

```
node collect.mjs            # downloads 29 chunk-winters from seNorge into winters/ (~520 MB transferred, 4.3 MB kept)
node bench.mjs [regex]      # sizes and CPU times (formats in cpu-core.mjs); every format is checked against the packed words
```

The GPU benchmark logic is in `gpu-core.mjs` and the CPU comparison in `cpu-core.mjs`. Both run in the browser too: a hosted page bundles them with the winters and runs both parts on the viewer's machine.

`gpu-codecs.html` checks the GPU duals of every format (see below). `gpu.html` needs a static server at the repository root, for example `python3 -m http.server`, and the 20 Sunnmøre winters from `collect.mjs`. It checks the WebGL2 and WebGPU code against `computeSummary` and the packed words, then times it. Open it in a browser with a real GPU for meaningful GPU times. `run-gpu.cjs` runs it headless.

## Formats

| Format | Idea | Random access |
| --- | --- | --- |
| packed | Current form: quality + 10 × 9-bit endpoints, 12 B/cell | yes (shifts) |
| planar u16 | One u16 plane per endpoint | yes |
| AC f64 | The arithmetic codec, now the reference (`arithmetic-interval-codec.js`), 8 B/cell + quality byte | per cell |
| enumerative | The same uniform model, coded exactly with integers. The rank of the 10 nondecreasing endpoints is computed in the combinatorial number system (u64 as two u32s, binomial table), giving 63.6 bits in a fixed 8 B, stored big-endian. The ranked sequence is mirrored so that the season start is most significant, as in the arithmetic codec. A quality nibble is stored alongside. | per cell |
| block | Texture-compression style. Each 8×8 (or 4×4) block stores per endpoint a base, a bit width, and whether it is coded as a value or as a gap from the previous endpoint, followed by fixed-width offsets. Sea cells are masked out. A pixel needs only its block header and its own bits. | yes |
| context | Spatial model: copy from left / up / up-left / up-right, or code quality and then each endpoint's residual from max(MED of neighbours, previous endpoint). The context is the endpoint, the previous residual and the local gradient. Coded with adaptive binary probabilities by an LZMA-style range coder or a two-state interleaved binary rANS. With *n strips*, each strip is an independent stream. | no |

## Results

The sample covers four chunks (Sunnmøre 1/9, Oslo 3/12, Finnmark 8/3, Røros 3/9) × winters 2018, 2020 and 2023. All figures are averages per chunk-winter on Node 22 (4 vCPU). Deflate is raw deflate at zlib level 6, as `CompressionStream` uses, applied to each format's bytes.

| Format | Bytes | + deflate | Encode ms | Decode ms | Encode ms (+ deflate) | Decode ms (+ inflate) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **packed (current)** | 147.9 KB | **33.9 KB** | 0.04 | 0.03 | 3.9 | **0.4** |
| planar u16 | 258.7 KB | 57.1 KB | 0.8 | 0.7 | 8.8 | 1.2 |
| AC f64 (reference codec) | 110.9 KB | 39.3 KB | 17.1 | 7.9 | 19.5 | 8.0 |
| enumerative u64 | 104.7 KB | 38.9 KB | 1.2 | 4.3 | 3.3 | 4.6 |
| block 8×8 | 53.7 KB | 43.6 KB | 5.7 | 3.4 | 6.9 | 4.0 |
| block 4×4 | 54.2 KB | 46.5 KB | 6.3 | 3.3 | 7.5 | 3.5 |
| context + range coder | **30.5 KB** | (no gain) | 11.5 | 10.8 | – | – |
| context + rANS | 30.5 KB | (no gain) | 25.2 | 11.1 | – | – |
| context + rANS, 8 strips | 32.0 KB | (no gain) | 23.3 | 11.1 | – | – |
| context + rANS, 37 strips | 36.4 KB | (no gain) | 18.9 | 10.5 | – | – |

Findings:

- **Deflate on the packed words is hard to beat.** Neighbouring 1 km cells often repeat whole records, and the sea cells are all zero. Deflate's string matches exploit both. On this data, order-0 statistics of the fields or their spatial deltas are larger than deflate's output.
- **The spatial context model gains 10%.** It saves 3.4 KB per winter, and decodes about 25× slower than native inflate (10.8 ms against 0.4 ms) in JavaScript. An idealised static model of the same kind comes to about 28 KB, so even a much better coder in this family wins little. Finer contexts lost to dilution.
- **rANS and the range coder give the same size with the same model.** That is expected: the model sets the size, and decoding time is spent in the model. rANS encodes 2× slower here because it has to code backwards from a recorded pass. Interleaved rANS is usually chosen for decode throughput, and in JavaScript with an adaptive model that advantage does not appear.
- **Deflate on top of an entropy coder does nothing**, so it is left off. It helps the fixed-size formats a lot, because it finds repeated records: AC from 110.9 to 39.3 KB, enumerative from 104.7 to 38.9 KB.
- **For deflate, byte layout matters as much as the code.** Deflate finds byte strings that repeat, so a fixed-size code compresses well when neighbouring cells' records start with the same bytes. That happens when the most significant bits come from endpoints that neighbours share. In the arithmetic codec, the first decisions (season starts) fill the leading bits. The first enumerative version ranked from the season end down and stored the rank little-endian. It shared 1.5 leading bytes with the left neighbour against the arithmetic codec's 3.3, and deflated to 46.0 KB. Big-endian alone gave 42.5 KB, and mirroring the sequence gives 38.9 KB, slightly smaller than the arithmetic codec. Packed + deflate still wins. Past the first byte where two cells differ, an arithmetic code mixes every remaining endpoint into every remaining bit, while packed fields stay at fixed positions where deflate can still match them.
- **Independent strips, needed for parallel decoding, cost a lot.** Eight strips add 5%, and 37 strips add 19%, because each strip learns its probabilities from scratch.
- **The app's interval codec is now this enumerative code** (`src/map/snow-season/interval-codec.js`, mirrored at each winter's own last day, 466.8 KB with quality nibbles against 467.1 KB for this prototype's fixed day 366). The arithmetic codec stays as a reference (`arithmetic-interval-codec.js`, the "AC f64 (reference codec)" rows).
- **The enumerative code is the integer form of the arithmetic codec's model.** It is the same size (63.6 of 64 bits), and encodes 14× and decodes 1.8× faster on the CPU. It has no floating point and no f64 rounding rules, and it ports to WGSL and GLSL directly. It cannot produce the current codec's bytes, but nothing is stored in that format.

## GPU

`gpu.html` uses one chunk (Sunnmøre 1/9) and its 20 cohort winters (2006–2025).

**Exactness (the main result here):**

- WebGL2 fragment shader (GLSL ES 3.00, integers only), one fragment per cell. It reads the cell's 20 winters, extracts the depth's interval, maps it through each winter's calendar table, and computes the 95% quantiles by rank selection, the whole-years rule and the leap-day total. For depths 0, 10 and 20 cm, its state, start, end and total match `computeSummary` on every cell. It does so with the winters given as packed words, as enumerative records (decoded per pixel by binary search over the binomial table) or as 8×8 blocks (decoded per pixel by popcount and bit extraction).
- WGSL compute shaders that decode every cell of all 20 winters back to packed words reproduce the words exactly for both the enumerative and the block format.

**Timing:** this container has only SwiftShader, which emulates the GPU on the CPU, so its figures say nothing about real GPUs. For reference, on SwiftShader with 4 vCPU, one chunk's 20-winter statistics took 22 ms from packed words, 37–45 ms from blocks and 61–83 ms from enumerative records. The CPU's `computeSummary` took about 10 ms, and inflating the 20 winters took 14.5 ms in Chromium. Per pixel, the packed shader does about 60 texel fetches and 800 comparisons, which a real GPU handles for a whole chunk in well under a millisecond. Measure on real hardware before relying on that estimate.

### Measured on an iPhone

The first real-GPU run used the hosted page on an iPhone (iOS 18.7, Apple GPU, the Claude app's WebKit view) with 20 repetitions. Every GPU result and every round trip was exact. WebKit's timer counts whole milliseconds, so the GPU figures, averaged over 20 runs, are only good to about ±0.05 ms.

| Step (one chunk, 20 winters) | iPhone | SwiftShader (container) |
| --- | ---: | ---: |
| CPU `computeSummary`, one depth | 6.4–7.9 ms | 8.9–11 ms |
| GPU statistics from packed words | **0.15–0.2 ms** | 22 ms |
| GPU statistics from 8×8 blocks | 0.25 ms | 37–45 ms |
| GPU statistics from integer AC records | 0.2–0.35 ms | 61–83 ms |
| WebGPU decode of all 20 winters, 8×8 blocks | 0.55 ms (2.1 ms with readback) | 32–35 ms |
| WebGPU decode of all 20 winters, integer AC | 2.35 ms (3.15 ms with readback) | 66–89 ms |
| CPU inflate of 20 winters (DecompressionStream) | 6.6 ms | 14.5 ms |

- The statistics shader is about 40× faster than `computeSummary` on the same phone. Decoding per pixel costs little: all three input formats take a fraction of a millisecond.
- The end-to-end cost is now dominated by the CPU inflating the 20 winters (6.6 ms per chunk) and by uploading 3 MB of packed words. The GPU pays off when the winters stay on the GPU between computations, for example when switching depth. That costs about 0.2 ms per chunk instead of about 7 ms. One chunk takes 3 MB packed, or 1.3 MB as blocks.
- On the CPU the formats rank as in Node. Packed + deflate inflates and decodes in 0.44 ms. The context coders are 10% smaller but take 7.6–10.6 ms to decode. In JavaScriptCore, rANS decodes about 30% faster than the range coder (7.6 against 10.6 ms), unlike V8.
- WebKit's CompressionStream compresses less than zlib level 6: packed + deflate is 34.4 KB a winter on the phone against 33.9 KB in Chromium and Node. The app's stored winter size therefore depends on the browser that collected it.

## GPU duals of every format

`gpu-codecs.mjs` and `gpu-codecs-wgsl.mjs` give each format a WebGPU encoder and decoder. Each produces the same bytes as the CPU encoder and the same packed words as the CPU decoder. `gpu-codecs.html` checks and times them on the sample winters, and the hosted benchmark runs them next to the CPU versions. Everything uses integers only:

- **Packed, planar, integer arithmetic code:** one thread per cell.
- **Blocks:** decoded with one thread per cell. Encoding takes three passes: per block (widths and size), one thread laying out offsets, then per block again (its bits, with atomic ORs).
- **Current arithmetic codec (f64):** one thread per cell. The codec's state is 52-bit integers in doubles, and where it multiplies or divides, JavaScript rounds to 53 significant bits. The shader reproduces each such step exactly with 32-bit limbs. `fdiv(R, m, d) = floor(RNE(RNE(R·m) / d))` covers binary steps and the one-endpoint tail, and `gq(R, A, den) = floor(RNE(R · RNE(A / den)))` covers the closed-form tail. The decoder replaces the CPU's run cache and table-guided search with binary searches over the same boundaries.
- **Context model with range coder or rANS:** one thread per strip and winter, with the adaptive model in a scratch buffer. The range coder carries in a 33rd bit. rANS records the decisions forwards and codes them backwards. A layout pass and a copy pass then pack the strips as the CPU does.

All 20 GPU encoders and decoders matched the CPU exactly on the 12 sample winters (SwiftShader). Timing them needs a real GPU: run the hosted benchmark.

## Rendering straight from winters

The app never decodes winters while drawing. Winters are decoded when a summary (one chunk, one depth, one set of winters) is computed on the worker pool. Summaries and the zoom pyramid are stored, and tiles are painted from them onto canvases, which the app's contour reprojection then reprojects. Decoding in a tile layer therefore means computing the statistics on the GPU from winter textures, as the prototype shader does.

- **Inside OpenLayers' `WebGLTile` layer: no, not without replacing its renderer.** OpenLayers 10.6 creates a WebGL1 context (`ol/webgl.js`). Its shaders are GLSL ES 1.00, with no unsigned integers, bit operations or integer textures. `DataTile` data is uploaded only as `UNSIGNED_BYTE` or `FLOAT`, and style expressions have no loops. None of the decoders fit. A subclass with its own WebGL2 renderer could do it, but the layer would also have to reproject in the shader for every projection the app supports, bypassing the contour reprojection.
- **Practical route: the GPU as the summary engine.** Run the shader above, or a WGSL compute version, for one chunk and depth, read back a 111×111 result, and feed the existing aggregate, pyramid and canvas pipeline. Upload the packed words as they come out of inflate (148 KB per winter, 3 MB per chunk). The packed words need no entropy decoding on the GPU and gave the fastest shader. Blocks would cut GPU memory 2.75× at some cost per pixel.
- Entropy-coded formats (deflate, the context coders) cannot be decoded per pixel. They are sequential, so they would stay a storage format inflated on the CPU, where native inflate is already the fastest step.
