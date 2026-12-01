# 原生扩展、Session Manager 与文件交付调研

状态：设计讨论，等待用户决定实现范围。调研基线为 WebDCC `07d3f995c7e18bf62f8e2887602ebdabd1746bbf`，日期为 2026-11-30。本稿进行了源码、固定版本协议、SDK 类型和官方文档核对，没有安装扩展、修改原生配置或执行新的模型请求。当前文档与固定版本源码分别列出；文档中出现某个接口，不代表所有兼容版本和目标 Host 都已通过验收。

## 建议

统一扩展的管理入口、选择规则、来源和生效证据，让各 Harness 继续使用自己的原生发现、加载、工具调用与权限机制。

- **WebDCC 基础包**：建议为三个 Harness 提供 Artifact 格式、上传引用、`deliverables/` 交付约定等精简说明，用户可以关闭。
- **专项扩展**：UI、研究等 Skill 按任务和用户偏好选择。支持 Harness 默认、工作区默认和会话覆盖的目标模型，实际能否隔离到会话由原生接口决定。
- **MCP**：需要模型调用平台接口时再配置。展示 HTML/SVG 和按约定交付文件，本身不需要一个新增 MCP。
- **已有原生扩展**：先读取和展示，平台管理的增量单独记录。关闭平台提供的扩展，不能悄悄删除用户自行安装的同名资源。

这里的主要选择轴是 **Codex / Claude Code / DSH**。GPT / Claude / DeepSeek 模型与 Provider 是另一组配置；例如更换 Codex 使用的模型，不自动证明某个 UI Skill 应该关闭。用户可以保存偏好，平台不按模型品牌作永久判断。

## 先补回已有 UI

本轮只修改评审稿：品牌下方保留服务器 CPU、内存、上下行网络和磁盘，点击展开负载、内存容量、剩余磁盘及更新信息；平板窄栏也保留服务器入口。Agent 与 Provider、Watchdog 看门狗放在工作区列表上方。图 53 单独展示状态详情。指标属于 WebDCC 服务器，不能把它们标成远端 DSH Host 的资源使用量。

## Agent 怎样知道平台能力

WebDCC 有渲染功能，不会自动让运行在其中的模型知道这些格式。现有 [`webdcc-artifacts` Skill](../../../packages/server/src/skills/webdcc-artifacts/SKILL.md) 是原生可读取的使用说明，原生 Skill 目录或插件负责让它被发现。随 WebDCC 发布这份文件，不等于已经在实际 Agent 环境安装。

| 状态 | 能证明什么 | 不能据此承诺什么 |
|---|---|---|
| 平台支持 | 当前 WebDCC 版本有对应渲染或记录能力 | 模型已获知此能力 |
| 扩展文件就绪 | 指定 Host/profile 上的内容及版本可核对 | 本次原生目录已发现它 |
| 原生已发现 | 原生目录返回该扩展及实际启用状态 | 正文已进入模型上下文 |
| 本次加载或调用 | 有对应运行代次的原生事件、工具结果或其他直接证据 | 之后每轮必定调用、模型必定遵守 |
| 操作成功 | 本次交付、读取或提交有真实结果 | 其他会话、Provider 或版本同样成功 |

Skill 通常先提供名称、描述等元数据，正文按需加载。元数据仍占上下文，增加 MCP 工具定义或服务说明也会改变模型上下文和缓存。基础包应短小，专项包按需启用。不能把“自动选择”解释为完全没有成本。

不重写官方系统提示词，不使用自定义 system prompt、`baseInstructions`、`developerInstructions` 或隐藏用户消息灌入平台说明。原生 Skill/MCP 通过官方机制进入上下文是显式扩展的正常结果；需要显示来源和范围。保留原生工具身份、权限和原有入口。

## 三种原生接入路径

| Harness / 本轮核对版本 | Skill 可用接入点 | MCP 可用接入点 | 落地前的限制 |
|---|---|---|---|
| Codex `0.172.0` | `skills/extraRoots/set`、`skills/list`；原生技能配置接口 | 原生配置、状态、认证及 `config/mcpServer/reload` | 额外根是 app-server 进程范围。需要协调现有子模型 Skill 根；MCP reload 会处理该进程管理的线程 |
| Claude Code CLI `2.1.322` / SDK `0.3.322` | 原生目录、本地插件；SDK `skills` 选择与 `reloadSkills` / `reloadPlugins` | SDK 动态服务器及原生配置/插件、认证和连接操作 | Skill 名单只控制部分原生行为，不能当沙箱；插件增载不等于支持卸载；动态服务器替换不能覆盖用户原有配置 |
| DSH `0.2.2-rc.1` | filesystem Skill provider 的自定义根、Agent scope、Cordis composition | 原生 MCP client 的作用域、插件及生命周期 | 当前冻结 Host RPC 不能直接承诺统一的 MCP 安装管理。远端 Host 需要其自身支持的部署和管理入口 |

