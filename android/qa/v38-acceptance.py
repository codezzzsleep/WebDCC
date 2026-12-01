"""3.8 native release checks. Only local controlled endpoints and synthetic keys."""
from pathlib import Path
import sys,json,time,hashlib,importlib.util,traceback,os
spec=importlib.util.spec_from_file_location('todo_acceptance',Path(__file__).with_name('todo-acceptance.py'))
helper=importlib.util.module_from_spec(spec);sys.modules[spec.name]=helper;spec.loader.exec_module(helper)
from todo_acceptance import *
CHECKS=STATE/'v38-checkpoints.json'
DATA=STATE/'v38-state.json'
BASELINE=PROJECT.parent/'baseline-37/WebDCC-Mobile/app/build/outputs/apk/release/app-release.apk'
def mark(name,**evidence):
    rows=json.loads(CHECKS.read_text()) if CHECKS.exists() else []
    rows.append({'name':name,'passed':True,'candidateSha256':hashlib.sha256(APK.read_bytes()).hexdigest(),**evidence})
    CHECKS.write_text(json.dumps(rows,ensure_ascii=False,indent=2));print('PASS',name,flush=True)
def save(**values):DATA.write_text(json.dumps({**data(),**values},ensure_ascii=False,indent=2))
def data():return json.loads(DATA.read_text()) if DATA.exists() else {}
def reveal(label,field='text'):
    for direction in (False,True):
        for _ in range(9):
            if present(label,field):return
            driver(op='scroll',backward=direction)
    until(label,field)
def fill(label,text):reveal(label);focus(label,text)
def requests():
    p=STATE/'fixture/direct/requests.jsonl'
    return [json.loads(s) for s in p.read_text().splitlines()] if p.exists() else []
def setup_model(protocol='OpenAI',model='qa-openai',effort='',advanced=False):
    todo_home();tap('待办模型与思考','description');until('待办模型')
    tap('使用自定义接口');tap(protocol+' 兼容')
    if not requests() or not present('http://127.0.0.1:8928/v1'):
        fill('接口地址','http://127.0.0.1:8928/v1');fill('API Key','qa-direct-key')
    fill('模型名称',model)
    if effort or advanced:
        reveal('高级参数：思考与输出');tap('高级参数：思考与输出')
        if effort:fill('思考强度（可选）',effort)
        if protocol=='Anthropic' and advanced:
            reveal('指定预算');tap('指定预算');fill('思考预算 Token','2048')
    screenshot('v38-model-'+protocol.lower());tap('保存模型设置');until('把想法变成下一步')
def discard():
    if not present('放弃草稿'):return
    tap('放弃草稿');tap('放弃草稿');until('把想法变成下一步')
def fresh():
    adb('install','-r',str(APK));adb('shell','pm','clear','com.webdcc.android');start();until('完整 token 启动链接','description',timeout=90)
    screenshot('v38-generic-dark');bind()
    mark('fresh generic dark startup and full native link binding')
def upgrade():
    if os.environ.get('WEBDCC_QA_RESUME_BASELINE')!='1':
        call([{'kind':'adb','args':['uninstall','com.webdcc.android'],'check':False}]);adb('install',str(BASELINE))
    start();bind()
    seed=call([{'kind':'seed-sort'}])[0];home_page();tap('同步任务','description')
    tap('对话排序：最近更新','description');tap('手动排序');until('对话排序：手动排序','description')
    driver(op='click',field='description',value='拖动排序：',contains=True);tap('向下移动')
    theme('亮色');new_draft('升级保留的待办原话，尚未提交模型');hide_keyboard();home()
    adb('shell','am','force-stop','com.webdcc.android')
    cache='/data/user/0/com.webdcc.android/files/mobile-v3/'+hashlib.sha256(b'http://127.0.0.1:8927').hexdigest()[:24]+'.json'
    raw=json.loads(adb('shell','su','0','cat',cache));order=raw['conversationOrders']
    raw['threads']=[{'id':'synthetic-large-cache','events':[{'text':'x'*(9*1024*1024)}]}]
    big=STATE/'synthetic-large-cache.json';big.write_text(json.dumps(raw,ensure_ascii=False))
    adb('push',str(big),'/data/local/tmp/large-cache.json');adb('shell','su','0','cp','/data/local/tmp/large-cache.json',cache)
    assert int(adb('shell','su','0','stat','-c','%s',cache).strip())>8*1024*1024
    adb('install','-r',str(APK));start();until('连接与设置','description',timeout=90)
    until('对话排序：手动排序','description');after=json.loads(adb('shell','su','0','cat',cache));assert after['conversationOrders']==order
    tap('连接与设置','description');assert present('亮色',contains=True);back();todo_home();tap('继续未保存的草稿');until('升级保留的待办原话，尚未提交模型')
    screenshot('v38-upgrade-light');mark('versionCode 11 to 12 retains encrypted binding, explicit light theme, exact conversation order and Todo draft through a 9 MiB legacy history cache',cacheBytes=big.stat().st_size)
    discard();theme('暗色')
