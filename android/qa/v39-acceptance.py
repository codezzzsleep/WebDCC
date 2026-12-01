"""3.9 native checks. Two isolated upstream instances; no production connections."""
from pathlib import Path
import sys,json,time,hashlib,importlib.util,traceback,sqlite3,xml.etree.ElementTree as ET
spec=importlib.util.spec_from_file_location('todo_acceptance',Path(__file__).with_name('todo-acceptance.py'))
helper=importlib.util.module_from_spec(spec);sys.modules[spec.name]=helper;spec.loader.exec_module(helper)
from todo_acceptance import *
CHECKS=STATE/'v39-checkpoints.json';DATA=STATE/'v39-state.json'
BASELINE=PROJECT.parent/'baseline-38/WebDCC-Mobile/app/build/outputs/apk/release/app-release.apk'
ORIGINS={'A':'http://127.0.0.1:8927','B':'http://127.0.0.1:8937'}
def mark(name,**evidence):
    rows=json.loads(CHECKS.read_text()) if CHECKS.exists() else []
    rows.append({'name':name,'passed':True,'candidateSha256':hashlib.sha256(APK.read_bytes()).hexdigest(),**evidence})
    CHECKS.write_text(json.dumps(rows,ensure_ascii=False,indent=2));print('PASS',name,flush=True)
def data():return json.loads(DATA.read_text()) if DATA.exists() else {}
def save(**values):DATA.write_text(json.dumps({**data(),**values},ensure_ascii=False,indent=2))
def api(path,body=None,method=None,server='A'):
    return call([{'kind':'request','path':path,'body':body,'method':method,'server':server}])[0]
def cache(server):
    path='/data/user/0/com.webdcc.android/files/mobile-v3/'+hashlib.sha256(ORIGINS[server].encode()).hexdigest()[:24]+'.json'
    return json.loads(adb('shell','su','0','cat',path))
def book():
    root=ET.fromstring(adb('shell','su','0','cat','/data/user/0/com.webdcc.android/shared_prefs/native_connection.xml'))
    return json.loads(next(n.text for n in root if n.attrib.get('name')=='servers_v1'))
def counts(server):
    fixture='fixture-b' if server=='B' else 'fixture'
    c=sqlite3.connect('file:'+str(STATE/fixture/'server/webdcc.db')+'?mode=ro',uri=True)
    rows=dict(c.execute('select op,count(*) from command_journal group by op').fetchall());c.close();return rows
def switch(server):
    if not present('切换服务器','description'):home_page()
    tap('切换服务器','description');until('服务器')
    tap(ORIGINS[server])
    if not present('连接与设置','description'):home_page()
    until('连接与设置','description',timeout=90)
    until('Harbor Tasks' if server=='B' else 'Orbit Notes',timeout=90)
def rename(server,name):
    home_page();tap('切换服务器','description');tap('服务器选项：'+default_name(server),'description');tap('重命名');focus('名称',name);tap('保存');back()
def default_name(server):return {'A':'127.0.0.1:8927','B':'127.0.0.1:8937'}[server]
def bind_second():
    home_page();tap('切换服务器','description');tap('添加服务器');until('完整 token 启动链接','description')
    driver(op='setText',locatorField='description',locatorValue='完整 token 启动链接',text=ORIGINS['B']+'/?token=mobile-qa-token-b')
    hide_keyboard();scroll_up();focus('电脑 IP 或服务地址',ORIGINS['B']);scroll_up();tap('连接并自动绑定');until('Harbor Tasks',timeout=90)
    b=book();assert len(b['servers'])==2 and b['active']==ORIGINS['B'];assert b['servers'][0]['cookie']!=b['servers'][1]['cookie']
    assert all('token' not in v.get('address','') for v in b['servers'])
    rename('A','开发机');rename('B','备用机');switch('A');switch('B')
    tap('切换服务器','description');until('开发机');until('备用机');screenshot('v39-servers-dark');back()
    mark('two distinct encrypted bindings coexist, can be named and switch without login')
