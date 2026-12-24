"""Sizes and times of this encoder (4:2:0) and SVT-AV1 on film frames; the method is in README.md.
usage: film.py encode RUNS LIST LABEL ENCODER SETTINGS QUALITIES [--jobs N] [K=V ..]     ENCODER: a bench_driver binary, or svt:DRIVER[:ASM] (svt_driver.c)
       film.py compare RUNS REFERENCE CANDIDATE [CANDIDATE ..] --list LIST [--clips] [--names part,part]
       film.py time OUT.jsonl LIST QUALITIES REPS CORE LABEL=ENCODER@SETTINGS ..           interleaved, CPU time, nothing else may run
       film.py times OUT.jsonl REFERENCE [REFERENCE ..] [--clips]                          CPU time of every LABEL@SETTING over the reference's
Rows go to RUNS/LABEL.jsonl (id, s, q, bytes of the AV1 data without container and temporal delimiter, psnr 4:1:1, work); rows that are there are kept.
A reference or candidate is LABEL@SETTING. Qualities: 0..100 for this encoder, CRF for SVT. K=V: environment of this encoder, options of SVT."""
import concurrent.futures, json, math, os, subprocess, sys, tempfile
import numpy as np
def rows_of(path): return [json.loads(l) for l in open(path)] if os.path.exists(path) else []
def frames_of(lst): return [(l.split()[0], l.split()[1], *map(int, l.split()[2].split('x'))) for l in open(lst) if l.strip()]
def payload(data):   # the AV1 data without container and temporal delimiters
  if data[4:8] == b'ftyp':
    at = 0
    while at < len(data):
      n = int.from_bytes(data[at:at + 4], 'big')
      if data[at + 4:at + 8] == b'mdat': data = data[at + 8:at + n]; break
      at += n
  out, at = b'', 0
  while at < len(data):
    head = data[at]; p = at + 1 + (head >> 2 & 1); size = shift = 0
    while True:
      b = data[p]; p += 1; size |= (b & 127) << shift; shift += 7
      if b < 128: break
    if head >> 3 & 15 != 2: out += data[at:p + size]
    at = p + size
  return out
