"""Downloads the film frames of film.lst for research, one request at a time per host, and writes to DIR: <name>.rgba (what both
encoders are given, BT.709 to RGB, chroma scaled up bicubic), <name>.yuv (the 4:2:0 planes tiny's TINY_420 codes: BT.601, full range,
8 bit; frame_planes() repeats convert_bt601() and subsample_source() of the encoder), and per set tune.txt, held.txt (`id path WxH`).
usage: get_film.py DIR [--lst FILE] [--print] [name part ..]      --print: prints the lines with their checksums (to make a list)
A line: set name kind frame sha url [options]. kind y4m: a frame by byte range. png: the url is the frame. raw: headerless 10-bit 4:2:0,
option size=WxH. mov: frame at that second, through ffmpeg. Option half: both sides halved by the mean of 2x2 samples (4K sources).
The frames belong to their makers. Some may only be used for research, some may not be passed on when changed: keep DIR outside the
repository and never commit, publish or send on a frame, a crop or an encoded copy of one."""
import hashlib, io, os, subprocess, sys, threading, time, urllib.parse, urllib.request
import numpy as np
from PIL import Image
AGENT = 'tile-codec-benchmark/0.1'
HERE = os.path.dirname(os.path.abspath(__file__))
def get(url, a=None, b=None):
  for n in range(4):
    try:
      head = {'User-Agent': AGENT, **({'Range': f'bytes={a}-{b}'} if a is not None else {})}
      with urllib.request.urlopen(urllib.request.Request(url, headers=head), timeout=90) as r:
        if a is not None and r.status != 206: raise IOError('no byte ranges')
        d = r.read()
      if a is None or len(d) == b - a + 1: return d
    except Exception as e: print(url, e, file=sys.stderr)
    time.sleep(3 * (n + 1))
  raise SystemExit('cannot fetch ' + url)

