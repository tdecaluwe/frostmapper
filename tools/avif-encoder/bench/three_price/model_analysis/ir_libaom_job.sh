q=$1; sp=$2; S=/tmp/claude-0/s/595657644601/scratchpad; D=$S/irq_aom; args=""
while read id p; do args="$args $p 256x256 $D/out/${id}_${q}_${sp}.avif"; done < $S/ir_tiles.txt
valgrind --tool=callgrind --collect-atstart=no --toggle-collect=fmavif_encode --dump-after=fmavif_encode \
  --callgrind-out-file=$D/cg/q${q}s${sp}.%p $S/aom/fmavif-cli quality=$q speed=$sp $args > $D/cg/q${q}s${sp}.txt 2>$D/cg/q${q}s${sp}.err
