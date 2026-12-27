from pathlib import Path
import argparse
import gzip
import json
import numpy as np
parser = argparse.ArgumentParser(description="Pack the benchmark raster losslessly for the browser.")
parser.add_argument("raster", type=Path)
parser.add_argument("output", type=Path)
args = parser.parse_args()
data = np.load(args.raster, mmap_mode="r")
if data.ndim != 2 or data.shape[0] != data.shape[1] or data.dtype != np.dtype("<f4"):
    parser.error("Expected a square, little-endian float32 NumPy raster.")
n = data.shape[0]
out = args.output
out.mkdir(parents=True, exist_ok=True)
chunks = []
for y in range(0,n,192):
    src = np.ascontiguousarray(data[y:y+192]).view(np.uint32)
    delta = src.copy()
    delta[:,1:] -= src[:,:-1]
    shuffle = np.ascontiguousarray(delta.view(np.uint8).reshape(-1,4).T)
    payload = gzip.compress(shuffle, compresslevel=6, mtime=0)
    name=f'rows-{y}.bin'
    (out/name).write_bytes(payload)
    chunks.append(dict(file=name,row=y,rows=len(src),bytes=len(payload)))
meta=json.loads(args.raster.with_name(args.raster.name + '.json').read_text())
(out/'manifest.json').write_text(json.dumps(dict(**meta,chunks=chunks))+'\n')
print(sum(x['bytes'] for x in chunks))
