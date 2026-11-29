"""Native APK drag-order acceptance. Isolated fixture only; never compiled into the app."""
from pathlib import Path
import sys,json,time,hashlib,sqlite3,traceback
sys.path.insert(0,str(Path(__file__).resolve().parent/'notification'))
from client import *
CHECK=STATE/'sort-checkpoints.json'
def mark(text):
 values=json.loads(CHECK.read_text()) if CHECK.exists() else []
 if text not in values:values.append(text)
 CHECK.write_text(json.dumps(values,ensure_ascii=False,indent=2));print('PASS',text,flush=True)
def seed():return json.loads((STATE/'sort-seed.json').read_text())
def key(project=None):return json.dumps([project or seed()['primary'],False],ensure_ascii=False,separators=(',',':'))
def cache():
 name=hashlib.sha256(b'http://127.0.0.1:8927').hexdigest()[:24]
 return json.loads(adb('shell','su','0','cat','/data/data/com.webdcc.android/files/mobile-v3/'+name+'.json'))
def saved(project=None):return cache().get('conversationOrders',{}).get(key(project),{})
def expect(ids,manual=True,project=None,timeout=40):
 end=time.monotonic()+timeout;value={}
 while time.monotonic()<end:
  value=saved(project)
  if value.get('ids')==ids and value.get('manual')==manual:return value
  time.sleep(.3)
 raise AssertionError({'wanted':ids,'manual':manual,'actual':value})
def gesture(source,target,direction,cancel=False,end_hold=0):
 a=until(source);b=until(target);x=(a['bounds'][0]+a['bounds'][2])//2;y1=(a['bounds'][1]+a['bounds'][3])//2;y2=(b['bounds'][1]+b['bounds'][3])//2+(40 if direction>0 else -40)
 driver(op='drag',x1=x,y1=y1,x2=x,y2=y2,holdMs=1000,durationMs=1800,cancel=cancel,endHoldMs=end_hold)
 time.sleep(.5)
def home_order():
 assert present('WebDCC') and not present('任务输入框','description')
def switch_mode(manual):
 current='手动排序' if not manual else '最近更新';target='手动排序' if manual else '最近更新'
 tap('对话排序：'+current,'description');tap(target);until('对话排序：'+target,'description')
def setup():
 end=time.monotonic()+600
 while 'READY' not in (PROJECT.parent/'qa-runtime-runner.log').read_text().splitlines():
  if time.monotonic()>end:raise TimeoutError('runner startup')
  time.sleep(.5)
 while 'BUILD SUCCESSFUL' not in (PROJECT.parent/'build-tools/release.log').read_text():
  if time.monotonic()>end:raise TimeoutError('release build')
  time.sleep(.5)
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.SEND','-t','text/plain','--es','android.intent.extra.TEXT','http://127.0.0.1:8927/?token=mobile-qa-token')
 until('完整 token 启动链接','description',timeout=80);tap('电脑 IP 或服务地址');driver(op='setText',text='http://127.0.0.1:8927');back();adb('shell','input','swipe','360','1100','360','400','300');tap('连接并自动绑定');until('WebDCC',timeout=80)
 call([{'kind':'seed-sort'}]);tap('同步任务','description');until('排序 D · 整理测试');until('排序 C · 修复样式')
 print('INITIAL_UI',json.dumps(labels(),ensure_ascii=False),flush=True)
 mark('release 3.5 installs, binds natively and displays server conversations using the inherited recent sort')
def drag_checks():
 data=seed();a,b,c,d=data['tasks'];ids=[d['id'],c['id'],b['id'],a['id']]
 db=sqlite3.connect('file:'+str(STATE/'fixture/server/webdcc.db')+'?mode=ro',uri=True)
 before=db.execute('select count(*) from commands').fetchone()[0]
 gesture(c['title'],d['title'],-1);expect([c['id'],d['id'],b['id'],a['id']]);home_order()
 assert db.execute('select count(*) from commands').fetchone()[0]==before
 mark('long press then drag upward activates manual sort, persists the new order and never opens a conversation or sends a server command')
 gesture(c['title'],d['title'],1);expect(ids);home_order()
 mark('dragging down reorders the native list and saves the matching task IDs')
 gesture(c['title'],d['title'],-1,cancel=True);expect(ids);home_order()
 mark('cancelling an in-progress drag restores the previous order without saving a partial move')
 screenshot('v35-manual-light')
 adb('shell','am','force-stop','com.webdcc.android');start();until('WebDCC');until('对话排序：手动排序','description');expect(ids)
 visible=[n['text'] for n in nodes() if n.get('text') in [d['title'],c['title']]];assert visible==[d['title'],c['title']]
 mark('a full process stop and cold launch restores the saved manual mode and conversation order')
