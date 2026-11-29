from client import *
import traceback,sqlite3
CHECK=STATE/'checkpoints.json';checks=json.loads(CHECK.read_text()) if CHECK.exists() else []
def mark(value):
 checks.append(value);CHECK.write_text(json.dumps(checks,ensure_ascii=False,indent=2));print('PASS',value,flush=True)
def stopped(timeout=70):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if not any(n['id']==7301 for n in notices()['active']):return
  time.sleep(.4)
 raise AssertionError('Monitor did not stop')
try:
 end=time.monotonic()+500
 while 'READY' not in (STATE/'runner.log').read_text().splitlines():
  if time.monotonic()>end:raise TimeoutError('emulator')
  time.sleep(.5)
 end=time.monotonic()+500
 while 'BUILD SUCCESSFUL' not in (PROJECT.parent/'build-tools/release.log').read_text():
  if time.monotonic()>end:raise TimeoutError('build')
  time.sleep(.5)
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.SEND','-t','text/plain','--es','android.intent.extra.TEXT','http://127.0.0.1:8927/?token=mobile-qa-token')
 until('完整 token 启动链接','description',timeout=70);tap('电脑 IP 或服务地址');driver(op='setText',text='http://127.0.0.1:8927');back();adb('shell','input','swipe','360','1100','360','400','300');tap('连接并自动绑定');until('WebDCC',timeout=70)
 end=time.monotonic()+20
 while not notices()['connected'] and time.monotonic()<end:time.sleep(.5)
 assert notices()['connected'];mark('final release binds through the native connection form and system notification listener is ready')
 a=create('notify-complete','通知验收 · 完成');reveal_task(a['title']);monitor();home();release('notify-complete');wait_note(a['title'],'任务已完成');click_note('任务已完成，点此查看结果',a['title']);until('后台通知验收：任务已完成，可以查看结果。');assert post_count(a['title'])==1
 mark('background completion posts exactly one real system notification; tapping it opens the matching task result')
 stopped();mark('foreground monitoring automatically ends after all tasks finish')
 tap('返回','description');until('WebDCC');b=create('notify-fail','通知验收 · 失败');reveal_task(b['title']);monitor();home();release('notify-fail');wait_note(b['title'],'任务执行失败');click_note('任务执行失败，点此查看原因',b['title']);assert post_count(b['title'])==1
 mark('background failure uses a failure notification and its tap opens the correct task')
 tap('返回','description');until('WebDCC');c=create('notify-foreground','通知验收 · 前台');reveal_task(c['title']);tap(c['title']);until('任务输入框','description');monitor();release('notify-foreground');until('后台通知验收：任务已完成，可以查看结果。');stopped();assert post_count(c['title'])==0
 home();time.sleep(6);assert post_count(c['title'])==0;app_home();mark('viewing the active task suppresses its result alert without a delayed alert after leaving')
 d=create('notify-wait','通知验收 · 审批与提问','claude-code');reveal_task(d['title']);monitor();home();release('notify-wait');wait_note(d['title'],'需要你批准');click_note('需要你批准后才能继续，点此处理',d['title']);tap('需要你批准');until('允许一次');tap('允许一次');until('需要你回答');home();wait_note(d['title'],'需要你回答');click_note('需要你回答后才能继续，点此处理',d['title']);tap('需要你回答');until('简洁风格');tap('简洁风格');print('QUESTION_SHEET',json.dumps(labels(),ensure_ascii=False),flush=True)
 print('CORE_STAGE_COMPLETE',len(checks),flush=True)
except Exception:
 traceback.print_exc()
 try:screenshot('verification-failure');(STATE/'failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
 except Exception:pass
 raise
