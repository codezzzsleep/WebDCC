"""Verify the exact personal APK against the non-forwarding read-only fixture."""
from pathlib import Path
import sys,json,time,hashlib,traceback,xml.etree.ElementTree as ET
sys.path.insert(0,str(Path(__file__).resolve().parent/'notification'))
from client import *
from preset_fixture import DEFAULT_ID,OTHER_ID
CHECK=STATE/'preset-checkpoints.json'
def mark(text):
 rows=json.loads(CHECK.read_text()) if CHECK.exists() else []
 if text not in rows:rows.append(text)
 CHECK.write_text(json.dumps(rows,ensure_ascii=False,indent=2));print('PASS',text,flush=True)
def audit(**kw):
 value=call([{'kind':'fixture',**kw}])[0]
 value['requests']=[r for r in value['requests'] if r['host'] in ['webdcc.example.test','old-server.test']]
 value['writes']=[r for r in value['requests'] if r['method']!='GET']
 return value
def fresh():
 adb('shell','am','force-stop','com.webdcc.android');adb('shell','pm','clear','com.webdcc.android');time.sleep(.3)
def launch():
 adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.MAIN','-c','android.intent.category.LAUNCHER');time.sleep(.5)
def stop():adb('shell','am','force-stop','com.webdcc.android')
def xml_prefs(name):
 raw=call([{'kind':'adb','args':['shell','su','0','cat','/data/data/com.webdcc.android/shared_prefs/'+name+'.xml'],'check':False}])[0]['output']
 return {v.attrib['name']:v.text if v.tag=='string' else v.attrib.get('value') for v in ET.fromstring(raw)} if raw.lstrip().startswith('<?xml') else {}
def selected(title):until(title,timeout=80);until('任务输入框','description');until('这里只读展示验收结果',contains=True)
def expect_server(host):
 value=xml_prefs('native_connection');assert value.get('server','').rstrip('/')==host,value.keys()
 assert value.get('cookie') and value.get('iv')
def setup():
 end=time.monotonic()+800
 while 'READY' not in (PROJECT.parent/'preset-runner.log').read_text().splitlines():
  if time.monotonic()>end:raise TimeoutError('emulator')
  time.sleep(.5)
 while 'BUILD SUCCESSFUL' not in (PROJECT.parent/'build-tools/release-final.log').read_text():
  if time.monotonic()>end:raise TimeoutError('release build')
  time.sleep(.5)
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 fresh();before=audit()['auth_count'];launch();selected('指定窗口 · 启动验收');until('指定窗口项目 · Codex')
 expect_server('http://webdcc.example.test');assert audit()['auth_count']==before+1
 path=screenshot('v36-default-dark')
 from PIL import Image
 pixel=Image.open(path).convert('RGB').getpixel((10,200));assert max(pixel)<50,pixel
 assert not present('完整 token 启动链接','description')
 mark('fresh final APK starts dark, automatically binds the configured host, saves an encrypted cookie and opens the exact configured conversation in its own project')
 # A different task may be visited normally; a normal cold launch returns to the preset.
 tap('返回','description');tap('选择项目','description');tap('其他项目');tap('另一个窗口');selected('另一个窗口')
 before=audit()['auth_count'];stop();launch();selected('指定窗口 · 启动验收');assert audit()['auth_count']==before
 mark('normal cold launch opens the preset conversation using the saved cookie without authenticating again')
def intents():
 fresh();adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','com.webdcc.android.OPEN_TASK','--es','origin','http://webdcc.example.test','--es','sessionId',OTHER_ID);selected('另一个窗口');until('其他项目 · Codex');time.sleep(1);assert not present('指定窗口 · 启动验收')
 mark('a cold notification destination before the first bind wins over the configured default conversation')
 adb('shell','settings','put','system','accelerometer_rotation','0');adb('shell','settings','put','system','user_rotation','1');time.sleep(1);selected('另一个窗口');adb('shell','settings','put','system','user_rotation','0');time.sleep(1);selected('另一个窗口')
 mark('configuration changes keep the current conversation and do not replay default navigation')
 # A share/manual link is explicit user intent; the private preset must not override it.
 fresh();before=audit()['auth_count'];adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.SEND','-t','text/plain','--es','android.intent.extra.TEXT','http://old-server.test/?token=fixture-old-token');until('WebDCC',timeout=80);expect_server('http://old-server.test');assert audit()['auth_count']==before+1
 stop();before=audit()['auth_count'];launch();until('WebDCC');expect_server('http://old-server.test');assert audit()['auth_count']==before
 mark('a shared manual server link takes priority and its successful server selection survives the next cold launch')
