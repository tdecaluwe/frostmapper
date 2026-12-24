"""frames.py BIN LIST QUALITIES SPEED OUT.jsonl [K=V ..]: encodes grey pictures of any size with the native bench driver.
LIST: lines "id file.rgba WIDTHxHEIGHT" (R = G = B). One JSON line per encode: bytes, luma PSNR of the decoded file, work.
K=V: environment of the encoder. Needs numpy and a Pillow that reads AVIF. One OUT per variant, speed and picture lets
equal_work.py read it as DIR/VARIANT_SPEED.PICTURE."""
import json, os, subprocess, sys, tempfile
import numpy as np
from PIL import Image
binary, listing, qualities, speed, out = sys.argv[1:6]
environment = {**os.environ, **dict(a.split('=', 1) for a in sys.argv[6:])}
sources = {l.split()[0]: l.split()[1:] for l in open(listing) if l.strip()}
with tempfile.TemporaryDirectory() as folder, open(out, 'w') as f:
  run = subprocess.run([binary, listing, qualities, speed, '1', folder], env=environment, capture_output=True, text=True)
  assert run.returncode == 0, run.stderr
  for line in run.stdout.splitlines():
    if line[:1] != '{': continue
    x = json.loads(line); path, size = sources[x['id']]; w, h = map(int, size.split('x'))
    source = np.fromfile(path, np.uint8).reshape(h, w, 4)[:, :, 1].astype(int)
    mse = np.mean((np.asarray(Image.open(x['file']).convert('RGB'))[:, :, 1].astype(int) - source) ** 2)
    f.write(json.dumps(dict(id=x['id'], q=x['q'], s=x['s'], b=x['bytes'], p=10 * np.log10(65025 / (mse + 1e-9)), work=x['work'])) + '\n')
