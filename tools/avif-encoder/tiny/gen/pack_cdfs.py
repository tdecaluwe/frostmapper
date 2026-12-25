#!/usr/bin/env python3
"""pack_cdfs.py: codes gen/default_cdfs.txt into src/default_cdfs.h. The model must match CdfUnpacker in src/body3.inc.

default_cdfs.txt lists the rows in the order of src/ctx.h: mode CDFs, then the coefficient CDFs of the four base_q_idx
buckets, each row without its closing 0 and counter, an all-zero row as a single 0.
"""
import os, re
D = os.path.dirname(os.path.abspath(__file__))
values = [int(x) for x in re.findall(r'\d+', open(D + '/default_cdfs.txt').read())]
shapes = []
for name in ('MODE_CTX', 'COEF_CTX'):
  text = re.sub(r'/\*.*?\*/', '', open(D + '/../src/ctx.h').read().split('#define ' + name)[1].split('\n#')[0])
  fields = []
  for dims, width in re.findall(r'X\(\w+,\s*([\[\]\d]*)\s*,\s*(\d+)\)', text):
    rows = 1
    for n in re.findall(r'\d+', dims): rows *= int(n)
    fields.append((rows, int(width)))
  shapes.append(fields)

class Coder:   # carry-propagating binary range coder
  def __init__(self): self.low, self.range, self.out = 0, 0xffffffff, bytearray()
  def bit(self, m, one):   # m = [chance of a 1 in 1/65536, times seen]
    bound = (self.range >> 16) * m[0]
    if one: self.range = bound
    else: self.low += bound; self.range -= bound
    self.refill()
    m[0] = min(max(m[0] + int((one * 65535 - m[0]) * 5 / (5 * m[1] + 8)), 1024), 64512); m[1] += m[1] < 30
  def plain(self, value, bits):
    self.range >>= bits; self.low += value * self.range; self.refill()
  def refill(self):
    while self.range < 1 << 24: self.range <<= 8; self.shift()
  def shift(self):
    if self.low >> 32:
      i = len(self.out) - 1
      while self.out[i] == 255: self.out[i] = 0; i -= 1
      self.out[i] += 1; self.low &= 0xffffffff
    self.out.append(self.low >> 24); self.low = (self.low & 0xffffff) << 8

def pack(values, tables, fine=False):   # tables: per table its fields as (rows, row width); the second table on starts from the one before it
  code, at = Coder(), 0
  length = [[[[32768, 0] for _ in range(16)] for _ in range(8)] for _ in range(2)]
  empty = [[32768, 0], [32768, 0]]; sign = [[32768, 0] for _ in range(3)]
  if fine: length = [[[[32768, 0] for _ in range(16)] for _ in range(4)] for _ in range(16)]
  before = None
  for table, fields in enumerate(tables):
    now, was_empty = [], 0
    for rows, width in fields:
      for r in range(rows):
        n = width - 2; none = values[at] == 0
        row = [0] * n if none else values[at:at + n]; at += 1 if none else n
        code.bit(empty[was_empty], int(none)); was_empty = int(none)
        near = before[len(now)] if before else now[-1] if r else [0] * n
        now.append(row)
        if none: continue
        last = 8; way = 0
        for i, x in enumerate(row):
          top = row[i - 1] if i else 32768
          if fine:
            of = near[i - 1] if i else 32768
            guess = near[i] * top // of if of else top // 2
          else: guess = min(max(near[i] + (top - near[i - 1] if i else 0), 0), top)
          size = abs(x - guess).bit_length()
          place = length[(i > 0) * 8 + (min(guess, top - guess).bit_length() >> 1)][last >> 2] if fine else length[i > 0][last >> 1]
          for k in range(size + 1): code.bit(place[k], int(k < size))
          last = size
          if fine:
            if size: code.bit(sign[way], int(x < guess)); code.plain(abs(x - guess) & (1 << size >> 1) - 1, size - 1); way = 1 + (x < guess)
            else: way = 0
          elif size: code.plain((abs(x - guess) * 2 & (1 << size) - 1) | int(x < guess), size)
    before = now if table or tables[0] is tables[1] else None   # the mode table tells nothing about coefficients
  assert at == len(values)
  for _ in range(4): code.shift()
  return code.out
def write(name, array, source, *outs):   # with two, the first is the three-price build's
  text = [f'static const uint8_t {array}[] = {{' + ''.join(('\n' if i % 32 == 0 else '') + f'{b},' for i, b in enumerate(out)) + '\n};\n' for out in outs]
  with open(D + '/../src/' + name, 'w') as f:
    f.write(f'// Written by gen/pack_cdfs.py from gen/{source}.\n' + (text[0] if len(outs) < 2 else f'#ifdef TINY_THREE_PRICE\n{text[0]}#else\n{text[1]}#endif\n'))
  print(name, *map(len, outs), 'bytes')
fields = [shapes[0]] + [shapes[1]] * 4
write('default_cdfs.h', 'packed_cdfs', 'default_cdfs.txt', pack(values, fields, True), pack(values, fields))
# Transforms with a side of 64 (three-price build), per bucket: base_eob and the base contexts 0 to 25, brightness only.
large = [int(x) for x in re.findall(r'\d+', open(D + '/large_cdfs.txt').read())]
write('large_cdfs.h', 'packed_large_cdfs', 'large_cdfs.txt', pack(large, [[(4, 4), (26, 5)]] * 4, True))
