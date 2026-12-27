import argparse
import gzip
import json
from pathlib import Path

import numpy as np

TILE = 256
parser=argparse.ArgumentParser(description="Pack lossless per-tile elevation multisets for the tile-only benchmark.")
parser.add_argument("raster",type=Path)
parser.add_argument("output",type=Path)
args=parser.parse_args()
data=np.load(args.raster,mmap_mode="r")
if data.ndim!=2 or data.shape[0]!=data.shape[1] or data.dtype!=np.dtype("<f4"):
    parser.error("Expected a square, little-endian float32 NumPy raster.")
meta=json.loads(args.raster.with_name(args.raster.name+".json").read_text())
n=data.shape[0]
across=(n+TILE-1)//TILE
chunks=[]
args.output.mkdir(exist_ok=True,parents=True)
# Group three tile rows per chunk to allow useful request concurrency.
for row in range(0,across,3):
    end=min(across,row+3)
    count=(min(n,end*TILE)-row*TILE)*n
    deltas=np.empty(count,dtype=np.uint32)
    i=0
    for ty in range(row,end):
        for tx in range(across):
            # Sort the bit patterns within each tile. This is a permutation,
            # including for negative values, and preserves exact extrema.
            bits=np.sort(np.ravel(np.ascontiguousarray(data[ty*TILE:(ty+1)*TILE,tx*TILE:(tx+1)*TILE]).view(np.uint32)))
            dest=deltas[i:i+bits.size]
            dest[0]=bits[0]
            dest[1:]=bits[1:]-bits[:-1]
            i+=bits.size
    assert i==count
    shuffle=np.ascontiguousarray(deltas.view(np.uint8).reshape(-1,4).T)
    payload=gzip.compress(shuffle,compresslevel=9,mtime=0)
    name=f'tiles-{row}.bin'
    (args.output/name).write_bytes(payload)
    chunks.append(dict(file=name,tileRow=row,tileRows=end-row,samples=count,bytes=len(payload)))
(args.output/'manifest.json').write_text(json.dumps(dict(**meta,encoding='sorted-tile-delta-v1',chunks=chunks))+'\n')
print(sum(chunk['bytes'] for chunk in chunks))
