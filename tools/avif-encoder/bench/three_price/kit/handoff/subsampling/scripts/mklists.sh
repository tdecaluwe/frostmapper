#!/bin/sh
# mklists.sh: lists/NAME.ids -> $SUB_WORK/NAME, "ID PATH" lines for bq.py and the benchmark driver. Names tiles that are missing.
for f in "$SUB_HERE"/lists/*.ids; do
  out=$SUB_WORK/$(basename "$f" .ids); : > "$out"
  while read -r id; do [ -s "$SUB_TILES/$id.rgba" ] && echo "$id $SUB_TILES/$id.rgba" >> "$out" || echo "missing: $id" >&2; done < "$f"
  echo "$(basename "$out") $(wc -l < "$out") tiles"
done
