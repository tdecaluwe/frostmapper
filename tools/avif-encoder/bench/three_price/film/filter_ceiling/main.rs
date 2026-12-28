//! fceil FILE.obu SOURCE.yuv SLOPE: what the best filters after coding would give a finished file. SLOPE: d ln size / d dB.
use rav1d::include::dav1d::{data::Dav1dData, dav1d::*, picture::Dav1dPicture};
use rav1d::src::lib::*;
use std::{mem::MaybeUninit, ptr::NonNull, sync::atomic::Ordering::Relaxed};
type P = [Plane; 3];
#[derive(Clone)]
struct Plane { w: usize, h: usize, d: Vec<u8> }
fn sse(a: &[u8], b: &[u8]) -> f64 { a.iter().zip(b).map(|(&a, &b)| { let d = a as i32 - b as i32; (d * d) as u32 }).map(u64::from).sum::<u64>() as f64 }
fn total(a: &P, b: &P) -> f64 { (0..3).map(|i| sse(&a[i].d, &b[i].d)).sum() }

fn decode(obu: &[u8], filters: u32, lf: Option<[i32; 5]>) -> P {
    for i in 0..5 { HOOK_LF[i].store(lf.map_or(-1, |l| l[i]), Relaxed); }
    unsafe {
        let mut s = MaybeUninit::<Dav1dSettings>::uninit();
        dav1d_default_settings(NonNull::new(s.as_mut_ptr()).unwrap());
        let mut s = s.assume_init();
        s.n_threads = 1; s.max_frame_delay = 1; s.inloop_filters = filters as _; s.apply_grain = 0;
        let mut ctx: Option<Dav1dContext> = None;
        assert_eq!(dav1d_open(NonNull::new(&mut ctx), NonNull::new(&mut s)).0, 0);
        let c = ctx.unwrap();
        let mut data = Dav1dData::default();
        let to = dav1d_data_create(NonNull::new(&mut data), obu.len());
        std::ptr::copy_nonoverlapping(obu.as_ptr(), to as *mut u8, obu.len());
        let mut pic: Dav1dPicture = std::mem::zeroed();
        dav1d_send_data(Some(c), NonNull::new(&mut data));
        assert_eq!(dav1d_get_picture(Some(c), NonNull::new(&mut pic)).0, 0, "no picture");
        assert_eq!(pic.p.layout as u32, 1);
        let (w, h) = (pic.p.w as usize, pic.p.h as usize);
        let out = std::array::from_fn(|p| {
            let s = (p > 0) as usize; let (w, h) = (w + s >> s, h + s >> s);
            let base = pic.data[p].unwrap().as_ptr() as *const u8;
            let mut d = Vec::with_capacity(w * h);
            for y in 0..h { d.extend_from_slice(std::slice::from_raw_parts(base.offset(y as isize * pic.stride[s]), w)); }
            Plane { w, h, d }
        });
        dav1d_picture_unref(NonNull::new(&mut pic));
        dav1d_close(NonNull::new(&mut ctx));
        out
    }
}

struct Told { damping: i32, bits: i32, y: Vec<i32>, uv: Vec<i32>, idx: Vec<i32>, busy: Vec<bool>, lr: [Option<Lr>; 3] }
#[derive(Clone, Debug)]
struct Lr { u: usize, nx: usize, ny: usize, units: Vec<[i32; 9]> }
fn told() -> Told {
    let d = HOOK_DUMP.lock().unwrap(); let (w, h) = (d[0] as usize, d[1] as usize); let mut at = 4;
    let mut take = |n: usize| { let r = d[at..at + n].to_vec(); at += n; r };
    let y = take(8); let uv = take(8); let idx = take(w.div_ceil(64) * h.div_ceil(64)); let busy = take(w.div_ceil(8) * h.div_ceil(8)).iter().map(|&v| v != 0).collect();
    let lr = std::array::from_fn(|_| (take(1)[0] != 0).then(|| { let v = take(3); let n = (v[1] * v[2]) as usize;
        Lr { u: v[0] as usize, nx: v[1] as usize, ny: v[2] as usize, units: take(9 * n).chunks(9).map(|c| c.try_into().unwrap()).collect() } }));
    Told { damping: d[2], bits: d[3], y, uv, idx, busy, lr }
}

// ---- CDEF
const DIRS: [[(i32, i32); 2]; 12] = [[(1, 0), (2, 0)], [(1, 0), (2, -1)], [(-1, 1), (-2, 2)], [(0, 1), (-1, 2)], [(0, 1), (0, 2)], [(0, 1), (1, 2)],
    [(1, 1), (2, 2)], [(1, 0), (2, 1)], [(1, 0), (2, 0)], [(1, 0), (2, -1)], [(-1, 1), (-2, 2)], [(0, 1), (-1, 2)]];
