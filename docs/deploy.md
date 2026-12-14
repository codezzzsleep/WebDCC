# 部署与锁定版本

> **版本范围：** 下表记录仓库协议基线和已核验兼容范围，不表示目标部署当前运行这些版本。实际部署应以本次发布的 `build-manifest.json` 和任务验收记录为准。产品范围与完整 vNext 发布门禁见 [docs/product/DECISIONS.md](product/DECISIONS.md)；较新的服务器观测保存在 [docs/product/CURRENT-BASELINE.json](product/CURRENT-BASELINE.json)。

> M0 建立本文件，记录锁定版本与安装方式；M7 补齐 systemd 示例、服务端配置与上线步骤。

## 锁定版本

锁定含义：本仓库的 adapter、fixtures 与测试以这些基线为准；已审核的运行兼容版本单独记录在 `native-inventory.json` 的 `compatibleVersions` 中。**扩展兼容范围要比较原生 schema，并重跑相关原生交互与恢复验收；版本号不同不自动等于协议不兼容。**

| 组件 | 锁定版本 | 检测命令 | 备注 |
|---|---|---|---|
| Node.js | **v26.13.0** | `node -v` | SPEC 4.1 写 Node 24 LTS；DSH 要求 `^22.19 \|\| >=24`，26.13.0 满足。服务器上实际安装的就是这个版本，与之对齐 |
| pnpm | **12.18.0** | `pnpm -v` | `packageManager` 字段已锁定；`onlyBuiltDependencies: [esbuild]` |
| TypeScript | **5.9.3** | `npx tsc -v` | 未用 7.0.2：`typescript-eslint@8.72.2` 明确拒绝 TS 7（`typescript-eslint does not support TS 7.0`） |
| DeepSeek Harness（DSH） | **0.2.2-rc.1** | `dsh --version` | 与 SPEC 中【已实测】结论对应的版本 |
| Codex CLI | **0.167.0–0.169.0、0.172.0、0.173.0、0.177.0** | `codex --version` | 原始协议/fixtures 基线为 0.167.0；响应按实际版本选择 0.169.0、0.172.0、0.173.0 或 0.177.0 官方导出合同；其他版本及预发布仍受限 |
| Claude Code | **2.1.335** | `claude --version` | 我们只通过 Agent SDK 驱动，不直接调 `claude -p` |
| Claude Agent SDK | **0.3.335** | `node -p "require('@anthropic-ai/claude-agent-sdk/package.json').version"` | `@webdcc/adapter-claude` 的依赖 |
| Vitest | **3.2.7** | `npx vitest --version` | 不能用 5.x：它依赖 rolldown 原生二进制，本机 Xeon 6266C 无 AVX2，直接 `Illegal instruction (core dumped)` |
| Playwright | 1.65.0 | `npx playwright --version` | 浏览器二进制需 `npx playwright install chromium`（M2 起才会用到） |
| ESLint | 10.14.0 | `npx eslint --version` | flat config + typescript-eslint 8.72.2 + @eslint/js 10.0.1 |
| tsx | 4.23.15 | `npx tsx --version` | 跑探针与假模型 |
| ws | 8.22.2 | — | 探针里连 DSH 的 `/api/remote.mux` |

## 安装步骤（开发机）

```bash
# 1. Node 24+ （本机为 /opt/node-v26.13.0-linux-x64）
node -v

# 2. 包管理器
npm install -g pnpm@12.18.0

# 3. 三个 Agent（DSH 已随镜像安装）
npm install -g @openai/codex@0.169.0 @anthropic-ai/claude-code@2.1.335
dsh --version && codex --version && claude --version

# 4. 仓库依赖
pnpm install
```

> 若 `npm i -g` 的全局 bin 目录不在 `PATH` 上（本机全局前缀是 `/opt/node-v26.13.0-linux-x64`，`PATH` 只含 `/usr/local/bin`），把可执行文件软链到 `/usr/local/bin`：
> `ln -sf /opt/node/bin/{pnpm,codex,claude} /usr/local/bin/`

## 服务端发布形态（M7 定稿）

工作区文件读取使用 Linux 文件描述符核验路径，运行环境需提供可读取的 `/proc/self/fd`。raw 下载、图片资源和文本预览从核验后的同一描述符读取；无法提供该核验的平台返回 501，不退回可能受目录替换影响的路径读取。该限制也适用于保存前后的文本读取。文件内容仍可被原生工具原地修改，描述符核验不提供文件快照。其它平台的等价文件边界仍需实现和验收。

- 构建：`pnpm build`；启动：`node packages/server/dist/main.js`
- 配置项见 SPEC 12.2（端口、`WDCC_HOME`、`WDCC_DSH_PORT`、`WDCC_IDLE_DISPOSE_MIN` 等）
- HTTPS 可选；访问 token 换 HttpOnly Cookie，与 DSH 相同

