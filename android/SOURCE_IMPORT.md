# Android 3.9.0 源码来源

本目录从用户提供的完整 `WebDCC-3.9.0-full-project.zip` 同步，对应已发布的 [WebDCC v1.1](https://github.com/codezzzsleep/WebDCC/releases/tag/v1.1) 中 `WebDCC-3.9.0.apk`。Android 版本为 **3.9.0 / versionCode 13**，应用 ID 为 `com.webdcc.android`；WebDCC 服务端版本与 Android 版本独立。

输入源码 ZIP 的 SHA-256 为 `c6dfdc61eddc3c167d2090e3720f323d3253c347c2ed98aba9d12012426e6b18`。应用、Todo 模块、相应测试与构建文件共75份，均与输入包逐字节一致。同步不修改应用行为、签名、权限、模型请求或通用空启动配置。仓库路径、README和构建说明已适配；公开历史夹具中的私人地址/窗口改为固定示例，原始包继续保留原材料。

公开仓库不包含签名私钥。复现下列原签名发布构建前，将用户原始包中的 `signing/local-development.keystore` 放在本地同路径；该文件已被Git和源码打包工具排除。

2026-11-29 在 JDK17、Gradle8.11.1、SDK35 / Build Tools35.0.0 下重新执行：

```sh
cd android
python3 tools/bootstrap.py ../build-tools
python3 tools/build.py :app:assembleRelease :app:testReleaseUnitTest :todo-core:test
```

构建通过，131项现有单元测试全部通过：app78项、todo-core53项，无失败、错误或跳过。可通过 `WEBDCC_BUILD_ROOT` 选择已准备的外部工具目录；Android Studio或已有SDK环境也可直接使用 Gradle Wrapper。

| 核对项目 | 已发布 v1.1 APK | 本次重新构建 |
| --- | --- | --- |
| 版本 | 3.9.0 / 13 | 3.9.0 / 13 |
| 字节数 | 1,930,985 | 1,930,985 |
| SHA-256 | `66a05636ae0634f21f5a2f2099280bc9a2df4df11dc10aef58781d0edd5d07bb` | `7610cf41c5420ec28ce61de91cb3c31fd6b49dbe5bcd308c89b7e90e2bf786d6` |
| 签名证书 SHA-256 | `6ac6e6a53c075a716d73f0d8bd3e46204defbeb6dcc6981f422c5e5ab39d27e2` | 相同 |

两份APK经签名验证，ZIP内113个文件的解压内容及ZIP元数据逐项相同；整包哈希不同，未宣称二进制完全相同。原有 v1.1 标签、Release及APK没有替换。本地开发签名用于保持此前侧载升级兼容；应用不内置用户服务器、token或默认会话。

`qa/source-sync-390.json` 记录本次源码同步结果。`VALIDATION.md`、`qa/v39-*` 及历史各版本记录来自输入包，保留原有实际范围与失败说明。本次没有重跑原生模拟器、实体手机、通知许可、三家Agent或付费模型验收，历史记录不计成本次新增通过。

私人交接指令、内部附件身份、原始运行日志和生成的混淆映射保留在原始源码包，不进入公开仓库；仓库包含可公开的验证摘要、原生夹具、截图和构建恢复工具；签名私钥仅保存在原包及本地。应用构建不会编入 `qa/`。旧3.1的混淆映射已从当前目录移除，防止误认为它对应3.9。
