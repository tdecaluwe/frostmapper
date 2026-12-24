#!/bin/sh
# measure.sh ours | aom | db   the runs that eqt.py and db.py read; bin/new must exist, mklists.sh must have run.
#   ours: 56 tiles, q20 to 80, settings 1 .7 .4 .2 in the three modes, and modelled ms of 16 of them (--ir) at q45
#   aom:  the reference encoder, 4:4:4 and 4:2:0, on the same tiles, with modelled ms of the same 16
#   db:   how far the reached opsnr is from the dB asked for (30, 35, 40, 45 dB, setting .8)
. "$SUB_HERE/env.sh"; cd "$SUB_WORK"
run() { list=$1; q=$2; s=$3; out=$4; shift 4; python3 "$SUB_BQ" run bin/new "$list" "$q" "$s" "r/$out.j" --measures --who "$SUB_WHO" "$@" > "r/$out.log" 2>&1; }
for m in 444 420 422; do case $1 in
  ours) run ${L:-L4} ${Q:-20,40,60,80} ${SP:-1,.7,.4,.2} full_$m --env TP_SUBSAMPLE=$m & run ${T:-T1} 45 ${TS:-1,.7,.4} t_$m --ir --env TP_SUBSAMPLE=$m &;;
  db) run ${L:-L4} 300,350,400,450 .8 db_$m --env TP_SUBSAMPLE=$m --env TP_DB=1 &;;
esac; done
if [ "$1" = aom ]; then for sp in ${ASP:-9 7 5}; do for x in 0 1; do
  queued ${AEST:-90} python3 "$SUB_HERE/aomr.py" ${L:-L4} ${Q:-20,40,60,80} $sp $x aom$x-$sp & queued ${ATEST:-65} python3 "$SUB_HERE/aomr.py" ${T:-T1} 45 $sp $x taom$x-$sp ir &
done; done; fi
wait; ls -l r/*.j
