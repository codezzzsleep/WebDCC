"""Additional native checks: inactive-server Todo routing and local login expiry."""
from pathlib import Path
import importlib.util,sys,json,time,traceback,xml.etree.ElementTree as ET
spec=importlib.util.spec_from_file_location('v39_checks',Path(__file__).with_name('v39-acceptance.py'))
q=importlib.util.module_from_spec(spec);sys.modules[spec.name]=q;spec.loader.exec_module(q)
def rebind_a():
    q.home_page();q.tap('切换服务器','description');q.tap('添加服务器');q.until('完整 token 启动链接','description')
    q.driver(op='setText',locatorField='description',locatorValue='完整 token 启动链接',text=q.ORIGINS['A']+'/?token=mobile-qa-token')
    q.hide_keyboard();q.scroll_up();q.focus('电脑 IP 或服务地址',q.ORIGINS['A']);q.scroll_up();q.tap('连接并自动绑定');q.until('Orbit Notes',timeout=90)
    assert len(q.book()['servers'])==2;q.rename('A','开发机')
def todo():
    rebind_a();q.todo_home();q.tap('继续未保存的草稿');q.until('你的原话')
    q.focus('你的原话','todo-delayed：跨服务器后台整理待办，并且通知要回到这份草稿')
    for _ in range(4):
        if q.present('AI 整理'):break
        q.driver(op='scroll')
    q.tap('AI 整理');q.until('正在理解你的想法…')
    end=time.monotonic()+60;sid=None
    while time.monotonic()<end:
        f=q.STATE/'fixture/todo-planning-inputs.jsonl'
        if f.exists():
            row=json.loads(f.read_text().splitlines()[-1])
            if '跨服务器后台整理待办' in row['text']:sid=row['sessionId'];break
        time.sleep(.3)
    assert sid;q.monitor();q.switch('B');q.home()
    detail=q.api('/api/sessions/'+sid);title=detail.get('session',detail)['title'];before={s:q.counts(s) for s in q.ORIGINS}
    (q.STATE/'fixture/release-todo-plan').write_text('ready')
    note=q.wait_note('开发机 · '+title,'任务已完成',timeout=120)
    q.adb('shell','cmd','statusbar','expand-notifications');q.until('任务已完成，点此查看结果');q.tap('任务已完成，点此查看结果')
    q.until('保存 3 条待办',timeout=100);q.until('开发机');assert q.book()['active']==q.ORIGINS['A']
    assert {s:q.counts(s) for s in q.ORIGINS}==before
    assert sum(n.get('id')==7302 and n.get('tag')==note['tag'] for n in q.notices()['history'])==1
    q.screenshot('v39-inactive-server-todo-return');q.tap('保存 3 条待办')
    q.mark('inactive-server WebDCC Todo completion switches back to its matching editable draft with GET only and one alert',sessionId=sid)
def expiry():
    q.home();q.adb('shell','am','force-stop','com.webdcc.android')
    path='/data/user/0/com.webdcc.android/shared_prefs/native_connection.xml';raw=q.adb('shell','su','0','cat',path)
    root=ET.fromstring(raw);node=next(v for v in root if v.attrib.get('name')=='servers_v1');book=json.loads(node.text)
    book['active']=q.ORIGINS['B']
    for server in book['servers']:
        if server['origin']==q.ORIGINS['A']:server['expires']=0
    node.text=json.dumps(book);test=q.STATE/'synthetic-expired-profile.xml';test.write_bytes(ET.tostring(root,encoding='utf-8',xml_declaration=True))
    original=q.STATE/'synthetic-profile-before-expiry.xml';original.write_text(raw)
    def install(file):
        q.adb('push',str(file),'/data/local/tmp/native-connection-test.xml');q.adb('shell','su','0','cp','/data/local/tmp/native-connection-test.xml',path)
    install(test)
    try:
        q.start();q.until('Harbor Tasks',timeout=90);q.tap('切换服务器','description');q.until('需要更新连接');q.until('当前使用 · 已连接',timeout=80);q.screenshot('v39-one-profile-expired');q.back()
        q.switch('A');q.until('登录已过期，重新绑定后继续');q.switch('B');q.until('Harbor Tasks')
        b=q.book();assert next(v for v in b['servers'] if v['origin']==q.ORIGINS['B'])['expires']>int(time.time()*1000)
        q.mark('expiring only one saved profile preserves the other login and both caches; expired server remains readable with a rebind entry',expirySource='isolated test edits the saved expiry, not a production auth rotation')
    finally:
        q.adb('shell','am','force-stop','com.webdcc.android');install(original);q.start()
if __name__=='__main__':
    try:
        for name in sys.argv[1:]:globals()[name]()
        q.finish()
    except Exception:
        traceback.print_exc()
        try:q.screenshot('v39-cross-todo-failure')
        except Exception:pass
        raise
