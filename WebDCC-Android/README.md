# WebDCC Android 3.13.0

本目录为 WebDCC Android 3.13.0（`versionCode 17`）的公开源码，包含 Compose 源码、独立个人待办（Todo）模块、共享渲染器及协议样本，支持 AI 梳理、清单和关系图、自定义 OpenAI/Anthropic 模型与原生 Markdown/LaTeX。最低要求 Android 8.0（API 26），不包含任何预置服务器、token 或 API 密钥。

请先阅读 [ANDROID-3.13-REPORT.md](ANDROID-3.13-REPORT.md) 和 [ANDROID-3.13-BUILD.md](ANDROID-3.13-BUILD.md)。工具链和依赖缓存未包含，可用 `android/tools/bootstrap.py` 恢复。

公开仓库版本已脱敏移除签名私钥（`.keystore`）、预构建 APK 与 QA 过程产物。本地构建预览包时 `android/tools/build.py` 会自动生成临时调试签名；如需构建正式签名包，请通过 Gradle 属性传入自定义签名配置（`webdcc.releaseKeystore`、`webdcc.releaseStorePassword`、`webdcc.releaseKeyAlias`、`webdcc.releaseKeyPassword`）。
