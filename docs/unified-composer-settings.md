# 输入区设置与原生确认

关联 #481、#482、#483。

新建 Codex 会话选择 high 后，旧实现没有将该选择放入 thread/start 的 config。
启动回报的默认 medium 会覆盖数据库值；首轮仍使用 runtime 中的 high，页面和冷恢复却读取 medium。
现在新建和恢复都传官方 `config.model_reasoning_effort`，并投影原生
`thread/settings/updated.threadSettings.effort`。turn/start 与计划模式继续使用官方参数。

三 Agent 的模型、思考和权限选择都等待服务端命令结果。提交期间暂停发送、排队与介入；
停止保持可用。失败显示原因，模型和思考保留已接受值；权限失败保留上次实际值及失败原因。
不同会话的异步反馈不能覆盖当前会话。选择仅从下一条消息生效。

权限入口简洁显示所选或最近报告的模式，状态点与菜单说明区分待生效、上次确认和当前观察。
`POST /api/sessions/:id/native/permissions/refresh` 在认证及运行身份检查下回读，必要时按既有设置恢复原生连接。
该动作不发送用户消息，不执行权限 setter，也不消费队列。Codex 以不带覆盖的 thread/resume 读回；
DSH 读取 session/projections；Claude 只回报当前 live query 已报告的权限，新的 query 没有报告时明确失败，
不会从旧对话或 requested 推测 effective。读取页面本身不会激活原生连接。

模型和思考在同一区域，菜单使用相同组件与 Provider 分组，支持模型/Provider 搜索、方向键、
Home/End、Enter、Escape 与关闭后焦点恢复。手机点击搜索后才打开输入键盘。
Codex 与 DSH 的档位来自对应模型目录，没有声明时不生成选项。手动 Provider 仍可直接输入模型名。

参考来源是官方 openai/codex 0.172.0 app-server 与 reasoning override 合同，以及
DSH 0.2.2-rc.1/fcc0ad4 的 `ui-model-selection/ModelSelect.tsx`、
`ui-permission-presets/PermissionSelect.tsx`。核对的 Codex 公开树包含 Desktop 启动入口，
未提供可核对的完整 Desktop UI 源码；这里不将 TUI 或第三方界面描述为 Desktop 源码。

验证分开记录：浏览器受控 adapter 验证三家延迟、拒绝、跨会话反馈与权限回读；
官方 Codex 0.172.0 和 Claude SDK 0.3.322/CLI 2.1.322 连接本地受控模型，
实际请求验证 high → low、页面刷新及冷恢复。DSH 原生 Host 验证已有真实合成会话的路由选择、
权限回读及手机刷新，未发送新 prompt；该目录未声明思考档位，未声称新增 DSH 模型推理验证。
上述结果不证明当前外部 Provider 可达性，也不代替部署到目标平台后的三 Agent 验收。
