"""Downloads one frame of each film, game and screen clip in frames.lst from its source (media.xiph.org) for research, by byte range, and writes to DIR:
<name>.rgba (brightness as grey), <name>_color.rgba (BT.709, colour scaled up bicubic) and frames.txt, frames_color.txt (`id path WxH` lines).
usage: get_frames.py DIR [name part ..]
The frames belong to their makers. Some may only be used for research, some may not be passed on when changed: keep DIR outside the repository and never
commit, publish or send on a frame, a crop or an encoded copy of one."""
import hashlib, os, re, sys, time, urllib.request
import numpy as np
from PIL import Image
K = os.path.dirname(os.path.abspath(__file__)); D = os.path.abspath(sys.argv[1]); os.makedirs(D, exist_ok=True)
def get(u, a, b):
  for n in range(4):
    try:
      with urllib.request.urlopen(urllib.request.Request(u, headers={'User-Agent': 'tile-codec-benchmark/0.1', 'Range': f'bytes={a}-{b}'}), timeout=90) as r:
        if r.status != 206: raise IOError('no byte ranges')
        d = r.read()
      if len(d) == b - a + 1: return d
    except Exception as e: print(u, e, file=sys.stderr)
    time.sleep(3 * (n + 1))
  raise SystemExit('cannot fetch ' + u)
for l in open(K + '/frames.lst'):
  name, frame, sha, u, *raw = l.split()   # raw: a headerless 10-bit 4:2:0 clip of this size, halved to 8 bits
  if sys.argv[2:] and not any(p.lower() in name.lower() for p in sys.argv[2:]): continue
  if raw: f = ['W%s' % raw[0].split('x')[0], 'H%s' % raw[0].split('x')[1], 'C420p10']; H = 0
  else: h = get(u, 0, 255).split(b'\n')[0]; H = len(h) + 1; f = h.decode().split()
  w, t = (int(next(x[1:] for x in f if x[0] == c)) for c in 'WH'); c = next((x[1:] for x in f if x[0] == 'C'), '420'); ten = 'p10' in c
  cw, ch = (w if c.startswith('444') else (w + 1) // 2), ((t + 1) // 2 if c.startswith('420') else t); P = (w * t + 2 * cw * ch) * (2 if ten else 1); G = 0 if raw else 6; a = H + int(frame) * (P + G)
  if raw: w, t, cw, ch = w // 2, t // 2, cw // 2, ch // 2
  if not all(os.path.exists(f'{D}/{name}{s}.rgba') for s in ('', '_color')):
    d = get(u, a, a + P + G - 1); assert raw or d[:6] == b'FRAME\n', name
    v = np.frombuffer(d[G:], '<u2' if ten else 'u1')
    if raw: v = np.concatenate([(p.reshape(b, 2, a, 2).astype(int).sum((1, 3)) + 8 >> 4).astype(np.uint8).ravel() for p, a, b in ((v[:4 * w * t], w, t), (v[4 * w * t:4 * w * t + 4 * cw * ch], cw, ch), (v[4 * w * t + 4 * cw * ch:], cw, ch))])
    elif ten: v = np.minimum((v + 2) >> 2, 255).astype(np.uint8)
    y = v[:w * t].reshape(t, w); u8 = [v[w * t + i * cw * ch:w * t + (i + 1) * cw * ch].reshape(ch, cw) for i in (0, 1)]
    if hashlib.sha256(y.tobytes()).hexdigest()[:16] != sha: print(name, 'differs from the frame the published results used')
    Y = (y - 16.) * 255 / 219; cb, cr = ((np.asarray(Image.fromarray(p.astype(np.float32)).resize((w, t), Image.BICUBIC)) - 128) * 255 / 224 for p in u8)
    rgb = np.stack([Y + 1.5748 * cr, Y - .187324 * cb - .468124 * cr, Y + 1.8556 * cb], 2)
    for s, x in (('', np.repeat(y[:, :, None], 3, 2)), ('_color', np.clip(np.rint(rgb), 0, 255).astype(np.uint8))):
      np.dstack([x, np.full((t, w), 255, np.uint8)]).tofile(f'{D}/{name}{s}.rgba')
  open(f'{D}/{name}.size', 'w').write(f'{w}x{t}')
  print(name, f'{w}x{t}', c, flush=True)
for n, s in (('frames', ''), ('frames_color', '_color')):   # every frame in DIR, also of earlier calls
  names = [l.split()[0] for l in open(K + '/frames.lst')]
  open(f'{D}/{n}.txt', 'w').writelines(f"{m}{s} {D}/{m}{s}.rgba {open(f'{D}/{m}.size').read()}\n" for m in names if os.path.exists(f'{D}/{m}.size') and os.path.exists(f'{D}/{m}{s}.rgba'))
