import { build } from 'esbuild';
import { mkdir,writeFile,copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here=path.dirname(fileURLToPath(import.meta.url)),root=path.resolve(here,'../..');
const outputs=[path.join(root,'android/app/src/main/assets/diagram'),path.join(root,'harmony/entry/src/main/resources/rawfile/diagram')];
const result=await build({entryPoints:[path.join(here,'main.js')],bundle:true,minify:true,format:'iife',platform:'browser',target:'es2020',write:false,outfile:path.join(here,'diagram.js'),legalComments:'external'});
const html='<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\' \'unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src blob: data:; font-src data:; connect-src \'none\'; frame-src \'none\'; object-src \'none\'"><style>html{color-scheme:light dark}body{margin:0;padding:18px;font:14px system-ui;background:#fff;color:#202124}html[data-theme=dark] body{background:#10151c;color:#edf2f8}#result{overflow:auto}img{display:block;max-width:100%;height:auto;margin:auto}#status{padding:20px;line-height:1.6}</style></head><body><p id="status">正在准备图形…</p><div id="result"></div><script src="diagram.js"></script></body></html>';
for(const out of outputs){await mkdir(out,{recursive:true});await writeFile(path.join(out,'index.html'),html);await writeFile(path.join(out,'diagram.js'),result.outputFiles.find(f=>f.path.endsWith('diagram.js')).contents);const legal=result.outputFiles.find(f=>f.path.endsWith('.LEGAL.txt'));if(legal)await writeFile(path.join(out,'diagram.js.LEGAL.txt'),legal.contents);}
console.log('Identical offline diagram assets written for Android and HarmonyOS');
