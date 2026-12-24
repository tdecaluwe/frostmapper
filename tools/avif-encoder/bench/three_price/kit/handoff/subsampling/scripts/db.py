# db.py: reached opsnr less the dB asked for, per mode (r/db_444.j, _420, _422): mean, share of tiles below it, worst.
import collections, json, os
import numpy as np
for mode in ('444', '420', '422'):
  by = collections.defaultdict(list)
  for r in map(json.loads, open(f"{os.environ['SUB_WORK']}/r/db_{mode}.j")): by['maps' if '__' in r['id'] and r['id'].split('__')[0] not in ('ch-winter', 'ign-ortho', 'swisstopo') else 'photos', r['q'] / 10].append(r['opsnr'] - r['q'] / 10)
  for k in sorted(by): v = np.array(by[k]); print(mode, k[0], '%g dB: mean %+.2f, below it %d of %d, worst %+.2f' % (k[1], v.mean(), (v < 0).sum(), len(v), v.min()))
