# 3.9 原生多服务器验收

仅使用隔离服务，禁止向用户生产服务器发命令或调用付费模型。真实上游固定为 `b70b67098437c42ee9a78687e585bae882a0fac9`，置于 Android 工程旁的 `WebDCC`。安装该上游依赖，再让 Android 工程的 node_modules 指向其 node_modules。

先构建未改动的 3.8 到 `../baseline-38/WebDCC-Mobile`，沿用 `signing/local-development.keystore`，作为真实 versionCode 12 到 13 的覆盖安装输入。构建 3.9：`python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest :todo-core:test`。

安装可选模拟器工具后运行 `python3 qa/notification/build-driver.py`。隔离运行目录通过 WEBDCC_QA_STATE 指定，把默认 `../qa-runtime/driver` 链接到该目录的 driver 子目录。运行 `WEBDCC_QA_MULTI=1 python3 qa/notification/runner.py`，它启动两台凭据、数据库和测试 Agent 独立的上游实例（8927 / 8937），以及真正的 Android 模拟器。等待 READY 后，在另一执行会话里通过文件 RPC 运行验收客户端：

```
python3 qa/v39-acceptance.py upgrade bind_second archives isolation notifications offline remove finish
python3 qa/v39-todo-cross-server.py todo expiry
```

两边必须使用相同的 WEBDCC_QA_STATE。每个运行目录同一时刻只能有一个验收客户端；服务与 ADB 保留在 runner 的命名空间，其他会话通过 `qa/notification/client.py` 访问，不另起 ADB。

Android13+ 通知权限另用新的 WEBDCC_QA_STATE 与 WEBDCC_QA_API=35 启动 runner，运行 `python3 qa/v39-modern-acceptance.py`。它检查拒绝权限后仍可整理、重新授权、实际系统通知、点击草稿恢复及空闲服务退出。模拟器启动失败不能算成应用验收成功。

运行目录保留原始通知监听记录、每条检查的 APK SHA-256、截图及服务检查。仅把脱敏的证据复制进 qa；不要打包 populated SharedPreferences、数据库、用户缓存、令牌或运行目录。`qa/v39-release.json` 和 `VALIDATION.md` 记录最终实际通过的范围；脚本中存在一个用例不表示该用例已经通过。

最终元数据回归另运行 `python3 qa/v39-metadata-acceptance.py`，需要保留上述已准备的隔离 A/B 缓存并把最终 APK 放在脚本所指的 candidate-39 输出。fixture 的 large-metadata-id 标记只控制合成大响应，不会出现在生产 APK。该用例断言旧大正文和大详情不会进入列表缓存，并核对命令数、草稿和排序。
