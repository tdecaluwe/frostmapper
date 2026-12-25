"""Place both readings of the setting on one curve of work: writes tiny/src/three_price_settings.inc.
usage: settings_curve.py EFFORT.jsonl [SPEED.jsonl [BOTH.jsonl GOALS.json]] [OUT.inc]

Both inputs are bench_driver lines of a -DTP_SETTING_SWEEP build over the same tiles and qualities; there a setting x is the
raw value of the table (budget, effort_exponent in three_price.hpp). EFFORT.jsonl is made with TP_EFFORT=1 and also gives
price_end, which the speed sweep needs: run the script on it alone, build again, then sweep the speed and run it on both.
price_end is the dearest price at which 1 % less work costs at most END % of all tiles' bytes at equal PSNR.
Used together at one setting, as by default, the two spend more than either alone: the budget a tile does not need at the price
goes into cheaper work. BOTH.jsonl holds encodes of the ordinary build at the nine knots with TP_WITH_EFFORT equal to the setting;
GOALS.json keeps what each knot aimed at. The aims move by what the encodes missed the curve by; twice is enough.
The curve starts at the average work of the effort price FASTEST and spans SPAN times that. Each knot takes the raw value whose
average work is the curve's, but for the smallest budget: SMALLEST, below which hardly any tile changes, so that at 1 no tile
is given more than its price buys. Above 85 % of what the encoder can spend, the tables go on at a constant slope: the setting keeps
its meaning when new candidates extend the search.
Two things were settled after it. Prices this dear near setting 1 take time from high qualities, where small map tiles gain most from
it: the first three in use are lower, chosen by size at equal work. fit_budgets.py then fits the budgets to the prices in use.
"""
import sys, os, json, collections, math
import numpy as np
KNOTS, SPAN, FASTEST, SMALLEST, END = 9, 30, -119, 37, 0.25
ends = [a for a in sys.argv[1:] if a.endswith('.inc')]; inputs = [a for a in sys.argv[1:] if a.endswith('.jsonl')]
state = [a for a in sys.argv[1:] if a.endswith('.json')]
def read(path):
  runs = collections.defaultdict(dict)   # setting -> (tile, quality) -> line
  for r in map(json.loads, (l for l in open(path) if l[0] == '{')): runs[r['s']][r['id'], r['q']] = r
  return dict(sorted(runs.items()))
def average(runs): return np.array(list(runs)), np.maximum.accumulate([np.mean([r['work'] for r in d.values()]) for d in runs.values()])
def price(x): return -60 - 280 * x
def total_size(runs):   # setting -> bytes of all tiles at the PSNRs of the first setting, over the qualities both reach
  tiles, qualities = ({k[i] for k in next(iter(runs.values()))} for i in (0, 1)); qualities = sorted(qualities)
  def curve(d, tile):
    rows = [d[tile, q] for q in qualities]
    return np.maximum.accumulate([r['psnr'] for r in rows]) + np.arange(len(rows)) * 1e-6, np.log([r['bytes'] for r in rows])
  first = {t: curve(next(iter(runs.values())), t) for t in tiles}
  def size(d):
    total = 0
    for t, (p0, b0) in first.items():
      p, b = curve(d, t); at = np.linspace(max(p0[0], p[0]), min(p0[-1], p[-1]), 9)
      total += np.exp(b0).sum() * math.exp(np.mean(np.interp(at, p, b) - np.interp(at, p0, b0)))
    return total
  return np.array([size(d) for d in runs.values()])
effort_runs = read(inputs[0]); ex, ew = average(effort_runs)
rate, size = [], total_size(effort_runs)
for i in range(len(ex) - 1): rate.append(-math.log(size[i + 1] / size[i]) / math.log(ew[i + 1] / ew[i]) if ew[i + 1] > ew[i] else 9)
middle = [price((ex[i] + ex[i + 1]) / 2) for i in range(len(rate))]
last = max(i for i in range(len(rate)) if rate[i] > END or not i)   # every step past it pays
end = middle[last] if last + 1 == len(rate) else np.interp(END, [rate[last + 1], rate[last]], [middle[last + 1], middle[last]])
print('exchange', ' '.join(f'{m:.0f}:{r:.2f}' for m, r in zip(middle, rate) if m > -200), f'-> end {end:.0f}')
base = np.exp(np.interp((-60 - FASTEST) / 280, ex, np.log(ew)))
goals = np.array([base * SPAN ** (k / (KNOTS - 1)) for k in range(KNOTS)]); curve = goals.copy()
if state and os.path.exists(state[0]): goals = np.array(json.load(open(state[0])))
if len(inputs) > 2:
  spent = np.array([np.mean([r['work'] for r in d.values()]) for _, d in sorted(read(inputs[2]).items(), reverse=True)])
  print('spent over the curve', ' '.join('%.2f' % v for v in spent / curve)); goals[1:] *= (curve / spent)[1:]
if state: json.dump(list(goals), open(state[0], 'w'))
def table(x, w, raw, natural):
  out = []
  for k in range(KNOTS):
    goal = goals[k]
    if goal < 0.85 * w[-1]: out.append(raw(np.interp(math.log(goal), np.log(w), x)))
    else: out.append(out[-1] + natural(out))
  return [round(v) for v in out]
octave = 16 * math.log2(SPAN) / (KNOTS - 1)
effort = table(ex, ew, price, lambda o: o[-1] - o[-2])
speed = [0] * KNOTS
if len(inputs) > 1:
  sx, sw = average(read(inputs[1]))
  speed = [SMALLEST] + table(sx, sw, lambda x: x * 160, lambda o: octave)[1:]
out = ends[0] if ends else os.path.join(os.path.dirname(__file__), '..', '..', 'tiny', 'src', 'three_price_settings.inc')
fmt = lambda v: '{' + ', '.join(map(str, v)) + '}'
open(out, 'w').write(f"""// From bench/three_price/settings_curve.py. Knots at x = 1, 7/8 .. 0, in sixteenths of an octave.
inline constexpr int16_t speed_target[curve_knots] = {fmt(speed)};   // tile work over 65536 units
inline constexpr int16_t effort_price[curve_knots] = {fmt(effort)};   // exponent of price_q32
inline constexpr int price_end = {round(end)};   // the dearest price
""")
print(f'fastest {base / 1e3:.0f}k, most {ew[-1] / 1e3:.0f}k = {ew[-1] / base:.1f}x', speed, effort)
