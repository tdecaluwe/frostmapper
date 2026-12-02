#!/usr/bin/env python3
"""Minimal AVIF (HEIF/ISOBMFF) parser and structure validator.

    python3 avif_boxes.py file.avif [...]      # dump the box tree + check

check() asserts the structure required by the AVIF spec (v1.1) and MIAF for a
still image: ftyp brands, meta/hdlr 'pict', pitm, iloc extents inside mdat,
infe 'av01', mandatory ispe/pixi/av1C (av1C essential), av1C consistent with
the AV1 sequence header in the item data, optional alpha auxiliary item with
auxC urn + auxl reference, no temporal delimiters in item data.
"""
import struct, sys

CONTAINERS = {b'meta': 4, b'iprp': 0, b'ipco': 0, b'iinf': 6, b'iref': 4, b'dinf': 0}

def parse(data, off=0, end=None, depth=0):
  end = len(data) if end is None else end
  boxes = []
  while off < end:
    size, typ = struct.unpack('>I4s', data[off:off + 8])
    hdr = 8
    if size == 1:
      size = struct.unpack('>Q', data[off + 8:off + 16])[0]; hdr = 16
    elif size == 0:
      size = end - off
    if size < hdr or off + size > end:
      raise ValueError(f'bad box size {typ} at {off}')
    b = dict(type=typ.decode('latin1'), off=off, size=size, body=off + hdr, end=off + size, children=[])
    if typ in CONTAINERS:
      skip = CONTAINERS[typ]
      if typ == b'iinf':
        ver = data[b['body']]
        skip = 6 if ver == 0 else 8
      b['children'] = parse(data, b['body'] + skip, b['end'], depth + 1)
    boxes.append(b)
    off += size
  return boxes

def find(boxes, typ):
  return [b for b in boxes if b['type'] == typ]

def one(boxes, typ):
  r = find(boxes, typ)
  assert len(r) == 1, f'expected one {typ}, got {len(r)}'
  return r[0]

def dump(data, boxes, ind=0):
  for b in boxes:
    print('  ' * ind + f"{b['type']} size={b['size']}")
    dump(data, b['children'], ind + 1)

def leb128(d, i):
  v = 0
  for k in range(8):
    v |= (d[i + k] & 0x7f) << (7 * k)
    if not d[i + k] & 0x80:
      return v, k + 1
  raise ValueError('leb128')

def obus(d):
  i, out = 0, []
  while i < len(d):
    h = d[i]; typ = (h >> 3) & 15; ext = (h >> 2) & 1; has = (h >> 1) & 1
    assert has, 'OBU without size field'
    sz, n = leb128(d, i + 1 + ext)
    out.append((typ, d[i:i + 1 + ext + n + sz], d[i + 1 + ext + n:i + 1 + ext + n + sz]))
    i += 1 + ext + n + sz
  assert i == len(d), 'trailing bytes in item data'
  return out

