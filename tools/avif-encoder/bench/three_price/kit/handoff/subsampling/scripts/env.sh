# Source this first: . ./env.sh   Set the variables below in the shell, or edit your own copy.
: "${SUB_NEW:?tools/avif-encoder of the tree to test}"
: "${SUB_BASE:?tools/avif-encoder of a tree at 9f02195e, before subsampling}"
: "${SUB_TILES:?directory with ID.rgba, 256x256 RGBA, 8 bits}"
: "${SUB_WORK:?directory for builds and results}"
: "${BQ_HOME:?state directory of bq.py}"
# Only for some scripts:
#   SUB_SIMDE        directory with SIMDe's wasm/simd128.h (native build of the WASM SIMD paths: needed for modelled time)
#   SUB_AOM_INCLUDE  directory with aom/aom_decoder.h;  SUB_AOM_LIB  libaom.a with a decoder, or -laom   (exact.sh)
#   SUB_AOM_CLI      the reference encoder, see aom_cli.c                                                 (aomr.py)
#   SUB_LARGE        an RGBA photo of 768x512 for sizes above 256 (optional)                              (exact.sh)
export SUB_NEW SUB_BASE SUB_TILES SUB_WORK BQ_HOME SUB_SIMDE SUB_AOM_INCLUDE SUB_AOM_LIB SUB_AOM_CLI SUB_LARGE
export SUB_HERE=${SUB_HERE:-$(pwd)} SUB_WHO=${SUB_WHO:-subsample}
SUB_BQ=$SUB_BASE/bench/three_price/bq.py; export SUB_BQ
mkdir -p "$SUB_WORK/bin" "$SUB_WORK/r" "$SUB_WORK/tmp"
queued() { est=$1; shift; python3 "$SUB_BQ" exec --est "$est" --who "$SUB_WHO" -- "$@"; }   # core-seconds, command
