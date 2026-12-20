"""Score bench_driver JSON lines: decode each AVIF (Pillow) and add PSNR.
usage: score.py RESULTS.jsonl TILES_DIR > SCORED.jsonl
PSNR is on RGB composited over white (as in the project's browser bench); alpha MSE is reported separately."""
import sys, json, os
import numpy as np
from PIL import Image
from multiprocessing import Pool
src_dir = sys.argv[2]
def over_white(a):
  rgb = a[:, :, :3].astype(np.float64); al = a[:, :, 3:4].astype(np.float64) / 255
  return rgb * al + 255 * (1 - al)
def score(line):
  r = json.loads(line)
  src = np.fromfile(os.path.join(src_dir, r['id'] + '.rgba'), np.uint8).reshape(256, 256, 4)
  dec = np.asarray(Image.open(r['file']).convert('RGBA'))
  mse = float(np.mean((over_white(dec) - over_white(src)) ** 2))
  r['mse'] = mse
  r['psnr'] = 10 * np.log10(255 ** 2 / max(mse, 1e-4))
  r['alpha_mse'] = float(np.mean((dec[:, :, 3].astype(float) - src[:, :, 3]) ** 2))
  return json.dumps(r)
if __name__ == '__main__':
  lines = [l for l in open(sys.argv[1]) if l.startswith('{')]
  with Pool(int(__import__("os").environ.get("SCORE_PROCS", "4"))) as p:
    for s in p.imap(score, lines, chunksize=16): print(s)
