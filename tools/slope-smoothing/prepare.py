# Downloads Mapterhorn source tiles z/x0..x0+k-1/y0..y0+k-1 (512² each) and
# writes them as one Float32 elevation mosaic for bench.mjs. Elevation tile
# (z+1, 2·x0, 2·y0) is the mosaic's top-left tile.
#   python3 tools/slope-smoothing/prepare.py <outDir> <z> <x0> <y0> <k>
# Tafjordfjella at ~4.5 m/pixel: <outDir> 13 4266 2275 4  →  bench.mjs … 2048 14 8532 4550
import io,subprocess,sys
import numpy as np
from PIL import Image
out,z,x0,y0,k=sys.argv[1],*map(int,sys.argv[2:])
mosaic=np.zeros((512*k,512*k),np.float32)
for i in range(k):
 for j in range(k):
  data=subprocess.run(['curl','-sf',f'https://tiles.mapterhorn.com/{z}/{x0+i}/{y0+j}.webp'],capture_output=True,check=True).stdout
  rgb=np.asarray(Image.open(io.BytesIO(data)).convert('RGB')).astype(np.float64)
  mosaic[j*512:(j+1)*512,i*512:(i+1)*512]=rgb[...,0]*256+rgb[...,1]+rgb[...,2]/256-32768
mosaic.tofile(f'{out}/mosaic.f32')
print(f'{out}/mosaic.f32: side {512*k}, heights {mosaic.min()}–{mosaic.max()} m')