def halve(p):
  h, w = p.shape[0] // 2 * 2, p.shape[1] // 2 * 2
  return p[:h, :w].reshape(h // 2, 2, w // 2, 2).astype(np.float64).mean((1, 3))
def yuv_planes(kind, frame, url, options):   # three planes in 8-bit studio range, as floats
  size = next((o[5:] for o in options if o.startswith('size=')), None)
  if kind == 'mov':
    env = os.environ; ca = env.get('SSL_CERT_FILE') or env.get('REQUESTS_CA_BUNDLE')
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-user_agent', AGENT, *(['-ca_file', ca] if ca else []), '-ss', frame, '-i', url, '-frames:v', '1',
                          '-vf', 'scale=out_range=tv', '-pix_fmt', 'yuv420p10le', '-f', 'rawvideo', '-'], capture_output=True, check=True).stdout
    w, h = map(int, size.split('x')); f = [f'W{w}', f'H{h}', 'C420p10']; start = None
  elif kind == 'raw': w, h = map(int, size.split('x')); f = [f'W{w}', f'H{h}', 'C420p10']; start, mark = 0, 0
  else: line = get(url, 0, 255).split(b'\n')[0]; f = line.decode().split(); start, mark = len(line) + 1, 6
  w, h = (int(next(x[1:] for x in f if x[0] == c)) for c in 'WH'); c = next((x[1:] for x in f if x[0] == 'C'), '420'); ten = 'p10' in c
  cw, ch = (w if c.startswith('444') else (w + 1) // 2), ((h + 1) // 2 if c.startswith('420') else h); n = (w * h + 2 * cw * ch) * (2 if ten else 1)
  if start is not None:
    a = start + int(frame) * (n + mark); d = get(url, a, a + n + mark - 1)
    assert not mark or d[:6] == b'FRAME\n', url
    raw = d[mark:]
  v = np.frombuffer(raw, '<u2' if ten else 'u1').astype(np.float64) / (4 if ten else 1)
  planes = [v[:w * h].reshape(h, w), v[w * h:w * h + cw * ch].reshape(ch, cw), v[w * h + cw * ch:].reshape(ch, cw)]
  return [halve(p) for p in planes] if 'half' in options else planes
def rgb_of(planes):
  h, w = planes[0].shape
  round8 = [np.floor(p + .5).clip(0, 255) for p in planes]
  y = (round8[0] - 16) * 255 / 219
  cb, cr = ((np.asarray(Image.fromarray(p.astype(np.float32)).resize((w, h), Image.BICUBIC)) - 128) * 255 / 224 for p in round8[1:])
  return np.clip(np.rint(np.stack([y + 1.5748 * cr, y - .187324 * cb - .468124 * cr, y + 1.8556 * cb], 2)), 0, 255).astype(np.uint8)

def frame_planes(rgb):   # what the encoder codes with TINY_420; both sides must be even
  r, g, b = (rgb[:, :, i].astype(np.int64) for i in range(3))
  y = np.clip((19595 * r + 38470 * g + 7471 * b + 32768) >> 16, 0, 255)
  full = [np.clip(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128, 0, 255), np.clip(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128, 0, 255)]
  out = [y.astype(np.uint8)]
  for p in full:
    p = np.pad(p, 1, 'edge')
    a = 5 * (p[:, 1:-1:2] + p[:, 2::2]) - p[:, 0:-2:2] - p[:, 3::2]
    s = 5 * (a[1:-1:2] + a[2::2]) - a[0:-2:2] - a[3::2]
    out.append(np.clip((s + 32) >> 6, 0, 255).astype(np.uint8))
  return out

def one(line, out, show):
  part, name, kind, frame, sha, url, *options = line.split(); base = f'{out}/{name}'
  if not os.path.exists(base + '.size'):
    if kind == 'png':
      rgb = np.asarray(Image.open(io.BytesIO(get(url))).convert('RGB'))
      if 'half' in options: rgb = np.floor(np.stack([halve(rgb[:, :, i]) for i in range(3)], 2) + .5).astype(np.uint8)
    else: rgb = rgb_of(yuv_planes(kind, frame, url, options))
    crop = next((o[5:] for o in options if o.startswith('rows=')), None)   # without the black bars
    if crop: a, b = map(int, crop.split('-')); rgb = rgb[a:b]
    rgb = rgb[:rgb.shape[0] // 2 * 2, :rgb.shape[1] // 2 * 2]; h, w = rgb.shape[:2]
    np.dstack([rgb, np.full((h, w), 255, np.uint8)]).tofile(base + '.rgba')
    open(base + '.yuv', 'wb').write(b''.join(p.tobytes() for p in frame_planes(rgb)))
    open(base + '.size', 'w').write(f'{w}x{h}')
  found = hashlib.sha256(open(base + '.yuv', 'rb').read()).hexdigest()[:16]
  if show: print(part, name, kind, frame, found, url, *options, flush=True)
  elif found != sha: print(name, 'differs from the frame the published results used', flush=True)

def main():
  args = sys.argv[1:]; lst = HERE + '/film.lst'
  if '--lst' in args: i = args.index('--lst'); lst = args[i + 1]; del args[i:i + 2]
  show = '--print' in args; args = [a for a in args if a != '--print']
  out, parts = os.path.abspath(args[0]), args[1:]; os.makedirs(out, exist_ok=True)
  lines = [l for l in open(lst) if l.strip() and l[0] != '#']
  wanted = [l for l in lines if not parts or any(p.lower() in l.split()[1].lower() for p in parts)]
  hosts = {}
  for l in wanted: hosts.setdefault(urllib.parse.urlparse(l.split()[5]).netloc, []).append(l)
  def serve(some):
    for l in some:
      try: one(l, out, show)
      except Exception as e: print('FAILED', l.split()[1], repr(e)[:300], file=sys.stderr, flush=True)
  threads = [threading.Thread(target=serve, args=(v,)) for v in hosts.values()]
  for t in threads: t.start()
  for t in threads: t.join()
  for part in sorted({l.split()[0] for l in lines}):
    names = [l.split()[1] for l in lines if l.split()[0] == part]
    open(f'{out}/{part}.txt', 'w').writelines(f"{n} {out}/{n}.rgba {open(f'{out}/{n}.size').read()}\n" for n in names if os.path.exists(f'{out}/{n}.size'))
if __name__ == '__main__': main()
