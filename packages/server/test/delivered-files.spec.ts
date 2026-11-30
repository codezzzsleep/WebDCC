import { expect, it } from 'vitest';
import { deliveredFiles, userFileReferences } from '../src/delivered-files.js';

it('keeps explicit final file deliveries and excludes source citations, status references and code examples', () => {
  expect(deliveredFiles('[部署状态](/opt/webdcc/updates/run/status.json) [源码](/root/project/app.ts:22) [截图证据](/tmp/proof.png)\n修改 [app.py](/root/project/app.py)')).toEqual([]);
  expect(deliveredFiles('下载：\n- [安装包](sandbox:/tmp/application.apk)\n- [完整源码 ZIP](</tmp/source archive.zip>)\n\n[状态](/tmp/status.json)')).toEqual(['/tmp/application.apk', '/tmp/source archive.zip']);
  expect(deliveredFiles('已完成，[报告](/tmp/report.md)。\n[report.csv](/tmp/report.csv)')).toEqual(['/tmp/report.md', '/tmp/report.csv']);
  expect(deliveredFiles('```md\n[下载](/tmp/example.zip)\n```\n[网页](https://example.test/download.zip)')).toEqual([]);
  expect(deliveredFiles('**下载：**\n\n- [报告](/tmp/report.pdf)\n\n过程见 [status.md](/tmp/status.md)')).toEqual(['/tmp/report.pdf']);
});
it('recognizes files explicitly supplied in user text, preserving quoted spaces and Unicode', () => {
  const path = '.webdcc/uploads/任务 "需求".md';
  expect(userFileReferences(`Read ${JSON.stringify(path)}\n"/root/input.pdf"`)).toEqual([path, '/root/input.pdf']);
  expect(userFileReferences('读取 /root/项目/报告_v3.pdf 和 `/root/input file.zip`')).toEqual(['/root/项目/报告_v3.pdf', '/root/input file.zip']);
  expect(userFileReferences('工作区："/root" [输入](</tmp/input report.md>)\nhttps://example.test/readme.md')).toEqual(['/tmp/input report.md']);
  expect(userFileReferences('```sh\ncat /root/example.md\n```')).toEqual([]);
});

it('uses real Markdown links for canonical delivery, including parentheses, references and link titles', () => {
  expect(deliveredFiles('[Preview](deliverables/graph(x).svg "Open SVG")\n[Data][result]\n\n[result]: <deliverables/data set.json>')).toEqual(['deliverables/graph(x).svg', 'deliverables/data set.json']);
  expect(deliveredFiles('~~~md\n[Example](deliverables/not-created.html)\n~~~\n\n`[Example](deliverables/not-created.html)`')).toEqual([]);
  expect(deliveredFiles('[下载](result.zip) [Source](source.ts:10) [验证记录](evidence.json)')).toEqual(['result.zip']);
});