def protocols():
    setup_model(effort='high');before=counters();n=len(requests());new_draft('先确认自定义模型，再实现清单和关系图，最后验证后台通知。');tap('AI 整理');until('保存 3 条待办',timeout=100)
    r=requests();assert len(r)==n+1;last=r[-1];assert last['path']=='/v1/chat/completions';h={k.lower():v for k,v in last['headers'].items()};assert h.get('authorization')=='Bearer qa-direct-key' and 'cookie' not in h
    assert last['body']['model']=='qa-openai' and last['body']['reasoning_effort']=='high' and last['body']['stream'] is False
    assert counters()==before
    screenshot('v38-openai-draft-dark');tap('关系图');until('目标');screenshot('v38-direct-graph-dark');tap('清单');tap('保存 3 条待办');until('把想法变成下一步')
    tap('自定义模型待办');until('确认自定义模型');rows=nodes();check=next(n for n in rows if n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('visible',True));x1,y1,x2,y2=check['bounds'];adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    until_checked();adb('shell','am','force-stop','com.webdcc.android');start();todo_home();tap('自定义模型待办');until_checked()
    mark('OpenAI native configuration sends one isolated correctly authenticated request with reasoning, no WebDCC commands, and saved checklist completion survives cold launch')
    setup_model('Anthropic','qa-anthropic',advanced=True);before=counters();n=len(requests());new_draft('使用 Anthropic 格式整理任务，不把思考块作为结果。');tap('AI 整理');until('保存 3 条待办',timeout=100)
    last=requests()[-1];assert len(requests())==n+1 and last['path']=='/v1/messages';h={k.lower():v for k,v in last['headers'].items()};assert h['x-api-key']=='qa-direct-key' and h['anthropic-version']=='2023-06-01' and 'cookie' not in h
    assert last['body']['model']=='qa-anthropic' and last['body']['thinking']=={'type':'enabled','budget_tokens':2048};assert counters()==before
    screenshot('v38-anthropic-result');mark('Anthropic native configuration sends Messages headers, version, model and thinking budget; ignores reasoning blocks and validates the Todo text')
    discard()
def until_checked():
    end=time.monotonic()+30
    while time.monotonic()<end:
        if any(n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('checked') for n in nodes()):return
        time.sleep(.3)
    raise AssertionError('completion not committed')
def failure():
    setup_model(model='qa-error');new_draft('接口失败时必须保留这段原话');n=len(requests());tap('AI 整理');until('继续查看整理结果',timeout=90)
    root=dump();visible=json.dumps(labels(root),ensure_ascii=False);assert '401' in visible and 'qa-direct-key' not in visible;assert '接口失败时必须保留这段原话' in visible
    tap('继续查看整理结果');until('继续查看整理结果');assert len(requests())==n+1
    adb('shell','am','force-stop','com.webdcc.android');start();todo_home();tap('继续未保存的草稿');until('继续查看整理结果');visible=json.dumps(labels(),ensure_ascii=False);assert '401' in visible and 'qa-direct-key' not in visible
    screenshot('v38-api-error');mark('HTTP 401 remains visible with original input after cold launch, API key is redacted and Continue never repeats the POST')
    files=adb('shell','su','0','ls','-R','/data/user/0/com.webdcc.android/files/todo-direct-v1');assert 'settings.sec' in files
    raw=adb('shell','su','0','cat','/data/user/0/com.webdcc.android/files/todo-direct-v1/settings.sec');assert 'qa-direct-key' not in raw
    mark('custom model secret is stored in encrypted Android files rather than plaintext settings')
    discard()
def notifications():
    (STATE/'fixture/direct/release').unlink(missing_ok=True)
    setup_model(model='qa-delayed');new_draft('直接接口后台完成提醒');n=len(requests());tap('AI 整理');until('正在理解你的想法…');home()
    end=time.monotonic()+40
    while len(requests())==n:
        assert time.monotonic()<end;time.sleep(.4)
    assert any(v.get('id')==7401 for v in notices()['active'])
    (STATE/'fixture/direct/release').write_text('ready');note=wait_note('待办 · qa-delayed','点此确认保存',timeout=100)
    adb('shell','cmd','statusbar','expand-notifications');until('待办已整理好，点此确认保存');tap('待办已整理好，点此确认保存');until('保存 3 条待办',timeout=90)
    assert len(requests())==n+1
    assert sum(v.get('id')==7302 and v.get('tag')==note['tag'] for v in notices()['history'])==1
    end=time.monotonic()+30
    while any(v.get('id')==7401 for v in notices()['active']):
        assert time.monotonic()<end;time.sleep(.3)
    screenshot('v38-direct-notification-return');mark('actual Android direct-model completion alert opens matching draft, is posted once and foreground service stops')
    discard()
