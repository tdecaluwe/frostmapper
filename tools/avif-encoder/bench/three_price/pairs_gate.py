# Offline gate for interaction terms in the option model (FIELD_RESULTS 5r), derived from logmodel_gate.py.
# usage: MODE=full|lin|sq|<pair indices> LAM=3e-3 pairs_gate.py CAL.jsonl CELLS.jsonl -> held-out decision regret of
#        FQC: option fractions linear in (1, x, u, selected u_a u_b) per 32x32 cell, summed by modelled reference share.
#        C (curves per 32x32 cell, summed as the encoder would) on held-out tiles, equal layer weights.
import sys, json, re, math, zlib, collections
import numpy as np
from scipy.optimize import minimize

cal_path, cells_path = sys.argv[1], sys.argv[2]
W8 = np.array([int(v) for v in re.findall(r'WKW\(\w+, (\d+)\)', open(
    '/home/user/fm/tools/avif-encoder/tiny/src/three_price_work.inc').read())], float) / 4096
OPTS = [128, 0, 1, 9, 96, 32, 98, 25, 2, 127, 102, 8, 64, 6, 31, 130]
REF = 128
K = 0.08
cells = {}
for l in open(cells_path):
    r = json.loads(l); a = np.array(r['cells'], float)
    cells[r['id']] = a
data = collections.defaultdict(dict)   # (id, q) -> c -> (bytes, psnr, work)
for l in open(cal_path):
    r = json.loads(l)
    if r['c'] in OPTS and r['id'] in cells:
        data[(r['id'], r['q'])][r['c']] = (r['bytes'], r['psnr'], float(np.dot(r['wk'], W8)))
keys = [k for k, v in data.items() if len(v) == len(OPTS)]
Q = sorted({k[1] for k in keys})
ids = sorted({k[0] for k in keys})
layer = {i: i.split('__')[0] for i in ids}
test = {i for i in ids if zlib.crc32(i.encode()) % 3 == 0}
print(len(keys), 'cells', len(ids), 'tiles', len(test), 'held out')

def u(x): return np.log2(1 + 16 * np.maximum(x, 0))
KNOTS = np.array([1, 2, 4, 6])   # in log2 units of 1 + 16 x
def basis(X):   # X: (..., F) per-pixel features -> (..., F * (1 + len(KNOTS)))
    U = u(X)
    parts = [U] + [np.maximum(U - k, 0) for k in KNOTS]
    return np.concatenate(parts, axis=-1)

def quad(X):
    U = u(X); n = U.shape[-1]
    return np.concatenate([U] + [U[..., i:i+1] * U[..., i:] for i in range(n)], axis=-1)
def pp(a):  # per-pixel features of cells / tiles (drop area)
    return a[..., 1:] / np.maximum(a[..., :1], 1)

def targets(q, tile_ids):
    yr, yw = [], []
    for i in tile_ids:
        d = data[(i, q)]; b0, p0, w0 = d[REF]
        yr.append([math.log(d[c][0] * math.exp(-K * (d[c][1] - p0)) / b0) for c in OPTS])
        yw.append([math.log(d[c][2] / w0) for c in OPTS])
    return np.array(yr), np.array(yw)

def ref_rate_share(q, tile_ids):
    # linear reference-rate model (non-negative least squares on tile features), to weight cells by rate
    from scipy.optimize import nnls
    F = np.array([cells[i].sum(0) for i in tile_ids]); y = np.array([data[(i, q)][REF][0] for i in tile_ids], float)
    w, _ = nnls(F / y[:, None], np.ones(len(y)))
    return w

def ref_work_share(q, tile_ids):
    from scipy.optimize import nnls
    F = np.array([cells[i].sum(0) for i in tile_ids]); y = np.array([data[(i, q)][REF][2] for i in tile_ids], float)
    w, _ = nnls(F / y[:, None], np.ones(len(y)))
    return w
def fit_linear(Xt, y, lam=1e-3):
    A = np.c_[np.ones(len(Xt)), Xt]; mu, sd = A.mean(0), A.std(0) + 1e-9; mu[0], sd[0] = 0, 1
    An = (A - mu) / sd
    th = np.linalg.solve(An.T @ An + lam * len(An) * np.eye(A.shape[1]), An.T @ y)
    return lambda X: ((np.c_[np.ones(len(X)), X] - mu) / sd) @ th

def fit_cells(Bc, S, y, lam=1e-3):
    # y_t = log sum_c S_tc exp(a + Bc_tc . th), S rows sum to 1
    n, C, P = Bc.shape
    mu, sd = Bc.reshape(-1, P).mean(0), Bc.reshape(-1, P).std(0) + 1e-9
    Bn = (Bc - mu) / sd
    def f(p):
        a, th = p[0], p[1:]
        z = a + Bn @ th; m = z.max(1, keepdims=True); e = S * np.exp(z - m)
        tot = e.sum(1); pred = m[:, 0] + np.log(tot); r = pred - y
        g_z = (e / tot[:, None]) * r[:, None] * 2 / n
        ga = g_z.sum(); gth = np.einsum('tc,tcp->p', g_z, Bn) + 2 * lam * th
        return (r @ r) / n + lam * th @ th, np.r_[ga, gth]
    p0 = np.zeros(P + 1); p0[0] = y.mean()
    res = minimize(f, p0, jac=True, method='L-BFGS-B', options={'maxiter': 400})
    a, th = res.x[0], res.x[1:]
    def pred(Bc2, S2):
        z = a + ((Bc2 - mu) / sd) @ th; m = z.max(1, keepdims=True)
        return m[:, 0] + np.log((S2 * np.exp(z - m)).sum(1))
    return pred

