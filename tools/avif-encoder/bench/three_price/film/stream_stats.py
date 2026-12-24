"""Where the bytes of two encoders go, and how they cut the picture: bytes by syntax element, area by block shape and transform.
usage: stream_stats.py INSPECT LIST PAIRS LABEL=ENCODER@SETTING ..     INSPECT: libaom's examples/inspect with CONFIG_INSPECTION and CONFIG_ACCOUNTING;
PAIRS: this encoder's quality / SVT's CRF, as in film.py time. The first encoder is the reference: all bytes are in percent of its file.
Values are means over the frames and qualities. Transform types are not shown: the inspector reports DCT everywhere for still pictures."""
import concurrent.futures, json, math, struct, subprocess, sys, tempfile
import numpy as np, film
GROUPS = {'coefficients': ('read_coeffs_reverse_2d', 'read_coeffs_reverse', 'av1_read_coeffs_txb', 'read_golomb'), 'transform type': ('av1_read_tx_type',), 'transform size': ('read_selected_tx_size',),
          'partition': ('read_partition',), 'luma mode': ('read_intra_mode', 'read_filter_intra_mode_info'), 'chroma mode': ('read_intra_mode_uv',), 'angles': ('read_angle_delta',), 'cfl': ('cfl:signs', 'cfl:alpha_u', 'cfl:alpha_v'),
          'skip': ('read_skip_txfm',), 'filters': ('read_cdef', 'read_wiener_filter', 'loop_restoration_read_sb_coeffs')}
def one(job):
  inspect, frame, enc, s, q = job; name, path, w, h = frame
  with tempfile.TemporaryDirectory() as d:
    cmd, env = film.command(enc, None, s, q, 1, d, [], frame); r = subprocess.run(cmd, env=env, capture_output=True, text=True)
    row = json.loads([l for l in r.stdout.splitlines() if l.startswith('{')][0]); data = film.payload(open(row.get('file') or f'{d}/{name}_{q}_{s}.obu', 'rb').read())
    quality = film.psnr(data, path[:-4] + 'yuv', w, h); unit = b'\x12\0' + data
    open(d + '/a.ivf', 'wb').write(b'DKIF' + struct.pack('<HH4sHHIIII', 0, 32, b'AV01', w, h, 30, 1, 1, 0) + struct.pack('<IQ', len(unit), 0) + unit)
    j = json.loads(subprocess.run([inspect, d + '/a.ivf', '--all', '--accounting'], capture_output=True, text=True).stdout)[0]
  bits, last = {}, None
  for x in j['symbols']:
    if len(x) == 2: continue   # position
    k = j['symbolsMap'][x[0]]; bits[k] = bits.get(k, 0) + x[1] / 8
  out = {'bytes': len(data), **quality, 'qindex': j['baseQIndex']}
  for g, names in GROUPS.items(): out['b ' + g] = sum(bits.pop(n, 0) for n in names) / 8
  out['b other'] = sum(bits.values()) / 8
  rows, cols = (h + 7) // 8 * 2, (w + 7) // 8 * 2
  def area(key, what, prefix):
    m = {v: k for k, v in j[what + 'Map'].items()}
    a = np.array(j[key])[:rows, :cols]; v, c = np.unique(a, return_counts=True)
    for x, n in zip(v, c): out[f"{prefix} {m.get(int(x), x)}"] = 100 * n / a.size
  area('blockSize', 'blockSize', 'block'); area('transformSize', 'transformSize', 'size'); area('mode', 'mode', 'luma'); area('uv_mode', 'uv_mode', 'chroma'); area('skip', 'skip', 'skip')
  return out
if __name__ == '__main__':
  inspect, lst, pairs, *encoders = sys.argv[1:]; jobs = []; labels = []
  for e in encoders:
    label, rest = e.split('=', 1); enc, s = rest.rsplit('@', 1); labels.append(f'{label}@{s}')
    jobs += [(labels[-1], f[0], p, (inspect, f, enc, s, p.split('/')[enc.startswith('svt:')])) for f in film.frames_of(lst) for p in pairs.split(',')]
  with concurrent.futures.ThreadPoolExecutor(3) as pool: res = {j[:3]: r for j, r in zip(jobs, pool.map(one, [j[3] for j in jobs]))}
  at = [k[1:] for k in res if k[0] == labels[0]]; keys = sorted({k for r in res.values() for k in r}, key=lambda k: (k.split()[0] not in ('bytes', 'psnr', 'y', 'u', 'v', 'qindex'), k))
  print(f"{'':>26}" + ' '.join(f'{l:>12}' for l in labels))
  for k in keys:
    v = [np.mean([res[(l, *a)].get(k, 0) * (100 / res[(labels[0], *a)]['bytes'] if k == 'bytes' or k.startswith('b ') else 1) for a in at]) for l in labels]
    if max(v) > .3: print(f'{k:>26}' + ' '.join(f'{x:12.2f}' for x in v))
