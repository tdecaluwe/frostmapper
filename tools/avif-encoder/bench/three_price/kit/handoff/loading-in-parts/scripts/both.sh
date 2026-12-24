#!/bin/sh
# both.sh BIN TILES QUALITIES "SETTINGS" OUT.jsonl [bq.py options]: speed and the same effort together (the default of the
# encoder), one queue job per setting. Environment: BQ (path of bq.py), BQ_HOME, WHO.
set -u
bin=$1 tiles=$2 q=$3 settings=$4 out=$5; shift 5; pids=
for s in $settings; do python3 "$BQ" run "$bin" "$tiles" "$q" "$s" "$out.$s" --who "${WHO:-loading}" --env TP_WITH_EFFORT="$s" "$@" >/dev/null 2>"$out.$s.err" & pids="$pids $!"; done
ok=1; for p in $pids; do wait "$p" || ok=0; done
[ $ok = 1 ] || { echo "$out FAILED"; tail -n 2 "$out".*.err; exit 1; }
: > "$out"; for s in $settings; do cat "$out.$s" >> "$out"; rm -f "$out.$s" "$out.$s.err"; done; echo "$out complete"