def check(data):
  top = parse(data)
  assert top[0]['type'] == 'ftyp', 'ftyp must be first'
  ftyp = top[0]
  major = data[ftyp['body']:ftyp['body'] + 4]
  brands = [data[i:i + 4] for i in range(ftyp['body'] + 8, ftyp['end'], 4)]
  assert major == b'avif' and b'avif' in brands and b'mif1' in brands and b'miaf' in brands, brands
  meta = one(top, 'meta')
  mdat = one(top, 'mdat')
  m = meta['children']
  hdlr = one(m, 'hdlr')
  assert data[hdlr['body'] + 8:hdlr['body'] + 12] == b'pict'
  pitm = one(m, 'pitm')
  primary = struct.unpack('>H', data[pitm['body'] + 4:pitm['body'] + 6])[0]
  # iloc
  iloc = one(m, 'iloc'); p = iloc['body']
  ver = data[p]; p += 4
  osz, lsz = data[p] >> 4, data[p] & 15; bsz = data[p + 1] >> 4
  isz = data[p + 1] & 15 if ver in (1, 2) else 0; p += 2
  cnt = struct.unpack('>H', data[p:p + 2])[0] if ver < 2 else struct.unpack('>I', data[p:p + 4])[0]
  p += 2 if ver < 2 else 4
  rd = lambda n: (int.from_bytes(data[p:p + n], 'big'), n)
  extents = {}
  for _ in range(cnt):
    iid, n = rd(2 if ver < 2 else 4); p += n
    if ver in (1, 2):
      method = struct.unpack('>H', data[p:p + 2])[0] & 15; p += 2
      assert method == 0
    dri, n = rd(2); p += n; assert dri == 0
    base, n = rd(bsz); p += n
    ec, n = rd(2); p += n
    ex = []
    for _ in range(ec):
      if isz: p += isz
      o, n = rd(osz); p += n
      l, n = rd(lsz); p += n
      assert mdat['body'] <= base + o and base + o + l <= mdat['end'], 'extent outside mdat'
      ex.append(data[base + o:base + o + l])
    extents[iid] = b''.join(ex)
  # iinf
  iinf = one(m, 'iinf')
  types = {}
  for e in find(iinf['children'], 'infe'):
    q = e['body']; v = data[q]; q += 4
    assert v >= 2
    iid = struct.unpack('>H', data[q:q + 2])[0]; q += 4
    types[iid] = data[q:q + 4]
  assert set(types) == set(extents), (types, extents.keys())
  assert types[primary] == b'av01'
  # properties
  iprp = one(m, 'iprp'); ipco = one(iprp['children'], 'ipco'); props = ipco['children']
  ipma = one(iprp['children'], 'ipma'); q = ipma['body']
  v, flags = data[q], int.from_bytes(data[q + 1:q + 4], 'big'); q += 4
  n = struct.unpack('>I', data[q:q + 4])[0]; q += 4
  assoc = {}
  for _ in range(n):
    if v < 1:
      iid = struct.unpack('>H', data[q:q + 2])[0]; q += 2
    else:
      iid = struct.unpack('>I', data[q:q + 4])[0]; q += 4
    k = data[q]; q += 1
    lst = []
    for _ in range(k):
      if flags & 1:
        x = struct.unpack('>H', data[q:q + 2])[0]; q += 2; ess, idx = x >> 15, x & 0x7fff
      else:
        x = data[q]; q += 1; ess, idx = x >> 7, x & 0x7f
      lst.append((props[idx - 1], ess))
    assoc[iid] = lst
  # auxiliary (alpha) items
  aux_of = {}
  iref = find(m, 'iref')
  if iref:
    for r in iref[0]['children']:
      if r['type'] == 'auxl':
        q = r['body']
        fr, cnt = struct.unpack('>HH', data[q:q + 4])
        to = struct.unpack('>H', data[q + 4:q + 6])[0]
        aux_of[fr] = to
  info = dict(items={}, brands=[b.decode() for b in brands])
  for iid, payload in extents.items():
    pl = {pr['type']: (pr, ess) for pr, ess in assoc[iid]}
    for need in ('ispe', 'pixi', 'av1C'):
      assert need in pl, f'item {iid} lacks {need}'
    assert pl['av1C'][1] == 1, 'av1C must be essential'
    ispe = pl['ispe'][0]; w, h = struct.unpack('>II', data[ispe['body'] + 4:ispe['body'] + 12])
    av1c = pl['av1C'][0]; a = data[av1c['body']:av1c['end']]
    assert a[0] == 0x81
    profile, level = a[1] >> 5, a[1] & 31
    mono, ssx, ssy = (a[2] >> 4) & 1, (a[2] >> 3) & 1, (a[2] >> 2) & 1
    ob = obus(payload)
    tys = [t for t, _, _ in ob]
    tys = [t for t in tys if t != 2]  # libavif keeps temporal delimiters; we drop them
    assert tys.count(1) == 1 and tys[0] == 1, f'sequence header must come first: {tys}'
    ob = [o for o in ob if o[0] != 2]
    seq = ob[0][2]
    assert seq[0] >> 5 == profile, 'av1C profile != sequence header'
    assert (seq[0] >> 3) & 1, 'expected reduced_still_picture_header'
    assert ((seq[0] & 7) << 2 | seq[1] >> 6) == level, 'av1C level != sequence header'
    assert a[4:] in (b'', ob[0][1]), 'av1C configOBUs must be empty or the sequence header'
    pixi = pl['pixi'][0]; nch = data[pixi['body'] + 4]
    kind = 'color'
    if iid in aux_of:
      assert aux_of[iid] == primary
      auxc = pl.get('auxC'); assert auxc, 'alpha item without auxC'
      urn = data[auxc[0]['body'] + 4:auxc[0]['end']].rstrip(b'\0')
      assert urn == b'urn:mpeg:mpegB:cicp:systems:auxiliary:alpha', urn
      assert mono and nch == 1
      kind = 'alpha'
    else:
      assert nch == (1 if mono else 3)
    colr = pl.get('colr')
    nclx = None
    if colr:
      c = data[colr[0]['body']:colr[0]['end']]
      if c[:4] == b'nclx':
        nclx = struct.unpack('>HHH', c[4:10]) + (c[10] >> 7,)
    info['items'][iid] = dict(kind=kind, w=w, h=h, profile=profile, level=level, mono=mono,
                              subsampling=(ssx, ssy), bytes=len(payload), nclx=nclx,
                              payload=b''.join(o[1] for o in ob))
  assert sum(1 for i in info['items'].values() if i['kind'] == 'color') == 1
  return info

if __name__ == '__main__':
  for f in sys.argv[1:]:
    d = open(f, 'rb').read()
    print('==', f, len(d), 'bytes')
    dump(d, parse(d))
    info = check(d)
    for iid, it in info['items'].items():
      print(' item', iid, {k: v for k, v in it.items() if k != 'payload'})
    print(' brands', info['brands'], 'OK')
