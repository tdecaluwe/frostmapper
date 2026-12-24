"""Score bench_driver JSON lines: decode each AVIF (Pillow) and add PSNR.
usage: score.py RESULTS.jsonl TILES_DIR > SCORED.jsonl
The measures are those of measure.py."""
import sys, json, os
import numpy as np
from multiprocessing import Pool
from measure import measure_file
src_dir = sys.argv[2]
def score(line):
  r = json.loads(line)
  src = np.fromfile(os.path.join(src_dir, r['id'] + '.rgba'), np.uint8).reshape(256, 256, 4)
  r.update(measure_file(r['file'], src, r.get('ss')))
  return json.dumps(r)
if __name__ == '__main__':
  lines = [l for l in open(sys.argv[1]) if l.startswith('{')]
  with Pool(int(__import__("os").environ.get("SCORE_PROCS", "4"))) as p:
    for s in p.imap(score, lines, chunksize=16): print(s)
