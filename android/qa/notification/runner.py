"""Isolated emulator + real upstream server. Test fixture only; never included in the APK."""
from pathlib import Path
import os,subprocess,json,time,signal,traceback,uuid,re,urllib.request,urllib.error,http.cookies
project=Path(__file__).resolve().parents[2];base=project.parent;state=Path(os.environ.get('WEBDCC_QA_STATE',str(base/'qa-runtime')));sdk=base/'build-tools/sdk';adb=str(sdk/'platform-tools/adb')
api=int(os.environ.get('WEBDCC_QA_API','26'));arch='x86' if api==26 else 'x86_64';memory='768' if api==26 else '2048'
for n in ['avd/notify.avd','android-user','tmp','screens']:(state/n).mkdir(parents=True,exist_ok=True)
(state/'stop').unlink(missing_ok=True)
(state/'avd/notify.ini').write_text('avd.ini.encoding=UTF-8\npath='+str(state/'avd/notify.avd')+'\ntarget=android-'+str(api)+'\n')
config=state/'avd/notify.avd/config.ini'
config.write_text('AvdId=notify\nabi.type='+arch+'\nhw.cpu.arch='+arch+'\nhw.cpu.ncore=2\nhw.lcd.width=720\nhw.lcd.height=1280\nhw.lcd.density=320\nhw.ramSize='+memory+'\nhw.keyboard=yes\nhw.mainKeys=yes\nhw.battery=yes\nhw.gpu.enabled=yes\nhw.gpu.mode=swiftshader_indirect\nimage.sysdir.1='+str(sdk/f'system-images/android-{api}/default'/arch)+'/\ntag.id=default\nPlayStore.enabled=false\nshowDeviceFrame=no\ndisk.dataPartition.size=6442450944\n')
env={**os.environ,'TMPDIR':str(state/'tmp'),'XDG_CACHE_HOME':str(state/'cache'),'ANDROID_I_WANT_MY_TCG':'yes','ANDROID_HOME':str(sdk),'ANDROID_SDK_ROOT':str(sdk),'ANDROID_AVD_HOME':str(state/'avd'),'ANDROID_USER_HOME':str(state/'android-user')}
emuenv={k:v for k,v in env.items() if k.lower() not in {'http_proxy','https_proxy','all_proxy'}}
def run(args,timeout=60,data=None,check=True):
 p=subprocess.run([adb,*args],env=env,capture_output=True,timeout=timeout,input=data)
 if check and p.returncode:raise RuntimeError(str(args)+' '+p.stdout.decode(errors='replace')+' '+p.stderr.decode(errors='replace'))
 return p.stdout.decode(errors='replace')+p.stderr.decode(errors='replace')
def driver(cmd):
 ident=str(time.time_ns());cmd={**cmd,'id':ident};payload=json.dumps(cmd,ensure_ascii=False).encode()
 run(['shell','run-as','com.webdcc.android.qa','sh','-c',"'cat > files/command.json'"],data=payload)
 end=time.monotonic()+90
 while time.monotonic()<end:
  raw=run(['shell','run-as','com.webdcc.android.qa','cat','files/result.json'])
  try:
   value=json.loads(raw)
   if value.get('id')==ident:
    if value.get('error'):raise RuntimeError(value['error'])
    return value
  except json.JSONDecodeError:pass
  time.sleep(.1)
 raise TimeoutError('driver response')
class NoRedirect(urllib.request.HTTPRedirectHandler):
 def redirect_request(self,*args,**kw):return None
opener=urllib.request.build_opener(urllib.request.ProxyHandler({}),NoRedirect());cookie='';cookies={};workspaces={};multi=os.environ.get('WEBDCC_QA_MULTI')=='1'
def request(path,body=None,method=None,which='A'):
 req=urllib.request.Request(('http://127.0.0.1:8937' if which=='B' else 'http://127.0.0.1:8927')+path,data=None if body is None else json.dumps(body).encode(),headers={'Cookie':cookies.get(which,cookie),'Content-Type':'application/json'},method=method)
 with opener.open(req,timeout=20) as r:return json.load(r)
def command(body,which='A'):
 body={**body,'clientCommandId':'qa-'+uuid.uuid4().hex};v=request('/api/commands',{'command':body},which=which)
 if not v.get('ok'):raise RuntimeError(v)
 return v.get('value',{})
