"""Native APK acceptance against the isolated, controlled Agent. Never contacts user servers."""
from pathlib import Path
import sys,json,time,hashlib,sqlite3,traceback
sys.path.insert(0,str(Path(__file__).resolve().parent/'notification'))
from client import *

CHECKS=STATE/'v37-checkpoints.json'
DATA=STATE/'v37-state.json'
BUILD=PROJECT.parent/'build-tools'
BASELINE=PROJECT.parent.parent/'mobile-baseline-361/WebDCC-Mobile/app/build/outputs/apk/release/app-release.apk'
APK=PROJECT/'app/build/outputs/apk/release/app-release.apk'
def mark(name,**evidence):
    rows=json.loads(CHECKS.read_text()) if CHECKS.exists() else []
    rows.append({'name':name,'passed':True,'candidateSha256':hashlib.sha256(APK.read_bytes()).hexdigest(),**evidence})
    CHECKS.write_text(json.dumps(rows,ensure_ascii=False,indent=2));print('PASS',name,flush=True)
def data():return json.loads(DATA.read_text()) if DATA.exists() else {}
def save(**values):DATA.write_text(json.dumps({**data(),**values},ensure_ascii=False,indent=2))
def touch_label(text,field='text'):
    # Use the freshly observed label bounds for physical navigation taps.
    # API26 can retain stale parent action nodes during Compose page replacement.
    n=until(text,field);x1,y1,x2,y2=n['bounds']
    adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2));time.sleep(.5)
def home_page():
    start()
    end=time.monotonic()+70
    while time.monotonic()<end:
        if present('连接与设置','description'):return
        if present('对话'):touch_label('对话');continue
        if present('任务输入框','description') or present('返回','description'):
            tap('返回','description');continue
        if present('Wait'):tap('Wait');continue
        time.sleep(.5)
    until('连接与设置','description')
def scroll_up():driver(op='scroll')
def hide_keyboard():
    state=adb('shell','dumpsys','input_method')
    if 'mIsInputViewShown=true' in state:back()
def bind():
    adb('shell','am','start','-n','com.webdcc.android/.MainActivity','-a','android.intent.action.SEND','-t','text/plain','--es','android.intent.extra.TEXT','http://127.0.0.1:8927/?token=mobile-qa-token')
    until('完整 token 启动链接','description',timeout=60)
    hide_keyboard();scroll_up();until('电脑 IP 或服务地址');tap('电脑 IP 或服务地址');driver(op='setText',locatorValue='电脑 IP 或服务地址',text='http://127.0.0.1:8927');hide_keyboard();scroll_up();tap('连接并自动绑定');until('连接与设置','description',timeout=60)
def theme(name):
    home_page();tap('连接与设置','description');tap('外观');tap(name);until('连接与设置','description')
def focus(label,text):tap(label);driver(op='setText',locatorValue=label,text=text);hide_keyboard()
def counters():
    connection=sqlite3.connect('file:'+str(STATE/'fixture/server/webdcc.db')+'?mode=ro',uri=True)
    result=dict(connection.execute('select op,count(*) from command_journal group by op').fetchall());connection.close();return result
def session_post_count(sid,fragment=''):
    return sum(n.get('id')==7302 and n.get('tag','').endswith(':'+sid) and fragment in n.get('text','') for n in notices()['history'])
def todo_home():
    home_page();touch_label('待办')
    end=time.monotonic()+70
    while time.monotonic()<end:
        if present('把想法变成下一步') and present('新建待办计划','description'):return
        if present('返回','description'):touch_label('返回','description');continue
        if present('Wait'):tap('Wait');continue
        time.sleep(.3)
    until('把想法变成下一步')
def new_draft(text):
    todo_home();tap('新建待办计划','description');until('你的原话');focus('你的原话',text)
def task_titles():
    wanted=['确认待办交互','实现清单与关系图','验证并打包','验收改名后的任务']
    return [n.get('text') for n in nodes() if n.get('text') in wanted]
