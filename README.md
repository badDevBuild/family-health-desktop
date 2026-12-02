# 家庭健康桌面看板

一个以“身体系统 + 时间线”为主线的本地家庭健康桌面应用。它把体检报告、医院检查与个人备注整理成可追溯的健康事实，再生成面向普通家庭成员的解释、提醒与生活指南。

> 当前版本仍处于早期测试阶段。它可以根据来源说明已有诊断或给出有条件的医学判断，但不能代替医生的正式诊断、治疗决策或处方；遇到异常结果或身体不适，请咨询医生。

## 核心特点

- 本地优先：数据库、原始报告和备份默认保存在用户设备中。
- 器官中心：按心血管、代谢、肝胆、肾脏等身体系统组织信息。
- 双轴阅读：同一份事实既能按身体系统查看，也能按时间线查看。
- 来源可追溯：健康结论保留到原报告片段的证据引用。
- 全量事实一次综合：结果及必要检查条件只读一份，原文与来源关系保留本机；旧记录的条件按报告补齐并缓存，不用历史分析摘要替代事实。
- 明确授权：目录监控、AI 处理和备份恢复均遵循显式授权边界。
- 适合家庭：大字号、温和平静的状态表达和移动端友好的信息层级。

## 隐私边界

本仓库只包含应用源代码、设计文档、合成测试数据和构建配置，不应包含任何真实健康资料、数据库、备份、账号凭据、登录状态、本机绝对路径或已构建安装包。

AI 处理不是纯本地操作。只有用户明确授权后，应用才会把所选报告的必要页图像与同一成员的已整理历史记录及个人补充，发送给用户在应用设置中配置的本机或云端 HTTP 模型接口（支持 OpenAI 兼容、OpenAI Responses、Google Gemini、Anthropic Claude 协议）。应用默认不开启任何隐藏联网检索，且每次切换接口端点或接收方都会重新请求逐次知情同意。详细边界见 [隐私说明](docs/desktop/privacy-data-boundaries.md) 与 [威胁模型](docs/desktop/threat-model.md)。

用户可在顶部右上角的“设置模型服务”弹窗中配置服务端点、API Key 与提取/综合/复核模型名称（默认占位提示为 `gpt-4o`，可按各接口实际可用模型自由指定）。修改接口或模型设置仅作用于后续新启动的读取与综合分析，不会改写或删除此前已发布的解读结果；API Key 优先经系统钥匙串（macOS Keychain / Windows DPAPI 等 `safeStorage` 能力）加密保存，若系统钥匙串不可用，则退回使用同目录中以仅本机属主可读写权限（`0600`，仅 Unix/macOS 生效；Windows 不设置 POSIX 权限位）存放的随机主密钥进行 AES-256-GCM 加密文件保管（整体复制该密钥目录会一并带走主密钥与密文），绝不回传给渲染进程或随代码仓库提交。

## 本地开发

要求：Node.js 22、pnpm 10。

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm dev
```

构建未签名测试包：

```bash
pnpm build:unpack
```

公开提交前，请先暂存文件并运行：

```bash
pnpm scan:public
```

## 文档

- [产品与桌面端规格](family-health-desktop-spec-v1/)
- [架构说明](docs/desktop/architecture.md)
- [安全设计](docs/desktop/security-design.md)
- [发布验收清单](docs/desktop/release-acceptance-checklist.md)
- [第三方组件声明](docs/THIRD_PARTY_NOTICES.md)

## 参与贡献

请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [SECURITY.md](SECURITY.md)。测试资料必须是合成数据，不得提交真实健康信息。

## 许可证

本项目采用 [MIT License](LICENSE)。
