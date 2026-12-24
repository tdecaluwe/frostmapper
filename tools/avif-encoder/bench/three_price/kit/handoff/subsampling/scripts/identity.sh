#!/bin/sh
# identity.sh: 4:4:4 files of bin/new and bin/base must be equal (lossy, lossless, and speed with effort). Needs list L1.
cd "$SUB_WORK"; rm -rf tmp/id_*; mkdir -p tmp/id_new tmp/id_base
for b in new base; do
  bin/$b L1 15,45,75,100 0.4,1 1 tmp/id_$b > /dev/null || exit 1
  TP_WITH_EFFORT=1 bin/$b L1 40,60 1 1 tmp/id_$b > /dev/null || exit 1
done
echo "$(ls tmp/id_new | wc -l) files, $(diff -rq tmp/id_base tmp/id_new | wc -l) differ"; rm -rf tmp/id_*