PRICES = [0.03, 0.06, 0.125, 0.25]
def regret(yr, yw, pr, pw, tile_ids):
    out = collections.defaultdict(list)
    for t, i in enumerate(tile_ids):
        for lam in PRICES:
            true = np.exp(yr[t]) + lam * np.exp(yw[t]); est = np.exp(pr[t]) + lam * np.exp(pw[t])
            out[layer[i]].append(true[np.argmin(est)] / true.min() - 1)
    return 100 * np.mean([np.mean(v) for v in out.values()]), {k: 100 * np.mean(v) for k, v in out.items()}

import os
LAM = float(os.environ.get('LAM', '1e-2'))
NAMES = ('FQC',)
NF = 9
pairs = [(i, j) for i in range(NF) for j in range(i, NF)]
mode = os.environ.get('MODE', 'full')
if mode == 'full': SEL = None
elif mode == 'lin': SEL = list(range(2 * NF))
elif mode == 'sq': SEL = list(range(2 * NF)) + [2 * NF + k for k, (i, j) in enumerate(pairs) if i == j]
else: SEL = list(range(2 * NF)) + [2 * NF + int(k) for k in mode.split(',')]
res = collections.defaultdict(list); per_layer = collections.defaultdict(lambda: collections.defaultdict(list))
for q in Q:
    tr = [i for i in ids if i not in test and (i, q) in data and len(data[(i, q)]) == len(OPTS)]
    te = [i for i in ids if i in test and (i, q) in data and len(data[(i, q)]) == len(OPTS)]
    # equal layer weight in training: resample by repetition
    cnt = collections.Counter(layer[i] for i in tr); rep = max(cnt.values())
    trw = [i for i in tr for _ in range(max(1, round(rep / cnt[layer[i]])))]
    yr_tr, yw_tr = targets(q, trw); yr_te, yw_te = targets(q, te)
    w_ref = ref_rate_share(q, tr)
    def cellS(tids):
        r = np.array([np.maximum(cells[i] @ w_ref, 1e-9) for i in tids]); return r / r.sum(1, keepdims=True)
    Xt_tr = np.array([pp(cells[i].sum(0)) for i in trw]); Xt_te = np.array([pp(cells[i].sum(0)) for i in te])
    Bc_tr = np.array([basis(pp(cells[i])) for i in trw]); Bc_te = np.array([basis(pp(cells[i])) for i in te])
    S_tr, S_te = cellS(trw), cellS(te)
    w_wk = ref_work_share(q, tr)
    def cellW(tids):
        r = np.array([np.maximum(cells[i] @ w_wk, 1e-9) for i in tids]); return r / r.sum(1, keepdims=True)
    T_tr, T_te = cellW(trw), cellW(te)
    def phi(X):
        Z = np.concatenate([X, quad(X)], -1)
        return Z[..., SEL] if SEL is not None else Z
    PC_r_tr = np.einsum('tc,tcp->tp', S_tr, np.array([phi(pp(cells[i])) for i in trw]))
    PC_r_te = np.einsum('tc,tcp->tp', S_te, np.array([phi(pp(cells[i])) for i in te]))
    PC_w_tr = np.einsum('tc,tcp->tp', T_tr, np.array([phi(pp(cells[i])) for i in trw]))
    PC_w_te = np.einsum('tc,tcp->tp', T_te, np.array([phi(pp(cells[i])) for i in te]))
    X_r_tr = np.einsum('tc,tcp->tp', S_tr, np.array([pp(cells[i]) for i in trw])); X_r_te = np.einsum('tc,tcp->tp', S_te, np.array([pp(cells[i]) for i in te]))
    X_w_tr = np.einsum('tc,tcp->tp', T_tr, np.array([pp(cells[i]) for i in trw])); X_w_te = np.einsum('tc,tcp->tp', T_te, np.array([pp(cells[i]) for i in te]))
    preds = {}
    for name in NAMES:
        pr = np.zeros_like(yr_te); pw = np.zeros_like(yw_te)
        for j in range(1, len(OPTS)):
            for y_tr, P in ((yr_tr, pr), (yw_tr, pw)):
                isr = y_tr is yr_tr
                if name == 'A': P[:, j] = fit_linear(Xt_tr, y_tr[:, j])(Xt_te)
                elif name == 'FL':
                    a, b = (X_r_tr, X_r_te) if isr else (X_w_tr, X_w_te)
                    P[:, j] = np.log(np.maximum(1 + fit_linear(a, np.exp(y_tr[:, j]) - 1, 1e-3)(b), 0.05))
                elif name == 'FQC':
                    a, b = (PC_r_tr, PC_r_te) if isr else (PC_w_tr, PC_w_te)
                    P[:, j] = np.log(np.maximum(1 + fit_linear(a, np.exp(y_tr[:, j]) - 1, LAM)(b), 0.05))
                elif name == 'D': P[:, j] = fit_linear(basis(Xt_tr), y_tr[:, j])(basis(Xt_te))
                else: P[:, j] = fit_linear(quad(Xt_tr), y_tr[:, j], 1e-2)(quad(Xt_te))
        m, pl = regret(yr_te, yw_te, pr, pw, te)
        res[name].append(m)
        for k, v in pl.items(): per_layer[name][k].append(v)
    print(f'q{q}: ' + '  '.join(f'{n} {res[n][-1]:.3f}' for n in NAMES), flush=True)
print('mean regret %: ' + '  '.join(f'{n} {np.mean(res[n]):.3f}' for n in NAMES))
for n in NAMES:
    print(n, ' '.join(f'{k[:6]}:{np.mean(v):.2f}' for k, v in sorted(per_layer[n].items())))