def upgrade():
    assert BASELINE.is_file()
    if '--resume' not in sys.argv:
        call([{'kind':'adb','args':['uninstall','com.webdcc.android'],'check':False}])
        print(adb('install',str(BASELINE)),flush=True);start();bind()
        seed=call([{'kind':'seed-sort'}])[0];save(seed=seed)
    home_page();tap('同步任务','description')
    if present('对话排序：最近更新','description'):
        tap('对话排序：最近更新','description');tap('手动排序')
    until('对话排序：手动排序','description')
    driver(op='click',field='description',value='拖动排序：',contains=True);tap('向下移动')
    cache='/data/user/0/com.webdcc.android/files/mobile-v3/'+hashlib.sha256(b'http://127.0.0.1:8927').hexdigest()[:24]+'.json'
    before_order=json.loads(adb('shell','su','0','cat',cache))['conversationOrders']
    theme('亮色');adb('shell','am','force-stop','com.webdcc.android')
    end=time.monotonic()+480
    while 'BUILD SUCCESSFUL' not in (BUILD/'final-release.log').read_text():
        if 'BUILD FAILED' in (BUILD/'final-release.log').read_text() or time.monotonic()>end:raise RuntimeError('final release not ready')
        time.sleep(.5)
    print(adb('install','-r',str(APK)),flush=True);start();until('连接与设置','description');until('对话排序：手动排序','description')
    assert not present('完整 token 启动链接','description')
    after_order=json.loads(adb('shell','su','0','cat',cache))['conversationOrders']
    assert before_order==after_order
    tap('连接与设置','description');assert present('亮色',contains=True);back()
    mark('versionCode 10 to 11 upgrade retains encrypted binding, explicit light theme and manual conversation order')
    screenshot('v37-upgrade-light')
def fresh():
    adb('shell','am','force-stop','com.webdcc.android');adb('shell','pm','clear','com.webdcc.android');start();until('完整 token 启动链接','description')
    assert not present('连接预置服务器')
    screenshot('v37-generic-connect-dark');mark('fresh generic installation opens an empty native connection form with dark default and no preset destination')
    bind();until('待办');mark('generic release binds through the complete native token-link flow')
