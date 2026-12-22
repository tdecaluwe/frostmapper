# calib.sh BIN DIR: calibration encodes for the current options and contenders, scoring, features, tables
L=$(for c in 128 0 1 9 96 32 98 25 2 127 102 8 64 6 31 130 129 126 33 65 97 10 26 40 72 104 34 66 30 95 20 84 91 92; do printf "%s:0," $c; done)
rm -rf $2; mkdir -p $2/out; split -n r/8 -d -a1 op/cal_tiles.txt $2/part
ls $2/part? | xargs -P4 -I{} sh -c 'TP_LIST='"${L%,}"' ./'$1' {} 35,45,55,65,75,85,95 0.5 1 '$2'/out 100 > {}.raw 2>/dev/null'
cat $2/part?.raw > $2/raw.jsonl; SCORE_PROCS=4 python3 /home/user/fm/tools/avif-encoder/bench/three_price/score.py $2/raw.jsonl latir/rgba > $2/cal.jsonl; rm -rf $2/out
TP_FEATURES=1 ./$1 op/cal_tiles.txt 35 0.5 1 $2 100 > $2/feat.jsonl
python3 /home/user/fm/tools/avif-encoder/bench/three_price/calibrate.py $2/cal.jsonl $2/feat.jsonl $2/tab.inc > $2/log; wc -l $2/cal.jsonl; grep complete $2/log; tail -1 $2/log; grep -o "calibration{[^}]*}" $2/tab.inc
