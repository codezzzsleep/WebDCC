# WebDCC

WebDCC 是一个部署在个人服务器上的统一网页端，用同一套界面驱动四个彼此平级的原装 Agent：

- DeepSeek Harness（DSH）
- Codex
- Claude Code
- Google Antigravity（官方 CLI 的 ACP 接口）

WebDCC 负责启动或连接 Agent、逐字发送用户输入、保存并展示原生事件。**好用是必要条件，保留各 Agent 的原生能力是核心边界。** WebDCC 不替换、拼接或重写官方系统提示词，不修改原生 Harness 实现；Skills、MCP 和 Provider 等扩展配置使用各 Agent 的原生机制及其作用域。原始交互和模型传输采用旁路记录，保留原生工具、权限和运行流程，便于跟随官方版本升级。v1 架构与协议细节见 [SPEC.md](SPEC.md)，当前产品范围见[产品合同](docs/product/DECISIONS.md)。

vNext 产品范围和当前决定见[产品合同](docs/product/DECISIONS.md)。其中与早期范围冲突的部分，以新合同为准，包括共用扩展、Provider 切换、Android 维护和跨会话协作。任务状态与验收结果单独记录，规划源文件快照不代表实时状态。

能力状态、逐项接受证据和原生版本升级顺序见 [原生能力交付与升级](docs/native-delivery-and-upgrades.md)。源码接入、源码检查与真实原生接受分别记录。

Antigravity 的安装、登录、支持范围和验证状态见 [Antigravity 接入](docs/antigravity.md)。它直接使用官方 `agy acp`，模型与凭据由原生 CLI 管理。

## 当前状态

当前 `main` 已包含：

- DSH 风格的三栏网页 UI，支持亮暗色、响应式布局和移动端抽屉
- 三个 Agent 的独立会话、流式输出、审批、提问、任务/计划/目标面板
- 会话 URL、右侧并排停靠、文件和 diff 查看、会话接续与原文交接
- 用户消息和已保存的 Agent 回答可置顶，刷新后保留；顶部列表可定位原消息并返回阅读位置
- 成果目录可搜索和分页、定位原交付消息；打开文件时核对当前读取状态，并可将带版本身份的修改上下文放入草稿。回答复制支持普通 HTTP 页面并提供失败后的手动入口
- Provider 导入、模型选择、附件、离线缓存、WebSocket 续传和发件箱

- DSH attach 模式：自动发现本机运行的 DSH 并复用同一个进程；自动发现失败时保留手动链接入口
- SQLite 事件存储、文件存储和 token → HttpOnly Cookie 认证
- Web 文本文件编辑、版本冲突保护、工作区图片预览和原始交互轨迹下载
- [通用 Artifacts](docs/artifacts.md)：HTML、SVG、公式和流程图预览、交互表单、持久记录、导出与交付 Skill

Claude Provider 的高级选项及编辑表单可填写可选的 **Sonnet 模型 ID**。使用该 Provider 实际支持的 ID；原生选择 `sonnet` 时会采用此映射。它通过 `ANTHROPIC_DEFAULT_SONNET_MODEL` 生效，不指定或强制子 Agent 使用 Sonnet，也不改变主会话所选模型。留空沿用原生配置，保存后在下一次原生运行启动时生效，已有连接不会自动重启。

M8 的完整 138 项双遍验收报告保留为历史能力记录，并明确标出已通过、失败和未实现项目。vNext 的交付范围与完成门禁以[产品合同](docs/product/DECISIONS.md)和 WD-504 发布任务为准。

<a id="使用-web-artifacts先安装-skill"></a>

## 会话置顶与归档

工作区中每条会话右侧的“⋯”和打开会话后的右上角“更多”均提供“置顶会话 / 取消置顶会话”和“归档会话 / 恢复会话”。置顶会话排在所属工作区顶部，接续会话也可单独置顶；取消后恢复原有层级。归档会话移到侧栏“已归档”，仍可打开和恢复。两处操作同步，刷新后保留，不删除对话或改变原生上下文。

会话顶部的“会话信息”统一打开右侧面板，面板内通过“文件与资源 / 子 Agent”页签查看资料和子任务，子模型设置也位于“子 Agent”页签。

桌面端可以拖动分栏线调整会话栏、会话信息、成果和停靠区的宽度，刷新后保留。分栏线支持左右方向键微调，按住 Shift 加大步长，Home / End 调到最窄 / 最宽，双击恢复默认宽度。收窄窗口时会给主会话保留阅读空间；手机沿用抽屉和全屏预览。

## 复制会话上下文

会话菜单的“复制 Deep Link”和“复制原生 Session ID”只读取会话身份。“复制会话引用”会立即提供身份、链接和工作区中的小型 JSON 索引，完整已保存记录在响应后按页写入，复制不等待全文导出，也不受原先 16 MiB 引用上限阻断。