工作区文本保存使用 Linux 的 `/proc/self/fd` 核验根目录、父目录和文件描述符；其他平台或缺少该挂载时返回 501，不退回字符串路径写入。原子替换后路径、内容或目录同步无法确认时返回 409，错误说明文件已经替换，操作记录保留实际写入 hash/bytes 和 `replaced: true`。核对原目录与当前文件后再重新加载，不自动重试或回滚。外部目录移动仍可能与文件系统操作并发，这些已发生的原目录写入需要保留为失败证据。

工作区目录浏览通过 Linux `/proc/self/fd` 读取已核验目录，返回列表前再次核对根和目录身份。目录变化返回 409；其他平台或无法核验描述符时返回 501，不退回未核验的字符串目录读取。内部目录链接、排序、筛选和相对路径仍按实际规范目录展示。

可续传上传需要 Linux 的 `/proc/self/fd` 核验数据根、上传暂存目录与分片。缺少核验能力时上传操作返回 501，启动保留待恢复上传并跳过不可安全执行的清理；其他文件功能仍可初始化。分片必须为预期长度的普通文件。目录或分片被链接/替换时返回 409，保留未完成上传，不能将外部文件字节计为成功上传。已写入原目录但未确认的分片会明确报错，应核对后续传。

附件 CAS 写入（包括同步 diff 存储和上传最终落盘）需要 Linux `/proc/self/fd` 核验数据根、对象目录和前缀目录。异步 buffer 入口保留异步字节写入；同步 diff 入口保留同步调用。直接写入拒绝链接，已校验的显式上传修复只原子替换链接本身，不写链接目标。路径、字节或目录同步在落盘后无法确认时返回 409，错误标明原目录已写入；不会登记成功文件或盲目重试。平台核验不可用时写入返回 501，完整其他平台和原生 diff 验收仍须单列。

附件 CAS 读取需要 Linux `/proc/self/fd` 核验数据根、files、前缀目录和同一已打开对象；下载与附件校验在读取前后确认路径，大小、hash 和图片格式仍按已存身份校验。路径变化返回 409，缺对象返回 404，描述符核验不可用返回 501。内部 `createReadStream` 现在为异步入口，校验后从已读取的字节提供流；当前源码没有依赖其同步返回值的调用。普通附件路径返回后到原生进程实际打开之间的完整交接竞态仍须独立验收，不能将本地路径核验当作跨进程稳定性证明。

把已上传附件复制到工作区时，服务通过 Linux `/proc/self/fd` 核验工作区根和 `.webdcc/uploads` 的普通目录，原子替换目标并验证最终字节。链接、非法名称或目录变化明确拒绝；已复制到原目录但确认失败时返回 409，保留实际副作用。其他平台/缺少核验能力时返回 501。此边界只覆盖附件复制，自动 Git exclude 更新的配置边界和 worktree 支持需另行核对。

附件复制只生成请求的工作区文件，不自动修改 `.git/info/exclude` 或共享 worktree 的 Git 配置。需要忽略 `.webdcc/` 时，由用户在原生 Git 或有明确目标/作用域/diff 的配置动作中显式设置；已有忽略规则保持原样。


## 本机按生产方式运行（M7 已验收）

```bash
pnpm install
pnpm build                     # 生成 packages/web/dist 与 packages/server/dist/main.js
WDCC_TOKEN=<至少 32 字节的随机串> \
WDCC_HOST=0.0.0.0 WDCC_PORT=8787 \
WDCC_DATA_DIR=~/.webdcc \
node packages/server/dist/main.js
# 启动后终端会打印：webdcc: http://127.0.0.1:8787/?token=<token>
```

- 首次打开用带 token 的链接，服务端换 HttpOnly Cookie 后跳到 `/`。
- 默认监听所有网卡，启动时会在终端提示。其他设备可使用服务器 IP 和实际监听端口访问，需要 token。仅需本机访问时设置 `WDCC_HOST=127.0.0.1`。
- **HTTPS**：Service Worker 只在安全上下文可用。纯 HTTP 时离线外壳自动不生效（其余同步能力不受影响）；需要离线能力就把服务放在 HTTPS 反向代理后面（代理必须支持 WebSocket upgrade），或在本机用 `--tls-cert/--tls-key` 由 DSH 侧车之外的代理终结 TLS。

## systemd unit 示例

```ini
[Unit]
Description=WebDCC
After=network.target

[Service]
Type=simple
User=webdcc
WorkingDirectory=/opt/webdcc/current
EnvironmentFile=/etc/webdcc.env
ExecStart=/usr/bin/node /opt/webdcc/current/packages/server/dist/main.js
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

`/etc/webdcc.env`（权限 0600）：

```
WDCC_TOKEN=换成你自己的随机串
WDCC_HOST=0.0.0.0
WDCC_PORT=8787
WDCC_DATA_DIR=/home/webdcc/.webdcc
WDCC_DSH_PORT=3091
WDCC_IDLE_DISPOSE_MIN=30
```

正式发布使用 `pnpm release`。脚本要求工作区干净且当前 commit 已推送，
在临时检出中安装依赖并构建，每次写入独立的
`/opt/webdcc/releases/<commit>-<release-id>`，切换
`/opt/webdcc/current` 后只重启 `webdcc.service`，失败会恢复上一个版本。
既有产物不会因同 commit 重发而被覆盖；激活前取消或复制失败会清理本次目录。
manifest 和发布日志保留源码 commit，目录中的 release-id 区分不同构建。

发布命令应加载与服务相同的 `WDCC_DATA_DIR`、`WDCC_TOKEN` 和 `WDCC_PORT`。
健康检查默认访问 `http://127.0.0.1:${WDCC_PORT}`，未设置端口时与服务默认值一致，使用 8787；
上面的非特权 `webdcc` 用户示例使用 8787，可经反向代理提供 80/443 入口。
README 中直接监听 80 的命令需要运行用户具备低端口绑定权限，发布时同样传入 `WDCC_PORT=80`。
使用其他主机、HTTPS 或代理入口检查时，显式设置 `WDCC_RELEASE_URL`，它优先于端口推导。

