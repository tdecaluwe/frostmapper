#!/usr/bin/env python3
"""Pictures that got visibly worse at the quality asked for, which averages at equal PSNR hide.

  drops.py REF.jsonl CAND.jsonl [--db 1] [--visible 45]

Both files are results of the same tiles, qualities and settings, one row per encode: bq.py run .. --measures, or any rows with id,
q, s, bytes and opsnr (else psnr). Several runs may be joined into one file if they are of one subsampling mode.
Lists, worst first, what lies more than --db below the reference at the same quality and setting and is below --visible dB
itself; beyond that only their number is given, as nobody sees those. `curve`: what remains of the loss at the size of the new file,
against the reference's own sizes and qualities. Near 0 the file is only smaller; the rest is lost for nothing.
Also counts files worse than the same picture at a lower quality (by --db), in both. Exit code 1 if anything is listed."""
import bisect, collections, json, math, sys

def option(args, name, value):
  if name in args: i = args.index(name); value = float(args[i + 1]); del args[i:i + 2]
  return value
def load(path):
  rows = {}
  for line in open(path):
    r = json.loads(line); rows[r['id'], float(r['s']), float(r['q'])] = (r['bytes'], r.get('opsnr', r.get('psnr')))
  return rows
def at_size(points, size):   # dB of the reference at this size, None outside its range; the best up to each size counts
  curve = []
  for b, d in sorted(points):
    if not curve or d > curve[-1][1]: curve.append((b, d))
  i = bisect.bisect_left([b for b, _ in curve], size)
  if i < len(curve) and curve[i][0] == size: return curve[i][1]
  if not 0 < i < len(curve): return None
  (b0, d0), (b1, d1) = curve[i - 1:i + 1]
  return d0 + (d1 - d0) * math.log(size / b0) / math.log(b1 / b0)
def unordered(rows, limit):   # files worse than the same picture at a lower quality
  best, n = collections.defaultdict(float), 0
  for (i, s, q), (_, d) in sorted(rows.items()):
    n += d < best[i, s] - limit; best[i, s] = max(best[i, s], d)
  return n

def main():
  args = sys.argv[1:]; limit, visible = option(args, '--db', 1), option(args, '--visible', 45)
  if len(args) != 2: sys.exit(__doc__)
  ref, cand = map(load, args); common = sorted(ref.keys() & cand.keys())
  if not common: sys.exit('no encode in common')
  if len(common) < max(len(ref), len(cand)): print(f'only {len(common)} encodes in common, of {len(ref)} and {len(cand)}')
  points = collections.defaultdict(list)
  for (i, s, _), v in ref.items(): points[i, s].append(v)
  lost = sorted((cand[k][1] - ref[k][1], k) for k in common if cand[k][1] < ref[k][1] - limit)
  seen = [(d, k) for d, k in lost if cand[k][1] < visible]
  print(f'{len(common)} encodes: {len(lost)} more than {limit:g} dB below the reference, {len(seen)} of them below {visible:g} dB'
        f' | worse than at a lower quality: {unordered(ref, limit)} before, {unordered(cand, limit)} now')
  for d, k in seen:
    i, s, q = k; (b0, d0), (b1, d1) = ref[k], cand[k]; here = at_size(points[i, s], b1)
    print(f'  {i} q{q:g} s{s:g}: {d0:.1f} -> {d1:.1f} dB, {b0} -> {b1} bytes, curve ' + (f'{d1 - here:+.1f} dB' if here is not None else 'outside'))
  sys.exit(bool(seen))
if __name__ == '__main__':
  try: main()
  except BrokenPipeError: sys.stderr.close(); sys.exit(1)
