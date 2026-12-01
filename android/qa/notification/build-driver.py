from pathlib import Path
import subprocess,zipfile,os
p=Path(__file__).resolve().parents[2];root=p.parent/'build-tools';src=Path(__file__).resolve().parent/'driver';out=p.parent/'qa-runtime/driver';out.mkdir(parents=True,exist_ok=True)
for n in ['classes','dex']:(out/n).mkdir(exist_ok=True)
env={**os.environ,'JAVA_HOME':str(root/'jdk17')};jar=root/'sdk/platforms/android-35/android.jar';tools=root/'sdk/build-tools/35.0.0'
def run(args):subprocess.run([str(a) for a in args],env=env,check=True)
run([root/'jdk17/bin/javac','-source','8','-target','8','-classpath',jar,'-d',out/'classes',*src.glob('*.java')])
run([tools/'d8','--min-api','26','--lib',jar,'--output',out/'dex',*(out/'classes').rglob('*.class')])
run([tools/'aapt2','link','-I',jar,'--manifest',src/'AndroidManifest.xml','-o',out/'unsigned.apk'])
with zipfile.ZipFile(out/'unsigned.apk','a') as z:z.write(out/'dex/classes.dex','classes.dex')
run([tools/'zipalign','-f','4',out/'unsigned.apk',out/'aligned.apk'])
run([tools/'apksigner','sign','--ks',p/'signing/local-development.keystore','--ks-key-alias','webdcc','--ks-pass','pass:android','--key-pass','pass:android','--out',out/'driver.apk',out/'aligned.apk'])
print('DRIVER_BUILT',flush=True)
