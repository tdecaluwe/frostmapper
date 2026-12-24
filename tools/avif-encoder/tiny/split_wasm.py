#!/usr/bin/env python3
"""split_wasm.py [--list] LINKED.wasm FIRST.wasm LATER.wasm NAME..: cut one linked module into a first part and one that is loaded later.

LINKED comes from wasm-ld --emit-relocs, which keeps symbols and relocations. A NAME is a function that starts later work, or a flag:
a variable the first part reads, zero until the later part is there. FIRST has every function it can reach without passing a NAME,
LATER has the rest, and the constants only that rest reads. The code is the linker's; only indices change:
  - FIRST calls a NAME through a new slot of the function table, which LATER fills when it is instantiated;
  - LATER calls functions of FIRST as imports, and imports its memory, table and stack pointer.
The table's export is named by a hash of the build, so parts of different builds do not link. See PARTS.md."""
import hashlib, re, sys

FUNCTION, TABLE_SLOT, TABLE_SLOT_DATA, ADDRESS_LEB, ADDRESS_SLEB, ADDRESS_DATA, TYPE, GLOBAL = range(8)   # relocations
CALL, I32_CONST, CALL_INDIRECT, END = b'\x10', b'\x41', b'\x11', b'\x0b'

def check(ok, what):
  if not ok: sys.exit(f'split_wasm.py: {what}')

class Reader:
  def __init__(self, data, at=0): self.data, self.at = data, at
  def take(self, n): self.at += n; check(self.at <= len(self.data), 'unexpected end'); return self.data[self.at - n:self.at]
  def u(self, signed=False):   # LEB128
    value = shift = 0
    while True:
      c = self.take(1)[0]; value |= (c & 127) << shift; shift += 7
      if c < 128: return value - (1 << shift) if signed and c & 64 else value
  def expect(self, data, what): check(self.take(len(data)) == data, what)
  def constant(self, what): self.expect(I32_CONST, what); value = self.u(True); self.expect(END, what); return value
  def text(self): return self.take(self.u()).decode()
  def vec(self, item): return [item() for _ in range(self.u())]

def U(v):
  low, v = v & 127, v >> 7
  return bytes([low | 128]) + U(v) if v else bytes([low])
def S(v):
  low, v = v & 127, v >> 7
  return bytes([low]) if v == (-1 if low & 64 else 0) else bytes([low | 128]) + S(v)
def text(s): return U(len(s)) + s.encode()
def vec(items): return U(len(items)) + b''.join(items)
def section(number, content): return bytes([number]) + U(len(content)) + content if content != b'\0' else b''

def read_sections(module):
  r, sections = Reader(module), {}; r.expect(b'\0asm\1\0\0\0', 'not a WASM module')
  while r.at < len(module):
    number = r.take(1)[0]; content = r.take(r.u())
    if number == 0: c = Reader(content); number = c.text(); content = content[c.at:]
    sections[number] = content
  known = {1, 3, 4, 5, 6, 7, 9, 10, 11, 'linking', 'reloc.CODE', 'reloc.DATA'}
  check(known - {'reloc.DATA'} <= set(sections) <= known | {'name', 'producers', 'target_features'}, f'unexpected set of sections {list(sections)}')
  return sections

def read_symbols(content):   # (kind, name, function) or (kind, name, segment, offset, size)
  r, symbols = Reader(content), []; check(r.u() == 2, 'unknown version of the linking section')
  def symbol():
    kind, flags = r.take(1)[0], r.u(); undefined, named = flags & 16, flags & 64
    check(kind in (0, 1, 2, 3, 5), f'unknown kind of symbol {kind}')
    if kind == 3: return kind, '', r.u()
    if kind == 1: name = r.text(); return (kind, name) + (() if undefined else (r.u(), r.u(), r.u()))
    index = r.u(); return kind, r.text() if named or not undefined else '', index
  while r.at < len(content):
    kind, end = r.take(1)[0], r.u() + r.at
    if kind == 8: symbols = r.vec(symbol); check(r.at == end, 'cannot read the symbol table')
    r.at = end
  return symbols

