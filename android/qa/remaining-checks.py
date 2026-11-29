"""Finish the two checks interrupted by environment reset; controlled fixture only."""
from pathlib import Path
import json,sys,time,traceback
sys.path.insert(0,str(Path(__file__).parent))
import importlib.util
spec=importlib.util.spec_from_file_location('todo_checks',Path(__file__).with_name('todo-acceptance.py'))
t=importlib.util.module_from_spec(spec);sys.modules['todo_checks']=t;spec.loader.exec_module(t)
from todo_checks import *

def run():
    if '--resume-saved' in sys.argv:
        todo_home();tap('手机端内嵌待办',contains=True)
    else:
        print(adb('install','-r',str(APK)),flush=True)
        fresh()
        new_draft('整理成三个待办：先确认交互，再实现清单与关系图，最后验证。')
        tap('AI 整理');until('保存 3 条待办',timeout=90)
        records=[json.loads(line) for line in (STATE/'fixture/created-sessions.jsonl').read_text().splitlines()]
        sid=records[-1]['sessionId'];assert session_post_count(sid)==0
        tap('保存 3 条待办');until('把想法变成下一步');tap('手机端内嵌待办',contains=True)
    until('确认待办交互')
    checkbox=next(n for n in nodes() if n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('visible',True))
    if not checkbox.get('checked'):
        x1,y1,x2,y2=checkbox['bounds'];adb('shell','input','tap',str((x1+x2)//2),str((y1+y2)//2))
    end=time.monotonic()+30
    while not any(n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('checked') for n in nodes()):
        if time.monotonic()>end:raise AssertionError('task completion did not commit before restart')
        time.sleep(.3)
    adb('shell','am','force-stop','com.webdcc.android');todo_home();tap('手机端内嵌待办',contains=True);until('确认待办交互')
    assert any(n.get('class')=='android.widget.CheckBox' and n.get('clickable') and n.get('checked') for n in nodes())
    mark('saved Todo and completion survive a real process stop and cold start')
    screenshot('v37-restart-preserved')
    notifications()
    voice_fallback()
    services=adb('shell','dumpsys','activity','services','com.webdcc.android')
    (STATE/'v37-services-finished.txt').write_text(services)
    assert '.TaskMonitorService' not in services
    mark('Android reports no remaining TaskMonitorService after the finished plans')
    records=[json.loads(line) for line in (STATE/'fixture/created-sessions.jsonl').read_text().splitlines()]
    assert records[0]['accessMode']=='read-only' and session_post_count(records[0]['sessionId'])==0
    mark('the visible Todo plan used read-only planning and produced no foreground completion alert')
    (STATE/'v37-final-notifications.json').write_text(json.dumps(notices(),ensure_ascii=False,indent=2))
    log=adb('shell','logcat','-d','-v','threadtime','AndroidRuntime:E','*:S')
    (STATE/'v37-runtime-log.txt').write_text(log)
    assert 'FATAL EXCEPTION' not in log
    mark('no AndroidRuntime fatal exception observed during the final isolated checks')

if __name__=='__main__':
    try:run()
    except Exception:
        traceback.print_exc()
        try:screenshot('v37-remaining-failure');(STATE/'v37-remaining-failure-ui.json').write_text(json.dumps(dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
