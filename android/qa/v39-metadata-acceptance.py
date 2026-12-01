"""Final cache-only delta: real large detail response never enters list metadata."""
from pathlib import Path
import sys,importlib.util,json,time,hashlib,traceback,sqlite3
spec=importlib.util.spec_from_file_location('v39_checks',Path(__file__).with_name('v39-acceptance.py'))
q=importlib.util.module_from_spec(spec);sys.modules[spec.name]=q;spec.loader.exec_module(q)
q.APK=q.PROJECT.parent/'candidate-39/WebDCC-Mobile/app/build/outputs/apk/release/app-release.apk'
try:
    c=sqlite3.connect('file:'+str(q.STATE/'fixture/server/webdcc.db')+'?mode=ro',uri=True)
    sid=c.execute("select id from sessions where title='开发机完成测试' limit 1").fetchone()[0]
    feed=c.execute('select max(feed_seq) from feed').fetchone()[0];c.close()
    marker=q.STATE/'fixture/large-metadata-id';marker.write_text(sid)
    detail=q.api('/api/sessions/'+sid);assert len(detail['snapshot'][0]['data']['text'])>300_000
    q.adb('shell','am','force-stop','com.webdcc.android')
    cached=q.cache('A');cached['feedAfter']=feed
    row=next(t for t in cached['tasks'] if t['id']==sid);row['raw'].pop('title',None)
    row['raw']['snapshot']=[{'text':'legacy-metadata-body:'+'x'*(512*1024)}]
    row['raw']['completedRecovery']={'text':'x'*(512*1024)}
    source=q.STATE/'synthetic-large-task-metadata.json';source.write_text(json.dumps(cached,ensure_ascii=False))
    path='/data/user/0/com.webdcc.android/files/mobile-v3/'+hashlib.sha256(q.ORIGINS['A'].encode()).hexdigest()[:24]+'.json'
    q.adb('push',str(source),'/data/local/tmp/task-metadata-test.json');q.adb('shell','su','0','cp','/data/local/tmp/task-metadata-test.json',path)
    before={s:q.counts(s) for s in q.ORIGINS}
    q.adb('install','-r',str(q.APK));q.start();q.until('连接与设置','description',timeout=100)
    end=time.monotonic()+75
    while True:
        after=q.cache('A');task=next(t for t in after['tasks'] if t['id']==sid)['raw']
        if task.get('title')=='开发机完成测试' and not any(k in task for k in ['snapshot','recovery','completed','completedRecovery']):break
        if time.monotonic()>end:raise AssertionError('metadata repair did not finish')
        time.sleep(.5)
    final_bytes=len(json.dumps(after,ensure_ascii=False).encode())
    assert final_bytes<256*1024;assert {s:q.counts(s) for s in q.ORIGINS}==before
    q.screenshot('v39-final-bounded-metadata');q.switch('B');q.switch('A')
    q.mark('final APK strips a synthetic 1 MiB legacy list-cache body and excludes four large live/recovered detail bodies while repairing the true title with GET only',legacyBytes=source.stat().st_size,responseSnapshotCharacters=len(detail['snapshot'][0]['data']['text']),finalCacheBytes=final_bytes)
    (q.STATE/'v39-metadata-evidence.json').write_text(json.dumps({'apkSha256':hashlib.sha256(q.APK.read_bytes()).hexdigest(),'legacyBytes':source.stat().st_size,'snapshotCharacters':len(detail['snapshot'][0]['data']['text']),'finalCacheBytes':final_bytes,'noNewCommands':True},indent=2))
    q.finish()
except Exception:
    traceback.print_exc()
    try:q.screenshot('v39-metadata-failure')
    except Exception:pass
    raise
finally:
    if 'marker' in globals():marker.unlink(missing_ok=True)