fn direction(p: &Plane, x0: usize, y0: usize) -> (usize, u32) {
    let (mut hv, mut dg, mut al) = ([[0i32; 8]; 2], [[0i32; 15]; 2], [[0i32; 11]; 4]);
    for y in 0..8 { for x in 0..8 {
        let v = p.d[(y0 + y).min(p.h - 1) * p.w + (x0 + x).min(p.w - 1)] as i32 - 128;
        dg[0][y + x] += v; al[0][y + x / 2] += v; hv[0][y] += v; al[1][3 + y - x / 2] += v; dg[1][7 + y - x] += v; al[2][3 - y / 2 + x] += v; hv[1][x] += v; al[3][y / 2 + x] += v;
    } }
    let mut c = [0u32; 8]; const D: [i32; 7] = [840, 420, 280, 210, 168, 140, 120];
    for n in 0..8 { c[2] += (hv[0][n] * hv[0][n]) as u32; c[6] += (hv[1][n] * hv[1][n]) as u32; }
    c[2] *= 105; c[6] *= 105;
    for n in 0..7 { for k in 0..2 { c[4 * k] += ((dg[k][n] * dg[k][n] + dg[k][14 - n] * dg[k][14 - n]) * D[n]) as u32; } }
    for k in 0..2 { c[4 * k] += (dg[k][7] * dg[k][7] * 105) as u32; }
    for n in 0..4 { let mut s = 0u32; for m in 0..5 { s += (al[n][3 + m] * al[n][3 + m]) as u32; } s *= 105;
        for m in 0..3 { s += ((al[n][m] * al[n][m] + al[n][10 - m] * al[n][10 - m]) * D[2 * m + 1]) as u32; } c[2 * n + 1] = s; }
    let mut b = 0; for n in 0..8 { if c[n] > c[b] { b = n } }
    (b, c[b] - c[b ^ 4] >> 10)
}
fn constrain(d: i32, t: i32, shift: i32) -> i32 { let a = d.abs(); let v = a.min((t - (a >> shift)).max(0)); if d < 0 { -v } else { v } }
const OUT: i32 = 1 << 20;
/// A block of n x n with two pixels around it.
fn around(p: &Plane, x0: usize, y0: usize, n: usize) -> [i32; 144] {
    let mut t = [OUT; 144];
    for y in 0..n + 4 { for x in 0..n + 4 {
        let (yy, xx) = ((y0 + y) as i32 - 2, (x0 + x) as i32 - 2);
        // what lies beyond the picture within its last blocks of eight doesn't occur: sizes are multiples of 8 or padded alike
        if yy >= 0 && xx >= 0 && (yy as usize) < p.h && (xx as usize) < p.w { t[y * 12 + x] = p.d[yy as usize * p.w + xx as usize] as i32; }
    } }
    t
}
/// Sums and bounds of one kind of taps.
struct Taps { sum: [i32; 64], lo: [i32; 64], hi: [i32; 64] }
fn taps(t: &[i32; 144], n: usize, primary: bool, strength: i32, dir: usize, damping: i32) -> Taps {
    let mut r = Taps { sum: [0; 64], lo: [255; 64], hi: [0; 64] };
    if strength == 0 { return r }
    let shift = (damping - strength.ilog2() as i32).max(0);
    let ways: &[usize] = if primary { &[2] } else { &[4, 0] };
    for k in 0..2 {
        let w = if primary { if strength & 1 == 1 { 3 } else { 4 - 2 * k as i32 } } else { 2 - k as i32 };
        for &o in ways { let (dy, dx) = DIRS[dir + o][k]; let off = dy * 12 + dx;
            for s in [off, -off] { for y in 0..n { for x in 0..n {
                let at = (y + 2) * 12 + x + 2; let px = t[at]; let v = t[(at as i32 + s) as usize]; let i = y * 8 + x;
                if v != OUT { r.sum[i] += w * constrain(v - px, strength, shift); r.lo[i] = r.lo[i].min(v); r.hi[i] = r.hi[i].max(v); }
            } } }
        }
    }
    r
}
fn joined(t: &[i32; 144], n: usize, a: &Taps, b: &Taps, out: &mut [i32; 64]) {
    for y in 0..n { for x in 0..n { let i = y * 8 + x; let px = t[(y + 2) * 12 + x + 2]; let s = a.sum[i] + b.sum[i];
        out[i] = (px + (s - (s < 0) as i32 + 8 >> 4)).clamp(px.min(a.lo[i]).min(b.lo[i]), px.max(a.hi[i]).max(b.hi[i])); } }
}
fn adjusted(pri: i32, var: u32) -> i32 { if var == 0 { 0 } else { let i = if var >> 6 != 0 { ((var >> 6).ilog2() as i32).min(12) } else { 0 }; pri * (4 + i) + 8 >> 4 } }
fn sec(s: usize) -> i32 { [0, 1, 2, 4][s] }
fn cdef(db: &P, busy: &[bool], damping: i32, idx: &[i32], ys: &[i32], uvs: &[i32]) -> P {
    let mut out = db.clone(); let (w8, w64) = (db[0].w.div_ceil(8), db[0].w.div_ceil(64));
    for by in 0..db[0].h.div_ceil(8) { for bx in 0..w8 {
        let i = idx[by / 8 * w64 + bx / 8]; if i < 0 || !busy[by * w8 + bx] { continue }
        let (dir, var) = direction(&db[0], bx * 8, by * 8);
        for p in 0..3 { let n = if p == 0 { 8 } else { 4 }; let s = if p == 0 { ys[i as usize] } else { uvs[i as usize] };
            if s == 0 { continue }
            let (pri, se) = (s >> 2, sec((s & 3) as usize)); let d = if pri == 0 { 0 } else { dir }; let pri = if p == 0 { adjusted(pri, var) } else { pri };
            let t = around(&db[p], bx * n, by * n, n); let damp = damping - (p > 0) as i32; let mut o = [0; 64];
            joined(&t, n, &taps(&t, n, true, pri, d, damp), &taps(&t, n, false, se, d, damp), &mut o);
            let pl = &mut out[p];
            for y in 0..n.min(pl.h - by * n) { for x in 0..n.min(pl.w - bx * n) { pl.d[(by * n + y) * pl.w + bx * n + x] = o[y * 8 + x] as u8; } }
        }
    } }
    out
}
/// Errors of every superblock with every strength, luma and chroma.
fn cdef_errors(db: &P, src: &P, busy: &[bool], damping: i32) -> Vec<[[f64; 64]; 2]> {
    let (w8, w64) = (db[0].w.div_ceil(8), db[0].w.div_ceil(64)); let mut e = vec![[[0.; 64]; 2]; w64 * db[0].h.div_ceil(64)];
    for by in 0..db[0].h.div_ceil(8) { for bx in 0..w8 {
        if !busy[by * w8 + bx] { continue }
        let e = &mut e[by / 8 * w64 + bx / 8]; let (dir, var) = direction(&db[0], bx * 8, by * 8);
        for p in 0..3 { let n = if p == 0 { 8 } else { 4 }; let t = around(&db[p], bx * n, by * n, n); let damp = damping - (p > 0) as i32;
            let pl = &src[p]; let mut s = [0i32; 64]; let (hh, ww) = (n.min(pl.h - by * n), n.min(pl.w - bx * n));
            for y in 0..hh { for x in 0..ww { s[y * 8 + x] = pl.d[(by * n + y) * pl.w + bx * n + x] as i32; } }
            let se: [[Taps; 4]; 2] = [0, dir].map(|d| std::array::from_fn(|k| taps(&t, n, false, sec(k), d, damp)));
            let mut known: Vec<(i32, [f64; 4])> = Vec::new();
            for pri in 0..16 { let d = (pri != 0) as usize; let a = if p == 0 { adjusted(pri, var) } else { pri };
                let r = match known.iter().find(|k| k.0 == a && pri != 0) { Some(k) => k.1, None => {
                    let pt = taps(&t, n, true, a, if d == 0 { 0 } else { dir }, damp); let mut o = [0; 64];
                    let r = std::array::from_fn(|k| { joined(&t, n, &pt, &se[d][k], &mut o); let mut q = 0; for y in 0..hh { for x in 0..ww { let v = o[y * 8 + x] - s[y * 8 + x]; q += v * v; } } q as f64 });
                    if pri != 0 { known.push((a, r)); } r } };
                for k in 0..4 { e[(p > 0) as usize][pri as usize * 4 + k] += r[k]; }
            }
        }
    } }
    e
}
/// The best 1, 2, 4 or 8 pairs of strengths. Returns J, bits, damping, choice per superblock and the strengths.
fn best_cdef(db: &P, src: &P, t: &Told, lambda: f64) -> (f64, f64, i32, Vec<i32>, Vec<i32>, Vec<i32>) { best_cdef_of(db, src, t, lambda, 3) }
fn best_cdef_of(db: &P, src: &P, t: &Told, lambda: f64, top: usize) -> (f64, f64, i32, Vec<i32>, Vec<i32>, Vec<i32>) {
    let mut best = (f64::MAX, 0., 0, vec![], vec![], vec![]);
    for damping in 3..7 {
        let all = cdef_errors(db, src, &t.busy, damping); let on: Vec<usize> = (0..all.len()).filter(|&i| t.idx[i] >= 0).collect();
        for nb in 0..=top { let k = 1 << nb; let mut set: Vec<(usize, usize)> = Vec::new();
            let err = |i: usize, c: (usize, usize)| all[i][0][c.0] + all[i][1][c.1];
            let pick = |others: &[(usize, usize)]| { let have: Vec<f64> = on.iter().map(|&i| others.iter().map(|&c| err(i, c)).fold(f64::MAX, f64::min)).collect(); let mut b = (f64::MAX, (0, 0));
                for y in 0..64 { for u in 0..64 { let mut s = 0.; for (j, &i) in on.iter().enumerate() { s += (all[i][0][y] + all[i][1][u]).min(have[j]); } if s < b.0 { b = (s, (y, u)) } } } b };
            for _ in 0..k { let c = pick(&set).1; set.push(c); }
            let mut last = f64::MAX;
            for _ in 0..if k > 1 { 4 } else { 0 } { let mut now = 0.; for j in 0..k { let mut o = set.clone(); o.remove(j); let (s, c) = pick(&o); set[j] = c; now = s; } if now >= last { break } last = now; }
            let mut idx = vec![-1; all.len()]; let mut s = 0.;
            for &i in &on { let j = (0..k).min_by(|&a, &b| err(i, set[a]).total_cmp(&err(i, set[b]))).unwrap(); idx[i] = j as i32; s += err(i, set[j]); }
            let bits = (nb * on.len() + 12 * k) as f64; let j = s + lambda * bits;
            if j < best.0 { best = (j, bits, damping, idx, set.iter().map(|c| c.0 as i32).collect(), set.iter().map(|c| c.1 as i32).collect()); }
        }
    }
    best
}

