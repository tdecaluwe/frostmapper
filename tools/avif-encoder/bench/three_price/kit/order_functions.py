#!/usr/bin/env python3
"""Put the functions of a finished WASM module in an order that compresses better. The code itself stays the same.

  python3 kit/order_functions.py IN.wasm OUT.wasm     (over a minute)

gzip finds a repetition only within 32 KB, so functions that resemble each other should be close together. First each function
is followed by the one that shares most with the last 30 KB; then 2500 random moves, of which those that help stay. The same
input always gives the same output. Prints the size by zlib before, after the first step and after the second. It reads what our own build
writes and stops at anything it does not know."""
import random, sys, zlib
from collections import Counter
def leb(b,i):
  r=s=0
  while True:
    c=b[i]; i+=1; r|=(c&127)<<s; s+=7
    if c<128: return r,i
def enc(n):
  o=bytearray()
  while True:
    c=n&127; n>>=7
    if n: o.append(c|128)
    else: o.append(c); return bytes(o)
def skip(b,i):
  while b[i]>127: i+=1
  return i+1
class Module:
  def __init__(m,data):
    m.sec=[]; i=8
    while i<len(data):
      k=data[i]; n,j=leb(data,i+1); m.sec.append((k,data[j:j+n])); i=j+n
    d=dict(m.sec); m.imports=0
    if 2 in d:
      b=d[2]; n,i=leb(b,0)
      for _ in range(n):
        for _ in range(2): l,i=leb(b,i); i+=l
        k=b[i]; i+=1
        if k==0: m.imports+=1; i=skip(b,i)
        elif k==1: i+=1; f=b[i]; i=skip(b,i+1); i=skip(b,i) if f&1 else i
        elif k==2: f=b[i]; i=skip(b,i+1); i=skip(b,i) if f&1 else i
        elif k==3: i+=2
    b=d[3]; n,i=leb(b,0); m.types=[]
    for _ in range(n): t,i=leb(b,i); m.types.append(t)
    b=d[10]; n,i=leb(b,0); m.body=[]
    for _ in range(n): l,i=leb(b,i); m.body.append(m.split(b[i:i+l])); i+=l
    b=d[7]; n,i=leb(b,0); m.exp=[]; m.nexp=n; s=0
    for _ in range(n):
      l,i=leb(b,i); i+=l; k=b[i]; i+=1
      if k==0: m.exp.append(b[s:i]); v,i=leb(b,i); m.exp.append(v); s=i
      else: i=skip(b,i)
    m.exp.append(b[s:]) 
    m.elem=None
    if 9 in d:
      b=d[9]; n,i=leb(b,0); assert n==1 and b[i]==0,b[:9]; i+=1; assert b[i]==0x41; i=skip(b,i+1); assert b[i]==0x0b; i+=1; h=i; c,i=leb(b,i); m.elem=[b[:i]]
      for _ in range(c): v,i=leb(b,i); m.elem.append(v)
  def split(m,b):   # pieces of bytes and called functions
    out=[]; s=0; n,i=leb(b,0)
    for _ in range(n): i=skip(b,i)+1
    while i<len(b):
      o=b[i]; i+=1
      if o in(0x10,0xd2): out.append(b[s:i]); v,i=leb(b,i); out.append(v); s=i
      elif o in(2,3,4,0xc,0xd,0x41,0x42,0xd0) or 0x20<=o<=0x26 or o in(0x3f,0x40): i=skip(b,i)
      elif o==0xe:
        c,i=leb(b,i)
        for _ in range(c+1): i=skip(b,i)
      elif o==0x11: i=skip(b,skip(b,i))
      elif o==0x1c:
        c,i=leb(b,i); i+=c
      elif 0x28<=o<=0x3e: i=skip(b,skip(b,i))
      elif o==0x43: i+=4
      elif o==0x44: i+=8
      elif o==0xfc:
        c,i=leb(b,i)
        for _ in range(0 if c<8 else 2 if c in(8,10,12,14) else 1): i=skip(b,i)
      elif o==0xfd:
        c,i=leb(b,i)
        if c<=11 or c in(92,93): i=skip(b,skip(b,i))
        elif c in(12,13): i+=16
        elif 21<=c<=34: i+=1
        elif 84<=c<=91: i=skip(b,skip(b,i))+1
      else: assert o in(0,1,5,0xb,0xf,0x1a,0x1b,0xd1) or 0x45<=o<=0xc4,hex(o)
    assert i==len(b); out.append(b[s:]); return out
  def write(m,order):   # order: old indices of the defined functions
    new={m.imports+o:m.imports+i for i,o in enumerate(order)}
    f=lambda v:enc(new.get(v,v)); cat=lambda l:b''.join(f(x) if isinstance(x,int) else x for x in l)
    out=[b'\0asm\1\0\0\0']
    for k,b in m.sec:
      if k==3: b=enc(len(order))+b''.join(enc(m.types[o]) for o in order)
      elif k==7: b=cat(m.exp)
      elif k==9: b=cat(m.elem)
      elif k==8: b=f(leb(b,0)[0])
      elif k==10: b=enc(len(order))+b''.join(enc(len(c))+c for c in (cat(m.body[o]) for o in order))
      out+=[bytes([k]),enc(len(b)),b]
    return b''.join(out)
def gz(b):
  c=zlib.compressobj(9,8,31,8); return len(c.compress(b)+c.flush())
def order(m,win=30000,steps=2500):
  n=len(m.body); B=[b''.join(x if not isinstance(x,int) else enc(x) for x in b) for b in m.body]
  G=[{b[i:i+5] for i in range(len(b)-4)} for b in B]; C=Counter(g for s in G for g in s); G=[{g for g in s if 1<C[g]<=24} for s in G]
  left=set(range(1,n)); o=[0]; seen=Counter(G[0]); q=[0]; size=len(B[0])
  while left:
    f=max(left,key=lambda f:(sum(1 for g in G[f] if seen[g]>0)/(len(B[f])+60),-f)); left.discard(f); o.append(f); seen.update(G[f]); q.append(f); size+=len(B[f])
    while size>win and len(q)>1: p=q.pop(0); seen.subtract(G[p]); size-=len(B[p])
  best=gz(m.write(o)); g0=best; r=random.Random(1)
  for _ in range(steps):
    i=r.randrange(n); l=min(n-i,r.choice((1,1,1,2,3,5,10,30))); s=o[i:i+l]; t=o[:i]+o[i+l:]; j=r.randrange(len(t)+1); c=t[:j]+s+t[j:]; g=gz(m.write(c))
    if g<=best: best,o=g,c
  return o,g0,best
if __name__ == '__main__':
  data = open(sys.argv[1], 'rb').read(); m = Module(data)
  assert m.write(range(len(m.body))) == data, 'cannot be written back unchanged'
  o, first, best = order(m)
  open(sys.argv[2], 'wb').write(m.write(o)); print(f'{gz(data)} -> {first} -> {best} bytes (zlib)')
