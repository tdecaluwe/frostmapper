# wiener_log.sh LOGBIN LIST Q : encodes with filters (zWQ) and with zero taps (zZQ); run through bq.py exec
. "$(dirname "$0")/env.sh"; for z in W Z; do o=$WORK/tmp/z$z$3; mkdir -p "$o"; [ $z = Z ] && export LRZERO=1; TP_EFFORT=1 ./$1 "$2" $3 0.5 1 "$o" >"$o/log.j" 2>"$o/log.e"; done
