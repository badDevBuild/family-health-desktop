# 家庭健康桌面看板

一个以“身体系统 + 时间线”为主线的本地优先家庭健康桌面应用。它把体检报告、医院检查与个人日常状态整理成可追溯的健康事实，再由全量上下文 AI 健康助手生成面向普通家庭成员的解释、提醒与生活指南。

> 当前版本仍处于早期测试阶段。它可以根据来源说明已有诊断或给出有条件的医学判断，但不能代替医生的正式诊断、治疗决策或处方；遇到异常结果或身体不适，请咨询医生。

## 60 秒双画幅宣传短片

![家庭健康看板 V4 宣传短片海报（16:9）](docs/media/poster-16x9.jpg)

- [观看 / 下载 16:9 横屏版宣传片（1920×1080，约 8.3 MiB）](docs/media/family-health-v4-promo-16x9.mp4)
- [观看 / 下载 9:16 竖屏版宣传片（1080×1920，约 8.3 MiB）](docs/media/family-health-v4-promo-9x16.mp4) · [竖屏海报](docs/media/poster-9x16.jpg)

## 核心特点

- **本地优先**：SQLite 数据库（`family_health_v3` 15 张结构化表）、受保护原始报告文件（Vault）与本地备份默认保存在用户设备中。
- **器官中心**：按心血管、代谢、肝胆、肾脏、消化、血液、呼吸、五官八大身体系统组织健康档案。
- **双轴阅读**：同一份指标事实既能按身体系统聚合阅读，也能按时间轴回看多年变化与同日合并去重趋势。
- **原件直读，禁用本机 OCR**：扫描件、照片与 PDF 页面直接交给多模态大模型对照原图解析结构化指标与影像小结，支持“左看高清原件、右核结构化数值”的点击对照抽检。
- **全量事实 AI 健康助手**：支持全屏问答与单轮最多 10 张图片提问，回答自带精确至文档与页码的来源角标（如 `[D1#p2]`），并可点击“提炼个人记录”将对话中的有效状态提炼入库。
- **明确授权与脱敏防线**：目录监控、模型调用（支持本机 Ollama / CLI 与云端多协议）和外发自动脱敏均遵循显式授权边界，严守“不诊断、不开处方、禁用未经辨证中药”的医疗安全红线。
- **适合家庭**：大字号、温和平静的状态表达，以及非警报式的高可读性卡片层级。

## 核心界面一览

以下界面均由内置纯虚构示例数据与合成报告渲染生成：

| 身体图谱与健康总览 | 趋势曲线与原图对照 |
| :---: | :---: |
| ![身体图谱与健康总览](docs/media/screenshots/01-overview-body-atlas.png) | ![趋势曲线与原图对照](docs/media/screenshots/02-trends-and-evidence.png) |
| **全屏 AI 健康助手与个人记录提炼** | **多协议模型服务与安全授权设置** |
| ![全屏 AI 健康助手](docs/media/screenshots/03-ai-health-chat.png) | ![多协议模型设置](docs/media/screenshots/04-ai-settings.png) |

## 系统架构图

![家庭健康桌面看板 V4 系统架构图](docs/media/v4-system-architecture.svg)

深入实现说明见 [V4 核心重建与完整架构图](docs/desktop/v4-core-rebuild-architecture.md) 与 [桌面端架构](docs/desktop/architecture.md)。

## 快速上手与完整使用教程

> 完整图文使用步骤、原图核对流程、多模态模型配置与常见问题，请查看 [家庭健康桌面看板使用教程](docs/desktop/user-guide.md)。

1. **安装或启动**：下载并安装 macOS arm64 测试包（构建输出 `release/家庭健康看板-0.1.0-arm64.dmg`），或在本地仓库执行 `pnpm dev` 启动。首次打开内置纯虚构示例档案，可先体验完整浏览流程。
2. **配置模型服务**：点击右上角“设置模型服务”，按需配置本机（Ollama / 本机 CLI）或云端接口（OpenAI Compatible、OpenAI Responses、Google Gemini、Anthropic Claude）。
3. **导入健康资料**：直接拖入或选择体检 PDF、化验单照片与门诊记录，确认知情同意后由模型直读提取并触发全量综合分析。
4. **日常追踪与 AI 问答**：切换家庭成员查看身体图谱与跨年趋势；点击任一指标进入原图左右对照抽检；打开右侧或全屏 AI 健康助手追问报告细节，并在需要时点击“提炼个人记录”沉淀近期状态。

## 隐私边界

本仓库只包含应用源代码、设计文档、合成测试数据和构建配置，不应包含任何真实健康资料、数据库、备份、账号凭据、登录状态、本机绝对路径或已构建安装包。

AI 处理不是纯本地操作。只有用户明确授权后，应用才会把所选报告的必要页图像与同一成员的已整理历史记录及个人补充，发送给用户在应用设置中配置的本机或云端 HTTP 模型接口（支持 OpenAI 兼容、OpenAI Responses、Google Gemini、Anthropic Claude 协议）。应用默认不开启任何隐藏联网检索，且每次切换接口端点或接收方都会重新请求逐次知情同意。详细边界见 [隐私说明](docs/desktop/privacy-data-boundaries.md) 与 [威胁模型](docs/desktop/threat-model.md)。

用户可在顶部右上角的“设置模型服务”弹窗中配置服务端点、API Key 与提取/综合/复核模型名称（默认占位提示为 `gpt-4o`，可按各接口实际可用模型自由指定）。修改接口或模型设置仅作用于后续新启动的读取与综合分析，不会改写或删除此前已发布的解读结果；API Key 优先经系统钥匙串（macOS Keychain / Windows DPAPI 等 `safeStorage` 能力）加密保存，若系统钥匙串不可用，则退回使用同目录中以仅本机属主可读写权限（`0600`，仅 Unix/macOS 生效；Windows 不设置 POSIX 权限位）存放的随机主密钥进行 AES-256-GCM 加密文件保管（整体复制该密钥目录会一并带走主密钥与密文），绝不回传给渲染进程或随代码仓库提交。

## 本地开发与构建

要求：Node.js 22、pnpm 10。

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm dev
```

构建未签名测试目录或 macOS arm64 DMG 安装包：

```bash
pnpm build:unpack
pnpm package:mac:arm64
```

公开提交前，请先暂存文件并运行：

```bash
pnpm scan:public
```

## 文档

- [使用教程（V4 桌面端）](docs/desktop/user-guide.md)
- [V4 核心重建与完整架构图](docs/desktop/v4-core-rebuild-architecture.md)
- [产品与桌面端规格](family-health-desktop-spec-v1/)
- [架构说明](docs/desktop/architecture.md)
- [安全设计](docs/desktop/security-design.md)
- [发布验收清单](docs/desktop/release-acceptance-checklist.md)
- [第三方组件声明](docs/THIRD_PARTY_NOTICES.md)

## 参与贡献

请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [SECURITY.md](SECURITY.md)。测试资料必须是合成数据，不得提交真实健康信息。

## 许可证

本项目采用 [MIT License](LICENSE).