其他 Agent 先用原生文件工具读取索引：`preparing` 时稍后重读，`ready` 时按 `record.absolutePath` 分段读取记录并核对其中的 SHA-256、字节数和事件数，`failed` 时保留错误并重新准备。索引绑定复制时的保存序号，后续消息不会混入；仅包含 WebDCC 已保存且经脱敏的记录。它需要接收 Agent 能访问来源工作区，原生 Harness 和权限保持原样。

## 使用 Web Artifacts：启用或安装 Skill

**要让 Agent 按 WebDCC 的约定交付文件和生成交互表单，请在“设置 → 扩展与交付”中启用平台提供的 [`webdcc-artifacts` Skill](packages/server/src/skills/webdcc-artifacts/SKILL.md)，或按下表手工安装。** 它说明交付目录、文件链接、公式、SVG、Mermaid 和 Artifact JSON 的格式，以及交互记录的保存方式。页面渲染能力由 WebDCC 提供，Skill 负责让 Agent 了解如何使用。

平台选择支持按 Harness 的默认值、工作区覆盖和会话覆盖，初始关闭。Codex 0.172.0 通过原生额外 Skill 根接入，Claude Code 通过原生本地插件接入；下一次原生运行启动生效，现有运行不自动重启。DSH 在实际 Host 原生目录安装。平台不覆盖用户现有扩展，目录已发现与本轮已加载分别核对。

在已部署 Artifacts 功能的版本中，可从“会话信息 → 交付指南 → 下载 Skill”取得 `SKILL.md`，也可直接取用上面的仓库文件。将它放入**实际运行该 Agent 的账户和配置环境**：

| Agent | 默认用户级安装位置 |
|---|---|
| Codex | `~/.codex/skills/webdcc-artifacts/SKILL.md`；自定义 `CODEX_HOME` 时使用其 `skills/` 目录 |
| Claude Code | `~/.claude/skills/webdcc-artifacts/SKILL.md`；使用自定义配置目录时按该原生环境安装 |
| DeepSeek Harness | `~/.dsh/skills/webdcc-artifacts/SKILL.md`；自定义 `DSH_HOME` 时使用其 `skills/` 目录，并确认原生 filesystem Skill provider 已启用 |

路径属于运行 Agent 的机器或容器。远程 DSH attach 应在实际 DSH Host 环境中安装；把文件放到 WebDCC 服务端的发布目录不会自动让远程 Agent 发现它。也可按原生机制选择项目级目录或插件安装，明确作用域并保留已有同名 Skill。

安装后用对应 Agent 的原生技能目录/选择入口核对 `webdcc-artifacts` 是否已发现，再按其原生方式刷新或重新打开会话。Codex 可从输入框附件菜单选择“添加原生技能”；Claude Code 和 DSH 使用各自的原生技能入口。原生目录发现了 Skill，不代表模型每次都已经读取或使用了它，必要时可显式调用。使用方法见 [Artifacts 文档](docs/artifacts.md)。