def filters():
 data=seed();a,b,c,d=data['tasks']
 a['title']='筛选 A · 修改首页';c['title']='筛选 C · 修复样式'
 command({'op':'rename','sessionId':a['id'],'title':a['title']});command({'op':'rename','sessionId':c['id'],'title':c['title']});(STATE/'sort-seed.json').write_text(json.dumps(data,ensure_ascii=False))
 tap('搜索任务','description');tap('搜索任务名称');driver(op='setText',text='筛选');back();until(c['title']);until(a['title'])
 gesture(a['title'],c['title'],-1);expected=[d['id'],a['id'],b['id'],c['id']];expect(expected)
 tap('关闭搜索','description');home_order();expect(expected)
 mark('dragging within a search result changes only the visible slots and preserves both hidden conversations')
 tap('拖动排序：'+a['title'],'description');tap('向上移动');expected=[a['id'],d['id'],b['id'],c['id']];expect(expected)
 mark('the drag handle also provides working move-up/move-down menu actions')
 switch_mode(False);expect(expected,False);switch_mode(True);expect(expected)
 mark('recent/manual switching preserves and restores the remembered manual order')
def projects():
 data=seed();before=saved();other=data['other']['id'];entries=[]
 for title in ['其他项目 A','其他项目 B']:
  v=command({'op':'create-session','workspaceId':other,'agent':'codex','model':'qa-model','accessMode':'workspace'});command({'op':'rename','sessionId':v['sessionId'],'title':title});entries.append({'id':v['sessionId'],'title':title})
 tap('同步任务','description');tap('选择项目','description');tap('Orbit Other');until('其他项目 B');until('对话排序：最近更新','description')
 gesture('其他项目 A','其他项目 B',-1);expect([entries[0]['id'],entries[1]['id']],project=other)
 tap('选择项目','description');tap('Orbit Notes');until('对话排序：手动排序','description');assert saved()==before
 mark('another project starts with recent sort and saves its own manual order without changing the first project')
def updates():
 data=seed();before=saved();target=data['tasks'][1]['id']
 command({'op':'send','sessionId':target,'text':'notify-sort-update'});release('notify-sort-update')
 db=sqlite3.connect('file:'+str(STATE/'fixture/server/webdcc.db')+'?mode=ro',uri=True);end=time.monotonic()+30
 while time.monotonic()<end:
  if db.execute('select status,last_seq from sessions where id=?',(target,)).fetchone()[0]=='idle':break
  time.sleep(.3)
 else:raise AssertionError('test turn did not finish')
 tap('同步任务','description');assert saved()==before;home_order()
 mark('an actual new server turn and completed reply do not disturb the saved manual conversation order')