def psnr(obu, yuv, w, h):
  with tempfile.NamedTemporaryFile(suffix='.obu') as f:
    f.write(b'\x12\0' + obu); f.flush()
    d = subprocess.run(['ffmpeg', '-v', 'error', '-threads', '1', '-c:v', 'libdav1d', '-f', 'obu', '-i', f.name, '-frames:v', '1', '-f', 'rawvideo', '-'], capture_output=True)   # no -pix_fmt: ffmpeg would scale a monochrome stream to studio range
  a = np.frombuffer(d.stdout, np.uint8)
  if a.size == w * h: a = np.concatenate([a, np.full(w * h // 2, 128, np.uint8)])
  assert a.size == w * h * 3 // 2, d.stderr[-300:]
  e = (a.astype(np.int32) - np.fromfile(yuv, np.uint8)) ** 2; n = w * h
  y, u, v = e[:n].mean(), e[n:n + n // 4].mean(), e[n + n // 4:].mean()
  db = lambda x: 10 * math.log10(65025 / max(x, 1e-4))
  return dict(psnr=db((4 * y + u + v) / 6), y=db(y), u=db(u), v=db(v))
def command(encoder, lst, s, q, reps, d, extra, frame):   # one frame; settings and qualities as comma lists
  i, path, w, h = frame; env = {k: v for k, v in os.environ.items() if not k.startswith('TP_')}
  one = d + '/list'; open(one, 'w').write(f'{i} {path if not encoder.startswith("svt:") else path[:-4] + "yuv"} {w}x{h}\n')
  if encoder.startswith('svt:'):
    _, driver, *asm = encoder.split(':')
    return [driver, asm[0] if asm else 'max', '1', one, s, q, str(reps), d, *extra], env
  return [encoder, one, q, s, str(reps), d], {**env, 'TP_SUBSAMPLE': '420', 'TP_WITH_EFFORT': s, **dict(e.split('=', 1) for e in extra)}
def encode(job):
  encoder, frame, s, q, extra = job
  with tempfile.TemporaryDirectory() as d:
    cmd, env = command(encoder, None, s, q, 1, d, extra, frame)
    r = subprocess.run(cmd, env=env, capture_output=True, text=True); rows = [json.loads(l) for l in r.stdout.splitlines() if l.startswith('{')]
    assert not r.returncode and len(rows) == len(q.split(',')), (cmd, r.returncode, r.stderr[-400:])
    for row, one in zip(rows, q.split(',')):
      name = row.pop('file', None) or f'{d}/{frame[0]}_{one}_{s}.obu'
      data = payload(open(name, 'rb').read()); row.update(q=float(one), s=float(s), file=row['bytes'], bytes=len(data), **psnr(data, frame[1][:-4] + 'yuv', *frame[2:]))
    return rows
def option(args, name, default=None):
  if name not in args: return default
  i = args.index(name); v = args[i + 1]; del args[i:i + 2]; return v

def curve(rows, name, s, value='bytes'):   # psnr -> value, for one frame
  p = sorted((r['psnr'], r[value], r['bytes']) for r in rows if r['id'] == name and abs(r['s'] - s) < 1e-6)
  keep = []   # only points that cost more than all worse ones
  for x in p:
    while keep and keep[-1][2] >= x[2]: keep.pop()
    keep.append(x)
  return np.array([k[0] for k in keep]), np.log([k[1] for k in keep])
def slope_interpolate(x, y, at):   # monotone cubic (Fritsch-Carlson)
  h, d = np.diff(x), np.diff(y) / np.diff(x); m = np.zeros(len(x)); m[0], m[-1] = d[0], d[-1]
  for i in range(1, len(x) - 1):
    if d[i - 1] * d[i] > 0: a, b = 2 * h[i] + h[i - 1], h[i] + 2 * h[i - 1]; m[i] = (a + b) / (a / d[i - 1] + b / d[i])
  i = np.clip(np.searchsorted(x, at) - 1, 0, len(h) - 1); t = (at - x[i]) / h[i]
  return y[i] * (1 + 2 * t) * (1 - t) ** 2 + h[i] * m[i] * t * (1 - t) ** 2 + y[i + 1] * t * t * (3 - 2 * t) + h[i] * m[i + 1] * t * t * (t - 1)
BANDS = ((.05, 2), (.05, .2), (.2, .6), (.6, 2))   # bits per pixel of the reference
def differences(ref, ref_s, cand, cand_s, frame):   # mean log size ratio at equal psnr, per band
  name, _, w, h = frame
  a, b = ({r['q'] for r in rows if r['id'] == name and abs(r['s'] - s) < 1e-6} for rows, s in ((ref, ref_s), (cand, cand_s)))
  if len(a & b) > 3: ref, cand = ([r for r in rows if r['q'] in a & b] for rows in (ref, cand))   # same encoder: the same points on both curves
  (x, y), (u, v) = curve(ref, name, ref_s), curve(cand, name, cand_s)
  if len(x) < 3 or len(u) < 3: return None
  at = np.linspace(max(x[0], u[0]), min(x[-1], u[-1]), 200); a, b = slope_interpolate(x, y, at), slope_interpolate(u, v, at)
  bpp = np.exp(a) * 8 / (w * h); return [float((b - a)[(bpp >= lo) & (bpp < hi)].mean()) if ((bpp >= lo) & (bpp < hi)).sum() > 5 else math.nan for lo, hi in BANDS]
percent = lambda x: f'{100 * math.expm1(x):+7.2f}' if x == x else '      .'
def main():
  mode, args = sys.argv[1], sys.argv[2:]
  if mode == 'encode':
    jobs = int(option(args, '--jobs', os.environ.get('BQ_CORES', '4'))); runs, lst, label, encoder, ss, qs, *extra = args; os.makedirs(runs, exist_ok=True)
    path = f'{runs}/{label}.jsonl'; have = {(r['id'], r['s'], r['q']) for r in rows_of(path)}; todo = []
    for f in frames_of(lst):
      for s in ss.split(','):
        q = [q for q in qs.split(',') if (f[0], float(s), float(q)) not in have]
        if q: todo.append((encoder, f, s, ','.join(q), extra))
    todo.sort(key=lambda j: (-j[1][2] * j[1][3], float(j[2])))
    with concurrent.futures.ThreadPoolExecutor(jobs) as pool, open(path, 'a') as out:
      for rows in concurrent.futures.as_completed([pool.submit(encode, j) for j in todo]):
        for r in rows.result(): out.write(json.dumps(r) + '\n')
        out.flush()
  elif mode == 'compare':
    clips = '--clips' in args; args = [a for a in args if a != '--clips']; lst = option(args, '--list'); part = option(args, '--names')
    runs, ref, *cands = args; load = lambda x: (rows_of(f"{runs}/{x.split('@')[0]}.jsonl"), float(x.split('@')[1])); r = load(ref)
    frames = [f for f in frames_of(lst) if not part or any(p in f[0] for p in part.split(','))]; print(f'size against {ref} at equal psnr, %: ' + '   '.join(f'{a}-{b}' for a, b in BANDS) + ' bit per pixel; worst, best frame')
    table = {}
    for c in cands:
      k = load(c); d = {f[0]: differences(*r, *k, f) for f in frames}; d = {n: v for n, v in d.items() if v}; table[c] = d; m = np.array(list(d.values()))
      with np.errstate(all='ignore'): mean = np.nanmean(m, 0)
      lo, hi = min(d, key=lambda n: d[n][0]), max(d, key=lambda n: d[n][0])
      print(f'{c:>16}', *(percent(x) for x in mean), f'  {len(d)} frames; {hi} {percent(d[hi][0]).strip()}, {lo} {percent(d[lo][0]).strip()}')
    if clips:
      print('\n' + ' ' * 24 + ' '.join(f'{c[-11:]:>11}' for c in cands))
      for f in frames: print(f'{f[0]:<24}' + ' '.join(f"{percent(table[c][f[0]][0]) if f[0] in table[c] else '.':>11}" for c in cands))
  elif mode == 'time':
    out, lst, qs, reps, core, *encoders = args; labels = []
    for e in encoders: label, rest = e.split('=', 1); enc, ss = rest.rsplit('@', 1); labels += [(label, enc, s) for s in ss.split(',')]
    with open(out, 'a') as o:
      for rep in range(int(reps)):
        for f in frames_of(lst):
          for n, quality in enumerate(qs.split(',')):   # "40/38": this encoder's quality / SVT's CRF, about the same psnr
            for label, enc, s in labels:
              q = quality.split('/')[enc.startswith('svt:')]
              with tempfile.TemporaryDirectory() as d:
                cmd, env = command(enc, None, s, q, 1, d, [], f); r = subprocess.run(['taskset', '-c', core, *cmd], env=env, capture_output=True, text=True)
                row = json.loads([l for l in r.stdout.splitlines() if l.startswith('{')][0]); o.write(json.dumps(dict(label=label, s=float(s), id=f[0], q=n, ms=row['ms'], rep=rep)) + '\n'); o.flush()
  elif mode == 'times':   # least of the repeats per frame and quality; then the mean of the logs
    clips = '--clips' in args; out, *refs = [a for a in args if a != '--clips']; best, spread = {}, {}
    for r in rows_of(out): spread.setdefault((f"{r['label']}@{r['s']:g}", r['id'], r['q']), []).append(r['ms'])
    best = {k: min(v) for k, v in spread.items()}; whom = list(dict.fromkeys(k[0] for k in best)); at = list(dict.fromkeys(k[1:] for k in best))
    print(f'{len(at)} points; repeats {min(map(len, spread.values()))}; the second least time lies {100 * np.median([sorted(v)[1] / min(v) - 1 for v in spread.values() if len(v) > 1] or [math.nan]):.1f} % above the least (median)')
    ratio = lambda a, b, of: math.exp(np.mean([math.log(best[(a, *k)] / best[(b, *k)]) for k in of if (a, *k) in best and (b, *k) in best]))
    qs = sorted({k[1] for k in at}); print(f"{'':>16}    mean ms  " + ' '.join(f'/{r:>10}' for r in refs) + '   per quality over the first reference')
    for w in whom: print(f'{w:>16} {math.exp(np.mean([math.log(best[(w, *k)]) for k in at if (w, *k) in best])):10.0f}  ' + ' '.join(f'{ratio(w, r, at):11.3f}' for r in refs) + '   ' + ' '.join(f'{ratio(w, refs[0], [k for k in at if k[1] == q]):6.3f}' for q in qs))
    if clips:
      print('\n' + ' ' * 24 + ' '.join(f'{w[-11:]:>11}' for w in whom))
      for i in dict.fromkeys(k[0] for k in at): print(f'{i:<24}' + ' '.join(f'{ratio(w, refs[0], [k for k in at if k[0] == i]):11.3f}' for w in whom))
if __name__ == '__main__': main()