WebDCC 的原始 Codex 协议基线仍包含 `0.167.0`，另有 `0.169.0` / `0.172.0` 兼容目录。上述 Codex 额外根分析针对 `0.172.0`，不能直接扩展到所有版本。DSH 的其他兼容目录也没有在本轮重新做原生验收。

### Codex

当前 adapter 在创建/恢复 Web 会话时启动独立 app-server，并已用 `skills/extraRoots/set` 为可选的子模型说明提供额外 Skill 根。官方固定版本测试明确演示了设置、替换和清空 **进程运行根目录**。[原生测试](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/app-server/tests/suite/v2/skills_list.rs#L1217)

因此可优先验证平台所有的、内容版本固定的额外 Skill 目录。统一服务必须一次组合所有需要的根，不能另一个扩展调用 setter 后把子模型说明根覆盖。当前一会话一 app-server 有利于隔离，但它不是原生 thread-local 承诺；将来若共享进程，必须重新评估。

`skills/list` 可以回读目录。原生 `skills/config/write` 的持久写入范围、同名选择及刷新条件需要纳入变更计划，不能作为无副作用的会话开关。[配置定义](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/config/src/skills_config.rs)

MCP 的 reload 实现遍历 app-server 管理的线程，并保留各自 session 配置层。它不是“只刷新当前 Web 消息”的接口。配置写入是否影响其他进程则还取决于原生配置目标。[reload 实现](https://github.com/openai/codex/blob/3d86e43b075adeba2193ec5c22ac92f55afd82e6/codex-rs/app-server/src/mcp_refresh.rs#L46)

最新 Codex 文档推荐 `.agents/skills`，本轮固定版本源码也保留 `.codex/skills` 相关发现测试。不能仅据最新文档把现有安装说明判为无效。另外 DSH 同样会发现共享 `.agents/skills`；只想提供给 Codex 的专项 Skill 不宜盲目放入这个共享位置。[官方 Skill 文档](https://learn.chatgpt.com/docs/build-skills)

### Claude Code

WebDCC 当前保留 `systemPrompt: { type: 'preset', preset: 'claude_code' }`，并读取 `user / project / local` 配置来源。平台可以研究通过每次 query 的本地插件增量提供自己的 Skill，保持用户已有目录和来源。

SDK `skills?: string[] | 'all'` 支持主会话可调用名单，省略时保留原生默认。但不能为了选择两个平台 Skill，就构造一个不完整的全量名单，把用户原有 Skill 隐藏：

- 官方文档说明 `init.skills` 只列用户可调用的子集，不能用它重建完整的模型可用目录。
- 主会话名单不等于子 Agent、显式按名称 dispatch 和文件读取的整体隔离边界。
- `skillOverrides` 与插件启用是不同机制，不能假设对所有插件 Skill 同样生效。
- `reloadPlugins({ addPlugins })` 是增载，已有插件继续保留；`holdOnCacheImpact` 还可能返回暂缓而未应用。关闭扩展可能需要下一次启动，界面应如实说明。

`setMcpServers` 替换其动态管理的服务器集合；原生设置、文件及插件来源另有行为。空对象不能解释成“没有 MCP”，重建列表也不能顺便删除其他动态服务器。不要以 `strictMcpConfig` 或清空 `settingSources` 实现平台隔离，那会改变用户原有原生配置。

模型分级是另一项原生配置职责。主会话、家族别名和子 Agent 默认不能简化为一个模型列表，也不应靠 Skill 文字替代真实路由。新增 [Claude 模型分级调研](CLAUDE-MODEL-ROUTING.md)核对了 Opus / Sonnet / Haiku、显式继承、原生强制选项和 `opusplan`，没有修改实际配置。

进一步的[跨 Provider 子 Agent 调研](CROSS-PROVIDER-SUBAGENTS.md)区分三种 Harness：DSH 已有需要显式授权的原生子路由，Codex 子 Agent 继承父 Provider，所核对 Claude SDK 没有逐子 Agent 的端点/密钥字段。统一管理不能把这些差异隐藏成同一种原生能力。

依据：[SDK Skill 文档](https://code.claude.com/docs/en/agent-sdk/skills.md)、[Skill 设置](https://code.claude.com/docs/en/skills.md)、[SDK MCP 文档](https://code.claude.com/docs/en/agent-sdk/mcp.md)，以及固定 npm 包 [`@anthropic-ai/claude-agent-sdk@0.3.322`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.322) 的 `sdk.d.ts`。

### DSH

固定版本 filesystem provider 支持 `customSkillDirs`，同时保留默认根。它按 project `.dsh/skills`、project `.agents/skills`、自定义根、user `.dsh/skills`、user `.agents/skills` 的优先级处理来源。关闭默认根会移除既有发现能力，不应把 `includeDefaultRoots:false` 应用为统一默认。[provider 实现](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/skill/skill-filesystem/src/index.ts#L249)

原生 Skill registry 有 Host / Agent 分层；MCP client 支持注册作用域、命名、重连和插件释放。共享 Host 上的 profile 改动仍可能影响多会话，不能因为内部存在 Agent scope，就声称 WebDCC 当前远程 API 已能按会话安装。[Skill registry](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/skill/skill/src/index.ts)、[MCP 子系统](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/docs/subsystems/mcp.md)、[Cordis composition](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/docs/cordis-tutorial/06-composition-and-hmr.md)

当前冻结 Host catalog 的 `session/create` 提供 cwd/workspace 与 preset，`skills/list` 描述为一个 Session composition 的 **user-invocable** 技能目录；没有承诺任意额外目录或完整模型目录。adapter 已明确标注 MCP 使用原生 composition/plugin surface，缺少冻结的通用 MCP 管理 RPC。[WebDCC catalog](../../../fixtures/dsh/host-api-catalog.json)、[DSH adapter](../../../packages/adapters/dsh/src/adapter.ts)

所以本机可控 Host 与外部接入 Host 要分别设计。原生不暴露所需变更入口时，应显示管理说明或真实支持范围；不要更改官方 Harness 来补出一个假统一接口。

## 选择如何继承

建议的选择优先级为：兼容性与用户原生策略约束 → 会话覆盖 → 工作区内该 Harness 的偏好 → Harness 默认 → 平台建议值。该规则只决定 **平台拥有的扩展增量**，不重新定义原生配置本身的优先级。

| 选择 | 含义 | 生效反馈 |
|---|---|---|
| 继承 | 使用上一级对该 Harness 的选择 | 显示最终值及来源 |
| 开启 | 计划提供平台管理的该扩展 | 显示目标 Host、目录/插件、版本和原生回读 |
| 关闭 | 不再提供平台管理的该扩展 | 明确仅新运行生效、可热移除，还是需手工处理 |

同名用户扩展、版本不兼容、Host 不可写、只支持 profile 范围等情况，计划中需要说明。原生无法实现会话隔离时，不在 UI 上把 profile 变更叫作会话开关。已有会话恢复/分叉时保留原生历史和当前绑定，不能无提示替换扩展版本或偷偷重启正在执行的轮次。

## Session Manager 怎么拆

当前 `manager.ts` 约 2,555 行，已经负责创建/恢复、输入准备、队列、runtime 归属、原生命令和 Provider 转换。扩展统一适合从这里协调生命周期，具体资源工作拆出独立服务，避免再建立一套竞争的会话状态机。

```mermaid
flowchart TD
    UI[扩展选择与文件入口] --> Registry[扩展目录与偏好解析]
    Registry --> Plan[按 Harness / 版本 / Host 生成变更计划]
    SM[Session Manager：原有会话生命周期与归属] --> Plan
    Plan --> Adapter[Native Extension Binding]
    Adapter --> CX[Codex 原生接口]
    Adapter --> CL[Claude Code SDK / 插件]
    Adapter --> DS[DSH 原生 composition / Host 能力]
    SM --> Files[Resource Broker：文件身份、传输和交付]
    Files --> NativeInput[各 adapter 的原生输入表示]
    Adapter --> Receipts[扩展版本、作用域与原生回执]
    Files --> Receipts
```

| 职责 | 建议独立处理 | 留在既有会话协调链中的内容 |
|---|---|---|
| Extension Registry / policy | 来源、内容指纹、兼容声明、默认与覆盖、同名冲突 | 会话何时创建/恢复及实际 Harness/Host 身份 |
| Native Extension Binding | 汇总原生额外根/插件/配置计划，绑定不可变运行版本，回读结果 | runtime 代次、owner lease、取消、重连和原生命令回执 |
| Resource Broker | 上传授权、工作区别名、原生传输表示、远端导入和交付记录 | 消息准入、幂等键、原文、排队/介入时机和 expected turn |

第一步应从 `prepareLaunch` 的扩展准备和 `prepareInput` 的附件解析边界抽取纯计划/解析能力。原生执行继续经过 adapter，输入仍经既有 `InputAdmissionStore` 和 journal；不能在资源服务里另开一条绕过准入、队列和权限的发送路径。`inputSkillCatalog` 当前仅能统一 adapter 已实现的查询接口，不代表未实现该接口的 Harness 没有 Skill 能力。[SessionManager](../../../packages/server/src/manager.ts)

## 上传现在怎么做

当前链路已有真实身份和恢复机制，统一服务应复用它们。

```mermaid
flowchart LR
    Browser[浏览器文件 / IndexedDB 上传任务] --> Upload[分块上传与校验]
    Upload --> CAS[服务器内容对象 + fileId]
    CAS --> Draft[草稿或会话授权]
    Draft --> Admission[用户发送 / 消息准入]
    Admission --> Native[adapter 提供原生支持的表示]
    Draft --> Copy[用户确认复制到工作区]
    Copy --> Visible[路径加入可编辑草稿]
    Visible --> Admission
```

- 浏览器上传任务绑定草稿/会话，保存 Blob 和分块进度，当前上限 100 MiB；1 MiB 分块。断线后核对回执并继续。文件可以先上传完，用户之后才决定发送。
- 服务端以 SHA-256 内容地址存储对象，另存文件 ID、原名、MIME、大小和会话授权。发送准入前验证授权、记录和实际字节，不能只信文件名。
- 对需要路径引用的文件，用户明确选择复制到当前工作区，生成 `.webdcc/uploads/<fileId>-<safeName>`。路径以可见文本加入可编辑草稿；长文件名可能缩短并保留摘要。
- 复制产生同一输入的路径别名；附件清单应合并展示。上传成功、复制成功、用户已发送及原生已接收分别记录，不静默把二进制改成文本说明。

依据：[上传控制器](../../../packages/web/src/lib/upload-controller.ts)、[复制与草稿操作](../../../packages/web/src/lib/composer-input-controller.ts)、[文件存储与授权](../../../packages/server/src/files.ts)、[安全工作区复制](../../../packages/server/src/workspace-attach.ts)。

### 模型实际收到什么

| Harness | 当前已支持的主要表示 | 文件约定的影响 |
|---|---|---|
| Codex | text、原生 skill part、本地图片/音频；当前输入联合没有普通独立 `file` part | 普通文件使用用户确认的工作区路径引用；模型再通过原有工具读取 |
| Claude Code | 图片 base64、PDF 原生 document、可保留字节的有效 UTF-8 文档 | 按实际 MIME/编码提供原生块；不是所有文件、音频和 skill/resource part 都支持 |
| DSH | 支持图片的模型接收图片字节；普通文件上传到实际 Host 取得原生 receipt | receipt 绑定具体 Session/socket 生命周期；重启后需重新核实并上传，不能沿用旧 receipt |

这些是当前 adapter 的输入边界，不是模型一定正确读取/理解的承诺。远端 DSH 的相同绝对路径字符串，不能证明与 WebDCC 服务器有相同挂载或文件字节。平台 CAS、工作区副本和 Host receipt 属于一个逻辑输入的不同位置/表示。

依据：[输入边界文档](../../native-input-boundaries.md)、[Codex input](../../../packages/adapters/codex/src/input.ts)、[Claude input](../../../packages/adapters/claude/src/input.ts)、[DSH input](../../../packages/adapters/dsh/src/input.ts)。

## 输入输出路径由什么规定

基础 Skill 负责说明约定，原生工具和服务端负责实际执行与核验。平台不能用 Skill 文字保证不存在的挂载、权限或下载能力。

输入保持原始附件身份；需要路径时使用实际工作区内经过确认的副本。输出继续兼容现有 `deliverables/` 合同：Agent 在 **实际原生工作区** 内写文件，最终给出 `[打开成果](deliverables/result.html)` 等明确链接。源码行号引用保持为引用，内部读取/编辑不自动成为输出。

多个会话共用工作区时，可建议 `deliverables/<task-or-session>/result.html` 减少覆盖。它是现有前缀内的可选子目录，不要求搬迁用户项目、更换 cwd 或重命名既有交付。动态会话目录若需要自动告知模型，应通过原生可加载的文件合同/资源及明确回执提供，不能假定模型知道 WebDCC 内部 ID。

当前 `delivered-files.ts` / `session-resources.ts` 根据已保存消息建立交付关联，不扫描目录；链接存在不能证明文件还在，也没有自动保存历史文件版本。后续若要“可靠交付”，需要在用户打开/下载或明确发布时核实位置、可读取性、内容指纹，并保留来源消息。版本保存另需设计，不能拿现有同一路径虚构旧版。

远端输出在宣称可预览/下载前，需要验证从实际 Host 读取或导入 WebDCC 的原生能力及授权。仅把 Host 路径拼成 WebDCC 本地文件链接不够。本轮没有证明当前所有外部 Host 都具备这条链路，将它列为实施前置验证项。[交付识别](../../../packages/server/src/delivered-files.ts)、[会话资源索引](../../../packages/server/src/session-resources.ts)

Artifact 的声明式表单已有平台持久记录与用户主动交接；任意 HTML 的本地状态没有因此自动入库。若要模型按需读取记录，应另设计原生 MCP 的最小读取能力、范围和回执。读取与写入、用户提交与给模型发消息，需要分别定义。

## 主要实施问题及处理方向

| 问题 | 后果 | 建议处理 |
|---|---|---|
| 管理服务把整个配置重写成一套平台名单 | 用户原有 Skill/MCP 消失或原生行为改变 | 增量所有权、原生回读、冲突展示；保留原生默认 |
| 平台状态与 CLI 手动修改分离 | 页面仍说启用，实际运行已不同 | 显示期望与观测值，失配后重算计划，不自动覆盖 |
| 会话开关实际写入共享 profile | 其他活动会话受影响 | 绑定 Host/profile/process/Agent scope，显示真实范围 |
| 热刷新改变上下文或缓存，移除不完整 | 本轮无法复现、费用变化或旧工具残留 | 标明生效时机、版本和原生结果；运行中不隐式重启 |
| 同名 Skill、插件、MCP 工具覆盖 | 调用了错误来源或重复注册 | 原生身份与来源保持可见；检测冲突，不更名伪装原生工具 |
| 共享 `.agents/skills` 放入专项包 | 另一个 Harness 也发现它 | 优先专属额外根/插件；共享目录只用于用户明确的共同范围 |
| 统一文件路径却没处理远端传输 | 界面显示附件，模型或预览读不到 | 保留对象身份、各位置与传输回执；验证字节和运行归属 |
| 拆分时引入第二套 runtime 状态 | 重复发送、归属失效、恢复错配 | 继续复用现有 lease、journal、准入与队列 |

## 建议分阶段确认

1. **现状可见**：整理实际 Host/版本/配置来源，展示用户已有扩展，标注可见目录的证据范围；保持现有手动安装。现有 README 已要求安装基础 Skill。
2. **基础包增量绑定**：先选一个原生版本，验证只增载 WebDCC 基础包、回读、恢复和移除条件；确认不会丢失原生扩展。三个 Harness 分别实现与验收。
3. **专项选择与生命周期**：工作区/会话继承、同名冲突、升级/回退、活动会话引用与垃圾回收，严格显示实际生效范围。
4. **文件与平台 MCP**：复用上传/准入，再补远端输出的验证路径；用户确有模型读取记录的任务时再做 MCP。扩展和文件服务按上述边界逐步抽取。

这些阶段、默认开启基础包、会话覆盖及新增 MCP 都是建议，用户确认后再拆实现 Issue/PR。此次设计分支保持 Draft，不合并、不部署。

实施后的验收必须分别保留源码检查、真实原生行为和目标平台结果；覆盖原生工具/权限、已有扩展、会话隔离、重启恢复、CLI 外部修改、远端文件传递与失败回执。不能用目录列表或受控 fixture 代替真实加载和工具结果。

## 证据边界

Codex 源码固定到 `3d86e43b075adeba2193ec5c22ac92f55afd82e6`（`rust-v0.172.0`），DSH 固定到 `66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db`（`dsh-v0.2.2-rc.1`）。Claude SDK 以锁定 npm 版本类型声明和官方文档互相核对；没有把闭源 CLI 的内部实现当作已审查源码。取证索引和内容 SHA-256 见 [research-evidence.json](research-evidence.json)。

本轮证据是源码与文档分析、静态图稿检查。没有新的 live provider、原生配置变更或三 Agent 验收。猜测路径返回 404、SDK 初始文档链接返回 HTML 等取证失败保留在证据索引中；修正后的资料单独列出，不将失败或未触发步骤计为通过。