def recovery():
    (STATE/'fixture/direct/release').unlink(missing_ok=True);setup_model(model='qa-delayed-recovery');new_draft('进程中断后不能自动重发');n=len(requests());tap('AI 整理');until('正在理解你的想法…');home()
    end=time.monotonic()+30
    while len(requests())==n:
        assert time.monotonic()<end;time.sleep(.3)
    pid=adb('shell','pidof','com.webdcc.android').strip();assert pid.isdigit();adb('shell','su','0','kill','-9',pid)
    note=wait_note('待办 · qa-delayed-recovery','点此查看',timeout=100)
    adb('shell','cmd','statusbar','expand-notifications');until('待办整理结果尚未确认，点此查看');tap('待办整理结果尚未确认，点此查看');until('继续查看整理结果',timeout=90)
    tap('继续查看整理结果');until('继续查看整理结果');assert len(requests())==n+1
    assert present('进程中断后不能自动重发');screenshot('v38-unknown-outcome');mark('Android process death preserves uncertain direct request, alerts the original draft and never silently replays the model POST')
    (STATE/'fixture/direct/release').write_text('ready');discard()
def webdcc():
    todo_home();tap('待办模型与思考','description');tap('使用 WebDCC 模型');tap('保存模型设置');until('把想法变成下一步')
    new_draft('仍然支持使用 WebDCC 整理待办');before=counters();tap('AI 整理');until('保存 3 条待办',timeout=100);after=counters()
    assert after.get('create-session',0)==before.get('create-session',0)+1 and after.get('send',0)==before.get('send',0)+1
    last=json.loads((STATE/'fixture/created-sessions.jsonl').read_text().splitlines()[-1]);assert last['accessMode']=='read-only'
    mark('existing WebDCC planning remains functional against pinned latest upstream and uses one read-only planning conversation');discard()
def permission35():
    setup_model(model='qa-openai-permission');new_draft('拒绝通知权限仍可整理');tap('AI 整理')
    until("Don't allow",timeout=40);tap("Don't allow");until('保存 3 条待办',timeout=100)
    assert 'android.permission.POST_NOTIFICATIONS: granted=false' in adb('shell','dumpsys','package','com.webdcc.android')
    mark('Android 15 notification denial does not prevent direct model planning or crash the dataSync foreground service');discard()
    home_page();tap('连接与设置','description');tap('任务通知');tap('允许系统通知');until('Allow',timeout=40);tap('Allow');until('系统通知设置');back()
    assert 'android.permission.POST_NOTIFICATIONS: granted=true' in adb('shell','dumpsys','package','com.webdcc.android')
    notifications();mark('Android 15 notification permission regrant enables actual background completion and PendingIntent return')
def stopturn():
    home_page();task=create('notify-stop38','3.8 停止轮次校验');tap('同步任务','description');reveal_task(task['title']);tap(task['title']);until('停止当前任务','description',timeout=70)
    tap('停止当前任务','description');until('这一轮已停止。你可以继续补充要求。',timeout=70)
    connection=sqlite3.connect('file:'+str(STATE/'fixture/server/webdcc.db')+'?mode=ro',uri=True)
    row=connection.execute("select payload,result from command_journal where op='interrupt' and session_id=? order by updated_at desc limit 1",(task['id'],)).fetchone();connection.close();assert row
    payload=json.loads(row[0]);assert payload.get('expectedTurnId') and payload.get('createdAt')
    assert payload['sessionId']==task['id'];(STATE/'v38-stop-command.json').write_text(json.dumps(payload,ensure_ascii=False,indent=2))
    screenshot('v38-turn-bound-stop');mark('native Stop sends the observed expectedTurnId and timestamp and stops only the active controlled turn',sessionId=task['id'],expectedTurnId=payload['expectedTurnId'])
def finish():
    home();log=adb('logcat','-d','-v','threadtime');(STATE/'v38-runtime-log.txt').write_text(log)
    assert 'FATAL EXCEPTION' not in log or 'Process: com.webdcc.android,' not in log
    end=time.monotonic()+60
    while True:
        services=adb('shell','dumpsys','activity','services','com.webdcc.android')
        if ('TodoDirectService' not in services and 'TaskMonitorService' not in services) or time.monotonic()>end:break
        time.sleep(.5)
    (STATE/'v38-services-finished.txt').write_text(services)
    assert 'TodoDirectService' not in services and 'TaskMonitorService' not in services
    (STATE/'v38-final-notifications.json').write_text(json.dumps(notices(),ensure_ascii=False,indent=2))
    mark('no observed production AndroidRuntime fatal exception and both task services have shut down')
if __name__=='__main__':
    try:
        for name in sys.argv[1:]:globals()[name]()
    except Exception:
        traceback.print_exc()
        try:screenshot('v38-failure');(STATE/'v38-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
