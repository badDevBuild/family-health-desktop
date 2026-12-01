# 第三方开源组件与许可证声明（Third-Party Notices）

本文件记录「家庭健康看板」（Family Health Desktop）桌面应用所使用的核心第三方开源软件组件、运行时依赖及许可证合规说明。完整依赖锁定树以仓库根目录 `pnpm-lock.yaml`、各软件包内置 `LICENSE` 文件以及打包产物 `Resources/` 目录随附文本为准。

应用自身源代码许可证见根目录 [`LICENSE`](../LICENSE)；隐私保护与非医疗诊断免责声明见 [`LEGAL_NOTICES.md`](./LEGAL_NOTICES.md)。

---

## 一、核心生产依赖与内置运行时组件许可证表

| 组件名称 | 声明/锁定版本 | 用途说明 | 许可证 | 上游项目地址 |
| :--- | :--- | :--- | :--- | :--- |
| `electron` | `^38.1.2` | 跨平台桌面应用外壳与渲染运行时 | MIT | <https://github.com/electron/electron> |
| `react` / `react-dom` | `19.2.4` | 桌面看板前端用户界面渲染 | MIT | <https://github.com/facebook/react> |
| `better-sqlite3` | `^12.2.0` | 本机 SQLite 数据库存储、WAL 事务与一致性快照备份 | MIT | <https://github.com/WiseLibs/better-sqlite3> |
| `@napi-rs/canvas` | `0.1.100` | 在本机将扫描版 PDF 页面安全光栅化为受控 PNG 图像 | MIT | <https://github.com/Brooooooklyn/canvas> |
| `pdfjs-dist` | `^5.4.149` | PDF 文本提取、页数解析、CMap 字形映射与页面渲染 | Apache-2.0 | <https://github.com/mozilla/pdf.js> |
| `libheif-js` | `1.19.8` | 在本机离线解码 iPhone 拍摄的 HEIC/HEIF 体检报告照片 | LGPL-3.0 | <https://github.com/catdad-experiments/libheif-js> |
| `mammoth` | `^1.10.0` | 解析 `.docx` 文档正文、表格与内嵌媒体关系 | BSD-2-Clause | <https://github.com/mwilliamson/mammoth.js> |
| `jszip` | `3.10.2` | `.docx` 容器条目路径校验、数量限制与解包体积预检 | MIT | <https://github.com/Stuk/jszip> |
| `word-extractor` | `1.0.4` | 受控读取旧版二进制 `.doc` 文档文字流 | MIT | <https://github.com/morungos/node-word-extractor> |
| `file-type` | `^21.0.0` | 基于文件魔数识别导入报告的真实媒体格式 | MIT | <https://github.com/sindresorhus/file-type> |
| `iconv-lite` | `^0.7.0` | 中文历史报告文本字符编码转换（GBK/GB18030/UTF-8） | MIT | <https://github.com/ashtuchkin/iconv-lite> |
| `parse5` | `8.0.1` | 本地受控 HTML 结构化解析与清洗 | MIT | <https://github.com/inikulin/parse5> |
| `chokidar` | `^4.0.3` | 用户显式授权的本地收件箱文件夹变更监听 | MIT | <https://github.com/paulmillr/chokidar> |
| `date-fns` | `^4.1.0` | 检查日期与复查日程计算 | MIT | <https://github.com/date-fns/date-fns> |
| `https-proxy-agent` | `7.0.6` | 本地网络代理连接适配 | MIT | <https://github.com/TooTallNate/proxy-agents> |
| `lucide-react` | `^0.544.0` | 界面温和矢量图标集 | ISC | <https://github.com/lucide-icons/lucide> |
| `zod` | `^4.1.11` | 前后端契约、AI 结构化回包与存储边界运行时校验 | MIT | <https://github.com/colinhacks/zod> |
| `@openai/codex` | `0.160.1` | 可选内置 Codex CLI 协议运行时（按 Apache-2.0 分发） | Apache-2.0 | <https://github.com/openai/codex> |
| LibreOffice（候选） | `26.8.0.3`（当前未随包分发） | 旧版 `.doc` 本机无界面转换候选组件 | MPL-2.0（含子组件许可证） | <https://www.libreoffice.org/> |

---

## 二、`libheif-js`（LGPL-3.0）权利声明与组件替换路径说明

本应用使用未经修改的上游发行版 `libheif-js`（版本 `1.19.8`）及其底层 `libheif`（由 Struktur AG 开发）WebAssembly/JavaScript 解码组件，用于在用户本机离线将 `.heic` / `.heif` 照片解码为标准位图。该组件依据 **GNU Lesser General Public License v3.0（LGPL-3.0）** 授权分发。

### 1. 源码获取与上游许可证

- 本应用未对 `libheif-js` 或 `libheif` 作出任何源码修改。
- 上游源码仓库与对应版本标签：
  - `libheif-js`（`v1.19.8`）：<https://github.com/catdad-experiments/libheif-js>
  - `libheif`（Struktur AG 上游库）：<https://github.com/strukturag/libheif>
- LGPL-3.0 完整协议文本随附于解包组件目录内的许可证文件，亦可参阅 GNU 官方文本：<https://www.gnu.org/licenses/lgpl-3.0.html>。

### 2. 安装包内独立解包位置与用户替换路径

为保障用户在 LGPL-3.0 下的审查、调试与替换权利，本应用在打包配置（`electron-builder.yml` 的 `asarUnpack`）中已将 `libheif-js` 完全置于 `app.asar` 归档之外，以独立可读写目录形式存放：

- **macOS 安装包路径**：
  `家庭健康看板.app/Contents/Resources/app.asar.unpacked/node_modules/libheif-js/`
- **Windows 安装目录路径**：
  `<应用安装目录>\resources\app.asar.unpacked\node_modules\libheif-js\`

用户若需自行审计、调试或使用接口兼容的修改版 `libheif-js` 进行替换，可按以下步骤操作：

1. 退出正在运行的「家庭健康看板」桌面应用；
2. 备份上述 `app.asar.unpacked/node_modules/libheif-js/` 目录；
3. 将保持相同 CommonJS/WASM 导出契约的兼容版本构建产物覆盖至上述 `libheif-js` 目录；
4. **macOS 系统签名提示**：若您使用的是经 Apple Developer ID 签名与公证的 macOS 应用包，替换应用包内部文件会使原有代码签名失效并触发 macOS Gatekeeper 拦截。您可在替换后于本机终端使用自签名重签该应用包以供个人运行调试：
   `codesign --force --deep --sign - "/Applications/家庭健康看板.app"`

---

## 三、字体映射与旧版文档转换边界

1. **PDF CMap 字符映射资源**：随应用在 `Resources/pdfjs-cmaps` 目录分发的 Adobe CMap 文件源自 `pdfjs-dist`，遵循 Apache-2.0 与上游 Adobe BSD 风格许可条款，专用于保障中文医院检验单与体检 PDF 的字形准确解析。
2. **旧版 `.doc` 能力边界**：`word-extractor` 仅用于受控文字流辅助读取；完整版式转换适配器仅在目标平台组件通过版本、哈希、代码签名与许可证门禁后方会启用。详细门禁标准参见 [`desktop/libreoffice-component-gate.md`](./desktop/libreoffice-component-gate.md)。
