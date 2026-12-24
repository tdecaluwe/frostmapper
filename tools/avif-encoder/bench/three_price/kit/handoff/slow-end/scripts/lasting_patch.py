# lasting_patch.py TREE : for the item 4 patches; TP_K=a,b,c,d,e scales the claimed gain (types at 4, 8, 16; children of 8, 16)
import sys
P=sys.argv[1]+'/tiny/src/'; s=open(P+'slow.inc').read()
a='type_trial.pays(gain, units, x, y, n)'; assert s.count(a)==1; s=s.replace(a,'type_trial.pays(gain * lasts_k(s), units, x, y, n)')
a='child_trial.pays(gain, units, x, y, n)'; assert s.count(a)==1; s=s.replace(a,'child_trial.pays(gain * lasts_k(3 + (n == 16)), units, x, y, n)')
a='// ---- Transform types.'; s=s.replace(a,'''static float lasts_k(int i) { static float k[8]; static bool ready; if (!ready) { ready = true; const char *e = getenv("TP_K"); for (int j = 0; j < 8; ++j) { k[j] = e ? strtof(e, const_cast<char **>(&e)) : 1; if (e && *e == ',') ++e; } } return k[i]; }
'''+a,1); open(P+'slow.inc','w').write(s)
