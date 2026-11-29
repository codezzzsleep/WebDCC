"""Run the production APK behind an isolated, non-forwarding read-only proxy."""
from pathlib import Path
import os,subprocess,json,time,signal,threading,traceback
from preset_fixture import PresetFixture
project=Path(__file__).resolve().parents[1];base=project.parent;state=base/'qa-runtime';sdk=base/'build-tools/sdk';adb=str(sdk/'platform-tools/adb')
for name in ['avd/preset.avd','android-user','tmp','screens']:(state/name).mkdir(parents=True,exist_ok=True)
(state/'stop').unlink(missing_ok=True)
(state/'avd/preset.ini').write_text('avd.ini.encoding=UTF-8\npath='+str(state/'avd/preset.avd')+'\ntarget=android-26\n')
(state/'avd/preset.avd/config.ini').write_text('AvdId=preset\nabi.type=x86\nhw.cpu.arch=x86\nhw.cpu.ncore=2\nhw.lcd.width=720\nhw.lcd.height=1280\nhw.lcd.density=320\nhw.ramSize=768\nhw.keyboard=yes\nhw.mainKeys=yes\nhw.battery=yes\nhw.gpu.enabled=yes\nhw.gpu.mode=swiftshader_indirect\nimage.sysdir.1='+str(sdk/'system-images/android-26/default/x86')+'/\ntag.id=default\nPlayStore.enabled=false\nshowDeviceFrame=no\ndisk.dataPartition.size=1G\n')
env={**os.environ,'TMPDIR':str(state/'tmp'),'ANDROID_HOME':str(sdk),'ANDROID_SDK_ROOT':str(sdk),'ANDROID_AVD_HOME':str(state/'avd'),'ANDROID_USER_HOME':str(state/'android-user'),'ANDROID_I_WANT_MY_TCG':'yes','XDG_CACHE_HOME':str(state/'cache')}
emuenv={k:v for k,v in env.items() if k.lower() not in {'http_proxy','https_proxy','all_proxy'}}
def run(args,data=None,timeout=60,check=True):
 p=subprocess.run([adb,*args],env=env,input=data,capture_output=True,timeout=timeout)
 if check and p.returncode:raise RuntimeError(str(args[:3])+' '+p.stderr.decode(errors='replace'))
 return p.stdout.decode(errors='replace')+p.stderr.decode(errors='replace')
def driver(command):
 ident=str(time.time_ns());run(['shell','run-as','com.webdcc.android.qa','sh','-c',"'cat > files/command.json'"],json.dumps({**command,'id':ident},ensure_ascii=False).encode());end=time.monotonic()+90
 while time.monotonic()<end:
  try:
   value=json.loads(run(['shell','run-as','com.webdcc.android.qa','cat','files/result.json']))
   if value.get('id')==ident:
    if value.get('error'):raise RuntimeError(value['error'])
    return value
  except json.JSONDecodeError:pass
  time.sleep(.1)
 raise TimeoutError('driver')
config=dict(line.split('=',1) for line in (base/'private-build/launch.properties').read_text().splitlines() if '=' in line and not line.startswith('#'))
token=config['launchUrl'].split('token=',1)[1];fixture=PresetFixture(token);server=fixture.server();threading.Thread(target=server.serve_forever,daemon=True).start()
emu=subprocess.Popen([str(sdk/'emulator/emulator'),'-avd','preset','-no-window','-no-metrics','-no-audio','-no-boot-anim','-no-snapshot','-accel','off','-gpu','swiftshader_indirect','-feature','-Vulkan','-cores','2','-memory','768'],env=emuenv,stdout=(state/'emulator.log').open('w'),stderr=subprocess.STDOUT,start_new_session=True)
try:
 print('BOOTING',flush=True);run(['start-server']);run(['wait-for-device'],timeout=240);end=time.monotonic()+400
 while run(['shell','getprop','sys.boot_completed']).strip()!='1':
  if time.monotonic()>end or emu.poll() is not None:raise TimeoutError('emulator startup')
  time.sleep(1)
 for ns,key,value in [('global','device_provisioned','1'),('secure','user_setup_complete','1'),('system','screen_off_timeout','2147483647'),('global','window_animation_scale','0'),('global','transition_animation_scale','0'),('global','animator_duration_scale','0')]:run(['shell','settings','put',ns,key,value])
 run(['shell','svc','power','stayon','true']);run(['shell','input','keyevent','224']);run(['shell','input','keyevent','82']);run(['reverse','tcp:8888','tcp:8888']);run(['shell','settings','put','global','http_proxy','127.0.0.1:8888'])
 run(['install','-r','-g',str(state/'driver/driver.apk')]);run(['shell','run-as','com.webdcc.android.qa','mkdir','-p','files']);run(['shell','run-as','com.webdcc.android.qa','touch','files/result.json'])
 run(['shell','am instrument -w com.webdcc.android.qa/.UiDriver > /data/local/tmp/driver.log 2>&1 < /dev/null &']);driver({'op':'notifications'})
 run(['shell','settings','put','secure','enabled_notification_listeners','null']);run(['shell','settings','put','secure','enabled_notification_listeners','com.webdcc.android.qa/com.webdcc.android.qa.NoticeListener'])
 print('READY',flush=True);last=''
 while not (state/'stop').exists():
  try:query=json.loads((state/'actions.json').read_text())
  except (FileNotFoundError,json.JSONDecodeError):time.sleep(.1);continue
  if query['id']==last:time.sleep(.1);continue
  last=query['id'];rows=[]
  try:
   for action in query['actions']:
    kind=action['kind']
    if kind=='adb':rows.append({'output':run(action['args'],timeout=action.get('timeout',60),check=action.get('check',True))})
    elif kind=='driver':rows.append(driver(action['command']))
    elif kind=='health':rows.append({'emulator':emu.poll(),'proxy':True})
    elif kind=='fixture':
     for key in ['fail_auth','reject_auth','work_state','auth_delay']:
      if key in action:setattr(fixture,key,action[key])
     if action.get('expire_cookie'):fixture.cookie_generation+=1
     rows.append(fixture.audit())
    elif kind=='snapshot':
     target=state/'screens'/(action['name']+'.png');run(['shell','screencap','-p','/data/local/tmp/screen.png']);run(['pull','/data/local/tmp/screen.png',str(target)]);rows.append({'path':str(target)})
    else:raise ValueError(kind)
   result={'id':last,'results':rows}
  except Exception as e:result={'id':last,'error':str(e),'results':rows,'traceback':traceback.format_exc()}
  (state/('result-'+last+'.json')).write_text(json.dumps(result,ensure_ascii=False))
except Exception:traceback.print_exc()
finally:
 (state/'preset-audit.json').write_text(json.dumps(fixture.audit(),ensure_ascii=False,indent=2));server.shutdown()
 try:run(['emu','kill'],timeout=8)
 except Exception:pass
 if emu.poll() is None:
  os.killpg(emu.pid,signal.SIGTERM)
  try:emu.wait(timeout=6)
  except subprocess.TimeoutExpired:os.killpg(emu.pid,signal.SIGKILL)
