# Codex 0.173.0 协议核对

保留原始 0.167.0 协议基线，为 0.173.0 保存并选择其官方 `app-server generate-json-schema` 导出结果。其他已支持版本继续使用各自的已审核合同；未知版本不自动加入。

与 0.172.0 官方导出相比，变化集中在五项 v2 声明：Config 移除客户端搜索 Provider 字段，ConfiguredHookHandler 调整 Hook 合同，FsGetMetadataResponse 增加文件大小，GatewayOAuthLoginParams 增加目标选择，WebSearchProvider 声明移除。审批、工具结果、会话/轮次和模型用量的对应声明保持一致。新版本的模型目录、配置和原生通知依照新的导出合同验证，避免借用旧版本缓存的 validator。

验收需同时核对官方二进制版本、导出指纹、原生初始化、模型目录/配置、实际工具和恢复场景。仅更新版本允许清单或通过源码测试，不代表当前 Provider 和全部原生行为已经验收。
