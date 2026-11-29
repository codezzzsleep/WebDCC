"""Android13+ actual permission denial/regrant on the exact 3.9 release."""
from pathlib import Path
import sys,importlib.util,json,traceback,time

def module(name,file):
    spec=importlib.util.spec_from_file_location(name,Path(__file__).with_name(file))
    m=importlib.util.module_from_spec(spec);sys.modules[name]=m;spec.loader.exec_module(m);return m
v38=module('v38_checks','v38-acceptance.py');v39=module('v39_checks','v39-acceptance.py')
v38.mark=v39.mark
original_new_draft=v38.new_draft

def new_draft(text):
    original_new_draft(text)
    for _ in range(4):
        if v38.present('AI 整理'):return
        v38.driver(op='scroll')
v38.new_draft=new_draft

def permission_button(allow):
    expected='allow' if allow else "don't allow";end=time.monotonic()+50
    while time.monotonic()<end:
        for node in v38.nodes():
            text=node.get('text','')
            if node.get('class')=='android.widget.Button' and text.replace('’',"'").replace('‘',"'").casefold()==expected:
                v38.tap(text);return
        time.sleep(.3)
    raise AssertionError('system permission button: '+expected)

def permission():
    permission_button(False);v38.until('保存 3 条待办',timeout=100)
    assert 'android.permission.POST_NOTIFICATIONS: granted=false' in v38.adb('shell','dumpsys','package','com.webdcc.android')
    v38.screenshot('v39-android15-permission-denied-result')
    v39.mark('Android15 denies POST_NOTIFICATIONS while the native direct-model plan still completes and its dataSync service does not crash')
    v38.discard();v38.home_page();v38.tap('连接与设置','description');v38.tap('任务通知');v38.tap('允许系统通知');permission_button(True);v38.until('系统通知设置');v38.back()
    assert 'android.permission.POST_NOTIFICATIONS: granted=true' in v38.adb('shell','dumpsys','package','com.webdcc.android')
    notification()
    v39.mark('Android15 notification regrant enables an actual background completion alert and correct draft PendingIntent return')

def notification(resume=False):
    if not resume:
        (v38.STATE/'fixture/direct/release').unlink(missing_ok=True)
        v38.setup_model(model='qa-delayed');new_draft('直接接口后台完成提醒');count=len(v38.requests());v38.tap('AI 整理');v38.until('正在理解你的想法…');v38.home()
        end=time.monotonic()+50
        while len(v38.requests())==count:
            if time.monotonic()>end:raise AssertionError('direct request not received')
            time.sleep(.3)
        count+=1
        end=time.monotonic()+45
        while not any(n.get('id')==7401 for n in v38.notices()['active']):
            if time.monotonic()>end:raise AssertionError('direct foreground notification not delivered')
            time.sleep(.4)
        (v38.STATE/'fixture/direct/release').write_text('ready')
    else:count=len(v38.requests())
    note=v38.wait_note('待办 · qa-delayed','点此确认保存',timeout=100)
    v38.adb('shell','cmd','statusbar','expand-notifications');v38.until('待办已整理好，点此确认保存');v38.tap('待办已整理好，点此确认保存');v38.until('保存 3 条待办',timeout=100)
    assert len(v38.requests())==count
    assert sum(n.get('id')==7302 and n.get('tag')==note['tag'] for n in v38.notices()['history'])==1
    end=time.monotonic()+40
    while any(n.get('id')==7401 for n in v38.notices()['active']):
        if time.monotonic()>end:raise AssertionError('direct foreground service did not stop')
        time.sleep(.4)
    v38.screenshot('v39-android15-direct-notification-return')
    v39.mark('Android15 actual direct-model background completion alert opens its original draft once without another model POST and its foreground service stops')
    v38.discard()

if __name__=='__main__':
    try:
        gate=v38.STATE/'wait-for-build'
        if gate.exists():
            build=Path(gate.read_text().strip());end=time.monotonic()+700
            while not build.exists() or 'BUILD SUCCESSFUL' not in build.read_text():
                if build.exists() and 'BUILD FAILED' in build.read_text():raise RuntimeError('release build failed')
                if time.monotonic()>end:raise TimeoutError('release build')
                time.sleep(1)
        v38.adb('shell','wm','dismiss-keyguard')
        if v38.present("Quickstep isn't responding") or v38.present("System UI isn't responding"):v38.tap('Wait')
        if '--resume-notification' in sys.argv:
            notification(resume=True);v39.mark('Android15 notification regrant enables actual background completion and correct draft return');v39.finish();sys.exit(0)
        if '--resume-permission' not in sys.argv:
            v38.fresh();v38.setup_model(model='qa-openai-permission');new_draft('拒绝通知权限仍可整理');v38.tap('AI 整理')
        permission();v39.finish()
    except Exception:
        traceback.print_exc()
        try:
            v38.screenshot('v39-modern-failure');(v38.STATE/'v39-modern-failure-ui.json').write_text(json.dumps(v38.dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
