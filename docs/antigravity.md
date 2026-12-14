# Google Antigravity 接入

Antigravity 是第四个独立 Agent，使用 Google 官方 CLI `agy 1.5.29` 的 `agy acp --process-per-session`。每个 WebDCC 会话有独立进程和原生会话 ID；系统提示、工具、权限、登录、规则、Skills、MCP 和插件仍由官方 CLI 管理。

## 安装与登录

在运行 WebDCC 的服务账号下安装官方 CLI，确认 `agy --version` 为 `1.5.29`，且 `agy acp --help` 可用。官方安装说明见 [Quickstart](https://antigravity.google/docs/getting-started/?tab=cli)。CLI 不随 WebDCC 仓库分发。

在同一服务账号下运行 `agy acp --login`，完成 Google 个人账号登录。也可以按 [官方认证说明](https://antigravity.google/docs/install/) 使用原生 Gemini API Key 或企业凭据。凭据由官方 CLI 的 profile 或服务环境持有，不填入 WebDCC Provider 表。

可通过 `WDCC_ANTIGRAVITY_BIN` 指定 `agy` 的绝对路径。`WDCC_ENABLE_ANTIGRAVITY=0` 关闭该适配器；默认启用探测。未安装、版本未验证、未登录时，新会话页保留 Antigravity 卡片并显示原因，登录验证成功后才允许选择。

## 实现范围

| 用户动作 | 官方 ACP 接口与行为 |
| --- | --- |
| 新建会话 | `initialize`、`session/new`；保存官方返回的原生 ID |
| 服务重连 | `session/load`；原生恢复，不重新发送历史输入 |
| 发送与排队 | `session/prompt`；保留用户文本和输入块，排队由现有 WebDCC 发件箱处理 |
| 图片、音频、文件 | 仅在 CLI 声明相应 prompt 能力时发送 ACP image、audio、embedded resource 块 |
| 流式回答、思考、工具和计划 | `session/update`；原始 JSON-RPC 信封旁路记录，未知更新仍保存并展示 |
| 工具审批 | `session/request_permission`；只回传用户选中的原生 option ID |
| 停止 | `session/cancel`；收到原生 prompt 结束响应后确认停止 |
| 模型、权限和思考等级 | `session/set_model`、`session/set_mode`、`session/set_config_option`；原生目录与选项决定支持范围 |
| 原生斜杠命令目录 | `available_commands_update`；命令仍以原文交给原生 Agent |

ACP 没有独立的 turn ID。WebDCC 使用实际 `session/prompt` JSON-RPC 请求 ID 关联轮次，优先采用已持久化的输入身份；重连后不会复用旧轮次身份。

原生模型和权限目录探测最多每分钟进行一次，使用临时空工作区创建无输入的会话并关闭进程，不发送模型请求。原生完整目录来自 `session/new` / `session/load`。继承权限时不修改原生配置；没有默认跳过审批参数。

WebDCC 的通用 OpenAI/Anthropic Provider、轮次内 steer、专有 Skills/MCP 输入选择、原生历史目录导入、fork 与专有管理面板尚未为 Antigravity 接通。官方 CLI 配置的规则、Skills、MCP 和插件继续由 CLI 自己加载。库存记录了官方已公开的方法；未接通的方法不计为已实现或已验收。

## 原生来源与验证

- [Google ACP 接入说明](https://antigravity.google/docs/ide/extensions/acp/)
- [Google CLI ACP 说明](https://antigravity.google/docs/cli/acp/)
- [ACP Registry](https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json)

2026-12-12 已从 ACP Registry 下载官方 Linux x64 `1.5.29` 归档并核对 SHA-256；真实 CLI 的 `initialize` 返回 ACP protocol version 1、原生能力与三种认证方式。`fixtures/antigravity/acp-catalog.json` 保存无凭据的握手结果和已审查的方法清单，并进入原生来源指纹与构建清单。

当前真实 CLI 的 `session/new` 返回 `-32000 Authentication required`。真实模型对话、真实工具副作用、真实审批与部署后的恢复验收待登录后进行。测试里的 ACP 子进程是受控协议服务，验证适配器、API、持久化和 UI 选择逻辑；它不是 Google 模型或真实原生轨迹。

## 界面检查

以下截图来自受控 ACP 的独立测试服务。已检查第四个入口、原生模型和权限选择、桌面与手机布局、发送后的会话地址及刷新后的输出持久化。

![桌面 1440×900](acceptance/antigravity/desktop.png)

![手机 390×844](acceptance/antigravity/mobile.png)