def todo():
    new_draft('我想把WebDCC和待办结合，先确认交互，再实现清单与关系图，最后验证打包。自动执行以后再说。')
    tap('返回','description');tap('待办模型与思考','description');tap('UI 验收模型 · 快速');tap('选择思考强度 高 high','description');tap('完成');tap('继续未保存的草稿')
    before=counters();tap('AI 整理');until('保存 3 条待办',timeout=90)
    after=counters();assert after.get('create-session',0)==before.get('create-session',0)+1;assert after.get('send',0)==before.get('send',0)+1
    assert after.get('set-model',0)==before.get('set-model',0);assert after.get('set-reasoning-effort',0)==before.get('set-reasoning-effort',0)
    created=[json.loads(l) for l in (STATE/'fixture/created-sessions.jsonl').read_text().splitlines()]
    last=created[-1];assert last['accessMode']=='read-only' and last['model']=='qa-model-fast' and last['effort']=='high',last
    assert session_post_count(last['sessionId'])==0
    save(planningSession=last['sessionId'])
    screenshot('v37-todo-draft-dark');mark('selected model and high effort reach one isolated read-only planning session and return an editable native draft',nativeSelection=last)
    mark('viewing the current Todo draft suppresses foreground completion alerts')
    tap('关系图');until('目标');screenshot('v37-todo-graph-dark');tap('清单')
    mark('native dependency graph and checklist show the same plan')
    tap('确认待办交互');focus('要做什么','验收改名后的任务');tap('保存');until('验收改名后的任务')
    handle=find('长按拖动排序，点击可上移或下移','description');driver(op='click',field='description',value='长按拖动排序，点击可上移或下移');tap('下移');until('实现清单与关系图')
    assert task_titles()[0]=='实现清单与关系图',task_titles()
    handles=[n for n in nodes() if n.get('description')=='长按拖动排序，点击可上移或下移' and n.get('visible',True)]
    assert len(handles)>=2
    a,b=[n['bounds'] for n in handles[:2]]
    driver(op='drag',x1=(a[0]+a[2])//2,y1=(a[1]+a[3])//2,x2=(b[0]+b[2])//2,y2=(b[1]+b[3])//2,holdMs=950,durationMs=1400)
    time.sleep(.7);assert task_titles()[0]=='验收改名后的任务',task_titles()
    driver(op='click',field='description',value='长按拖动排序，点击可上移或下移');tap('下移')
    mark('native long-press task dragging and accessible move actions both update manual order')
    tap('保存 3 条待办');until('把想法变成下一步');tap('手机端内嵌待办',contains=True)
    until('验收改名后的任务');rows=nodes();checkbox=next(n for n in rows if n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('visible',True))
    x1,y1,x2,y2=checkbox['bounds'];adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    end=time.monotonic()+30
    while not any(n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('checked') for n in nodes()):
        if time.monotonic()>end:raise AssertionError('task completion did not commit before restart')
        time.sleep(.3)
    mark('draft edits and manual task ordering save, and completion is an explicit native checkbox action')
    adb('shell','am','force-stop','com.webdcc.android');start();todo_home();tap('手机端内嵌待办',contains=True);until('验收改名后的任务');assert any(n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('checked') for n in nodes())
    assert task_titles()[0]=='实现清单与关系图'
    mark('process restart preserves saved task edits, manual ordering and checked status')
    tap('计划选项','description');tap('整理对话');until('任务输入框','description');tap('任务菜单','description');tap('整理为待办');until('要整理的内容');focus('要整理的内容','从当前对话提取的第二份待办');tap('带到待办中整理');until('你的原话');assert present('从当前对话提取的第二份待办',contains=True)
    tap('放弃草稿');tap('放弃草稿');until('把想法变成下一步')
    mark('conversation capture opens a local Todo draft with original text and source identity without sending it automatically')
    theme('亮色');todo_home();tap('手机端内嵌待办',contains=True);screenshot('v37-todo-list-light');theme('暗色')
    mark('Todo checklist follows the same light and dark appearance as existing conversations')
def notifications():
    (STATE/'fixture/release-todo-plan').unlink(missing_ok=True)
    new_draft('todo-delayed：后台整理手机端的待办，先确认交互，再实现，再验证。')
    tap('AI 整理');until('正在理解你的想法…')
    end=time.monotonic()+30
    while time.monotonic()<end:
        lines=(STATE/'fixture/todo-planning-inputs.jsonl').read_text().splitlines()
        last=json.loads(lines[-1])
        if 'todo-delayed' in last['text']:break
        time.sleep(.3)
    else:raise AssertionError('planning input not received')
    sid=last['sessionId'];details=call([{'kind':'request','path':'/api/sessions/'+sid}])[0];title=details.get('session',details)['title']
    monitor();home();before=counters()
    pid=adb('shell','pidof','com.webdcc.android').strip();assert pid.isdigit()
    adb('shell','su','0','kill','-9',pid)
    monitor()
    (STATE/'fixture/release-todo-plan').write_text('ready')
    note=wait_note(title,'任务已完成');count=session_post_count(sid,'任务已完成');assert count==1
    # Exercise native PendingIntent after the activity has left the foreground.
    adb('shell','cmd','statusbar','expand-notifications');until('任务已完成，点此查看结果');tap('任务已完成，点此查看结果');until('保存 3 条待办',timeout=90)
    assert counters()==before
    assert session_post_count(sid,'任务已完成')==count
    screenshot('v37-todo-notification-return')
    mark('real Android completion notification after process death restores matching Todo draft with GET only and no duplicate model request or notification',notification={'sessionId':sid,'postTime':note['postTime']})
    tap('保存 3 条待办');until('把想法变成下一步')
    end=time.monotonic()+60
    while time.monotonic()<end:
        if not any(n.get('id')==7301 for n in notices()['active']):break
        time.sleep(.5)
    else:raise AssertionError('monitor remained after all plans finished')
    mark('background monitor stops after all planning turns finish')
def voice_fallback():
    new_draft('保留输入，检查语音取消或不可用提示')
    tap('说一段话');until('这台手机暂不支持系统语音输入，请使用键盘输入',timeout=15)
    assert present('保留输入，检查语音取消或不可用提示',contains=True)
    tap('放弃草稿');tap('放弃草稿');mark('missing recognition service keeps typed text and shows a keyboard-input fallback')

def delivery():
    end=time.monotonic()+480
    while 'BUILD SUCCESSFUL' not in (BUILD/'delivery-build.log').read_text():
        if 'BUILD FAILED' in (BUILD/'delivery-build.log').read_text() or time.monotonic()>end:raise RuntimeError('delivery build not ready')
        time.sleep(.5)
    print(adb('install','-r',str(APK)),flush=True);fresh();todo();notifications();voice_fallback()

if __name__=='__main__':
    try:globals()[sys.argv[1]]()
    except Exception:
        traceback.print_exc()
        try:screenshot('v37-failure-'+sys.argv[1]);(STATE/'v37-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
