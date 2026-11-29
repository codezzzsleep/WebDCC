# 交互验收记录与复现

本目录随3.9.0源码包导入，按版本保留原始验收范围；记录中的历史通过不表示本次重新执行。当前源码同步的重建与单元测试结果见 `../SOURCE_IMPORT.md`。原始运行日志与私人交接材料留在提供的完整源码包，仓库保留公开摘要、测试夹具与截图。

仓库内 `ui-server.mts` / `scenario-adapter.mts` 使用根目录 `packages/`；在仓库根目录按锁文件安装依赖，再执行：

```sh
pnpm install --frozen-lockfile
node --import tsx android/qa/ui-server.mts /absolute/path/to/new-empty-test-folder
```

历史原生验收的上游版本为 `b70b67098437c42ee9a78687e585bae882a0fac9`。如需重跑该基线，应使用相应版本的隔离源码；脚本中的历史3.8升级APK、候选目录和模拟器工具路径需按本机配置。不要向用户生产服务器发命令。通用3.9源码不再支持历史私人预置入口，旧版预置用例仅作为历史记录保留。

该脚本在指定的测试目录创建 `sample-app`，启动端口为 8927 的真实 WebDCC 服务端，替换 Agent 进程为可控场景适配器。它不读取本机 Agent 的登录配置，不调用付费模型；仅修改测试目录内的样例文件。请使用新建的空测试目录。

手机与电脑位于可互通网络时，开发者需要按测试环境网络配置调整脚本的监听地址；脚本默认仅监听电脑 loopback。模拟器可通过 `10.0.2.2` 访问该地址。测试 token 固定为 `mobile-qa-token`，仅供本地隔离验收。

按以下路径操作实际安装包：

1. 绑定 → 选项目 → 创建任务 → 查看流式回复。
2. 审阅改动 → 查看源文件 → 返回 diff → 点击左侧行号 → 写意见 → 放入输入框。
3. 离开、重新进入同一任务，检查草稿和阅读位置。
4. Claude Code 场景停在审批请求时，先追加一条消息，检查排队状态。
5. 允许一次 → 回答选择题并补充文字 → 关闭、重新打开确认填写内容 → 发送回答。
6. 检查排队消息开始一次；停止新的待审批任务。
7. 以 `fail-once` 开头发送消息，服务端仅第一次拒绝。点击重试，检查同一原文只入库一次。
8. 断开传输网络，写入消息，强制关闭应用并重开；恢复网络，检查离线消息只入库一次。
9. 从历史位置发送新消息，检查自动定位；手动阅读历史时检查实时输出没有强行拉走阅读位置。
10. 从系统文件选择器选择文件，返回原任务，检查可见引用和服务器收到的文件内容。

协议单元测试直接使用 `./gradlew :app:testReleaseUnitTest`，无需模拟器。

## 3.1 appearance and reasoning checks

`v31-checkpoints.json` records nine additional flows. The screenshots include system light / dark, the reasoning selector and both thread appearances. The new-task assertion reads the actual SQLite reasoning field; the existing-task assertion also checks the scenario adapter call log. The scenario fast model declares only `low` and `high`, so the UI must restrict levels and normalize unsupported values when changing models.

## 3.3 手机审阅与输入区验收

`v33-checkpoints.json` 记录本版 18 条专项流程，`v33-unit-results.json` 记录 20 项测试结果。`screens/v33-final-*.png` 为实际原生 APK 截图。

在验收任务中发送包含 `review-mobile` 的内容，会产生四个文件的改动，包含长代码行、配置变更和已删除文档。打开改动审阅，按行号或文件写意见，跨文件暂存后统一放入原有输入框，确认服务端没有新增 user.message。切换为 Claude Code 的普通场景会停在审批请求，可检查权限按钮和停止位置；停止后服务端应出现 interrupted。

## 3.4 后台通知验收

`v34-unit-results.json`、`v34-checkpoints.json` 和 `v34-apk-verification.txt` 分别保存最终 release 的 30 项单元测试、原生通知交互检查和签名/版本结果。`screens/v34-*.png` 为真实原生界面及系统通知截图。

`notification/` 包含测试专用 UiAutomation / NotificationListener 驱动及运行器，均不编入正式 APK。在与主工程并排的 `WebDCC` 上游目录安装依赖后，准备如下环境：

```sh
python3 tools/bootstrap.py ../build-tools
python3 tools/bootstrap-emulator.py ../build-tools
python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest
python3 qa/notification/build-driver.py
python3 qa/notification/runner.py > ../qa-runtime/runner.log 2>&1
```

运行器保持运行，在另一终端依次运行 `python3 qa/notification/verify.py` 和 `python3 qa/notification/verify-lifecycle.py`。后者从已选中答案的原生问题面板继续。请使用新建的 `../qa-runtime` 目录，避免旧测试的放行文件提前结束任务；运行结束创建 `../qa-runtime/stop` 文件退出。模拟器仅供隔离验收，测试服务使用固定本地 token，不可部署为公共服务。

测试通过上游真实 REST / WebSocket / SQLite 链路创建任务。`notify-*` 场景在放行文件出现前保持运行，从而先确认 APK 的后台服务已启动，再结束任务或产生审批/提问。独立系统监听器记录实际通知及序号；通过系统通知栏点击检查任务跳转。检查内容还包括前台抑制、普通进程死亡恢复、重复提醒、外端中断、旧面板关闭、开关与空闲退出。

Android 13+ 的运行时通知授权需另外使用对应镜像验证；本项目记录的 Android 15 权限拒绝/重新授权来自此前同一通知实现的模拟器检查，API26 交互验收不能替代该项权限测试。没有连接用户实际服务器、实体手机或付费模型，也未进行连续六小时超时或厂商省电策略实测。

## 3.5 原生对话排序验收

最终发布包的单元测试、签名及校验值分别记录在 `v35-unit-results.json`、`v35-apk-verification.txt` 和 `v35-release.json`。`v35-checkpoints.json` 为原生交互检查记录，`screens/v35-*.png` 为实际安卓界面截图。`v35-build-series.json` 说明同次开发中补充取消视口恢复前后的两个构建。

使用新的空 `../qa-runtime` 目录，先按前文准备上游、构建工具、模拟器和驱动，再启动运行器并运行排序验收：

```sh
python3 qa/notification/runner.py > ../qa-runtime-runner.log 2>&1
# 另一终端，仍在本工程目录：
python3 qa/conversation-order.py
```

该脚本创建两个隔离项目和原生对话，通过系统触摸事件执行长按、拖动、取消和普通滚动；应用正式包不含测试入口。通过应用私有的隔离测试缓存确认顺序实际落盘，检查真实服务端命令计数确认拖动不会向 Agent 下发操作，并检查进程关闭/恢复、筛选槽位、两种模式切换、新回复、新建对话、项目隔离、长列表边缘滚动、置顶边界和暗色/窄屏大字布局。

脚本可按 `setup`、`drag`、`filters`、`updates`、`projects`、`scroll`、`final`、`appearance` 阶段运行；重复运行完整流程前应清理隔离测试目录，避免重复创建场景数据。源码包不包含实际缓存、测试服务器数据、SDK 或 Gradle 缓存。验收不使用付费模型、用户服务器或实体手机。
