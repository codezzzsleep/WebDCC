# Android 3.10

以 WebDCC `50657082dd9bd972c9abdf821ec165d802d93723` 的原生3.9为基础，versionCode14。保留多服务器、手动排序、主题和待办设置。没有预置服务器或 token。

修复长历史缺少 turn.started 仍显示启动、跨轮次 itemKey 冲突、旧缓存压住新详情和错过实时更新后不恢复的问题。前台活动会话定时只读核对；缺少终态证据时显示“执行状态待核对”，不伪造成功。原始用户输入与未处理审批独立查询，不推进事件回放游标。

同时补齐图片与会话的关联、队列附件身份、草稿版本号和两端冲突处理。普通工作区文件保留可见的引用路径，不把它误当成 Codex 不支持的原生文件输入；从网页恢复的结构化引用仍保留原身份。后台审批初始状态使用独立快照。

HTML 预览会先检查系统 WebView；缺失组件、初始化失败和渲染进程终止时显示可恢复提示，保留浏览器打开入口，避免异常直接退出应用。

原生会话成果包含文件、表单与提交记录；PDF、图片、文本采用原生显示，HTML 仅使用票据范围内的独立预览。表单发出前原样保存稳定提交ID，结果未知时重试同一个ID；文件继续修改会重新核对版本。来源可回到对话可编辑草稿，不会自动向模型发送。

上下文和资源显示服务端提供的原生用量、容量、已记录调用和可查询目录；unknown和服务器拒绝原因保持可见。服务器仍可能存在独立原生版本门禁，安卓不能代替服务端修正它。

成果读取依赖服务端 #552，独立审批依赖 #563，资源与上下文信息依赖 #587/#588。旧服务器没有独立审批接口时，仍保留已加载历史里的原请求；页外请求需要加载更早历史。缺失成果接口会显示更新服务器的提示。

## 构建

在本工程外的同级 build-tools 目录恢复 SDK、Gradle、JDK：

```sh
python3 tools/bootstrap.py ../build-tools
WEBDCC_BUILD_ROOT=../build-tools python3 tools/build.py :app:assemblePreview :app:assembleRelease :app:testDebugUnitTest :app:testReleaseUnitTest :todo-core:test
```

独立预览版应用ID是 com.webdcc.android.preview，使用 Release 优化，名称“WebDCC 预览”，与正式版分别保存数据，需要单独绑定。预览签名位于工程包同级 build-tools/signing/preview-debug.keystore，后续构建保留同一文件，避免不能更新预览版。公开源码与 tools/package.py 不包含签名材料；完整私人交付包另附预览签名。

正式应用ID为 com.webdcc.android，versionCode14。已从用户提供的3.9完整工程恢复 signing/local-development.keystore，证书 SHA-256 为 6ac6e6a53c075a716d73f0d8bd3e46204defbeb6dcc6981f422c5e5ab39d27e2，与原3.9 APK一致。私人完整工程包保留此签名文件，Release 构建会自动沿用原签名；公开 Git 源码仍排除此文件。

WebDCC-3.10.0.apk 是原应用ID的覆盖更新包，直接在原3.9上安装，保留原应用的数据；无需卸载旧版。WebDCC-3.10.0-preview.apk 是此前提供的独立预览版，两者数据各自独立。

当前覆盖包在已通过测试的未签名 Release 上补充原签名，没有更改应用代码或资源。qa/v310/evidence/signed-payload-check.json 逐项核对54个非签名ZIP条目完全一致，original-signed-310-signature.txt 验证 v2/v3 签名。实际旧版覆盖安装及绑定、草稿保留结果见 qa/v310-validation.json 的 originalSignatureUpgrade 字段。附带 unsigned APK 仅作为已验证构建基底，不能直接安装。

qa/v310-validation.json 记录当前交付源码的实际验收；恢复前的历史观察不能替代当前构建验证。受控模型验证不等于真实模型或用户私人部署验收。
