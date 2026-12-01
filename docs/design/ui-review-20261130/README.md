# WebDCC 完整 UI 评审稿

2026-12-01 用户已确认本套图稿并授权按稿开发。改版前的应用源码基线已标记为 [`v1.2.0`](https://github.com/codezzzsleep/WebDCC/tree/v1.2.0)。下文保留设计交付时的范围说明；运行时实现通过关联功能 Issue/PR 单独记录，图稿不冒充部署验收。

本 PR 交付独立图稿与静态演示，覆盖当前全部页面入口、主要菜单/弹层、三种 Agent 的专属界面和关键异常状态。应用源码、原生 Harness、官方提示词、真实工具、权限、数据库和生产服务均未在本 PR 修改。实现范围由用户审核后决定，本 PR 不自行合并。

## 从哪里看

- **[完整画廊](index.html)**：按页面分组，可搜索，桌面/手机并排，点图查看原尺寸；解压评审包后双击打开，无需构建。
- **[逐页图片索引](SCREEN-MAP.md)**：GitHub 上直接点击对应桌面/手机 PNG，53 组均可审核。
- **[原生扩展与文件调研](EXTENSIONS-RESEARCH.md)**：选择启用、三 Harness 实际接入点、Session Manager 拆分、上传与交付路径及远端限制。
- **[Claude 分级模型调研](CLAUDE-MODEL-ROUTING.md)**：Opus / Sonnet / Haiku 映射、子 Agent 默认与强制选择、`opusplan`、当前固定版本限制及成本核对方法。
- **[跨 Provider 子 Agent 调研](CROSS-PROVIDER-SUBAGENTS.md)**：DSH 已有的原生路由、Codex/Claude 的接口边界、网关与独立会话 MCP 方案，以及 Session Manager 的职责。
- **[待确认事项](DECISIONS.md)**：Artifact 的定义、已有能力、缺口、建议范围及实现边界。
- **[Artifact 前后对照](boards/form-desktop.html)**、[手机对照](boards/form-mobile.html)：使用真实基线与独立设计稿，明确比较的是布局提案。
- **[静态演示](mockups.html?screen=preview)**：演示 HTML 图表交互；[对话目录](mockups.html?screen=outline)可在六条示例输入中搜索并滚动定位。其他操作显示“尚未接入真实操作”。
- **[参考及取舍](REFERENCES.md)**、[截图报告](capture-report.json)：说明结构参考、作者判断和检查范围。

离线包中的 `index.html` 需要与 `screens/` 等文件一起保留。单独提供的 `review-standalone.html` 是同一画廊的单文件图片版，所有图都嵌入其中，便于通过单个附件查看；页面原型和长内容图在完整评审包中。

## 覆盖范围

53 组包含新会话、会话阅读/执行、对话目录/搜索、Artifact 目录/HTML/表单/记录、文件与媒体、代码差异、会话信息、Codex/Claude Code/DSH 子任务、并排会话、全部五个设置/诊断路由、工作区与会话管理、模型/思考/权限、权限请求、原生提问、交接、上传、指令/技能、原生控制/终端、DSH Host、Provider、模型编辑、交付指南、接续与恢复、空/加载/失败/离线，以及访问受限和手机侧栏。

每组都有桌面 1440 × 960 和手机 390 × 844 图。另有 4 张平板、4 张桌面深色、4 张手机深色补充，共 118 张视口图；较长内容另导出完整区域长图。它们是评审图，不是运行功能的验收截图。原生页面/终端只画外层载体，其内部由官方实现提供，不重绘成统一的假原生界面。

“现有能力 · 布局提案”表示能力入口已存在，**不表示提议的界面已经实现**。“新增能力 · 待确认”表示当前源码尚没有这一整套能力。具体关联在 [源码覆盖表](SCREEN-MAP.md)。所有数据为通用演示数据，公开材料不包含个人使用场景或操作记忆。

## 本轮评审修订

按用户意见，品牌下方恢复完整服务器 CPU、内存、网络与磁盘概览及可展开详情；平板保留状态入口。Agent 与 Provider、Watchdog 看门狗移到工作区列表上方。新增图 53 专门审核服务器详情，其他页面同步更新侧栏。

图 43 补充共同基础包与专项扩展按 Agent 选择的示意，支持继承/开启/关闭的目标设计。实际隔离范围和生效条件依原生能力确定，调研结论见 [EXTENSIONS-RESEARCH.md](EXTENSIONS-RESEARCH.md)。这些界面仍仅为提案。

## 视觉与滚动

沿用 WebDCC 的 DSH 配色、字体栈、圆角和图标，不更换主题体系。图稿通过 `tokens.css` 保存基线变量快照；品牌字体及许可保留在 `assets/`，图标为项目自身 `Icon.tsx` 的路径快照。

主对话有一个纵向阅读区域。成果面板展开后拥有一个纵向内容区域，表单与记录使用切页，不把记录再塞进固定高度框。正文中的长命令/代码保留必要的横向滚动。原生终端、PDF 和隔离 HTML 预览拥有自己的载体边界，需要在实施时按具体内容协调，不能承诺任意第三方页面都只有一条滚动条。

桌面滚动条在悬停或键盘焦点进入时显示细条，保留滚轮、拖动、键盘和高对比度支持。手机只显示当前阅读面板，返回对话时恢复位置。真正实施前仍需核对浏览器、系统滚动条偏好、触控和键盘行为。

## 基线与验证范围

- 源码审查基线：`07d3f995c7e18bf62f8e2887602ebdabd1746bbf`，包含 #498、#500、#502。路由来源为 `packages/web/src/App.tsx`；访问受限页面来源为 `packages/server/src/app.ts`。
- `baseline/` 的原始图来自 #498 的受控浏览器验证，包含模型替身/测试会话。保留原始字节与指纹；它们不代表真实 Provider 当前行为、部署版本或最新原生能力。
- 图稿使用 Chromium 实际渲染。检查截图完整性、页面横向溢出、脚本错误、目录搜索/跳转和 HTML 示例的滑块交互；范围仅为静态评审稿。
- 首轮手机访问受限页出现横向溢出，已修正并保留失败记录在任务的私有证据中。最终截图报告保留本轮通过范围。
- 本轮没有安装 `webdcc-artifacts`，没有新增模型调用，没有执行三 Agent 原生验收，也没有部署或修改生产配置。用户确认设计与范围后，功能实现另开相应 Issue/PR，并分别做源码和目标平台验收。

## 重新生成

图稿可以直接从文件打开。若要重抓截图，可在本目录启动静态服务，再在仓库根目录运行：

```sh
python3 -m http.server 8847 --bind 127.0.0.1
```

```sh
node docs/design/ui-review-20261130/capture.mjs
```

捕获工具需要已有的 `@playwright/test` 和 Chromium。也可通过 `WEBDCC_PLAYWRIGHT_FROM` 指向已有项目的 `package.json`；不复制其他工作树的 `node_modules`。`WEBDCC_DESIGN_BASE` 可指定静态服务地址。`capture.mjs` 只读取静态图稿并截图。

相关：设计跟踪 [#503](https://github.com/codezzzsleep/WebDCC/issues/503)；原生扩展协调 [Discussion #501](https://github.com/codezzzsleep/WebDCC/discussions/501)；[当前 Artifact 文档](../../artifacts.md)和 [Skill 安装说明](../../../README.md#使用-web-artifacts先安装-skill)。
