"""Recreate the Linux build tools under the chosen directory; no global installation."""
from pathlib import Path
import concurrent.futures,hashlib,subprocess,tarfile,zipfile,sys,shutil
ROOT=Path(sys.argv[1] if len(sys.argv)>1 else '../../build-tools').resolve();ROOT.mkdir(parents=True,exist_ok=True);D=ROOT/'downloads';D.mkdir(exist_ok=True)
def get(name,url,checksum=None,algorithm='sha1'):
 p=D/name
 if not p.exists():subprocess.run(['curl','-fsSL','--retry','2','--max-time','600',url,'-o',str(p)],check=True)
 if checksum:
  h=hashlib.new(algorithm)
  with p.open('rb') as f:
   for b in iter(lambda:f.read(1024*1024),b''):h.update(b)
  if h.hexdigest()!=checksum:raise RuntimeError('Checksum mismatch: '+name)
 print(('Verified ' if checksum else 'Downloaded ')+name,flush=True);return p
jobs=[('gradle.zip','https://downloads.gradle.org/distributions/gradle-8.11.1-bin.zip','f397b287023acdba1e9f6fc5ea72d22dd63669d59ed4a289a29b1a76eee151c6','sha256'),('platform.zip','https://dl.google.com/android/repository/platform-35_r02.zip','0bb560a90a7a2cbd0dd8348224d518b638fe7949','sha1'),('build-tools.zip','https://dl.google.com/android/repository/build-tools_r35_linux.zip','2cfaa0bbb2336e9ec18ed3ecea84fa2e2af607bc','sha1'),('platform-tools.zip','https://dl.google.com/android/repository/platform-tools_r37.0.3-linux.zip','e1579b288a7ae4e9bc28dedec6a154d78b3c04ed','sha1')]
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:files=list(pool.map(lambda a:get(*a),jobs))
def extract(file,dest):
 dest.mkdir(parents=True,exist_ok=True)
 with zipfile.ZipFile(file) as z:
  for i in z.infolist():
   target=dest/i.filename;assert target.resolve().is_relative_to(dest.resolve())
   z.extract(i,dest)
   mode=i.external_attr>>16
   if mode:target.chmod(mode&0o777)
sdk=ROOT/'sdk';sdk.mkdir(exist_ok=True)
extract(files[0],ROOT);extract(files[1],ROOT/'platform-unpack');extract(files[2],ROOT/'build-unpack');extract(files[3],sdk)
for source,dest in [(next((ROOT/'platform-unpack').iterdir()),sdk/'platforms/android-35'),(next((ROOT/'build-unpack').iterdir()),sdk/'build-tools/35.0.0')]:
 dest.parent.mkdir(parents=True,exist_ok=True)
 if dest.exists():shutil.rmtree(dest)
 shutil.move(str(source),str(dest))
jdk=get('jdk17.tar.gz','https://corretto.aws/downloads/latest/amazon-corretto-17-x64-linux-jdk.tar.gz')
with tarfile.open(jdk) as t:
 for m in t.getmembers():assert (ROOT/m.name).resolve().is_relative_to(ROOT)
 t.extractall(ROOT,filter='data')
p=next(ROOT.glob('amazon-corretto-*'))
if not (ROOT/'jdk17').exists():p.rename(ROOT/'jdk17')
print('BUILD_TOOLS_READY',ROOT,flush=True)
