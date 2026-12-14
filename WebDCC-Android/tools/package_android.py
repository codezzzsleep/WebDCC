#!/usr/bin/env python3
"""Make a restorable private Android source package, excluding toolchain caches."""
from pathlib import Path
import zipfile,hashlib,json
root=Path(__file__).resolve().parents[1]
out=root.parent/'deliverables/WebDCC-3.13.0-Android-source.zip'
out.parent.mkdir(parents=True,exist_ok=True)
skip={'build','node_modules','oh_modules','.git','.gradle','.kotlin','.hvigor','__pycache__','.idea'}
include=['android','shared','build-tools/signing','tools/package_android.py','AGENTS.md','ANDROID-3.13-BUILD.md','ANDROID-3.13-REPORT.md']
readme='''# WebDCC Android 3.13.0

本包是安卓完整私人工程，含Compose源码、Todo模块、共享渲染器及协议样本、原正式版及预览版签名、构建说明、APK与验证记录。本版将待办改为独立个人集合，保留AI梳理、清单和关系图、自定义OpenAI/Anthropic模型与原生Markdown/LaTeX。最低Android8.0/API26。没有预置服务器、token或API密钥。

请先阅读ANDROID-3.13-REPORT.md和ANDROID-3.13-BUILD.md。工具链和依赖缓存未包含，可用android/tools/bootstrap.py恢复。自选工具链目录时沿用已保存的preview-debug.keystore。

本包含签名私钥，供原用户继续开发及覆盖更新，不可直接公开。HarmonyOS工程按用户本次要求不放进安卓交付包。
'''
with zipfile.ZipFile(out,'w',zipfile.ZIP_DEFLATED,compresslevel=6) as z:
 z.writestr('WebDCC-Android/README.md',readme)
 for item in include:
  target=root/item
  for p in sorted(target.rglob('*')) if target.is_dir() else [target]:
   if not p.is_file():continue
   rel=p.relative_to(root)
   if any(part in skip for part in rel.parts) or p.name in {'local.properties','device-command.json'}:continue
   z.write(p,Path('WebDCC-Android')/rel)
 for p in sorted((root/'builds').glob('WebDCC-3.13.0*.apk')):z.write(p,Path('WebDCC-Android/builds')/p.name)
 for version in ['3.10.0','3.11.0','3.12.0']:
  old=root/('builds/WebDCC-'+version+'.apk')
  if old.exists():z.write(old,'WebDCC-Android/builds/'+old.name)
 for name in ['android/signing/local-development.keystore','build-tools/signing/preview-debug.keystore','android/app/src/main/java/com/webdcc/android/MathFormula.kt','shared/fixtures/rich-content-fixtures.json','builds/WebDCC-3.13.0.apk']:
  assert 'WebDCC-Android/'+name in z.namelist(),name
print(json.dumps({'file':str(out),'bytes':out.stat().st_size,'sha256':hashlib.sha256(out.read_bytes()).hexdigest()},indent=2))
