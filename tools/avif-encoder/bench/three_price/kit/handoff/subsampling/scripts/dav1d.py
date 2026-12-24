# dav1d.py FILE.avif..: planes decoded by dav1d against those decoded by libaom (ffmpeg with both). Files: size_check --out DIR
import subprocess,sys,glob
n=b=0
for f in sys.argv[1:]:
  r=[subprocess.run(['ffmpeg','-v','error','-c:v',c,'-i',f,'-map','0:v:0','-f','rawvideo','-'],capture_output=True) for c in('libdav1d','libaom-av1')]
  n+=1
  if r[0].returncode or r[0].stdout!=r[1].stdout or not r[0].stdout: b+=1; print(f,r[0].stderr[:200])
print(n,'files',b,'differ')