// ---- restoration
const SGR: [[u32; 2]; 16] = [[140, 3236], [112, 2158], [93, 1618], [80, 1438], [70, 1295], [58, 1177], [47, 1079], [37, 996], [30, 925], [25, 863], [0, 2589], [0, 1618], [0, 1177], [0, 925], [56, 0], [22, 0]];
static XBYX: [u32; 256] = include!("xbyx.in");
/// Rows y0..y1 with three rows and columns around them, as the filter sees them.
struct Stripe { y0: usize, h: usize, st: usize, d: Vec<i32> }
fn stripes(cd: &Plane, db: &Plane, s: usize) -> Vec<Stripe> {
    let (off, step) = (8 >> s, 64 >> s); let mut v = Vec::new(); let mut y0 = 0;
    while y0 < cd.h {
        let y1 = ((y0 + off) / step * step + step - off).min(cd.h); let (h, st) = (y1 - y0, cd.w + 6); let mut d = Vec::with_capacity((h + 6) * st);
        for y in y0 as i32 - 3..y1 as i32 + 3 {
            let (pl, y) = if y < y0 as i32 { if y0 == 0 { (cd, 0) } else { (db, y.max(y0 as i32 - 2) as usize) } } else if y >= y1 as i32 { if y1 == cd.h { (cd, cd.h - 1) } else { (db, (y.min(y1 as i32 + 1) as usize).min(cd.h - 1)) } } else { (cd, y as usize) };
            let r = &pl.d[y * cd.w..][..cd.w];
            d.extend((0..3).map(|_| r[0] as i32)); d.extend(r.iter().map(|&v| v as i32)); d.extend((0..3).map(|_| r[cd.w - 1] as i32));
        }
        v.push(Stripe { y0, h, st, d }); y0 = y1;
    }
    v
}
/// The guided filter's correction, before its weight, for x0..x1.
fn guided(s: &Stripe, five: bool, eps: u32, x0: usize, x1: usize) -> Vec<i32> {
    let w = x1 - x0; let r = if five { 2i32 } else { 1 }; let n = if five { 25 } else { 9 }; let by = if five { 164 } else { 455 }; let aw = w + 2;
    let mut a = vec![0i32; aw * (s.h + 2)]; let mut b = a.clone();
    let px = |y: i32, x: i32| s.d[(y + 3) as usize * s.st + (x + 3 + x0 as i32) as usize];
    let mut cs = vec![(0i32, 0i32); w + 6]; 
    for y in (-1..s.h as i32 + 1).step_by(if five { 2 } else { 1 }) {
        for x in 0..w + 6 { let (mut u, mut q) = (0, 0); for k in -r..=r { let v = px(y + k, x as i32 - 3); u += v; q += v * v; } cs[x] = (u, q); }
        for x in 0..aw { let (mut u, mut q) = (0, 0); for k in -r..=r { let c = cs[(x as i32 + 2 + k) as usize]; u += c.0; q += c.1; }
            let p = (q * n - u * u).max(0) as u32; let z = (p.wrapping_mul(eps) + (1 << 19)) >> 20; let xx = XBYX[z.min(255) as usize];
            let i = (y + 1) as usize * aw + x; a[i] = ((xx * u as u32 * by + (1 << 11)) >> 12) as i32; b[i] = xx as i32; }
    }
    let mut o = vec![0; w * s.h];
    for y in 0..s.h { for x in 0..w { let i = (y + 1) * aw + x + 1; let p = px(y as i32, x as i32);
        o[y * w + x] = if !five { let f = |v: &[i32]| (v[i] + v[i - 1] + v[i + 1] + v[i - aw] + v[i + aw]) * 4 + (v[i - 1 - aw] + v[i + 1 - aw] + v[i - 1 + aw] + v[i + 1 + aw]) * 3; f(&a) - f(&b) * p + 256 >> 9 }
            else if y % 2 == 0 { let f = |v: &[i32]| (v[i - aw] + v[i + aw]) * 6 + (v[i - 1 - aw] + v[i + 1 - aw] + v[i - 1 + aw] + v[i + 1 + aw]) * 5; f(&a) - f(&b) * p + 256 >> 9 }
            else { let f = |v: &[i32]| v[i] * 6 + (v[i - 1] + v[i + 1]) * 5; f(&a) - f(&b) * p + 128 >> 8 };
    } }
    o
}
fn wiener(s: &Stripe, v: [i32; 3], h: [i32; 3], x0: usize, x1: usize, out: &mut [u8]) {
    let w = x1 - x0; let full = |c: [i32; 3]| [c[0], c[1], c[2], 128 - 2 * (c[0] + c[1] + c[2]), c[2], c[1], c[0]]; let (v, h) = (full(v), full(h)); let mut m = vec![0i32; w * (s.h + 6)];
    for y in 0..s.h + 6 { let r = &s.d[y * s.st + x0..][..w + 6]; for x in 0..w { let mut t = 1 << 14; for k in 0..7 { t += r[x + k] * h[k]; } m[y * w + x] = (t + 4 >> 3).clamp(0, 8191); } }
    for y in 0..s.h { for x in 0..w { let mut t = -(1 << 18); for k in 0..7 { t += m[(y + k) * w + x] * v[k]; } out[y * w + x] = (t + 1024 >> 11).clamp(0, 255) as u8; } }
}
/// A unit's pixels of one stripe.
fn restore(s: &Stripe, u: &[i32; 9], x0: usize, x1: usize) -> Vec<u8> {
    let w = x1 - x0; let mut o = vec![0u8; w * s.h];
    if u[0] == 16 { wiener(s, [u[1], u[2], u[3]], [u[4], u[5], u[6]], x0, x1, &mut o); return o }
    let e = SGR[u[0] as usize]; let (w0, w1) = (u[7], 128 - u[7] - u[8]);
    let a = (e[0] != 0).then(|| guided(s, true, e[0], x0, x1)); let b = (e[1] != 0).then(|| guided(s, false, e[1], x0, x1));
    for y in 0..s.h { for x in 0..w { let i = y * w + x; let v = a.as_ref().map_or(0, |a| w0 * a[i]) + b.as_ref().map_or(0, |b| w1 * b[i]);
        o[i] = (s.d[(y + 3) * s.st + x + 3 + x0] + (v + 1024 >> 11)).clamp(0, 255) as u8; } }
    o
}
fn unit_x(i: usize, lr: &Lr, w: usize) -> (usize, usize) { (i * lr.u, if i + 1 == lr.nx { w } else { (i + 1) * lr.u }) }
fn apply_lr(cd: &Plane, st: &[Stripe], lr: &Lr, s: usize) -> Plane {
    let mut out = cd.clone();
    for t in st { let uy = ((t.y0 + (8 >> s)) / lr.u).min(lr.ny - 1);
        for ux in 0..lr.nx { let u = &lr.units[uy * lr.nx + ux]; if u[0] < 0 { continue } let (x0, x1) = unit_x(ux, lr, cd.w); let r = restore(t, u, x0, x1);
            for y in 0..t.h { out.d[(t.y0 + y) * cd.w + x0..][..x1 - x0].copy_from_slice(&r[y * (x1 - x0)..][..x1 - x0]); } } }
    out
}
fn quniform(n: i32, v: i32) -> i32 { let l = n.ilog2() as i32 + 1; let m = (1 << l) - n; if v < m { l - 1 } else { l } }
fn subexp(n: i32, k: i32, r: i32, v: i32) -> i32 {
    let rc = |r: i32, v: i32| if v > 2 * r { v } else if v >= r { 2 * (v - r) } else { 2 * (r - v) - 1 };
    let v = if 2 * r <= n { rc(r, v) } else { rc(n - 1 - r, n - 1 - v) };
    let (mut i, mut mk, mut bits) = (0, 0, 0);
    loop { let b = if i > 0 { k + i - 1 } else { k }; let a = 1 << b;
        if n <= mk + 3 * a { return bits + quniform(n - mk, v - mk) }
        bits += 1; if v >= mk + a { i += 1; mk += a } else { return bits + b } }
}
const WR: [(i32, i32, i32); 3] = [(-5, 10, 1), (-23, 8, 2), (-17, 46, 3)];
fn bits_of(u: &[i32; 9], last: &[i32; 9], s: usize) -> f64 {
    if u[0] < 0 { return 1. }
    if u[0] == 16 { let mut b = 0; for d in 0..2 { for k in s..3 { let (lo, hi, n) = WR[k]; b += subexp(hi - lo + 1, n, last[1 + 3 * d + k] - lo, u[1 + 3 * d + k] - lo); } } return 1.5 + b as f64 }
    let e = SGR[u[0] as usize]; let mut b = 4; if e[0] != 0 { b += subexp(128, 4, last[7] + 96, u[7] + 96); } if e[1] != 0 { b += subexp(128, 4, last[8] + 32, u[8] + 32); } 1.5 + b as f64
}
const FRESH: [i32; 9] = [-1, 3, -7, 15, 3, -7, 15, -32, 31];
fn remember(last: &mut [i32; 9], u: &[i32; 9]) { if u[0] == 16 { last[1..7].copy_from_slice(&u[1..7]) } else if u[0] >= 0 { last[7] = u[7]; last[8] = u[8] } }
fn lr_bits(lr: &Lr, s: usize) -> f64 { let mut l = FRESH; lr.units.iter().map(|u| { let b = bits_of(u, &l, s); remember(&mut l, u); b }).sum() }