emulator=subprocess.Popen([str(sdk/'emulator/emulator'),'-avd','notify','-no-window','-no-metrics','-no-audio','-no-boot-anim','-no-snapshot','-accel','off','-gpu','swiftshader_indirect','-feature','-Vulkan','-cores','2','-memory',memory]+(['-show-kernel'] if api>=35 else []),env=emuenv,stdout=(state/'emulator.log').open('w'),stderr=subprocess.STDOUT,start_new_session=True)
server=subprocess.Popen(['node','--import','tsx',str(project/'qa/ui-server.mts'),str(state/'fixture')],cwd=base/'WebDCC',stdout=(state/'server.log').open('w'),stderr=subprocess.STDOUT,start_new_session=True)
server_b=subprocess.Popen(['node','--import','tsx',str(project/'qa/ui-server.mts'),str(state/'fixture-b')],cwd=base/'WebDCC',env={**os.environ,'WEBDCC_QA_PORT':'8937','WEBDCC_QA_TOKEN':'mobile-qa-token-b','WEBDCC_QA_PROJECT':'Harbor Tasks'},stdout=(state/'server-b.log').open('w'),stderr=subprocess.STDOUT,start_new_session=True) if multi else None
direct=subprocess.Popen(['python3',str(project/'qa/direct-api-fixture.py'),str(state/'fixture/direct')],stdout=(state/'direct.log').open('w'),stderr=subprocess.STDOUT,start_new_session=True)
try:
 run(['start-server']);run(['wait-for-device'],timeout=240);print('DEVICE_CONNECTED',flush=True);end=time.monotonic()+(900 if api>=35 else 400);last_progress=0
 while time.monotonic()<end:
  if emulator.poll() is not None:raise RuntimeError('emulator exited '+str(emulator.returncode))
  try:boot=run(['shell','getprop','sys.boot_completed'],timeout=20).strip()
  except subprocess.TimeoutExpired:boot='adb-pending'
  if boot=='1':break
  if time.monotonic()-last_progress>=20:print('BOOT_PENDING',repr(boot),flush=True);last_progress=time.monotonic()
  time.sleep(1)
 else:raise TimeoutError('boot')
 for ns,key,value in [('global','device_provisioned','1'),('secure','user_setup_complete','1'),('system','screen_off_timeout','2147483647'),('global','window_animation_scale','0'),('global','transition_animation_scale','0'),('global','animator_duration_scale','0')]:run(['shell','settings','put',ns,key,value])
 run(['shell','svc','power','stayon','true']);run(['shell','input','keyevent','224']);run(['shell','input','keyevent','82']);run(['reverse','tcp:8927','tcp:8927']);run(['reverse','tcp:8928','tcp:8928'])
 if multi:run(['reverse','tcp:8937','tcp:8937'])
 run(['shell','settings','put','secure','show_ime_with_hard_keyboard','0']);run(['shell','wm','dismiss-keyguard'],check=False)
 run(['install','-r','-g',str(state/'driver/driver.apk')]);run(['shell','run-as','com.webdcc.android.qa','mkdir','-p','files']);run(['shell','run-as','com.webdcc.android.qa','touch','files/result.json']);run(['shell','run-as','com.webdcc.android.qa','rm','-f','files/notifications.json'])
 run(['shell','settings','put','secure','enabled_notification_listeners','com.webdcc.android.qa/com.webdcc.android.qa.NoticeListener'])
 run(['shell','am instrument -w com.webdcc.android.qa/.UiDriver > /data/local/tmp/driver.log 2>&1 < /dev/null &'])
 # Instrumentation restarts its target process on Android 8. Rebind the
 # test-only listener after that restart, rather than keeping a dead binder.
 driver({'op':'notifications'})
 run(['shell','settings','put','secure','enabled_notification_listeners','null'])
 run(['shell','settings','put','secure','enabled_notification_listeners','com.webdcc.android.qa/com.webdcc.android.qa.NoticeListener'])
 if api>=33:run(['shell','cmd','notification','allow_listener','com.webdcc.android.qa/.NoticeListener'],check=False)
 end=time.monotonic()+120
 while not driver({'op':'notifications'})['notifications']['connected']:
  if time.monotonic()>end:
   (state/'notification-listener-failure.txt').write_text(run(['shell','dumpsys','notification']))
   raise TimeoutError('test notification listener')
  time.sleep(.5)
 end=time.monotonic()+120
 while not (state/'fixture/ready.json').exists() and time.monotonic()<end:time.sleep(.2)
 try:r=opener.open('http://127.0.0.1:8927/?token=mobile-qa-token',timeout=15)
 except urllib.error.HTTPError as e:
  if e.code not in [302,303,307,308]:raise
  r=e
 c=http.cookies.SimpleCookie()
 for h in r.headers.get_all('Set-Cookie',[]):c.load(h)
 cookie='; '.join(k+'='+v.value for k,v in c.items());r.close()
 if not cookie:raise RuntimeError('No fixture cookie')
 workspace=json.loads((state/'fixture/ready.json').read_text())['projectId'];cookies['A']=cookie;workspaces['A']=workspace
 if multi:
  end=time.monotonic()+120
  while not (state/'fixture-b/ready.json').exists() and time.monotonic()<end:time.sleep(.2)
  try:r=opener.open('http://127.0.0.1:8937/?token=mobile-qa-token-b',timeout=15)
  except urllib.error.HTTPError as e:
   if e.code not in [302,303,307,308]:raise
   r=e
  c=http.cookies.SimpleCookie()
  for h in r.headers.get_all('Set-Cookie',[]):c.load(h)
  cookies['B']='; '.join(k+'='+v.value for k,v in c.items());r.close()
  if not cookies['B'] or cookies['A']==cookies['B']:raise RuntimeError('Fixture credentials must differ')
  workspaces['B']=json.loads((state/'fixture-b/ready.json').read_text())['projectId']
 print('READY',flush=True);last=''
 while not (state/'stop').exists():
  f=state/'actions.json'
  if not f.exists():time.sleep(.1);continue
  try:q=json.loads(f.read_text())
  except json.JSONDecodeError:time.sleep(.1);continue
  if q['id']==last:time.sleep(.1);continue
  last=q['id'];rows=[]
  try:
   for a in q['actions']:
    kind=a['kind'];which=a.get('server','A');fixture=state/('fixture-b' if which=='B' else 'fixture')
    if kind=='adb':rows.append({'output':run(a['args'],a.get('timeout',60),check=a.get('check',True))})
    elif kind=='driver':rows.append(driver(a['command']))
    elif kind=='health':rows.append({'emulator':emulator.poll(),'server':server.poll(),'serverB':None if server_b is None else server_b.poll(),'direct':direct.poll(),'api':api})
    elif kind=='seed-sort':
     titles=['排序 A · 修改首页','排序 B · 检查接口','排序 C · 修复样式','排序 D · 整理测试']
     seed=[]
     for title in titles:
      v=command({'op':'create-session','workspaceId':workspace,'agent':'codex','model':'qa-model','accessMode':'workspace'});sid=v['sessionId'];command({'op':'rename','sessionId':sid,'title':title});seed.append({'id':sid,'title':title})
     other=state/'fixture/other-app';other.mkdir(parents=True,exist_ok=True);(other/'README.md').write_text('Other isolated QA project')
     second=request('/api/workspaces',{'path':str(other),'name':'Orbit Other'})
     value={'primary':workspace,'tasks':seed,'other':second};(state/'sort-seed.json').write_text(json.dumps(value,ensure_ascii=False));rows.append(value)
    elif kind=='release':
     assert re.fullmatch(r'notify-[a-z0-9-]+',a['name']);(fixture/('release-'+a['name'])).write_text('ready');rows.append({'released':a['name']})
    elif kind=='create':
     agent=a.get('agent','codex');v=command({'op':'create-session','workspaceId':workspaces[which],'agent':agent,'model':'qa-model','accessMode':'workspace' if agent=='codex' else 'default','reasoningEffort':'medium'},which);sid=v['sessionId'];command({'op':'rename','sessionId':sid,'title':a['title']},which);command({'op':'send','sessionId':sid,'text':a['text']},which);rows.append({'id':sid,'title':a['title']})
    elif kind=='command':rows.append(command(a['body'],which))
    elif kind=='request':rows.append(request(a['path'],a.get('body'),a.get('method'),which))
    elif kind=='snapshot':
     target=state/'screens'/(a['name']+'.png');run(['shell','screencap','-p','/data/local/tmp/screen.png']);run(['pull','/data/local/tmp/screen.png',str(target)]);rows.append({'path':str(target)})
    elif kind=='signal':os.killpg((server_b if which=='B' else server).pid,getattr(signal,a['signal']));rows.append({'signalled':a['signal']})
    else:raise ValueError(kind)
   result={'id':last,'results':rows}
  except Exception as e:result={'id':last,'results':rows,'error':str(e),'traceback':traceback.format_exc()}
  (state/('result-'+last+'.json')).write_text(json.dumps(result,ensure_ascii=False));print('DONE',last,flush=True)
except Exception:traceback.print_exc()
finally:
 print('EXIT_STATUS',emulator.poll(),server.poll(),flush=True)
 try:run(['emu','kill'],timeout=8)
 except Exception:pass
 for p in [server,server_b,emulator,direct]:
  if p is None:continue
  if p.poll() is None:
   os.killpg(p.pid,signal.SIGTERM)
   try:p.wait(timeout=6)
   except subprocess.TimeoutExpired:os.killpg(p.pid,signal.SIGKILL)