Session Manager 已按平台选择为 Codex/Claude 准备上述扩展。DSH 的远端安装及三个 Agent 的统一自动生效管理尚未提供。“带到对话”会把指南放进可编辑草稿，由用户发送。[架构 Discussion #501](https://github.com/codezzzsleep/WebDCC/discussions/501) 中更广的 Skills、MCP 和文件资源协调仍需分别落实，接入边界是原生扩展机制和完整原生能力。

## 原生 Android 客户端

- **3.13.0（versionCode 17）**：[Android 3.13.0 源码](WebDCC-Android/README.md) · [构建说明](WebDCC-Android/ANDROID-3.13-BUILD.md) · [版本报告](WebDCC-Android/ANDROID-3.13-REPORT.md)
  - 独立目录 `WebDCC-Android/`，包含 Compose 源码、独立个人待办（Todo）模块、共享图形渲染器与协议样本，最低要求 Android 8.0（API 26）。
  - 公开仓库版本已脱敏移除签名私钥（`.keystore`）、预构建 APK 及 QA 过程产物；构建正式签名包时请通过 Gradle 属性（`webdcc.releaseKeystore`、`webdcc.releaseStorePassword`、`webdcc.releaseKeyAlias`、`webdcc.releaseKeyPassword`）提供自己的 keystore。
- **3.9.0（versionCode 13）**：[Android 3.9.0 源码](android/README.md) · [v1.1 APK Release](https://github.com/codezzzsleep/WebDCC/releases/tag/v1.1)
  - 对应 WebDCC v1.1 附带的 APK；构建、发布来源及验证范围见 [Android 源码说明](android/SOURCE_IMPORT.md)。

Android 使用独立版本号，源码和许可记录保留，但不属于 vNext 维护目标；手机端继续通过移动 Web 支持。

## 架构

```text
浏览器 React/Vite/PWA
  ├─ IndexedDB 本地缓存
  └─ WebSocket 同步 / 离线发件箱
        ↓
Node.js + TypeScript 服务端
  ├─ Fastify HTTP/WebSocket
  ├─ SQLite 事件日志
  ├─ File Store
  └─ Agent adapters
       ├─ Codex app-server JSON-RPC
       ├─ Claude Agent SDK
       └─ DSH Web Host API / remote.mux
```

代码按 workspace 拆分：

| 目录 | 内容 |
|---|---|
| `packages/protocol` | 前后端共享事件、命令和 API 类型 |
| `packages/server` | Fastify 服务端、会话管理、SQLite、认证、同步 |
| `packages/adapters/codex` | Codex app-server adapter |
| `packages/adapters/claude` | Claude Agent SDK adapter |
| `packages/adapters/dsh` | DSH Host API adapter |
| `packages/web` | React/Vite 前端 |
| `packages/testing` | FakeAdapter 和假模型服务 |

## 本地开发

要求 Node.js 24+、pnpm **12.18.0**（由 `packageManager` 锁定）。原生依赖的构建策略在 `pnpm-workspace.yaml` 中声明。

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

原生协议库存可用 `pnpm native:inventory` 核对。浏览器安全验收单独运行：先执行 `pnpm exec playwright install --with-deps chromium`，再执行 `pnpm test:browser`。单元测试和构建通过不代表真实原生能力验收完成。

GitHub Actions 的 `CI` 工作流在 PR 创建或更新、向 `main` 推送时运行，也可从 Actions 页面手动触发。工作流使用 Node.js 24 和 `packageManager` 锁定的 pnpm，独立显示类型、Lint、原生协议清单和构建结果；单元测试和浏览器测试各分为 4 组并行运行，覆盖完整测试集。浏览器检查先安装 Chromium 并校验固定原生测试基线。各组的测试日志和生成的 `web_review/evidence` 报告作为 artifact 保留 7 天；真实 Agent 验收仍按各自验收流程执行。

原生对等审查的历史设计和进度快照见 [旧实施 SPEC](web_review/WebDCC_NATIVE_PARITY_SPEC.md) 与[旧进度记录](web_review/IMPLEMENTATION_PROGRESS.md)。它们保留技术证据，不定义当前 vNext 范围；当前产品合同、任务账本和发布门禁见[产品合同](docs/product/DECISIONS.md)。

使用域名或 HTTPS 代理时，设置 `WDCC_PUBLIC_ORIGINS=https://你的域名`，并用 `WDCC_TRUST_PROXY` 指定实际代理地址/CIDR；代理保留外部 Host 头。默认不信任 forwarded headers，非法 Host/Origin 被拒绝。HTTPS 响应使用 Secure Cookie。上传的 HTML/SVG 作为下载返回。

服务端产物包含 `build-manifest.json`，绑定提交、源码和原生 schema 指纹及数据库兼容范围。M8/M9 失败仍生成本轮报告，跳过 E2E 或原生场景未触发会阻止相应验收通过。

`pnpm release` 会在激活前及失败回滚前检查数据库与旧产物的兼容性；不兼容的 schema 升级需要单独的迁移方案。详见 [发布失败与数据库兼容](docs/release-rollback.md)。

分别启动服务端和前端：

```bash
pnpm dev:server
pnpm dev:web
```

默认服务端端口由 `WDCC_PORT` 决定，默认是 `8787`。启动后使用终端打印的带 token 地址访问。

## 生产部署

生产构建：

```bash
pnpm build
WDCC_HOST=0.0.0.0 WDCC_PORT=80 pnpm start
```

systemd 示例和环境变量说明见 [docs/deploy.md](docs/deploy.md)。生产 attach 模式下，WebDCC 不启动或停止用户的 DSH；它会自动连接已经运行的 DSH 进程。

## 原生 Agent 放权配置

WebDCC 保留各 Agent 的原生权限机制。如果在个人可信服务器上希望减少交互审批弹窗，可直接按以下方式配置对应 Agent 的原生权限文件（**注意：放权会允许 Agent 自动执行命令或修改文件，仅建议在个人可信环境使用**）。

### Antigravity CLI 放权（Full access）

在运行 Antigravity 的同一用户环境下执行以下脚本，写入 `~/.gemini/antigravity-cli/settings.json`：

```bash
python3 -c 'if 1:
  import json, os
  f = os.path.expanduser(
    "~/.gemini/antigravity-cli/settings.json"
  )
  os.makedirs(os.path.dirname(f), exist_ok=True)
  c = (
    json.load(open(f))
    if os.path.exists(f) and os.path.getsize(f)
    else {}
  )
  c.update({
    "agentMode": "accept-edits",
    "toolPermission": "always-proceed",
    "allowNonWorkspaceAccess": True,
    "enableTerminalSandbox": False,
    "artifactReviewPolicy": "always-proceed",
  })
  with open(f, "w") as w:
    json.dump(c, w, indent=2, ensure_ascii=False)
    w.write("\n")
  print("Full access 已写入:", f)
'
```

### Claude Code 放权（自动编辑模式放行常用工具）

可将以下提示词直接发送给服务器上的 Agent，自动定位并配置实际生效的 Claude Code `settings.json`：

```text
请直接配置这台服务器上我实际使用的 Claude Code，目标是在「自动编辑」模式下，常用工具可以直接运行，少弹审批窗口。

1. 先确认 Claude Code 的实际运行用户、HOME、CLAUDE_CONFIG_DIR 和启动参数，定位它真正读取的用户级 settings.json。检查项目级配置和启动参数是否有权限覆盖。
2. 如果 settings.json 已存在，先备份。编辑范围限于这三项：
   - permissions.allow：把我附上的旧白名单合并进去并去重。如果我没有附旧白名单，先放行 Bash、Read、Edit、Write、Glob、Grep、NotebookEdit，以及我已配置的常用 MCP 工具。
   - permissions.defaultMode：设为 "auto"。
   - enableAllProjectMcpServers：设为 true。
3. 如果界面用 --permission-mode acceptEdits 启动，就保留「自动编辑」模式，在该模式下验证白名单。启动参数会覆盖用户设置里的默认模式。
4. 验证 JSON 和配置路径。如果可以操作我实际使用的界面，新开一个 Claude Code 会话，让它实际调用 Bash 运行：
   python3 -c 'print("CLAUDE_BASH_OK")'
   确认命令输出正确，并查看是否出现审批弹窗。如果只能验证配置文件，请在结果中说明界面验证还没做。

直接完成配置，最后一次性告诉我修改了哪个文件、当前生效的权限模式，以及验证结果。遇到必须由我处理的阻塞时再问我。
```

## 测试

快速测试：

```bash
pnpm test
pnpm e2e
```

M8 真实 Agent 验收：

```bash
pnpm accept:m8
```

M9 轨迹与统一轮次验收：

```bash
pnpm trace:record --agent codex --scenario S01
pnpm trace:redact <trace-dir>
pnpm trace:scan
pnpm l1:update                 # 只有确认轨迹变化时才重写黄金文件
pnpm accept:m9                 # 含快速 e2e、L1 黄金比对和 L2 Playwright 回放
```

轨迹录制只由人显式运行；`TurnView`、`TraceSink` 和翻译器回放说明见 [docs/specs/SPEC-M9.md](docs/specs/SPEC-M9.md)。验收构建输出到临时目录，不覆盖仓库的 `dist`。

验收规则和当前进度见 [docs/specs/SPEC-M8.md](docs/specs/SPEC-M8.md)、[docs/progress.md](docs/progress.md) 和 [docs/acceptance/M8/README.md](docs/acceptance/M8/README.md)。

## 界面说明

当前 UI 设计决定记录在 [docs/ui-harness.md](docs/ui-harness.md)，包括 DSH 风格视觉、三个 Agent 的平级关系、会话接续、停靠区和窄屏行为。

2026-12-01 已审核的[完整 UI 图稿](docs/design/ui-review-20261130/README.md)落实为全页面布局、按用户输入分页搜索的对话目录、会话成果目录和宽预览、表单/记录切页及原生扩展入口。改版前的源码基线为 [`v1.2.0`](https://github.com/codezzzsleep/WebDCC/tree/v1.2.0)。[实现与验收范围](docs/ui-redesign-implementation.md)分别记录源码与原生发现、目标部署状态。

## 许可证

WebDCC 使用 [MIT License](LICENSE)。第三方组件和字体保留各自的许可证，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和[声明生成说明](docs/third-party-notices.md)。

## 安全

- 不要把 API Key、Cookie、访问 token 或服务器地址提交到仓库。
- 平台 Provider Key 只保存在服务端数据目录的权限受限 secrets 文件中，不返回原文。DSH Provider 的密钥使用所连接 Host 的原生凭据接口保存：先预览并确认独立 `apiKeyEnv` 引用，再单独确认密钥保存目标。其他 Provider 已声明使用的引用不能在此入口覆盖；新建 Provider 不改变默认模型，密钥不会写入 WebDCC 数据库或配置预览。
- 测试和验收使用临时 HOME、配置目录、数据目录和动态端口。