def upgrade():
    call([{'kind':'adb','args':['uninstall','com.webdcc.android'],'check':False}]);adb('install',str(BASELINE));start();bind()
    seed=call([{'kind':'seed-sort'}])[0];home_page();tap('同步任务','description');tap('对话排序：最近更新','description');tap('手动排序')
    driver(op='click',field='description',value='拖动排序：',contains=True);tap('向下移动')
    theme('亮色');new_draft('升级后保留的原始待办，不能丢失');hide_keyboard();home();adb('shell','am','force-stop','com.webdcc.android')
    old=cache('A');save(orderA=old['conversationOrders'],seed=seed)
    adb('install','-r',str(APK));start();until('连接与设置','description',timeout=90);until('对话排序：手动排序','description')
    assert cache('A')['conversationOrders']==old['conversationOrders'];assert len(book()['servers'])==1
    tap('连接与设置','description');assert present('亮色',contains=True);back()
    todo_home();tap('继续未保存的草稿');until('升级后保留的原始待办，不能丢失');screenshot('v39-upgrade-light')
    mark('actual 3.8 versionCode 12 to 13 upgrade preserves encrypted login, light theme, exact manual order and Todo draft')
    tap('放弃草稿');tap('放弃草稿');theme('暗色')
def archives():
    switch('A');fixture=STATE/'fixture';p=fixture/'archive-project';p.mkdir(exist_ok=True)
    result=api('/api/workspaces',{'name':'旧项目归档测试','path':str(p)});wid=result.get('workspace',result)['id']
    api('/api/workspaces/'+wid,{'archived':True},'PATCH')
    home_page();tap('同步任务','description');tap('选择项目','description');until('使用中',contains=True)
    assert not present('旧项目归档测试');assert not present('恢复项目');screenshot('v39-projects-active-dark')
    tap('已归档',contains=True);until('旧项目归档测试');assert not present('恢复项目');screenshot('v39-projects-archived-dark')
    tap('项目选项：旧项目归档测试','description');tap('恢复到使用中');until('没有已归档项目');tap('使用中',contains=True);until('旧项目归档测试');screenshot('v39-projects-restored-dark');back()
    rows=api('/api/workspaces');rows=rows.get('workspaces',rows) if isinstance(rows,dict) else rows
    assert next(v for v in rows if v['id']==wid).get('archived',False) is False
    mark('native project picker defaults to active only; archive tab uses compact overflow restore and real upstream PATCH')
def draft(server,text):
    switch(server);tap('新任务','description');until('任务输入框','description');driver(op='setText',locatorField='description',locatorValue='任务输入框',text=text);hide_keyboard()
def isolation():
    draft('A','开发机独立聊天草稿');switch('B');assert not present('开发机独立聊天草稿');tap('新任务','description');until('任务输入框','description')
    driver(op='setText',locatorField='description',locatorValue='任务输入框',text='备用机独立聊天草稿');hide_keyboard()
    new_draft('备用机独立待办原话');switch('A');todo_home();assert not present('继续未保存的草稿');new_draft('开发机独立待办原话')
    switch('B');todo_home();tap('继续未保存的草稿');until('备用机独立待办原话');switch('A');todo_home();tap('继续未保存的草稿');until('开发机独立待办原话')
    adb('shell','am','force-stop','com.webdcc.android');start();switch('B');tap('新任务','description');until('备用机独立聊天草稿');switch('A');tap('新任务','description');until('开发机独立聊天草稿')
    assert cache('A')['conversationOrders']==data()['orderA'];assert cache('B')['conversationOrders']!={**data()['orderA']}
    assert book()['active']==ORIGINS['A'];screenshot('v39-isolated-chat-draft')
    mark('chat drafts, Todo drafts and exact server-specific conversation order remain isolated through switches and cold launch')
