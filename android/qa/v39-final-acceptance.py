"""Final binary: real legacy upgrade, repair regression, two-server native flows."""
from pathlib import Path
import sys,importlib.util,json,time,traceback,xml.etree.ElementTree as ET
spec=importlib.util.spec_from_file_location('v39_checks',Path(__file__).with_name('v39-acceptance.py'))
q=importlib.util.module_from_spec(spec);sys.modules[spec.name]=q;spec.loader.exec_module(q)
def upgrade_and_repair():
    q.adb('shell','am','force-stop','com.webdcc.android')
    # This isolated userdebug emulator permits a signed downgrade. Remove only
    # the unsupported new registry, retaining the genuine legacy ciphertext/key.
    q.adb('install','-r','-d',str(q.BASELINE))
    path='/data/user/0/com.webdcc.android/shared_prefs/native_connection.xml'
    root=ET.fromstring(q.adb('shell','su','0','cat',path))
    for child in list(root):
        if child.attrib.get('name')=='servers_v1':root.remove(child)
    legacy=q.STATE/'synthetic-legacy-vault.xml';legacy.write_bytes(ET.tostring(root,encoding='utf-8',xml_declaration=True))
    q.adb('push',str(legacy),'/data/local/tmp/legacy-vault.xml');q.adb('shell','su','0','cp','/data/local/tmp/legacy-vault.xml',path)
    q.start();q.until('连接与设置','description',timeout=90);q.until('Orbit Notes')
    assert 'versionCode=12' in q.adb('shell','dumpsys','package','com.webdcc.android')
    q.home();q.adb('shell','am','force-stop','com.webdcc.android');before=q.cache('A')
    q.adb('install','-r',str(q.APK));q.start();q.until('切换服务器','description',timeout=90);q.until('Orbit Notes');q.tap('进行中')
    q.until('开发机完成测试',timeout=90);assert len(q.book()['servers'])==1
    after=q.cache('A');assert after['conversationOrders']==before['conversationOrders'];assert after['drafts']==before['drafts']
    q.screenshot('v39-final-title-repair');q.todo_home();q.tap('继续未保存的草稿');q.until('开发机独立待办原话')
    q.mark('final versionCode 12 to 13 upgrade migrates legacy ciphertext with original device key, retains exact draft/order/Todo data and repairs the previously missing real task title',legacySetup='signed userdebug downgrade; only the new servers_v1 key is removed, old 3.8 ciphertext and original Keystore retained')
def dual_state():
    q.bind_second()
    for server,text in [('A','开发机独立聊天草稿'),('B','备用机独立聊天草稿')]:
        q.switch(server);q.tap('新任务','description');q.until(text)
    q.todo_home();q.tap('继续未保存的草稿');q.until('备用机独立待办原话')
    q.switch('A');q.todo_home();q.tap('继续未保存的草稿');q.until('开发机独立待办原话')
    q.mark('final binary independently restores both server chat drafts and Todo inputs after migration/rebinding without replacing their original text')
if __name__=='__main__':
    try:
        build=q.PROJECT.parent/'build39-final.log';end=time.monotonic()+900
        while not build.exists() or 'BUILD SUCCESSFUL' not in build.read_text():
            if build.exists() and 'BUILD FAILED' in build.read_text():raise RuntimeError('final build failed')
            if time.monotonic()>end:raise TimeoutError('final build')
            time.sleep(1)
        upgrade_and_repair();dual_state();q.notifications();q.offline();q.remove();q.finish()
    except Exception:
        traceback.print_exc()
        try:q.screenshot('v39-final-failure');(q.STATE/'v39-final-failure-ui.json').write_text(json.dumps(q.dump(),ensure_ascii=False,indent=2))
        except Exception:pass
        raise
