# The encoder in two parts

`sh tiny/build_parts.sh [OUT_DIR]` builds the three-price encoder as `tiny-first.wasm`, which encodes everything (every size, transparency,
lossless), and `tiny-later.wasm`, which adds slow searches. Together they write the files of the single module, byte for byte.

    gzip bytes: first part 128747, later part 10265, together 139012     (single module: 137343)

## Loading
    const enc = await createEncoder('tiny-first.wasm', {variant: 'tiny', later: 'tiny-later.wasm'})   // src/fmavif.js
    enc.loadLater()                                     // on demand; a promise, rejects when it fails, and can be repeated
    enc.encodeTile(pixels, {speedTune: 0, complete: true})   // waits for the later part

At settings 1 to .8 the first part alone loses nothing, so interactive encodes should not wait; slow ones should. Encodes are synchronous, so the
later part always arrives between two of them. The encoder attaches it again whenever it makes a new instance (after a trap, or to
drop the memory of a large image). With several workers, compile it once and post the `WebAssembly.Module` (`{type: 'later', wasm}` in
`src/worker.js`). If it cannot be loaded, or comes from another build, the first part goes on.

## How it works
One link, cut in two by `split_wasm.py` from the linker's symbols and relocations. It is told the *entries* of the later work (`later=` in
`build_parts.sh`); everything reachable without passing an entry is the first part, the rest the later one, with the constants only it reads.
- First calls later through empty slots of the function table; the later part fills them when it is instantiated.
- Later calls first through imports, and uses its memory, table and stack.
- A *flag* (`shapes_for_sale`) is a variable whose value is in the later part's data. The first part reads 0 until that part is there.
- The table is exported under a hash of both parts. A later part of another build finds no such export and does not link.

The script stops at any section, relocation, segment or symbol it does not know. Do not make it guess: read what the linker does, then add the case
and a line in `bench/test_split.py`. `LIST=1 sh tiny/build_parts.sh` lists the later part's functions by size.

## A new search candidate for the later part
1. **One function.** The whole trial, from its offer to undoing a loss, sits behind one `static` function with
   `TINY_WASM_NOINLINE` (or in a file under the `noinline` pragma, as `rect.inc`). If the compiler inlines it, the build stops: "0 symbols are named ..".
   Names must be unique in the encoder.
2. **It adds, never replaces.** The block already has a complete decision when the function is called. It returns a lower cost and leaves the better
   state, or leaves everything as it was. The first part must never need it to finish a block.
3. **What writes the stream stays first.** Block syntax, reconstruction and header fields are used by the frame writer and stay there by themselves.
   Header fields must not depend on whether a search is there, except through what it chose.
4. **One flag.** Beside `shapes_for_sale` in `three_price.hpp`: `static volatile bool` under `TINY_PARTS`, `constexpr true` otherwise. Test
   it where the trial is offered and where it is reset, nowhere else: calling an entry without the part traps. The candidate itself never asks.
5. **Price.** It reads `tp_blocks.trial_price` through a `PricedTrial` and counts its work like any trial. The forecast of the image's work
   includes the trials (`Controller::trial_share`), so it needs a row fitted without the candidate (`fit_trial_work.py`).
6. **Own tables, set up on first use** (or at compile time), not at the start of every frame. Constants that only the later part reads move by
   themselves; one that the first also reads, or that another table points to, stays.
7. **Not lossless only.** Lossless files must not change when the part arrives, because the first part is their encoder.
8. Add the entries and the flag to `later=` in `build_parts.sh`. Look at `LIST=1`: a large helper that is missing is still used by the first part.
9. Check `bench/test_parts.sh`; that the ordinary and the single three-price module are byte-identical if the candidate did not change them;
   and, for the numbers, the first part alone against the full encoder at equal modelled time.

What cannot move: a decision spread over many small pieces of shared code, as most trials inside a leaf. A trial under about 1 KB is not worth
an entry, and neither is one the fast settings (1 to .7) gain from.
