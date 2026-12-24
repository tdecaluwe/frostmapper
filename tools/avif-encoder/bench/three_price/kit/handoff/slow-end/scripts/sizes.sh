# sizes.sh BIN : decode and reconstruction check over sizes, contents, speed and effort
. "$(dirname "$0")/env.sh"; b=$1; o=r/sz_$b; n=0
q() { n=$((n+1)); bq exec --est 60 --who $WHO -- sh -c "./$b $* > $o.$n 2>&1; echo exit \$? >> $o.$n" & }
for e in "" --effort; do
 q $e --q 15,60,95,100 --s 0,0.7,1 --sizes 1x1,1x2,2x1,3x3,4x4,5x5,7x7,8x8,9x9,15x15,16x16,17x17
 q $e --q 15,60,95,100 --s 0,0.7,1 --sizes 31x31,32x32,33x33,1x65,65x1,3x130,130x3
 q $e --q 15,60,95,100 --s 0,0.7,1 --sizes 63x63,64x64,65x65
 q $e --q 30,85 --s 0,0.8 --sizes 127x127,129x129,100x37
 q $e --q 45,90,100 --s 0.5,1 --sizes 255x255,257x257
 q $e --q 30,80 --s 0,1 --sizes 320x200,40x300
 q $e --q 60,100 --s 0.5 --sizes 1024x70,70x1024
done; wait; echo "$n parts, ok: $(grep -lx 'exit 0' $o.* | wc -l)"; tail -qn 2 $o.* | sort | uniq -c | head -20; grep -l FAIL $o.*
