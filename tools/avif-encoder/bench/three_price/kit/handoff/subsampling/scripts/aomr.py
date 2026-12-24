# aomr.py LIST QUALITIES SPEED SUBSAMPLE(0: 4:4:4, 1: 4:2:0, 2: 4:2:2 with fmavif_422.patch) OUT [ir]: libaom through aom_cli.c, with our measures. ir: modelled ms too
# (callgrind around aom_codec_encode alone, as for our encoder). Rows as bq.py's, in $SUB_WORK/r/OUT.j.
import json, os, subprocess, sys, tempfile
sys.path.insert(0, os.path.join(os.environ['SUB_BASE'], 'bench/three_price'))
import numpy as np, time_model
from measure import measure_file
tiles, qualities, speed, half, out = sys.argv[1:6]; ir = 'ir' in sys.argv[6:]; work = os.environ['SUB_WORK']
rows = []
with tempfile.TemporaryDirectory(dir=work + '/tmp') as d:
  for line in open(os.path.join(work, tiles)):
    name, path = line.split()[:2]; source = np.fromfile(path, np.uint8).reshape(256, 256, 4)
    for q in qualities.split(','):
      f = d + '/x.avif'
      command = [os.environ['SUB_AOM_CLI'], f'quality={q}', f'speed={speed}', f'subsample={half}', f'tune_screen={int("__" in name)}', path, '256x256', f]
      if ir: command = ['valgrind', '--tool=callgrind', '--cache-sim=yes', '--branch-sim=yes', '--collect-atstart=no', '--toggle-collect=aom_codec_encode', f'--callgrind-out-file={d}/cg'] + command
      subprocess.run(command, check=True, capture_output=True)
      row = dict(id=name, q=float(q), s=float(speed), bytes=os.path.getsize(f)); row.update(measure_file(f, source))
      if ir: row.update(time_model.counts(open(d + '/cg').read())); row['ms'] = time_model.ms(row)
      rows.append(row)
with open(f'{work}/r/{out}.j', 'w') as f: f.writelines(json.dumps(r) + '\n' for r in rows)