def scroll_checks():
 data=seed();ids=saved()['ids'];extra=data.get('extra',[])
 if not extra:
  for i in range(12):
   v=command({'op':'create-session','workspaceId':data['primary'],'agent':'codex','model':'qa-model','accessMode':'workspace'});title=f'长列表 {i+1:02d}';command({'op':'rename','sessionId':v['sessionId'],'title':title});extra.append({'id':v['sessionId'],'title':title})
 data['extra']=extra;(STATE/'sort-seed.json').write_text(json.dumps(data,ensure_ascii=False));tap('同步任务','description')
 # Scroll without the long-press delay, then verify the appended end of the list.
 for _ in range(24):
  if present(extra[-1]['title']):break
  home_order();driver(op='drag',x1=300,y1=1100,x2=300,y2=650,holdMs=0,durationMs=300)
 until(extra[-1]['title']);last=[n['text'] for n in nodes() if n.get('text','').startswith('长列表')];assert last[-1]==extra[-1]['title']
 mark('new conversations append after the saved manual order rather than jumping ahead of existing conversations')
 first=data['tasks'][0]
 for _ in range(24):
  if present(first['title']):break
  home_order();driver(op='drag',x1=300,y1=650,x2=300,y2=1100,holdMs=0,durationMs=300)
 assert saved()['ids']==ids,'Ordinary scrolling changed the saved order'
 a=until(first['title']);x=(a['bounds'][0]+a['bounds'][2])//2;y=(a['bounds'][1]+a['bounds'][3])//2
 driver(op='drag',x1=x,y1=y,x2=x,y2=1260,holdMs=1000,durationMs=2000,endHoldMs=4500)
 end=time.monotonic()+30
 while time.monotonic()<end:
  order=saved()
  if order.get('ids',[]).index(first['id'])>=4:break
  time.sleep(.5)
 else:raise AssertionError('edge scrolling did not move the held conversation beyond the first viewport')
 home_order();screenshot('v35-edge-scroll')
 mark('holding a dragged conversation at the bottom edge scrolls and moves it beyond the initial viewport')
def appearance():
 app_home();tap('连接与设置','description');tap('外观');tap('暗色');back() if present('外观') else None
 app_home();screenshot('v35-manual-dark');home_order()
 adb('shell','wm','size','640x1280');adb('shell','settings','put','system','font_scale','1.3');time.sleep(2);start();until('WebDCC');until('对话排序：手动排序','description');screenshot('v35-compact-dark');home_order()
 adb('shell','settings','put','system','font_scale','1.0');adb('shell','wm','size','reset')
 mark('manual sorting remains available in dark appearance and at 320dp width with 130 percent font size')
def final_checks():
 print(adb('install','-r',str(PROJECT/'app/build/outputs/apk/release/app-release.apk')),flush=True)
 app_home();tap('连接与设置','description');tap('外观');tap('亮色');app_home();data=seed()
 for task in data.get('extra',[]):command({'op':'archive','sessionId':task['id'],'archived':True})
 tap('同步任务','description')
 for _ in range(3):
  home_order();driver(op='drag',x1=300,y1=650,x2=300,y2=1090,holdMs=0,durationMs=300)
 by_id={t['id']:t['title'] for t in data['tasks']};before=saved();active=[i for i in before['ids'] if i in by_id]
 first,second=by_id[active[0]],by_id[active[1]];until(first);until(second)
 gesture(second,first,-1,cancel=True);assert saved()==before
 shown=[n['text'] for n in nodes() if n.get('text') in by_id.values()];assert shown[:2]==[first,second],shown
 mark('final APK cancels a drag by restoring both saved order and the original viewport position')
 gesture(second,first,-1);moved=[active[1],active[0],*active[2:]];expect(moved);home_order()
 gesture(first,second,-1);expect(active);home_order()
 mark('final APK reinstallation preserves ordering data and still supports successful drags in both positions')
 pinned=active[-1];command({'op':'pin','sessionId':pinned,'pinned':True});tap('同步任务','description')
 for _ in range(2):
  home_order();driver(op='drag',x1=300,y1=650,x2=300,y2=1090,holdMs=0,durationMs=300)
 until(by_id[pinned]);until('已置顶','description');before=saved();normal=next(i for i in active if i!=pinned)
 gesture(by_id[normal],by_id[pinned],-1);assert saved()==before
 shown=[n['text'] for n in nodes() if n.get('text') in by_id.values()];assert shown[0]==by_id[pinned]
 mark('pinned conversations remain above regular conversations when a drag reaches the group boundary')
 screenshot('v35-manual-light')

if __name__=='__main__':
 phases={'setup':setup,'drag':drag_checks,'filters':filters,'updates':updates,'projects':projects,'scroll':scroll_checks,'final':final_checks,'appearance':appearance}
 try:
  for phase in sys.argv[1:] or phases:
   print('PHASE',phase,flush=True);phases[phase]()
 except Exception:
  traceback.print_exc()
  try:screenshot('v35-verification-failure');(STATE/'sort-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
  except Exception:pass
  raise
