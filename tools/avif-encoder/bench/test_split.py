"""test_split.py LINKED.wasm: split_wasm.py must stop at everything it does not know (LINKED: linked with --emit-relocs)."""
import os, re, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tiny'))
from split_wasm import split, read_sections, section, text
module = open(sys.argv[1], 'rb').read(); sections = read_sections(module)

def build(changed):   # the module with other contents for some sections
  return b'\0asm\1\0\0\0' + b''.join(section(k, v) if isinstance(k, int) else section(0, text(k) + v) for k, v in {**sections, **changed}.items() if v is not None)
def stops(what, module, names, reason):
  try: split(module, names)
  except SystemExit as e: assert re.search(reason, str(e)), f'{what}: {e}'; return
  raise AssertionError(f'{what}: accepted')

names = ['decide_rect', 'open_node', 'reset_rect_trials', 'shapes_for_sale']
assert split(build({}), names) == split(module, names), 'the parts must follow from the contents alone'
relocations = sections['reloc.CODE']; start = 1 + next(i for i, c in enumerate(relocations[1:]) if c < 128) + 1   # after the section and the count
stops('an unknown name', module, ['decide_rects'], '0 symbols')
stops('an exported entry', module, ['fm_alloc'], '0 symbols|exported')
stops('no relocations', build({'reloc.CODE': None}), names, 'unexpected set of sections')
stops('imports', build({2: b'\1\1e\1f\0\0'}), names, 'unexpected set of sections')
stops('a start function', build({8: b'\5'}), names, 'unexpected set of sections')
stops('passive data', build({12: b'\1'}), names, 'unexpected set of sections')
stops('an unknown relocation', build({'reloc.CODE': relocations[:start] + b'\x1a' + relocations[start + 1:]}), names, 'unknown relocation')
stops('a passive data segment', build({11: sections[11].replace(b'\0', b'\1', 1)}), names, 'unknown data segment')
stops('a second table segment', build({9: b'\2' + sections[9][1:]}), names, 'one plain table segment')
stops('another linking version', build({'linking': b'\3' + sections['linking'][1:]}), names, 'linking section')
stops('a call that is none', build({10: sections[10].replace(b'\x10', b'\x12')}), names, 'not a call|five bytes|outside|end')
print('split_wasm.py stops at everything unknown: ok')
