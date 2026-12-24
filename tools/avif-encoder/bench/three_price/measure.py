"""The measures of a decoded picture, for score.py and bq.py. All of them compare it at full size, after any chroma
upsampling, with its source, over white where it is transparent; the opacity has its own error (alpha_mse).
  psnr   R, G and B alike.
  opsnr  the file's own measure, what the encoder aims at: every stored sample counts the same. 4:4:4: psnr, as R, G and B
         weigh Y', Cb and Cr (full-range BT.601) 1 : 1.09 : .83. 4:2:2: Y' + (Cb + Cr) / 2; 4:2:0: Y' + (Cb + Cr) / 4. That is the
         stored samples' squared error per pixel, not per sample: so an error in brightness counts the same in every mode,
         and a grey picture has one value.
  wpsnr  6 : 1 : 1 (over 8) for every file: a fixed ruler, for comparing subsampling modes with each other.
  spsnr  the error of the stored samples: as opsnr on Y', Cb and Cr, but colour averaged over the pixels that share a sample. What
         opsnr has beyond that is lost by subsampling, not by coding. (Close, not exact: the decoder has upsampled already.)"""
import numpy as np
YCC = np.array([[.299, .587, .114], [-.168736, -.331264, .5], [.5, -.418688, -.081312]])

def over_white(a):
  alpha = a[:, :, 3:4].astype(np.float64) / 255
  return a[:, :, :3].astype(np.float64) * alpha + 255 * (1 - alpha)
def db(mse): return float(10 * np.log10(255 ** 2 / max(mse, 1e-4)))
def subsampling(avif):   # of a file's colour: '444', '422' or '420'; without colour nothing is subsampled
  flags = avif[avif.index(b'av1C') + 6]
  return '444' if flags & 16 else ('444', '422', '420')[(flags >> 3 & 1) + (flags >> 2 & 1)]
def measure(decoded, source, mode='444'):   # RGBA, 8 bits
  error = over_white(decoded) - over_white(source); planes = error @ YCC.T
  y, cb, cr = np.mean(planes ** 2, axis=(0, 1)); mse = float(np.mean(error ** 2))
  luma = {'444': 1, '422': 2, '420': 4}[mode]
  own = mse if mode == '444' else y + (cb + cr) / luma
  stored = np.pad(planes[:, :, 1:], ((0, -len(error) % 2), (0, -error.shape[1] % 2), (0, 0)), 'edge')
  if mode != '444': stored = (stored[:, ::2] + stored[:, 1::2]) / 2
  if mode == '420': stored = (stored[::2] + stored[1::2]) / 2
  return dict(mse=mse, psnr=db(mse), opsnr=db(own), wpsnr=db((6 * y + cb + cr) / 8),
              spsnr=db(y + 2 * np.mean(stored ** 2) / luma),
              alpha_mse=float(np.mean((decoded[:, :, 3].astype(float) - source[:, :, 3]) ** 2)))
def measure_file(path, source, mode=None):   # mode: what was asked for, where the file cannot tell (grey)
  from PIL import Image
  return measure(np.asarray(Image.open(path).convert('RGBA')), source, mode or subsampling(open(path, 'rb').read(4096)))