def read_relocations(content, allowed):   # (offset, type, symbol) in order
  r = Reader(content); r.u()
  def relocation():
    kind, at, symbol = r.take(1)[0], r.u(), r.u(); check(kind in allowed, f'unknown relocation type {kind}')
    if kind in (ADDRESS_LEB, ADDRESS_SLEB, ADDRESS_DATA): r.u(True)   # the linker has added it already
    return at, kind, symbol
  return sorted(r.vec(relocation))

def split(module, names):
  sections = read_sections(module); symbols = read_symbols(sections['linking'])
  r = Reader(sections[3]); types = r.vec(r.u)
  r = Reader(sections[7]); exports = r.vec(lambda: (r.text(), r.take(1)[0], r.u()))
  r = Reader(sections[9]); r.expect(b'\1\0', 'expected one plain table segment'); base = r.constant('unknown table offset'); table = r.vec(r.u)
  r = Reader(sections[11]); segments = r.vec(lambda: (r.expect(b'\0', 'unknown data segment'), r.constant('unknown data offset'), r.take(r.u()))[1:])
  code = sections[10]; r = Reader(code); bodies = []
  for _ in range(r.u()): size = r.u(); bodies.append((r.at, r.at + size)); r.take(size)

  # What every function refers to, and what the constants point to: that stays in the first part.
  uses = [[] for _ in bodies]; f = 0
  for at, kind, symbol in read_relocations(sections['reloc.CODE'], (FUNCTION, TABLE_SLOT, ADDRESS_LEB, ADDRESS_SLEB, TYPE, GLOBAL)):
    while at >= bodies[f][1]: f += 1
    check(bodies[f][0] <= at and at + 5 <= bodies[f][1], 'relocation outside a function')
    check(kind != GLOBAL or symbols[symbol][2] == 0, 'a global besides the stack pointer')
    uses[f].append((at, kind, symbol))
  pointed = [symbols[s] for _, _, s in read_relocations(sections.get('reloc.DATA', b'\0\0'), (TABLE_SLOT_DATA, ADDRESS_DATA))]
  functions = lambda f: {symbols[s][2] for _, kind, s in uses[f] if kind in (FUNCTION, TABLE_SLOT)}
  calls = lambda f: {symbols[s][2] for _, kind, s in uses[f] if kind == FUNCTION}

  # Every function's part.
  entries, flags = [], []
  for name in names:
    hits = {s for s in symbols if re.match(f'_ZL?{len(name)}{name}', s[1]) and len(s) > 2}; check(len(hits) == 1, f'{len(hits)} symbols are named {name}')
    s = hits.pop(); entries.append(s[2]) if s[0] == 0 else flags.append(s)
  first, todo = set(), [f for _, kind, f in exports if kind == 0] + [s[2] for s in pointed if s[0] == 0]
  check(not set(todo) & set(entries), 'an entry of the later part is exported or in a table of constants')
  while todo:
    f = todo.pop()
    if f not in first and f not in entries: first.add(f); todo += functions(f)
  parts = [f for f in range(len(bodies)) if f in first], [f for f in range(len(bodies)) if f not in first]
  slot = {f: base + i for i, f in enumerate(table)}
  for f in sorted(set().union(*map(calls, first)) - first - set(slot)): slot[f] = base + len(slot)
  shared = sorted(set().union(*map(calls, parts[1])) & first)
  index = {f: i for i, f in enumerate(parts[0])}, {f: i for i, f in enumerate(shared + parts[1])}

  # Every byte's part. A constant that both use, even as a piece of another one, stays in the first.
  late = [bytearray(len(data)) for _, data in segments]
  def mark(symbol, part):
    if symbol[0] == 1 and len(symbol) > 2: _, _, segment, at, size = symbol; late[segment][at:at + size] = bytes([part]) * size
  data_of = lambda part: [symbols[s] for f in part for _, kind, s in uses[f] if kind in (ADDRESS_LEB, ADDRESS_SLEB)]
  for s in data_of(parts[1]): mark(s, 1)
  for s in data_of(parts[0]) + pointed: mark(s, 0)
  for s in flags: mark(s, 1)

  def body(f, part):
    at, end = bodies[f]; out = b''
    for where, kind, symbol in uses[f]:
      old = Reader(code, where); value = old.u(kind in (TABLE_SLOT, ADDRESS_SLEB)); check(old.at == where + 5, 'a relocated number is not five bytes long')
      new = S(value) if kind in (TABLE_SLOT, ADDRESS_SLEB) else U(value); before = code[at:where]
      if kind == FUNCTION:
        target = symbols[symbol][2]; check(target == value and before[-1:] == CALL, 'a function relocation that is not a call')
        if target in index[part]: new = U(index[part][target])
        else: before = before[:-1]; new = I32_CONST + S(slot[target]) + CALL_INDIRECT + U(types[target]) + b'\0'
      out += before + new; at = old.at
    out += code[at:end]; return U(len(out)) + out
  def slots(part):   # runs of neighbouring slots
    runs = []
    for f, at in sorted(slot.items(), key=lambda x: x[1]):
      if f not in index[part] or f in shared and part: continue
      if not runs or runs[-1][0] + len(runs[-1][1]) != at: runs.append((at, []))
      runs[-1][1].append(U(index[part][f]))
    return vec([b'\0' + I32_CONST + S(at) + END + vec(run) for at, run in runs])
  def data(part):   # without long runs of zeros
    out = []
    for (address, content), later in zip(segments, late):
      mine = bytes(c if l == part else 0 for c, l in zip(content, later))
      out += [b'\0' + I32_CONST + S(address + m.start()) + END + U(len(m[0])) + m[0] for m in re.finditer(rb'[^\0](?:\0{0,11}[^\0])*', mine)]
    return vec(out)
  def rest(part): return section(9, slots(part)) + section(10, vec([body(f, part) for f in parts[part]])) + section(11, data(part))

  rests = rest(0), rest(1); size = base + len(slot); declared = [section(3, vec([U(types[f]) for f in p])) for p in parts]
  def modules(build):
    public = [text(name) + bytes([kind]) + U(index[0][f] if kind == 0 else f) for name, kind, f in exports]
    public += [text(build) + b'\1\0', text('sp') + b'\3\0'] + [text(str(i)) + b'\0' + U(index[0][f]) for i, f in enumerate(shared)]
    imports = [text('e') + text(str(i)) + b'\0' + U(types[f]) for i, f in enumerate(shared)]
    imports += [text('e') + text('memory') + b'\2\0\0', text('e') + text(build) + b'\1\x70\0\0', text('e') + text('sp') + b'\3\x7f\1']
    head = b'\0asm\1\0\0\0' + section(1, sections[1])
    return (head + declared[0] + section(4, b'\1\x70\1' + U(size) * 2) + section(5, sections[5]) + section(6, sections[6]) + section(7, vec(public)) + rests[0],
            head + section(2, vec(imports)) + declared[1] + rests[1])
  build = hashlib.sha256(b''.join(modules('00000000'))).hexdigest()[:8]
  return modules(build), sorted(((bodies[f][1] - bodies[f][0], next(s[1] for s in symbols if s[0] == 0 and s[2] == f)) for f in parts[1]), reverse=True)

if __name__ == '__main__':
  arguments = [a for a in sys.argv[1:] if a != '--list']; check(len(arguments) > 3, __doc__)
  with open(arguments[0], 'rb') as f: modules, later = split(f.read(), arguments[3:])
  for path, module in zip(arguments[1:3], modules):
    with open(path, 'wb') as f: f.write(module)
  if '--list' in sys.argv: print(*('%6d %s' % f for f in later), sep='\n')
