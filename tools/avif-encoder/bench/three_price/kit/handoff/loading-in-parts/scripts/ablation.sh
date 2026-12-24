#!/bin/sh
# ablation.sh S: the ablation runs. S/work: work folder of kit/setup.sh with abl (bench of a tree with ablation.patch) and tiles/ir8.txt (every 4th of ir28.txt). Results in S/r2.
set -eu; S=$1; W=$S/work; export BQ_HOME=$W/bq; mkdir -p $S/r2
B=$(cd "$(dirname "$0")/../../../.." && pwd); export BQ=$B/bq.py; both=$B/kit/handoff/loading-in-parts/scripts/both.sh; cd $S/r2
sh $both $W/abl $W/tiles/all.txt 20,40,60,80 "1 .95 .9 .85 .8 .75 .7 .65 .6 .5 .4 .3 .2 .13 .06 0" work_0.j --env TP_CUT=0 &
for m in 2048 32768 16384 65536 51200; do sh $both $W/abl $W/tiles/all.txt 20,40,60,80 "1 .9 .8 .7 0" work_$m.j --env TP_CUT=$m & done
for m in 0 2048 32768 16384 65536; do
 sh $both $W/abl $W/tiles/ir28.txt 60 "1 .9 .8 .7" ir_$m.j --ir --env TP_CUT=$m &
 sh $both $W/abl $W/tiles/ir8.txt 60 "0" ir0_$m.j --ir --env TP_CUT=$m &
done; wait; echo all done
