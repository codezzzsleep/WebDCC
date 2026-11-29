"""Run after the approval/question stage has selected the answer option."""
from client import *
import traceback,sys
CHECK=STATE/'checkpoints.json'
checks=json.loads(CHECK.read_text())
def mark(value):
 checks.append(value);CHECK.write_text(json.dumps(checks,ensure_ascii=False,indent=2));print('PASS',value,flush=True)
def stopped(timeout=70):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if not any(n['id']==7301 for n in notices()['active']):return
  time.sleep(.4)
 raise AssertionError('Monitor did not stop')
try:
 if '--after-process-death' in sys.argv:
  saved=json.loads((STATE/'lifecycle-state.json').read_text());r=saved['restart'];note=saved['beforeNote'];pid=saved['killedPid']
 else:
  title='通知验收 · 审批与提问'
  assert post_count(title,'需要你批准')==1
  assert post_count(title,'需要你回答')==1
  if '--resume' not in sys.argv:
   screenshot('v34-native-question')
   tap('发送回答并继续')
  until('点下方的改动审阅',contains=True)
  assert not present('需要你回答')
  mark('approval and question each post one real notification; their taps open the native request sheets and both responses resume the task')
  stopped();app_home()
  r=create('notify-wait-restart','通知验收 · 恢复去重','claude-code');reveal_task(r['title']);monitor();home();release('notify-wait-restart')
  note=wait_note(r['title'],'需要你批准');time.sleep(1)
  assert post_count(r['title'])==1
  pid=adb('shell','pidof','com.webdcc.android').strip();assert pid.isdigit()
  (STATE/'lifecycle-state.json').write_text(json.dumps({'restart':r,'beforeNote':note,'killedPid':pid},ensure_ascii=False))
  print('KILLING_BACKGROUND_APP_PROCESS',flush=True)
  adb('shell','su','0','kill','-9',pid)
 end=time.monotonic()+65
 while time.monotonic()<end:
  current=call([{'kind':'adb','args':['shell','pidof','com.webdcc.android'],'check':False}])[0]['output'].strip()
  if current.isdigit() and current!=pid:break
  time.sleep(1)
 else:raise AssertionError('Sticky monitor did not restart')
 monitor();time.sleep(7)
 restored=wait_note(r['title'],'需要你批准')
 assert restored['postTime']==note['postTime']
 assert post_count(r['title'])==1
 mark('ordinary background process death restarts the sticky monitor and restores its cursor without reposting the pending approval')
 command({'op':'interrupt','sessionId':r['id'],'createdAt':int(time.time()*1000)})
 end=time.monotonic()+35
 while time.monotonic()<end:
  if not any(n.get('id')==7302 and n.get('title')==r['title'] for n in notices()['active']):break
  time.sleep(.4)
 else:raise AssertionError('Resolved waiting notification remains')
 assert post_count(r['title'])==1
 mark('an externally interrupted waiting task removes its old approval notification without a false completion alert')
 stopped();app_home()
 m=create('notify-modal','通知验收 · 点击返回');reveal_task(m['title']);monitor();tap('连接与设置','description');until('任务通知');home();release('notify-modal');wait_note(m['title'],'任务已完成')
 start();until('任务通知');click_note('任务已完成，点此查看结果',m['title']);until('后台通知验收：任务已完成，可以查看结果。');assert not present('任务通知')
 screenshot('v34-native-return')
 mark('notification navigation closes an already-open settings sheet and opens the matching task at its latest result')
 stopped();app_home()
 s=create('notify-disabled','通知验收 · 关闭提醒');reveal_task(s['title']);monitor();tap('连接与设置','description');tap('任务通知');until('任务状态提醒')
 toggle_notifications();until('已关闭');stopped();home();release('notify-disabled');time.sleep(10)
 assert post_count(s['title'])==0
 open_notification_settings();toggle_notifications();until('已开启');screenshot('v34-native-settings');back();app_home()
 assert post_count(s['title'])==0
 mark('turning off task notifications stops monitoring and suppresses background alerts; re-enabling does not replay the completed task')
 print('LIFECYCLE_COMPLETE',len(checks),flush=True)
except Exception:
 traceback.print_exc()
 try:screenshot('lifecycle-failure');(STATE/'failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
 except Exception:pass
 raise
