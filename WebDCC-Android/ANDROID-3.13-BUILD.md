# Android 3.13构建

工程根下的android/为Gradle项目，shared/提供测试样本和图形组件源文件，build-tools/signing/保存原预览签名，android/signing/保存原正式签名。

JDK17、Gradle8.11.1、Android SDK35。可运行 `python3 android/tools/bootstrap.py build-tools` 准备隔离工具链，再在根目录执行：

```sh
python3 android/tools/build.py :app:assembleRelease :app:testDebugUnitTest :app:testReleaseUnitTest :todo-core:test
```

如使用自选工具链目录，设置 `WEBDCC_BUILD_ROOT=/absolute/path/to/toolchain`；先把build-tools/signing/preview-debug.keystore复制到工具链signing/目录。不要重新生成签名，不要同时启动共享缓存的多个Gradle构建。

生成APK位于android/app/build/outputs/apk/release/或preview/。交付正式包的包名为com.webdcc.android，签名必须与既有3.10一致。发布优化会移除反射引用的类，必须保留proguard-rules.pro中公式库规则。

图形JS资产已内置，两端统一来源位于shared/diagram-renderer：

```sh
cd shared/diagram-renderer
npm ci
npm run build
```

源码包未附鸿蒙工程。若只构建安卓，build.mjs仍会生成另一个平台的同字节资源目录，不影响安卓。执行 shared/qa/diagram-browser.mjs 需要playwright-core和实际Chromium，可用QA_CHROME、PLAYWRIGHT_MODULE指定路径。没有服务器或付费模型验收请求。

最终机器验证：将正式APK复制到builds/WebDCC-3.13.0.apk，保留原3.10/3.11/3.12APK作为签名对照，设置WEBDCC_BUILD_ROOT后运行 `python3 android/qa/verify-personal-release.py`。最终私人工程打包运行 `python3 tools/package_android.py`；其默认输出位于工程相邻的deliverables目录。