同一发布目录使用 `.release.lock` 排他锁，从构建开始保持到复核、回滚和清理结束。
已有锁时另一发布会明确失败；正常完成或失败收尾后可重试。
异常终止可能留下锁，脚本不会按时间或猜测 PID 自动移除。
处理残留锁前应核对 owner.json 记录的发布进程和实际服务状态，再恢复发布。

## 运行注意事项

### 小内存主机上的原生验收

约 2 GiB 内存的主机同时运行服务、官方原生进程和 Chromium 时可能出现内存峰值。先核对 `free -m`、`/proc/swaps`、`sysctl vm.swappiness` 和内核 OOM 日志；退出码 137 需结合日志判断，不能直接记为 Agent 功能失败或验收通过。

已启用 swap 也不代表它能及时吸收峰值。测试主机曾在 `vm.swappiness=0`、swap 使用量为零时发生 global OOM，Claude 恢复验证的 Node 和 Chromium 被杀死。确认这一配置原因后，可按主机负载为已有 swap 设置适当的非零 swappiness；该测试环境使用 30，通过独立的 `/etc/sysctl.d/99-webdcc-test-memory.conf` 持久化，并记录原值、文件 SHA256 和回退方式。这是主机级设置，会影响该机其他进程，应结合现有策略评估；swap 也不能替代足够的物理内存。

原生验证串行运行，保存原 OOM 报告，在新证据目录重新验证失败场景，并核对刷新、重连、服务恢复和模型请求数。保持官方 prompt、工具、权限及 sandbox 策略；一次重验成功仅证明当次目标平台场景，不代表容量压力测试或全部原生能力已通过。

### Ubuntu 24.04 的 Codex 原生 sandbox

在非 root 运行账号上，Ubuntu 的 AppArmor 用户命名空间限制可能使官方 Codex sandbox 初始化失败，错误为 `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`。先在同一运行账号、HOME、CODEX_HOME、PATH 和工作区中执行 `codex sandbox -- /bin/cat /etc/os-release`，并核对 kernel audit 中的 `userns_create`。这个探针不调用模型；不要把网络请求成功当作文件工具可用。

确认该限制后，可按 Ubuntu 为 Chrome 等应用采用的方式，为**实际、固定且由 root 拥有、非运行用户可写**的官方 Codex 可执行文件提供 `userns` 兼容规则。示例 `/etc/apparmor.d/webdcc-codex`：

```text
abi <abi/4.0>,
include <tunables/global>

profile webdcc-codex /opt/webdcc/runtime/native/lib/node_modules/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex flags=(unconfined) {
  userns,
}
```

路径必须替换为安装后的真实原生二进制，不能写成用户可更换的 CLI 软链接或宽泛目录通配。用 `apparmor_parser -r /etc/apparmor.d/webdcc-codex` 加载后，重新运行同一探针，再用实际 Agent 验证工作区读取；保存原失败、规则和原生二进制 SHA256。升级原生安装路径后须重新核对规则。

此规则为原本没有专用 AppArmor profile 的固定应用允许创建其原生 sandbox 所需的用户命名空间，保持全局 `kernel.apparmor_restrict_unprivileged_userns=1`，也保持 Codex 自己的文件/网络 sandbox、原生权限和审批策略。不要为让测试通过而使用 `danger-full-access`、关闭全局限制或修改原生工具。已有专用 AppArmor 规则的部署应在其既有策略内配置，不能用此示例覆盖。

- **不要同时运行 DSH 自带的 `dsh web`**：两边共享全局注册表会互相覆盖（SPEC 5.4.9）。WebDCC 自己会在 127.0.0.1:${WDCC_DSH_PORT} 拉起侧车。
- `codex`、`claude`、`dsh` 必须已按锁定版本安装在运行用户的 PATH 上，并完成各自的登录（或改用 Provider + API Key）。
- Provider 的 Key 存在 `WDCC_DATA_DIR/secrets.json`（0600），不会出现在日志、事件或 API 响应里。
- `WDCC_DATA_DIR` 备份只覆盖 WebDCC 持久状态；workspace、原生 home/历史/OAuth 和外部 DSH Host 需要另外保存。加密备份与隔离恢复步骤见 [备份与恢复](backup-and-restore.md)。
