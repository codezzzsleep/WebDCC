"""3.6.1: no-input startup, transient failures, cookie renewal and explicit overrides."""
from pathlib import Path
import sys,json,time,traceback,xml.etree.ElementTree as ET
sys.path.insert(0,str(Path(__file__).resolve().parent/'notification'))
from client import *
from preset_fixture import DEFAULT_ID,OTHER_ID
CHECK=STATE/'preset-361-checkpoints.json'
def mark(value):
 rows=json.loads(CHECK.read_text()) if CHECK.exists() else []
 if value not in rows:rows.append(value)
 CHECK.write_text(json.dumps(rows,ensure_ascii=False,indent=2)+'\n');print('PASS',value,flush=True)
def audit(**kw):return call([{'kind':'fixture',**kw}])[0]
def stop():adb('shell','am','force-stop','com.webdcc.android')
def fresh():stop();adb('shell','pm','clear','com.webdcc.android')
def launch():adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER')
def selected(title):until(title,timeout=110);until('任务输入框','description');until('这里只读展示验收结果',contains=True)
def no_link_input():
 root=dump();items=nodes(root)
 assert not any(n.get('description')=='完整 token 启动链接' or n.get('text')=='粘贴完整启动链接' or n.get('class')=='android.widget.EditText' for n in items),labels(root)
 return root
def wait_auth(after,timeout=70):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if audit()['auth_count']>after:return
  time.sleep(.3)
 raise AssertionError('Authentication did not recover')
def expect_server(host):
 text=adb('shell','su','0','cat','/data/data/com.webdcc.android/shared_prefs/native_connection.xml')
 prefs={n.attrib['name']:n.text for n in ET.fromstring(text)}
 assert prefs.get('server','').rstrip('/')==host and prefs.get('cookie') and prefs.get('iv')
def setup():
 end=time.monotonic()+800
 while not (PROJECT.parent/'preset-runner.log').exists() or 'READY' not in (PROJECT.parent/'preset-runner.log').read_text().splitlines():
  if time.monotonic()>end:raise TimeoutError('emulator')
  time.sleep(.5)
 while 'BUILD SUCCESSFUL' not in (PROJECT.parent/'build-tools/release-v361.log').read_text():
  if time.monotonic()>end:raise TimeoutError('build')
  time.sleep(.5)
 old=adb('shell','dumpsys','package','com.webdcc.android')
 assert 'versionCode=9 ' in old,'The upgrade check must start with the previously delivered 3.6.0 binary'
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 launch();selected('指定窗口 · 启动验收');until('指定窗口项目 · Codex');expect_server('http://webdcc.example.test')
 from PIL import Image
 path=screenshot('v361-upgrade-dark');assert max(Image.open(path).convert('RGB').getpixel((10,200)))<50
 mark('upgrade from the installed 3.6.0 release repairs its startup preset, opens the requested conversation/project and preserves dark appearance with an encrypted login')
def transient():
 fresh();audit(fail_auth=True);before=audit()['auth_attempts'];launch();until('服务器已预置',timeout=100);no_link_input();screenshot('v361-automatic-retry')
 end=time.monotonic()+55
 while audit()['auth_attempts']<before+2:
  if time.monotonic()>end:raise AssertionError('Transient failure was not retried')
  time.sleep(.3)
 no_link_input();mark('fresh startup and repeated HTTP 503 failures show a preset status screen with no link input and retry automatically')
 home();time.sleep(1);paused=audit()['auth_attempts'];time.sleep(4);assert audit()['auth_attempts']==paused;start();until('服务器已预置',timeout=100);no_link_input()
 mark('automatic failure retries pause in the background and resume without a form when the app returns')
 audit(fail_auth=False);selected('指定窗口 · 启动验收');expect_server('http://webdcc.example.test');screenshot('v361-default-dark')
 mark('when the server recovers the app binds and opens the exact default conversation without input or a retry tap')
def cookie():
 tap('返回','description');tap('选择项目','description');tap('其他项目');tap('另一个窗口');selected('另一个窗口')
 home();before=audit()['auth_count'];audit(expire_cookie=True);start();wait_auth(before);selected('另一个窗口');until('其他项目 · Codex');assert not present('完整 token 启动链接','description')
 mark('server-side cookie expiry automatically reauthenticates and keeps the currently selected other conversation')
def notification_retry():
 fresh();audit(fail_auth=True);adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','com.webdcc.android.OPEN_TASK','--es','origin','http://webdcc.example.test','--es','sessionId',OTHER_ID)
 until('服务器已预置',timeout=100);no_link_input();audit(fail_auth=False);selected('另一个窗口');until('其他项目 · Codex')
 mark('a notification destination survives an initial failed bind and automatic retry instead of being replaced by the default conversation')
def manual():
 fresh();audit(reject_auth=True);launch();until('服务器拒绝了预置凭据',contains=True,timeout=100);no_link_input();screenshot('v361-rejected-preset')
 before=audit()['auth_attempts'];time.sleep(5);assert audit()['auth_attempts']==before
 mark('HTTP 401 rejection is explained without showing a link input or entering an automatic retry loop')
 tap('更换服务器');until('完整 token 启动链接','description');field=find('完整 token 启动链接','description');x1,y1,x2,y2=field['bounds'];adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2));driver(op='setText',text='http://old-server.test/?token=fixture-old-token')
 until('WebDCC',timeout=110);expect_server('http://old-server.test');audit(reject_auth=False);before=audit()['auth_count'];stop();launch();until('旧服务器窗口',timeout=110);expect_server('http://old-server.test');assert audit()['auth_count']==before
 mark('only an explicit change-server action opens the manual form, and a successful manual server selection survives cold launch without being overwritten')
def notifications():
 fresh();launch();selected('指定窗口 · 启动验收');tap('返回','description');audit(work_state='running');tap('同步任务','description');monitor();home();audit(work_state='completed');wait_note('另一个窗口','任务已完成')
 end=time.monotonic()+70
 while any(n['id']==7301 for n in notices()['active']):
  if time.monotonic()>end:raise AssertionError('Idle monitoring did not stop')
  time.sleep(.3)
 pid=adb('shell','pidof','com.webdcc.android').strip();assert pid.isdigit();adb('shell','su','0','kill','-9',pid);click_note('任务已完成，点此查看结果','另一个窗口');selected('另一个窗口');until('其他项目 · Codex');assert post_count('另一个窗口')==1
 (PROJECT/'qa/v361-notification-events.json').write_text(json.dumps(notices(),ensure_ascii=False,indent=2)+'\n')
 mark('an actual Android completion notification remains deduplicated, opens its own conversation after process death, and idle background monitoring stops')
 stop();launch();selected('指定窗口 · 启动验收');screenshot('v361-final-dark');current=audit();assert not current['writes'];assert all(x in ['hello','subscribe','unsubscribe','pong'] for x in current['ws_ops'])
 (PROJECT/'qa/v361-readonly-audit.json').write_text(json.dumps(current,ensure_ascii=False,indent=2)+'\n')
 mark('the final APK still opens the default conversation on normal cold launch and all fixture requests remain GET with read-only WebSocket traffic')
if __name__=='__main__':
 phases={'setup':setup,'transient':transient,'cookie':cookie,'notification_retry':notification_retry,'manual':manual,'notifications':notifications}
 try:
  for phase in sys.argv[1:] or phases:
   print('PHASE',phase,flush=True);phases[phase]()
  (PROJECT/'qa/v361-checkpoints.json').write_text(CHECK.read_text())
 except Exception:
  traceback.print_exc()
  try:screenshot('v361-failure');(STATE/'preset-361-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
  except Exception:pass
  raise
