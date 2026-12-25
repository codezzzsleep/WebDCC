"""Build with an isolated toolchain/cache; optionally use HTTPS_PROXY for Gradle."""
from pathlib import Path
import os,subprocess,sys,urllib.parse
project=Path(__file__).resolve().parent.parent
root=Path(os.environ.get('WEBDCC_BUILD_ROOT',str(project.parent/'build-tools'))).resolve()
(root/'tmp').mkdir(exist_ok=True)
env={**os.environ,'JAVA_HOME':str(root/'jdk17'),'ANDROID_HOME':str(root/'sdk'),'ANDROID_SDK_ROOT':str(root/'sdk'),'GRADLE_USER_HOME':str(root/'gradle-home'),'JAVA_TOOL_OPTIONS':'-XX:ActiveProcessorCount=2 -Djava.io.tmpdir='+str(root/'tmp')+' -Djavax.net.ssl.trustStore=/etc/ssl/certs/java/cacerts'}
proxy=urllib.parse.urlparse(os.environ.get('HTTPS_PROXY',''))
opts=['-Xmx1792m','-XX:ActiveProcessorCount=2','-Dfile.encoding=UTF-8','-Djavax.net.ssl.trustStore=/etc/ssl/certs/java/cacerts','-Djava.io.tmpdir='+str(root/'tmp')]
if proxy.hostname:
 for scheme in ['http','https']:opts += ['-D'+scheme+'.proxyHost='+proxy.hostname,'-D'+scheme+'.proxyPort='+str(proxy.port or 80)]
env['GRADLE_OPTS']=' '.join(opts[3:])
(project/'local.properties').write_text('sdk.dir='+str(root/'sdk')+'\n')
preview_key=root/'signing/preview-debug.keystore'
if not preview_key.exists():
 preview_key.parent.mkdir(parents=True,exist_ok=True)
 subprocess.run([str(root/'jdk17/bin/keytool'),'-genkeypair','-keystore',str(preview_key),'-alias','androiddebugkey','-storepass','android','-keypass','android','-dname','CN=WebDCC Preview,O=WebDCC,C=CN','-keyalg','RSA','-validity','10950'],env=env,check=True)
preview_key.chmod(0o600)
args=sys.argv[1:] or [':app:assembleRelease',':app:testReleaseUnitTest',':todo-core:test']
raise SystemExit(subprocess.call([str(root/'gradle-8.11.1/bin/gradle'),'--no-daemon','--max-workers=1','-Pwebdcc.previewKeystore='+str(preview_key),'-Dorg.gradle.jvmargs='+' '.join(opts),*args],cwd=project,env=env))