def notifications():
    def task(server,title,text):
        root='fixture-b' if server=='B' else 'fixture'
        c=sqlite3.connect('file:'+str(STATE/root/'server/webdcc.db')+'?mode=ro',uri=True)
        row=c.execute('select id from sessions where title=? limit 1',(title,)).fetchone();c.close()
        return {'id':row[0],'title':title} if row else call([{'kind':'create','title':title,'text':text,'server':server}])[0]
    switch('A');a=task('A','开发机完成测试','notify-multi-a');tap('同步任务','description');tap('进行中');until(a['title']);monitor()
    switch('B');b=task('B','备用机完成测试','notify-multi-b');tap('同步任务','description');until(b['title']);monitor();home()
    before={s:counts(s) for s in ORIGINS};call([{'kind':'release','name':'notify-multi-a','server':'A'}]);note=wait_note('开发机 · '+a['title'],'任务已完成',timeout=120)
    assert note['tag'].endswith(':'+a['id'])
    adb('shell','cmd','statusbar','expand-notifications');until('开发机 · '+a['title'],timeout=40);screenshot('v39-server-notification');tap('开发机 · '+a['title']);until('任务输入框','description',timeout=90);until(a['title']);until('开发机')
    assert book()['active']==ORIGINS['A'];assert {s:counts(s) for s in ORIGINS}==before
    assert sum(n.get('id')==7302 and n.get('tag')==note['tag'] for n in notices()['history'])==1
    screenshot('v39-notification-correct-server');mark('inactive server completion posts one actual named Android alert; tap switches origin and opens exact conversation using GET only')
    home();call([{'kind':'release','name':'notify-multi-b','server':'B'}]);note_b=wait_note('备用机 · '+b['title'],'任务已完成',timeout=120)
    assert note_b['tag'].endswith(':'+b['id'])
    adb('shell','cmd','statusbar','expand-notifications');until('备用机 · '+b['title']);tap('备用机 · '+b['title']);until(b['title'],timeout=90);until('备用机');assert book()['active']==ORIGINS['B']
    assert {s:counts(s) for s in ORIGINS}==before;assert sum(n.get('id')==7302 and n.get('tag')==note_b['tag'] for n in notices()['history'])==1
    mark('second server completion remains independent and its own PendingIntent switches back without creating any command')
def offline():
    switch('B');before=counts('B');call([{'kind':'signal','signal':'SIGSTOP','server':'A'}])
    try:
        tap('同步任务','description');until('Harbor Tasks');tap('新任务','description');until('备用机独立聊天草稿');assert counts('B')==before
        screenshot('v39-other-server-offline');mark('one stopped upstream does not prevent the other server loading its native draft')
    finally:call([{'kind':'signal','signal':'SIGCONT','server':'A'}])
def remove():
    switch('B');home_page();tap('切换服务器','description');tap('服务器选项：开发机','description');tap('移除绑定');tap('移除绑定');until('连接与设置','description');assert len(book()['servers'])==1 and book()['active']==ORIGINS['B']
    assert cache('A')['drafts'];assert cache('A')['conversationOrders']==data()['orderA'];mark('removing an inactive binding preserves the other binding and removed-server draft/order files')
def finish():
    home();end=time.monotonic()+80
    while True:
        services=adb('shell','dumpsys','activity','services','com.webdcc.android')
        if 'TaskMonitorService' not in services and 'TodoDirectService' not in services:break
        assert time.monotonic()<end,'service remained after completed tasks';time.sleep(.5)
    (STATE/'v39-services-finished.txt').write_text(services);log=adb('logcat','-d','-v','threadtime');(STATE/'v39-runtime-log.txt').write_text(log)
    assert not ('FATAL EXCEPTION' in log and 'Process: com.webdcc.android,' in log)
    (STATE/'v39-notification-events.json').write_text(json.dumps(notices(),ensure_ascii=False,indent=2));mark('no observed app AndroidRuntime fatal exception; idle monitor and direct-model service have stopped')
if __name__=='__main__':
    try:
        for name in sys.argv[1:]:globals()[name]()
    except Exception:
        traceback.print_exc()
        try:screenshot('v39-failure');(STATE/'v39-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
