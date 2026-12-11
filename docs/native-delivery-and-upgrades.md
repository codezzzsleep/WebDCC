# 原生能力交付与升级

> 当前产品边界、历史范围退出和规范顺序统一见 [产品合同与决定](product/DECISIONS.md)，支持版本及未核对的部署项见 [源码基线快照](product/CURRENT-BASELINE.json)。本文保留逐能力交付与升级方法；历史 NP 的完整原生覆盖目标不自动成为新产品分母。

WebDCC 的交付单位是一个具体用户能力，以及它实际运行的原生版本、配置、Host、工作区和 WebDCC 源码。Issue 关闭数、PR 数、一个 Agent 成功或源码检查通过都不能替代逐能力原生接受。

## 依据与状态

行为与边界以 [当前产品合同](product/DECISIONS.md) 为准；原生协议具体字段以保留的官方版本声明、schema、Host catalog 和对应源码为依据。[原生对等需求](../web_review/WebDCC_NATIVE_PARITY_SPEC.md)保留历史验收目标，[SPEC](../SPEC.md)保留 v1 记录，均不能把目标当成当前已交付事实。旧 Issue 的范围审计要与当前源码和开放 PR 一起核对，不能把已移除的旧路径重复列为缺陷。

| 状态 | 能说明什么 | 仍需核对什么 |
| --- | --- | --- |
| 原生库存有方法 | 固定版本公开过此接口/事件 | 用户流程、源码接线、账号/插件条件 |
| 源码已接入或部分接入 | 有可追溯调用/投影/UI 路径 | 原生实际语义、失败和恢复 |
| 源码检查通过 | 指定源码/环境通过该项检查 | 真实原生行为、完整能力范围 |
| 原生接受 | 指定版本/配置/平台有可复核轨迹 | 未覆盖平台、版本、场景和异常 |
| 受限或未知 | 当前接口或证据不足 | 明确限制和合法后备，不能伪造能力 |

能力页面中的源码状态与原生/后备验证状态应分别阅读。方法组只接入一个方法不代表整个组完整；原生安装或登录成功不代表账号已允许全部模型或插件。历史 evidence 的失败和未触发场景仍保留，不能因为后来提交实现 PR 而改写为通过。

## 一项能力的接受记录

维护者/验证者按具体能力记录下面五段证据，并绑定相同的 source/schema/config/target 身份。私有轨迹包含敏感值时保留在受控目录，公开脱敏结论、摘要哈希和复现动作。

1. **目标和原生依据**：用户动作、原生版本/二进制与 SDK/schema、Host/profile/工作区、账号/Provider 适用范围，及 native/structured/fallback 路径。
2. **源码接线**：PR/head/实际合并提交、source/schema/config 指纹、请求/回调与 UI 入口，以及明确未实现项。
3. **实际过程**：用户操作、原生输入/输出/副作用和 Web 显示；原件身份、请求/轮次/actor 水位可关联。
4. **状态恢复**：刷新、重连、跨界面返回、失败/不确定结果与重启；输入/响应未知时不盲重发，不用历史终态冒充 writer 已释放。
5. **结论和限制**：真实通过、失败、未触发、阻塞分别记录；费用/请求数、平台和版本边界、后续动作与合法后备。

[真实轨迹与部署验收](real-trajectory-acceptance.md)说明采集身份和持久 admission；`scripts/lib/gate-report.ts` 的 identity 包含 OS、arch、Node、nativeVersions 与源码/schema/config 指纹。验证者需使用独立原生依据评估差异，不能把被测 adapter 的输出作为唯一参考。修改源码的一方可以按分工只提交实现，不等于已经执行这五段接受。

## 版本来源

- Codex 的保留官方声明在 `packages/adapters/codex/src/schema*` 与 `json-schema`。`native-inventory.json` 的 baseline、compatibleVersions、sources 区分固定 schema 与运行版本；参见 [Codex 兼容说明](codex-compatibility.md)。有兼容 schema 不等于每个新增能力已有 Web 控件。
- Claude SDK 在 `packages/adapters/claude/package.json` 精确固定，CLI 与 SDK 分别确认。参见 [Claude 兼容说明](claude-0335-compatibility.md)。SDK raw settings preview 与真实 query 生效状态不同，不能替代原生信任/权限判断。
- DSH 各 Host 版本合同在 `fixtures/dsh/*catalog.json`，由 `packages/adapters/dsh/src/runtime.ts` 按实际 Host 发布身份选择。连接地址、profile 名称和本地 CLI 标签都不足以证明远端 Host 的版本或配置。
- 生成库存的入口是 `scripts/native-inventory.ts`；安装已审核原生基线的入口是 `scripts/setup-native-baseline.ts`。这些脚本有安装/检查副作用，不能在只修改源码的工作中隐式执行。

## 升级顺序

1. 从官方来源取得待升级二进制/SDK/Host 声明，保存准确版本和原始 schema/catalog 哈希。保留旧合同，比较方法新增/删除、字段和枚举变化、必需字段、反向请求与流协议，单独审阅每个差异。
2. 更新精确依赖/锁文件、运行版本选择和请求/结果校验；公开可用性、特性门控及 UI 限制随同改动。没有公开接口时保留未知或受限，不以隐藏 prompt、伪 queue 或本地 file path 冒充原生能力。
3. 由指定验证者对确定源码执行干净安装与源码检查，确认 native 库存及产物 manifest 的 SDK/native/schema/database 范围一致。记录实际运行版本，不能只看安装清单或构建目录名称。
4. 在目标平台执行受影响能力及三家 Agent 的原生接受，复用身份仍适用的真实轨迹。新版本存在 failed/not-triggered/blocked 时逐项保留；兼容列表扩展不能替代接受。
5. 发布前核对备份与数据库兼容。参见 [备份与恢复](backup-and-restore.md)和[发布失败与回滚](release-rollback.md)。新程序一旦升级数据库，旧二进制可能拒绝打开；不得通过编辑 user_version 绕过保护，也不能在已有新写入后无条件覆盖恢复旧数据库。
6. 完成后的记录绑定实际合并提交、manifest、部署进程、配置/Host 和证据；以后重用时先核对身份。新平台/版本未覆盖的限制继续公开。

## 第三方来源和独立发布范围

WebDCC 自身采用 [MIT License](../LICENSE)，发布产物携带根目录 `LICENSE`。第三方组件保留各自的许可证；Node/Web 依赖以锁文件、准确 package 版本和随发布产物提供的 notices 为准。原生 Agent/SDK/Host 的许可与分发条款分别核对官方来源。

Android 项目已退出后续维护及 Web/server 里程碑，不再要求 Android 与 Web/server 发布对等。仓库保留其独立源码、历史版本、既有修复、APK 和许可证记录；历史 Android 产物的依赖/许可证对应关系仍以该项目的源码说明和归档记录为准。Web/server 的实现、Node notices 或接受不能代表 Android 已更新或通过验收；本文所述 Android 独立发布边界仅用于解释历史交付，不构成后续发布承诺。移动 Web 仍在当前支持范围内。
