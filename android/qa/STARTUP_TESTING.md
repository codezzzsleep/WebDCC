# 3.6 私人预置启动验收

## 3.6.1 自动连接恢复

`preset-startup-recovery.py` 验证“初次连接与失败时不出现链接输入”以及自动恢复，不要求点击重试来通过恢复检查。构建命令为 `python3 tools/build.py -Pwebdcc.requirePreset=true :app:testReleaseUnitTest :app:assembleRelease > ../build-tools/release-v361.log 2>&1`。继续使用下文的独立模拟器运行器，再运行 `python3 qa/preset-startup-recovery.py`。

首个 `setup` 阶段要求隔离设备先安装过 3.6.0 / versionCode 9，检查真实覆盖安装到 3.6.1 的行为。若只具备最终 APK，可以先安装它，再依次执行 `transient cookie notification_retry manual notifications`，单独覆盖新装、503 自动重试、前后台暂停恢复、服务器 Cookie 失效恢复、通知目的地保留、401 停止重试、主动更换服务器，以及实际完成通知与空闲退出。不要把跳过的覆盖安装检查算为通过。

此版本的代理增加了临时故障、凭据拒绝和 Cookie 轮换开关；这些只改变本地合成服务。请求审计仍不保存查询串、登录凭据或 Cookie。实际源代码的 Java 认证检查另保存为 `v361-production-readonly-auth.txt`，只包含认证成功、目标 HTTP 状态及 GET 范围。

同一份 AVD 同时只能启动一个运行器；先等待旧运行器退出。运行数据与锁文件都属于工程外的 `../qa-runtime`，不能放进源码包。

## 3.6.0 历史验收

`preset-startup.py` 操作实际的 3.6 release APK。APK 中的服务器地址保持真实预置值，但模拟器的全局 HTTP 代理指向 `preset_fixture.py`，由本地隔离服务提供合成任务；该服务没有转发代码，不连接生产服务器。它拒绝非 GET 请求，并记录不含查询串的路径及 WebSocket 操作名称。

## 重现

1. 按工程说明准备 `../build-tools`；运行 `python3 tools/bootstrap-emulator.py ../build-tools`。
2. 复制 `tools/launch.properties.example` 到 `../private-build/launch.properties`，填写本人的预置登录链接。不要把该文件放入源码目录。
3. 运行 `python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest`，将构建日志保存为 `../build-tools/release-final.log`。测试会等待其中的 `BUILD SUCCESSFUL`。
4. 运行 `python3 qa/notification/build-driver.py`。验收驱动有独立包名，不属于生产 APK。
5. 在一个终端运行 `python3 qa/preset-runner.py > ../preset-runner.log 2>&1`；出现 `READY` 后，在另一个终端运行 `python3 qa/preset-startup.py`。
6. 完成后创建工程外的 `../qa-runtime/stop` 文件，运行器会关闭代理和模拟器。

启动验收使用专用模拟器并清除其测试应用数据。不要改成连接自己的手机执行。运行器和控制端须共享文件系统；同一时刻只运行一个控制端，避免覆盖动作队列。全部运行数据、截图原件和设备缓存位于工程外的 `../qa-runtime`，源码包只保存明确选择的脱敏结果。

各阶段可单独传入：`setup intents upgrade recovery notifications`。`upgrade` 依赖 `intents` 建立的隔离旧服务器数据，`notifications` 依赖 `recovery` 结束时的首页状态。脚本不会向生产服务器发送测试命令。

本次在完整 10 项检查后修正了一处外观说明文案，并再次构建。另执行 `delivery` 阶段复核交付二进制；该阶段等待 `../build-tools/release-delivery.log` 的构建成功结果，记录 3 项交付检查。正常重建同一份最终源码时，直接对最终 APK 执行完整 10 项即可，不必重建早期二进制。

## 验收范围

- 新装默认暗色、自动认证、Keystore 加密 Cookie、准确的默认对话与所属项目。
- 普通冷启动复用 Cookie；通知目标、分享连接和手动服务器选择的优先级；配置变更保持当前窗口。
- 一次性迁移旧连接，保留旧草稿，旧待发送队列不在迁移时恢复或发送。
- 登录失败重试，手动亮色偏好保持。
- 实际 Android 完成通知、进程结束后的点击导航、提醒去重、空闲监听退出。
- 所有应用请求为 GET，WebSocket 仅订阅及心跳；不发送聊天、审批、停止或草稿写入。

`v36-production-readonly-auth.txt` 和 `v36-default-window-readonly.json` 是另行执行的真实服务器只读认证及目标窗口接口检查。这两项不属于合成 UI 验收，也不代表实体手机、长历史压力或付费模型验收。
