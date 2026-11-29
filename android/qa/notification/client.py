from pathlib import Path
import json,time,uuid,os
PROJECT=Path(__file__).resolve().parents[2];STATE=Path(os.environ.get('WEBDCC_QA_STATE',str(PROJECT.parent/'qa-runtime')))
def call(actions,timeout=100):
 ident='ctl-'+uuid.uuid4().hex[:12];p=STATE/'actions.tmp';p.write_text(json.dumps({'id':ident,'actions':actions},ensure_ascii=False));p.replace(STATE/'actions.json');out=STATE/('result-'+ident+'.json');end=time.monotonic()+timeout
 while time.monotonic()<end:
  if out.exists():
   try:o=json.loads(out.read_text())
   except json.JSONDecodeError:time.sleep(.05);continue
   if o.get('error'):raise RuntimeError(o['error']+'\n'+o.get('traceback',''))
   return o['results']
  time.sleep(.08)
 raise TimeoutError(ident)
def adb(*args):return call([{'kind':'adb','args':list(args)}])[0]['output']
def driver(**kw):return call([{'kind':'driver','command':kw}])[0]
def dump():return driver(op='dump')['root']
def nodes(root=None):
 root=dump() if root is None else root;out=[root]
 for c in root.get('children',[]):out.extend(nodes(c))
 return out
def labels(root=None):return [(n.get('text'),n.get('description'),n.get('class'),n.get('bounds')) for n in nodes(root) if n.get('text') or n.get('description')]
def find(text,field='text',contains=False):
 root=dump()
 for n in nodes(root):
  s=n.get(field,'');b=n.get('bounds',[0,0,0,0])
  if (text in s if contains else text==s) and b[2]>b[0] and b[3]>b[1] and n.get('visible',True):return n
 raise LookupError(text+' '+json.dumps(labels(root),ensure_ascii=False))
def until(text,field='text',contains=False,timeout=50):
 end=time.monotonic()+timeout;error=''
 while time.monotonic()<end:
  try:return find(text,field,contains)
  except (LookupError,RuntimeError) as e:
   error=str(e)
   if "System UI isn't responding" in error or "Quickstep isn't responding" in error:
    # The unaccelerated emulator can show a System UI / Quickstep startup ANR before the
    # application renders. Resolve the observed system dialog, never count it
    # as an application interaction or successful application result.
    driver(op='click',field='text',value='Wait');time.sleep(.5)
   else:time.sleep(.3)
 raise AssertionError(error)
def tap(text,field='text',contains=False):
 n=until(text,field,contains,15)
 try:driver(op='click',field=field,value=text,contains=contains)
 except RuntimeError as e:
  if 'No enabled click action' not in str(e) and 'Node not found' not in str(e):raise
  n=find(text,field,contains);x1,y1,x2,y2=n['bounds'];adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
 time.sleep(.35);return n
def present(text,field='text',contains=False):
 try:return find(text,field,contains)
 except (LookupError,RuntimeError):return None
def back():adb('shell','input','keyevent','4');time.sleep(.4)
def home():adb('shell','input','keyevent','3');time.sleep(.5)
def start():adb('shell','am','start','-n','com.webdcc.android/.MainActivity');time.sleep(.5)
def screenshot(name):return call([{'kind':'snapshot','name':name}])[0]['path']
def create(name,title,agent='codex'):return call([{'kind':'create','agent':agent,'text':name,'title':title}])[0]
def release(name):call([{'kind':'release','name':name}])
def command(body):return call([{'kind':'command','body':body}])[0]
def notices():return driver(op='notifications')['notifications']
def wait_note(title,fragment,timeout=75):
 end=time.monotonic()+timeout;last={}
 while time.monotonic()<end:
  last=notices()
  for n in last.get('active',[]):
   if n.get('id')==7302 and n.get('title')==title and fragment in n.get('text',''):return n
  time.sleep(.4)
 raise AssertionError(json.dumps(last,ensure_ascii=False))
def post_count(title,fragment=''):return sum(n.get('id')==7302 and n.get('title')==title and fragment in n.get('text','') for n in notices()['history'])
def monitor(timeout=50):
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if any(n.get('id')==7301 for n in notices()['active']):return
  time.sleep(.3)
 raise AssertionError('Monitor not running')
def click_note(body,title):
 adb('shell','cmd','statusbar','expand-notifications');time.sleep(1)
 if not present(body):adb('shell','input','swipe','360','8','360','1060','400')
 until(body,timeout=30);screenshot('notice-'+title);tap(body);until('任务输入框','description');until(title)
def app_home():
 start()
 if present('任务输入框','description'):tap('返回','description')
 until('WebDCC')
def reveal_task(title,timeout=50):
 # LazyColumn preserves the user's reading position when another client
 # inserts a task above it. Scroll the task list before locating that row.
 end=time.monotonic()+timeout
 while time.monotonic()<end:
  if present(title):return
  adb('shell','input','swipe','360','640','360','1080','300');time.sleep(.4)
 raise AssertionError('Task row not visible: '+title)
def toggle_notifications():
 root=dump();all_nodes=nodes(root)
 label=next(n for n in all_nodes if n.get('text')=='任务状态提醒')
 left,top,right,bottom=label['bounds']
 switch=next(n for n in all_nodes if n.get('clickable') and n.get('enabled') and n['bounds'][0]>=right and n['bounds'][1]<bottom and n['bounds'][3]>top)
 x1,y1,x2,y2=switch['bounds']
 adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
def open_notification_settings():
 start()
 if present('任务状态提醒'):return
 if not present('任务通知'):
  app_home();tap('连接与设置','description')
 tap('任务通知');until('任务状态提醒')
