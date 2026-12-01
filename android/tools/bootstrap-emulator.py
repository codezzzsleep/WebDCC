"""Optional small API26 emulator for native notification interaction tests."""
from pathlib import Path
import sys,subprocess,xml.etree.ElementTree as ET,hashlib,zipfile,concurrent.futures
root=Path(sys.argv[1] if len(sys.argv)>1 else '../build-tools').resolve();api=int(sys.argv[2]) if len(sys.argv)>2 else 26;arch='x86' if api==26 else 'x86_64';d=root/'downloads';d.mkdir(parents=True,exist_ok=True)
def curl(url,p):subprocess.run(['curl','-fsSL','--retry','2','--max-time','600',url,'-o',str(p)],check=True)
repo=d/'emulator-repository.xml';images=d/'images-repository.xml'
curl('https://dl.google.com/android/repository/repository2-3.xml',repo);curl('https://dl.google.com/android/repository/sys-img/android/sys-img2-3.xml',images)
def package(xml,name,prefix):
 for p in ET.parse(xml).getroot().findall('remotePackage'):
  if p.attrib['path']!=name:continue
  channel=p.find('channelRef')
  if channel is not None and channel.attrib.get('ref')!='channel-0':continue
  for a in p.findall('./archives/archive'):
   if a.findtext('host-os') not in (None,'linux'):continue
   c=a.find('complete');return prefix+c.findtext('url'),c.findtext('checksum')
 raise RuntimeError(name+' not available')
jobs=[(*package(repo,'emulator','https://dl.google.com/android/repository/'),'emulator.zip',root/'sdk'),(*package(images,f'system-images;android-{api};default;{arch}','https://dl.google.com/android/repository/sys-img/android/'),f'image{api}.zip',root/f'sdk/system-images/android-{api}/default')]
def work(j):
 url,sha,name,dest=j;p=d/name
 if not p.exists():curl(url,p)
 h=hashlib.sha1()
 with p.open('rb') as f:
  for b in iter(lambda:f.read(1048576),b''):h.update(b)
 if h.hexdigest()!=sha:raise RuntimeError('Checksum mismatch '+name)
 dest.mkdir(parents=True,exist_ok=True)
 with zipfile.ZipFile(p) as z:
  for i in z.infolist():
   q=dest/i.filename;assert q.resolve().is_relative_to(dest.resolve());z.extract(i,dest);mode=i.external_attr>>16
   if mode:q.chmod(mode&0o777)
 print('Ready',name,flush=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=2) as p:list(p.map(work,jobs))