#[derive(Clone)]
struct Cell { a: [f64; 256], b: [f64; 16], c: f64, g: [[f64; 5]; 16] }
impl Cell { fn new() -> Cell { Cell { a: [0.; 256], b: [0.; 16], c: 0., g: [[0.; 5]; 16] } }
    fn add(&mut self, o: &Cell) { for i in 0..256 { self.a[i] += o.a[i] } for i in 0..16 { self.b[i] += o.b[i]; for k in 0..5 { self.g[i][k] += o.g[i][k] } } self.c += o.c } }
fn cells(st: &[Stripe], src: &Plane, size: usize) -> (usize, Vec<Cell>) {
    let nx = src.w.div_ceil(size); let mut out = Vec::new();
    for t in st { let first = out.len(); out.resize(first + nx, Cell::new()); let row = &mut out[first..];
        for cx in 0..nx { let c = &mut row[cx]; let (x0, x1) = (cx * size, (cx * size + size).min(src.w)); let (mut a, mut b) = ([0i64; 256], [0i64; 16]); let mut cc = 0i64;
            for y in 0..t.h { for x in x0..x1 { let at = (y + 3) * t.st + x + 3; let g = |dy: usize, dx: usize| -> i32 { let mut s = 0; let (oy, ox) = (dy * t.st, dx);
                    s += t.d[at + oy + ox]; if dx > 0 { s += t.d[at + oy - ox]; } if dy > 0 { s += t.d[at - oy + ox]; if dx > 0 { s += t.d[at - oy - ox]; } } s };
                let mut f = [0i32; 16]; for i in 0..4 { for j in 0..4 { f[i * 4 + j] = g(i, j) - (128 << ((i > 0) as i32 + (j > 0) as i32)); } }
                let e = src.d[(t.y0 + y) * src.w + x] as i32 - 128; cc += (e * e) as i64;
                for i in 0..16 { b[i] += (f[i] * e) as i64; for j in i..16 { a[i * 16 + j] += (f[i] * f[j]) as i64; } } } }
            for i in 0..16 { c.b[i] = b[i] as f64; for j in i..16 { c.a[i * 16 + j] = a[i * 16 + j] as f64; c.a[j * 16 + i] = a[i * 16 + j] as f64; } } c.c = cc as f64; }
        for q in 0..16 { let e = SGR[q]; let a = (e[0] != 0).then(|| guided(t, true, e[0], 0, src.w)); let b = (e[1] != 0).then(|| guided(t, false, e[1], 0, src.w));
            for y in 0..t.h { for x in 0..src.w { let i = y * src.w + x; let (f, g) = (a.as_ref().map_or(0, |a| a[i]) as f64 / 2048., b.as_ref().map_or(0, |b| b[i]) as f64 / 2048.);
                let e = (src.d[(t.y0 + y) * src.w + x] as i32 - t.d[(y + 3) * t.st + x + 3]) as f64; let r = &mut row[x / size].g[q]; r[0] += f * f; r[1] += f * g; r[2] += g * g; r[3] += f * e; r[4] += g * e; } } }
    }
    (nx, out)
}
fn w_error(c: &Cell, v: &[i32], h: &[i32]) -> f64 {   // quadratic, without rounding
    let f = |c: &[i32]| [(128 - 2 * (c[0] + c[1] + c[2])) as f64 / 128., c[2] as f64 / 128., c[1] as f64 / 128., c[0] as f64 / 128.]; let (v, h) = (f(v), f(h)); let mut k = [0.; 16];
    for i in 0..4 { for j in 0..4 { k[i * 4 + j] = v[i] * h[j]; } } let mut s = c.c; for i in 0..16 { let mut r = 0.; for j in 0..16 { r += c.a[i * 16 + j] * k[j]; } s += k[i] * (r - 2. * c.b[i]); } s
}
fn solve(a: &mut [[f64; 4]; 3], n: usize) -> [f64; 3] {   // a[i][3] is the right side
    for i in 0..n { a[i][i] += 1e-3 + 1e-9 * a[i][i]; }
    for i in 0..n { let p = a[i][i]; if p.abs() < 1e-9 { return [0.; 3] } for r in 0..n { if r != i { let f = a[r][i] / p; for k in 0..4 { a[r][k] -= f * a[i][k]; } } } }
    let mut o = [0.; 3]; for i in 0..n { o[i] = a[i][3] / a[i][i]; } o
}
fn best_wiener(c: &Cell, last: &[i32; 9], s: usize, lambda: f64) -> [i32; 9] {
    let n = 3 - s; let mut k = [[1. - 2. * (15. - 7. + 3.) / 128., 15. / 128., -7. / 128., if s == 0 { 3. / 128. } else { 0. }]; 2];   // v, h by distance
    if s == 1 { for d in 0..2 { k[d][0] = 1. - 2. * (15. - 7.) / 128.; } }
    for round in 0..16 { let d = round & 1; let o = k[1 - d]; let at = |i: usize, j: usize| if d == 0 { i * 4 + j } else { j * 4 + i };
        let (mut g, mut gb) = ([[0.; 4]; 4], [0.; 4]);
        for i in 0..4 { for j in 0..4 { gb[i] += o[j] * c.b[at(i, j)]; for i2 in 0..4 { for j2 in 0..4 { g[i][i2] += o[j] * o[j2] * c.a[at(i, j) * 16 + at(i2, j2)]; } } } }
        let mut m = [[0.; 4]; 3];
        for i in 0..n { for j in 0..n { m[i][j] = g[i + 1][j + 1] - 2. * g[0][j + 1] - 2. * g[i + 1][0] + 4. * g[0][0]; } m[i][3] = gb[i + 1] - 2. * gb[0] - g[i + 1][0] + 2. * g[0][0]; }
        let r = solve(&mut m, n); k[d] = [0.; 4]; for i in 0..n { let (lo, hi, _) = WR[2 - i]; k[d][i + 1] = r[i].clamp(lo as f64 / 128., hi as f64 / 128.); } k[d][0] = 1. - 2. * (k[d][1] + k[d][2] + k[d][3]);
    }
    let mut u = [16, 0, 0, 0, 0, 0, 0, 0, 0]; for d in 0..2 { for i in s..3 { u[1 + 3 * d + i] = (k[d][3 - i] * 128.).round() as i32; } }
    let cost = |u: &[i32; 9]| w_error(c, &u[1..4], &u[4..7]) + lambda * bits_of(u, last, s);
    let mut b = (cost(&u), u); let mut start = *last; start[0] = 16; if s == 1 { start[1] = 0; start[4] = 0; } let o = cost(&start); if o < b.0 { b = (o, start) }
    for step in [4, 2, 1] { loop { let was = b.0; for i in 1..7 { if s == 1 && (i == 1 || i == 4) { continue } for q in [-step, step] { let mut t = b.1; t[i] += q; let (lo, hi, _) = WR[(i - 1) % 3]; if t[i] < lo || t[i] > hi { continue } let o = cost(&t); if o < b.0 { b = (o, t) } } } if b.0 >= was - 1e-6 { break } } }
    b.1
}
fn best_guided(c: &Cell, last: &[i32; 9], lambda: f64, s: usize) -> [i32; 9] {
    let mut b = (f64::MAX, FRESH);
    for q in 0..16 { let g = &c.g[q]; let e = SGR[q]; let (mut w0, mut w1) = (0., 0.);
        if e[0] != 0 && e[1] != 0 { let d = g[0] * g[2] - g[1] * g[1]; if d > 1e-6 * g[0] * g[2] && d > 0. { w0 = (g[3] * g[2] - g[4] * g[1]) / d; w1 = (g[4] * g[0] - g[3] * g[1]) / d; } } else if e[0] != 0 { if g[0] > 0. { w0 = g[3] / g[0] } } else if g[2] > 0. { w1 = g[4] / g[2] }
        let mut u = [q as i32, 0, 0, 0, 0, 0, 0, 0, 0]; u[7] = if e[0] != 0 { (w0.round() as i32).clamp(-96, 31) } else { 0 };
        // without the 3x3 part the second weight is what the standard sets
        u[8] = if e[1] != 0 { (128 - u[7] - w1.round() as i32).clamp(-32, 95) } else { (128 - u[7]).clamp(-32, 95) };
        let cost = |u: &[i32; 9]| { let (a, d) = (u[7] as f64, (128 - u[7] - u[8]) as f64); a * a * g[0] + 2. * a * d * g[1] + d * d * g[2] - 2. * a * g[3] - 2. * d * g[4] + lambda * bits_of(u, last, s) };
        let mut o = (cost(&u), u);
        for step in [4, 2, 1] { loop { let was = o.0; for (i, lo, hi, on) in [(7, -96, 31, e[0]), (8, -32, 95, e[1])] { if on == 0 { continue } for q in [-step, step] { let mut t = o.1; t[i] += q; if t[i] < lo || t[i] > hi { continue } let c = cost(&t); if c < o.0 { o = (c, t) } } } if o.0 >= was - 1e-6 { break } } }
        if o.0 < b.0 { b = o }
    }
    b.1
}
/// Best restoration of a picture: the filtered one, bits. kinds: 1 Wiener, 2 guided, 3 both.
fn best_lr(cd: &P, db: &P, src: &P, lambda: f64, kinds: u32) -> (P, f64, Vec<usize>) {
    let mut found: Vec<Vec<(usize, f64, f64, Plane)>> = Vec::new();
    for p in 0..3 { let s = (p > 0) as usize; let cell = 64 >> s; let st = stripes(&cd[p], &db[p], s); let (nx, cs) = cells(&st, &src[p], cell); let none = sse(&cd[p].d, &src[p].d); let mut v = vec![(0, none, 0., cd[p].clone())];
        for u in [32, 64, 128, 256] { if u < cell { continue } let n = |z: usize| ((z + u / 2) / u).max(1); let mut lr = Lr { u, nx: n(src[p].w), ny: n(src[p].h), units: vec![] }; let mut last = FRESH; let mut o = cd[p].clone();
            for uy in 0..lr.ny { for ux in 0..lr.nx { let mine: Vec<usize> = (0..st.len()).filter(|&i| ((st[i].y0 + (8 >> s)) / u).min(lr.ny - 1) == uy).collect(); let (x0, x1) = unit_x(ux, &lr, src[p].w); let mut c = Cell::new();
                for &i in &mine { for cx in x0 / cell..x1.div_ceil(cell) { c.add(&cs[i * nx + cx]); } }
                let true_error = |u: &[i32; 9]| -> f64 { mine.iter().map(|&i| { let t = &st[i]; let r = if u[0] < 0 { (0..t.h).flat_map(|y| cd[p].d[(t.y0 + y) * cd[p].w + x0..][..x1 - x0].to_vec()).collect() } else { restore(t, u, x0, x1) };
                    (0..t.h).map(|y| sse(&r[y * (x1 - x0)..][..x1 - x0], &src[p].d[(t.y0 + y) * src[p].w + x0..][..x1 - x0])).sum::<f64>() }).sum() };
                let mut b = (true_error(&FRESH) + lambda, FRESH);
                if kinds & 1 != 0 { let w = best_wiener(&c, &last, s, lambda); let e = true_error(&w) + lambda * bits_of(&w, &last, s); if e < b.0 { b = (e, w) } }
                if kinds & 2 != 0 { let w = best_guided(&c, &last, lambda, s); let e = true_error(&w) + lambda * bits_of(&w, &last, s); if e < b.0 { b = (e, w) } }
                remember(&mut last, &b.1); lr.units.push(b.1);
            } }
            if lr.units.iter().any(|u| u[0] >= 0) { o = apply_lr(&cd[p], &st, &lr, s); }
            v.push((u, sse(&o.d, &src[p].d), lr_bits(&lr, s), o));
        }
        found.push(v);
    }
    let j = |p: usize, u: usize| -> usize { let v = &found[p]; let i = v.iter().position(|x| x.0 == u); match i { Some(i) if v[i].1 + lambda * v[i].2 < v[0].1 => i, _ => 0 } };
    let mut b = (f64::MAX, [0; 3], vec![]);
    for l in [64, 128, 256] { for h in 0..2 { if kinds & 4 != 0 && (l, h) != (256, 1) || kinds & 8 != 0 && (l, h) != (256, 0) { continue } let i = [j(0, l), j(1, l >> h), j(2, l >> h)]; let c: f64 = (0..3).map(|p| found[p][i[p]].1 + lambda * found[p][i[p]].2).sum(); if c < b.0 { b = (c, i, vec![l, l >> h]) } } }
    let i = b.1; (std::array::from_fn(|p| found[p][i[p]].3.clone()), (0..3).map(|p| found[p][i[p]].2).sum(), b.2)
}

