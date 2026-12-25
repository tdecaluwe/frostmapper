# Keeping the WASM small

Two marks for functions of the three-price build (`tiny/src/wasm_codegen.h`). In the ordinary build and in native benches they are empty, so both stay as they are.

- `TINY_TP_SIZE`: compiled for size (`minsize`). For code that runs rarely or whose time goes into the functions it calls.
- `TINY_TP_APART`: never inlined (`noinline`). For a function of some length with several callers, which would otherwise be there several times.
- Both together: a function called from one place in a hot function. `TINY_TP_SIZE` alone does nothing once the function is inlined into a caller without it.

`TINY_WASM_SIZE` and `TINY_WASM_NOINLINE` do the same in every WASM build. Use them only in code that the ordinary build does not contain: that build must stay byte-identical.

Place: `static TINY_TP_SIZE TINY_TP_APART float name(..) {`; in a lambda after the parameters, `[&](int v) TINY_TP_APART {`.

## When
1. Under about .3 % of the time at settings 1 and .5, and in lossless: mark it. Above that, only with a measurement.
2. Not on loops over pixels or coefficients: they lose their vectors. Such a loop is better written with explicit vectors, which is often smaller **and** faster than what the compiler makes of a plain one.
3. Not on helpers of a few instructions: a call costs more bytes than the body.
4. Bytes are gzip bytes of the whole module, never the raw size of the function: one mark changes what is inlined elsewhere, and repeated code is already cheap. Marks do not add up either; build the combination.
5. The files must stay identical, and the time is measured with `time_layouts.py` against its control. Small costs add up: measure the sum of all steps against the start too.

## Finding candidates
`python3 kit/size_table.py [TREE/tools/avif-encoder] [--top N]` lists what each function and table takes in the gzip file (it leaves one out at a time; shares overlap).

What saved the most besides the marks: one body for several sizes where a rule gives places and angles (inverse transforms), tables stored as steps or as a run length per step, and scalar code that only filled a table at the start replaced by the vector code that is there anyway.
Packed tables are nearly random data: gzip adds to them rather than takes away, so a coarser fit or fewer entries is the only gain there.