def upgrade():
 # Keep the encrypted old-server vault, but simulate a build that has not applied this preset.
 stop();adb('shell','su','0','rm','-f','/data/data/com.webdcc.android/shared_prefs/startup_defaults.xml')
 name=hashlib.sha256(b'http://old-server.test').hexdigest()[:24];path='/data/data/com.webdcc.android/files/mobile-v3/'+name+'.json'
 cache=json.loads(adb('shell','su','0','cat',path));cache['drafts']={'session:QA_OLD_SESSION':{'text':'旧服务器的本地草稿','attachments':[]}}
 cache['pending']=[{'id':'fixture-unsent','sessionId':'QA_OLD_SESSION','text':'不可自动发送的旧队列','images':[],'status':'pending'}]
 payload=json.dumps(cache,ensure_ascii=False)
 # Pass JSON as base64 to avoid shell evaluation; this only seeds isolated emulator data.
 import base64
 encoded=base64.b64encode(payload.encode()).decode();adb('shell','su','0','sh','-c',"'printf %s "+encoded+" | base64 -d > "+path+"'")
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 before=audit();launch();selected('指定窗口 · 启动验收');expect_server('http://webdcc.example.test')
 recent=audit()['requests'][len(before['requests']):];assert all(r['host']!='old-server.test' for r in recent);assert not audit()['writes']
 old=json.loads(adb('shell','su','0','cat',path));assert old['drafts']['session:QA_OLD_SESSION']['text']=='旧服务器的本地草稿'
 mark('upgrade with an unapplied preset migrates the old encrypted login to the new host without contacting the old server, sending its queued message or deleting its draft')
def recovery():
 fresh();audit(fail_auth=True);launch();until('连接预置服务器',timeout=70);until('服务器未能完成登录',contains=True);audit(fail_auth=False);tap('连接预置服务器');selected('指定窗口 · 启动验收');expect_server('http://webdcc.example.test')
 mark('failed automatic authentication offers a usable retry and a successful retry opens the configured conversation')
 # Explicit appearance changes remain available after the new dark default.
 tap('返回','description');tap('连接与设置','description');tap('外观');tap('亮色');stop();launch();selected('指定窗口 · 启动验收')
 path=screenshot('v36-explicit-light');from PIL import Image
 pixel=Image.open(path).convert('RGB').getpixel((10,200));assert min(pixel)>200,pixel
 mark('an explicit light preference survives cold launch while the initial default remains dark')
 tap('返回','description');tap('连接与设置','description');tap('外观');tap('暗色')
def notifications():
 audit(work_state='running');tap('同步任务','description');monitor();home();audit(work_state='completed');wait_note('另一个窗口','任务已完成')
 end=time.monotonic()+65
 while time.monotonic()<end:
  if not any(n['id']==7301 for n in notices()['active']):break
  time.sleep(.5)
 else:raise AssertionError('monitor did not shut down')
 pid=adb('shell','pidof','com.webdcc.android').strip();assert pid.isdigit();adb('shell','su','0','kill','-9',pid)
 click_note('任务已完成，点此查看结果','另一个窗口');selected('另一个窗口');until('其他项目 · Codex');assert post_count('另一个窗口')==1
 mark('an actual Android completion notification opens its own conversation after process death, is not replaced by the preset, stays deduplicated and ends idle monitoring')
 stop();launch();selected('指定窗口 · 启动验收');screenshot('v36-final-dark')
 current=audit();assert not current['writes'];assert all(op in ['hello','subscribe','unsubscribe','pong'] for op in current['ws_ops'])
 mark('all fixture requests remained GET and all WebSocket traffic was read-only subscription/heartbeat traffic')
 (PROJECT/'qa/v36-readonly-audit.json').write_text(json.dumps(current,ensure_ascii=False,indent=2)+'\n')

def delivery():
 # Recheck the delivery binary after correcting only the appearance-sheet description.
 assert 'BUILD SUCCESSFUL' in (PROJECT.parent/'build-tools/release-delivery.log').read_text()
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 fresh();before=audit()['auth_count'];launch();selected('指定窗口 · 启动验收');until('指定窗口项目 · Codex');expect_server('http://webdcc.example.test')
 assert audit()['auth_count']==before+1
 from PIL import Image
 path=screenshot('v36-delivery-dark');assert max(Image.open(path).convert('RGB').getpixel((10,200)))<50
 checks=['delivery APK fresh install is dark, binds automatically and opens the exact configured conversation/project with an encrypted cookie']
 tap('返回','description');tap('连接与设置','description');tap('外观');until('选择亮色、暗色或跟随系统，立即生效。');until('亮色');until('暗色');until('跟随系统');screenshot('v36-delivery-theme-options');tap('暗色')
 checks.append('delivery appearance sheet has the corrected description and offers system, light and dark choices')
 before=audit()['auth_count'];stop();launch();selected('指定窗口 · 启动验收');assert audit()['auth_count']==before
 screenshot('v36-delivery-final-dark');current=audit();assert not current['writes'];assert all(op in ['hello','subscribe','unsubscribe','pong'] for op in current['ws_ops'])
 checks.append('delivery cold launch reuses the login, opens the preset conversation and produces no mutating requests')
 (PROJECT/'qa/v36-delivery-checkpoints.json').write_text(json.dumps(checks,ensure_ascii=False,indent=2)+'\n')
 (PROJECT/'qa/v36-readonly-audit.json').write_text(json.dumps(current,ensure_ascii=False,indent=2)+'\n')
 for check in checks:print('PASS',check,flush=True)

if __name__=='__main__':
 phases={'setup':setup,'intents':intents,'upgrade':upgrade,'recovery':recovery,'notifications':notifications,'delivery':delivery}
 try:
  for phase in sys.argv[1:] or ['setup','intents','upgrade','recovery','notifications']:
   print('PHASE',phase,flush=True);phases[phase]()
 except Exception:
  traceback.print_exc()
  try:screenshot('v36-failure');(STATE/'preset-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
  except Exception:pass
  raise