fn main() {
    let a: Vec<String> = std::env::args().collect(); let obu = std::fs::read(&a[1]).unwrap(); let slope: f64 = a[3].parse().unwrap(); let quick = a.len() > 4;
    let full = decode(&obu, 14, None); let own: Vec<i32> = HOOK_OWN.lock().unwrap().clone(); let t = told(); let rec = decode(&obu, 0, None); let db = decode(&obu, 2, None);
    let (w, h) = (full[0].w, full[0].h); let y = std::fs::read(&a[2]).unwrap(); assert_eq!(y.len(), w * h * 3 / 2);
    let src: P = [Plane { w, h, d: y[..w * h].to_vec() }, Plane { w: w / 2, h: h / 2, d: y[w * h..w * h * 5 / 4].to_vec() }, Plane { w: w / 2, h: h / 2, d: y[w * h * 5 / 4..].to_vec() }];
    let own_cdef = |db: &P| if t.y.iter().chain(&t.uv).all(|&v| v == 0) { db.clone() } else { cdef(db, &t.busy, t.damping, &t.idx, &t.y, &t.uv) };
    let cd = own_cdef(&db);
    let lr: P = std::array::from_fn(|p| { let s = (p > 0) as usize; match &t.lr[p] { Some(l) => apply_lr(&cd[p], &stripes(&cd[p], &db[p], s), l, s), None => cd[p].clone() } });
    let same = (0..3).all(|p| lr[p].d == full[p].d); let cdsame = { let c = decode(&obu, 6, None); (0..3).all(|p| c[p].d == cd[p].d) };
    let bits = obu.len() as f64 * 8.; let base = total(&full, &src); let lambda = base * (10f64.ln() / 10.) / (slope * bits);
    let on = t.idx.iter().filter(|&&i| i >= 0).count() as f64; let cbits = if t.y.iter().chain(&t.uv).all(|&v| v == 0) { 0. } else { t.bits as f64 * on + 12. * (1 << t.bits) as f64 };
    let rbits: f64 = (0..3).map(|p| t.lr[p].as_ref().map_or(0., |l| lr_bits(l, (p > 0) as usize))).sum();
    // size at equal quality in %, against the file as it is
    let pct = |e: f64, b: f64| 100. * (slope * 10. * (e / base).log10() + (b - cbits - rbits) / bits);
    let mut o = format!("{{\"same\":{same},\"cdsame\":{cdsame},\"bytes\":{},\"own\":{own:?},\"damping\":{},\"y\":{:?},\"uv\":{:?},\"cbits\":{cbits},\"rbits\":{rbits},\"lr\":{:?}", obu.len(), t.damping, &t.y[..1 << t.bits], &t.uv[..1 << t.bits], t.lr.iter().map(|l| l.as_ref().map_or(0, |l| l.u)).collect::<Vec<_>>());
    o += &format!(",\"diff\":{:?},\"size\":[{w},{h}]", (0..3).map(|p| lr[p].d.iter().zip(&full[p].d).filter(|(a, b)| a != b).count()).collect::<Vec<_>>());
    let more = std::cell::RefCell::new(String::new());
    let put = |k: &str, v: f64| *more.borrow_mut() += &format!(",\"{k}\":{v:.4}");
    put("rec", pct(total(&rec, &src), 0.)); put("d", pct(total(&db, &src), 0.)); put("dc", pct(total(&cd, &src), cbits));
    if quick && a[4] == "units" { for (n, k) in [("u128", 7), ("u256", 11), ("w128", 5)] { let r = best_lr(&cd, &db, &src, lambda, k); put(n, pct(total(&r.0, &src), cbits + r.1)); } }
    if quick && a[4] == "cdef" {
        // errors of the frame with every single setting on our own deblocking, then the best 1, 2, 4, 8 after the best restoration
        let rest = |cc: &P, b: f64| { let r = best_lr(cc, &db, &src, lambda, 3); pct(total(&r.0, &src), b + r.1) };
        let none = total(&db, &src); let mut sums = vec![];
        for d in 3..7 { let e = cdef_errors(&db, &src, &t.busy, d); let mut m = [[0.; 64]; 2]; for (i, v) in e.iter().enumerate() { if t.idx[i] >= 0 { for p in 0..2 { for k in 0..64 { m[p][k] += v[p][k]; } } } } for p in 0..2 { let z = m[p][0]; sums.push(m[p].iter().map(|v| ((v - z) / base * 1e5).round() as i64).collect::<Vec<_>>()); } }
        o += &format!(",\"none\":{},\"sums\":{sums:?}", none / base);
        for top in 0..4 { let c = best_cdef_of(&db, &src, &t, lambda, top); let cc = cdef(&db, &t.busy, c.2, &c.3, &c.4, &c.5); o += &format!(",\"set{top}\":[{:.4},{:.4},{}]", pct(total(&cc, &src), c.1), rest(&cc, c.1), c.4.len()); }
    }
    if !quick {
        let chain = |db: &P, k: u32| { let c = best_cdef(db, &src, &t, lambda); let cc = cdef(db, &t.busy, c.2, &c.3, &c.4, &c.5); let r = best_lr(&cc, db, &src, lambda, k); (pct(total(&cc, &src), c.1), pct(total(&r.0, &src), c.1 + r.1), c, r.2) };
        for (n, k) in [("dcR", 3), ("dcW", 1), ("dcG", 2)] { let r = best_lr(&cd, &db, &src, lambda, k); put(n, pct(total(&r.0, &src), cbits + r.1)); }
        let r = best_lr(&db, &db, &src, lambda, 3); put("d_R", pct(total(&r.0, &src), r.1));
        let c = chain(&db, 3); put("dC", c.0); put("dCR", c.1); let info = format!(",\"bestc\":{:?},\"bestu\":{:?}", (c.2.2, &c.2.4, &c.2.5), c.3).replace('(', "[").replace(')', "]");
        let c = chain(&rec, 3); put("_CR", c.1); let r = best_lr(&rec, &rec, &src, lambda, 3); put("__R", pct(total(&r.0, &src), r.1));
        // deblocking: every level for all planes at once, then the two directions and the sharpness
        let (w64, n64) = (w.div_ceil(64), w.div_ceil(64) * h.div_ceil(64)); let per = |p: &P| { let mut e = vec![[0f64; 3]; n64]; for k in 0..3 { let s = (k > 0) as usize; for y in 0..p[k].h { for x in (0..p[k].w).step_by(64 >> s) { let n = (64 >> s).min(p[k].w - x); let i = y * p[k].w + x; e[(y << s) / 64 * w64 + (x << s) / 64][k] += sse(&p[k].d[i..i + n], &src[k].d[i..i + n]); } } } e };
        let zero = per(&rec); let mut least = zero.clone(); let mut b = [(total_of(&zero, 0), 0), (total_of(&zero, 1), 0), (total_of(&zero, 2), 0)];
        for l in 1..64 { let e = per(&decode(&obu, 2, Some([l, l, l, l, 0]))); for k in 0..3 { let s = total_of(&e, k); if s < b[k].0 { b[k] = (s, l) } for i in 0..n64 { least[i][k] = least[i][k].min(e[i][k]); } } }
        let mut l = [b[0].1, b[0].1, b[1].1, b[2].1, 0]; let mut yb = b[0].0;
        if l[0] > 0 { for step in [4, 2, 1] { loop { let was = yb; for d in 0..2 { for q in [-step, step] { let mut m = l; m[d] = (m[d] + q).clamp(0, 63); if m == l || m[0] == 0 && m[1] == 0 { continue } let e = sse(&decode(&obu, 2, Some(m))[0].d, &src[0].d); if e < yb { yb = e; l = m } } } if yb >= was { break } } } }
        let mut all = f64::MAX; if l[0] + l[1] > 0 { let from = l; for s in 0..8 { let mut m = from; m[4] = s; let e = total(&decode(&obu, 2, Some(m)), &src); if e < all { all = e; l = m } } }
        put("D", pct(all.min(total(&rec, &src)), 0.)); put("Dsb", pct((0..3).map(|k| total_of(&least, k)).sum(), 0.)); put("Dflat", pct((0..3).map(|k| b[k].0).sum(), 0.));
        // judged after the whole chain: our own levels and the best ones after deblocking, scaled; then the colours apart
        let mut best = (f64::MAX, l); let mut low = vec![f64::MAX; n64]; let mut seen: Vec<[i32; 5]> = vec![];
        let mut run = |m: [i32; 5], best: &mut (f64, [i32; 5])| { if m[0] + m[1] == 0 || seen.contains(&m) { return } seen.push(m);
            let db = decode(&obu, 2, Some(m)); let c = best_cdef(&db, &src, &t, lambda); let cc = cdef(&db, &t.busy, c.2, &c.3, &c.4, &c.5); let r = best_lr(&cc, &db, &src, lambda, 3); let j = pct(total(&r.0, &src), c.1 + r.1);
            for (a, e) in low.iter_mut().zip(per(&r.0)) { *a = a.min(e[0] + e[1] + e[2] + lambda * (c.1 + r.1) / n64 as f64); } if j < best.0 { *best = (j, m) } };
        let times = |m: [i32; 5], fy: f64, fc: f64| -> [i32; 5] { std::array::from_fn(|k| if k == 4 { m[4] } else { ((m[k] as f64 * if k < 2 { fy } else { fc }).round() as i32).min(63) }) };
        let mine: [i32; 5] = own.clone().try_into().unwrap();
        for f in [0.6, 0.8, 1., 1.25, 1.6] { run(times(mine, f, f), &mut best); } for f in [0.5, 0.7, 1.] { run(times(l, f, f), &mut best); }
        let b0 = best.1; for f in [0.5, 1.6] { run(times(b0, 1., f), &mut best); } for sharp in [2, 5] { let mut m = best.1; m[4] = sharp; run(m, &mut best); }
        put("DsbCR", pct(low.iter().sum::<f64>() + lambda * 2. * n64 as f64, 0.)); let none = chain(&rec, 3).1; best.0 = best.0.min(none);
        put("DCR", best.0); o += &format!(",\"bestd\":{l:?},\"bestdcr\":{:?}", best.1); o += &info;
    }
    println!("{o}{}}}", more.borrow());
}
fn total_of(e: &[[f64; 3]], k: usize) -> f64 { e.iter().map(|v| v[k]).sum() }
