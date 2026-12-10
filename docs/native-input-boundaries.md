# 原生输入边界

公开 `contentParts` v1 描述用户选择。能够通过 JSON schema 校验，并不证明某种引用会被原生端读取。文件名、MIME、哈希与字节大小经服务端验证；客户端不能指定 native path 或 receipt。

| Agent | 已编码的原生输入 | 当前明确拒绝或保持未知的输入 |
| --- | --- | --- |
| Codex 0.167.0 | 原文与 text elements、目录明确声明的图片/音频、当前原生 skills/list 重新确认的启用技能 | 独立文件和资源引用。目录没有声明某输入模态时拒绝该模态 |
| DSH 0.2.2-rc.1 | 原文、已声明图片能力模型的原始图片字节、原生 binary upload 与新 Session receipt | 音频、技能/资源引用、非空 text elements。不能把未知模型当作支持图片 |
| Claude CLI 2.1.322 / Agent SDK 0.3.322 | 原文、PNG/JPEG/GIF/WebP 原始 base64 图片块、PDF 原始 base64 字节、逐字节可保留的 UTF-8 文档（包括 BOM） | 独立音频、技能/资源引用与 text elements。SDK ModelInfo 不声明输入模态；网页按 SDK 内容合同接收图片，实际 Provider/模型视觉能力仍以原生结果为准 |

## Codex 文件不是应用 mention

原生 `UserInput::Mention` 的 `path` 标识具体应用/插件等目标。不能把 WebDCC CAS 路径塞进这个字段来声称已实现文件附件。

- [精确版本 UserInput 定义](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/protocol/src/user_input.rs) 描述 `app://` / `plugin://` 目标，Skill 另有指向 SKILL.md 的 PathBuf。
- [原生消息转换](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/protocol/src/models.rs#L2231) 不直接把 Skill/Mention 转为普通模型内容块，工具内容由 core 后续处理。
- [原生 mention 分类](https://github.com/openai/codex/blob/rust-v0.167.0/codex-rs/skills/src/mentions.rs#L43) 将普通 CAS/hash 路径归为 Other。

因此 Codex 独立文件输入会在原生提交前返回 `input-unsupported` / `nativeAdmission: not-submitted`。用户可以选择 DSH 的原生文件上传，或 Claude 支持的文档块。应用 mention 将来须使用其独立、可验证的选择合同。

当前运行的 Codex 0.172.0 输入联合仍不含通用 `file` 类型；线程 `ThreadAttachment` 的任意 JSON 持久记录也不构成模型收到文件字节的证明。工作区文件路径引用属于独立的用户操作，不能静默改写消息来伪装原生附件。

普通文件可以通过选择器或拖拽上传。Codex 上传完成后，网页自动使用现有工作区附件复制接口保留原始字节，并把带引号的相对路径加入可编辑正文；原文件附件从本条输入中移除。发送时正文与编辑器一致，由原生 Agent 自己的文件工具读取工作区文件，不构造 `file` / `mention` 输入或隐藏说明句。文件准备完成前禁止发送；失败保留草稿和附件，用户可点击 **重试文件准备**。图片继续使用原生图片输入。

Claude 和 DSH 提供 **放入工作区并引用** 的可选操作。用户可在 Provider 不能读取原生文档块时选择工作区文件，再要求原生文件工具读取。该操作不声明 Provider 的 `document` 块已兼容；例如 #410 保留当前 Claude 路由收到完整文档块却报告 omitted 的失败证据。工作区文件受实际原生权限限制。

## 网页准备与验证范围

真实 Composer 使用按会话与 revision 保存的草稿和上传 Blob。发送、排队和介入共享按钮/Enter guard；取得 IndexedDB 持久 command ID 后只清理未再编辑的草稿。上传可暂停、续传和取消，晚返回不能回填另一会话。新会话创建后显式授予所选附件访问权限，再提交正文和原生附件。

新会话与已有会话的输入区均接收文件拖拽和剪贴板图片。拖入图片按图片处理，普通文件按文件处理，纯文字粘贴和文字拖动沿用浏览器编辑行为。它们复用文件选择器的上传与草稿通路；混合拖入 Codex 时，普通文件自动准备工作区路径，图片按原生合同准备。是否允许发送图片继续遵守各 Agent 的输入合同，Claude 的 SDK 内容类型许可不冒充模型目录声明。

远程草稿有独立的 server revision。409 保留本机草稿并暂停同步。用户可重新检查、保留本机内容并覆盖云端，或使用云端内容替换本机草稿；覆盖操作会先读取当前版本。原生文字元素在编辑后失去对应关系时，提交被阻止，用户可以显式按当前正文重新准备。

同步和冲突选择共享同数据库、同会话的操作队列。选择云端草稿时，本机 revision 与远程基线在一个 IndexedDB 事务里更新；其它页面更新过任一版本，或读到的服务器 revision 比当前基线更旧，事务会整体拒绝，不留下半份选择。只读查看云端不更新同步基线。服务器恢复到更旧数据版本属于独立的版本边界，不能通过静默降低本机基线来消除冲突。

同一浏览器的多个页面发生本地 revision 冲突时，也可以选择本页或已保存草稿，并以新读到的版本执行 CAS。已明确失败的发送可以“放回输入框”，恢复正文与完整附件引用并保留原失败记录；结果 uncertain 的输入须先核对原生执行，不能自动重发。运行轮次中的介入消息和离线 pending 会显示在原轮次内，独立命令身份不会被第一条用户消息掩盖。

`browser-tests/composer-input.spec.ts` 使用真实产品界面、IndexedDB、REST、SQLite 和 FileStore，覆盖断网/切换/刷新后的字节恢复、完整附件气泡、new-session 授权、handoff 和两种 CAS 冲突处理。测试接收 Agent 为 fixture；这些结果不代表完成了真实模型生成验收。

DSH 隔离原生上传证据验证两次真实 Host 启动后的存储字节、SHA-256 和新 receipt，不发送模型 prompt，不读取部署 profile。原生模型交互仍需主线的独立轨迹验收；不得用 schema 或 fixture 通过代替该证据。
