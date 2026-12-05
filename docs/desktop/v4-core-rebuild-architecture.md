# 家庭健康桌面端 V4（方案 B：保壳换核）架构定稿与实施蓝图

> **状态**：已拍板定稿（2026-12-01）

> **实施分支**：`v4-core-rebuild`

> **核心策略**：保留 Electron 安全外壳、基础转码工具与温暖卡片视觉，大刀阔斧拆除中间层形式化证明门禁、补丁山脉与三代叠加存储，重建可收敛的通用多模态健康资料处理内核。

---

## 一、背景与根因诊断：为什么旧版“永远优化不完”

经过对 `dashboardApp` 全链路约 17.45 万行代码（手写生产代码 85,914 行 / 测试 80,556 行 / `schemas/codex` 8,022 行）的端到端源码审计与演进复盘，问题核心不是大模型读不懂体检报告，而是 **5 个环环相扣的一阶架构根因**：

1. **证明范式错位（最本质根因）**：企图用确定性代码（逐字符偏移树 `before+row+after`、全局唯一子串、加密短键 Wire、`$s/$v/$r/$p` 四字典压缩、34 个 `assessment-*` 修复模块）去形式化证明非确定性的多模态 LLM 输出。提示词膨胀至 170 KB，陌生医院版式一来必撞硬门禁，陷入“门禁误杀 → 写样本特化补丁 → 焊死单测 → 下次再破防”的死循环。
2. **失败传播无隔离（乘法雪崩 + 新败旧空）**：20 份报告绑定为 1 个 Fail-Stop Job，单份报错即连坐整批；20 份报告被切片/补核裂变为 160～800+ 次请求，一次跑通概率崩塌；存储层 25 处 `invalidateMemberAssessmentSnapshots` 在变更时直接把旧版置为 `stale` 且读取层返回 `null`，新分析失败反手把用户原本可读的旧解读变空。
3. **多引擎强塞单一状态机**：将 Codex App-Server、Direct HTTP API、Antigravity `agy` CLI、Claude Code CLI、Gemini CLI 强塞进 Codex 专有的 `thread_starting → thread_ready` 恢复契约与 `quota` 模型，引发非 Codex 通道常规失败重试死锁（`RUNTIME_RECOVERY_UNSAFE_RESEND`）、429 不自动退避、定时任务永久卡在 `waiting_quota` 与 30 分钟非流式干等。
4. **数据模型窄化 + 三代叠床架屋**：`clinical_statements` 表在运行时 0 读写，影像/病理/出院小结等非化验资料被迫硬塞进 `observations` 化验表并因未命中词典被打标 `partial`；同日同次检查多来源（PDF + 截图）整日剔除出趋势，跨机构检测方法不同拆成断线；64 张表 / 47 次迁移 / 14,561 行单体存储与 31 个前端确认弹窗交织出多处操作死胡同。
5. **验收指标失真（测试幻觉）**：7,651 项单测中 62.9% 是在用 `it.each` 锁定历史补丁与已废弃的 `legacy` 路径，真实模型异构金标 `NOT_RUN`，缺乏面向“20 份异构真实资料端到端通过率、耗时、人工介入率”的北极星验收。

---

## 二、V4 架构硬预算

| 资产维度 | 重构前（HEAD） | V4 硬预算 | 压缩幅度 |
|---|---:|---:|---:|
| 核心处理引擎（提取 + 评估 + AI 运行时 + 调度 + 契约） | ~48,000L（+8,022L `schemas/codex`） | **~6,700L** | **-86% ～ -88%** |
| 存储层（表数 / 代码行） | 64 表 / 47 迁移 / 15,729L | **13 表 / ~2,100L** | **表 -80% / 行 -87%** |
| 桌面外壳与前端（IPC / 弹窗 / 代码行） | 75 IPC / 31 弹窗 / ~14,500L | **19 IPC + 3 推送 / 3 弹窗 + 1 抽屉 / ~9,500L** | **IPC -75% / 弹窗 -90%** |
| 手写生产代码总计 | **85,914L** | **~18,500L（硬红线 ≤ 22,000L）** | **-78%** |
| 20 份混合报告调用数与耗时 | 160～800+ 次 / 25 分钟～4.5 小时+ | **35～65 次 / 3～10 分钟** | 提速 **5× ～ 15×** |
| 自动化验证体系 | 7,651 项合成/锁补丁单测 | **200～300 项高价值集成测试 + 20 份真模型北极星** | 根除测试幻觉 |

---

## 三、跨模块统一契约与枚举标准

所有模块（提取、存储、评估、IPC、前端）严格共享以下唯一枚举与状态定义：

1. **文档类型 `doc_type`（9 值）**：
   `checkup | lab | imaging | pathology | discharge | outpatient | prescription | vaccination | other`
2. **一等临床叙事分类 `clinical_findings.kind`（9 值）**：
   `imaging | pathology | discharge_summary | outpatient_note | checkup_summary | ecg_or_function | medication_record | procedure_or_vaccine | other`
3. **检验异常标志 `abnormal_flag`（7 值）**：
   `normal | high | low | positive | negative | abnormal | unknown`
4. **叙事严重度 `severity_hint`（4 值）**：
   `normal | attention | urgent | unknown`
5. **文档状态与任务状态严格分离**：
   - `documents.status`（8 态）：`unassigned | queued | extracting | needs_member | ready | ready_with_attention | failed | non_medical`（`excluded` 为独立布尔列）
   - `extraction_jobs.status` & `assessment_jobs.status`（7 态）：`queued | running | retry_wait | waiting_auth | succeeded | failed | cancelled`
6. **低置信度与定位统一字段**：
   `needs_attention`（布尔）+ `attention_reason`（文本）+ `region_hint`（页内区域提示文本，彻底废除逐字偏移树）
7. **成员综合复核状态与过期判定**：
   - `review_status`（4 值）：`verified_passed | verified_revised | unverified_fallback | legacy_imported`
   - 过期判定：仅对比 `members.data_version`（单调递增整数）与 `assessment_snapshots.based_on_data_version`，绝不修改旧版 `published` 状态。

---

## 四、五大核心模块设计

### 4.1 精简 13 张 SQLite 表与零丢失旧库迁入
启用全新 V4 库（`PRAGMA foreign_keys = ON; journal_mode = WAL; user_version = 1;`），按领域拆分为 5 个 Repository：

1. `members`：成员档案、别名、`data_version`（成员事实变化时递增）。
2. `documents`：原件不可变路径 `vault_rel_path`、`sha256`、`doc_type`、`reported_subject_name`、`status`、`excluded`、`error_code`/`error_message`。
3. `document_pages`：物理页预览图与可选 `native_text`（供前端对照原图，不再承担断点存储）。
4. `extraction_chunks`：按页区间键控 `(document_id, start_page, end_page, prompt_version, status, output_json)`——支持同文档多页组并发写、超时二分拆页无主键冲突，并在身份冲突时实现**改归属 0 重读**。
5. `extraction_jobs`：单文档独立提取任务，含 `attempt_count`、`next_retry_at`、`lease_owner`、`lease_expires_at`。
6. `lab_results`：一等结构化检验指标，包含原值/单位/参考范围/换算值、`converted_from_unit`、可选 `canonical_code`（未命中照常展示）、`needs_attention`、`attention_reason`、`region_hint`（同日去重在查询投影层动态计算）。
7. `clinical_findings`：一等临床叙事表，包含 `kind`、`department`、`body_part`、`start_page`、`end_page`、`findings`、`impression`、`recommendations`、`key_metrics_json`、`severity_hint`、`needs_attention`、`attention_reason`。
8. `attention_items`：待用户轻确认项（文档归属待定、低置信度数值/日期/摘要）。
9. `member_notes`：用户手动补充的既往史、过敏、当前用药、居家自测与生活偏好。
10. `assessment_jobs`：成员级防抖综合分析任务。
11. `assessment_snapshots`：**永不清空旧版**的快照表，部分唯一索引保证每成员最多 1 条 `published`；只有新快照发布成功时原子把旧 `published` 转为 `archived`。
12. `action_items`：复查提醒与日常行动项，跨快照保留用户勾选完成状态。
13. `app_settings`：模型通道、首次服务商授权等轻量键值。排障日志写入本地轮转 JSONL（`workspace/logs/events.jsonl`），严禁反读参与状态机。

> **旧库平滑切换**：启动 V4 时将旧 `health.db` 自动冷备份归档，由 `legacy-v3-importer.ts` 只读迁入成员、原件记录（**零拷贝复用现有 `vault/` 目录**）、手动备注、行动项、旧已发布分析快照（标记为 `legacy_imported` 及其来源映射，确保切库首次打开旧版立即可读），并平铺迁入可用基础观测事实；所有从属表统一 `ON DELETE CASCADE`，删除单份报告恢复为 1 条 `DELETE FROM documents WHERE id = ?`。

### 4.2 通用多模态提取与软标准化
- **资料准备**：复用原 `packages/ingestion` 的魔数检测、SHA-256、PDF 打开、HEIC 解码、内置 Office 渲染与长图 15% 重叠切片（Phase 0 临时调用现有导出，Phase 1/2 物理删旧包前抽离并入 `packages/engine/src/ingestion/`）；**剥离**像素白行切片与 PDF 矢量字形反证器。送模型图统一缩放至长边 `<= 2048px` JPEG，按**每批最多 6 页自然分页**（1～6 页报告固定 1 次调用；超长竖图与长报告并发提取）。
- **极简双模态提示词（< 4.5 KB）**：一次输出 `documentMeta`、`labResults[]` 与 `clinicalFindings[]`；模糊/反光/手写字段标 `needsAttention: true` + `regionHint`，绝不阻塞同页其他清晰项目；非医疗票据直接标 `isMedicalDocument: false`。
- **身份归属 3 态**：未选人上传标 `unassigned`（0 消耗）；已选人且原件未印姓名默认信任入库；检出明确冲突姓名标 `needs_member` 并**保留 `extraction_chunks` 成果，改归属 0 重读直接入账**。
- **软标准化与去重换算**：`packages/health-core` 的 136 条词典降级为软映射（未命中不打 `partial`）；仅维护家庭体检 **Top 12 高频单位换算**；查询投影层实时执行**同日重复来源折叠**（PDF 与手机截图合并为 1 个趋势点并保留双溯源）与宽松单位建线（不因检验方法字段缺失而断线）。

### 4.3 极简 2 步成员综合与硬安全底线
- **干净脱敏输入**：彻底废除四字典压缩，组装可读 `MemberAnalysisInputV4`（使用 `D1#p3` / `N1` 短索引，仅传 `relation/birthYear/genderContext`，绝不传真实姓名与证件号），采用 Tier 1（正常常规检验按文档单行折叠）+ Tier 2（3 年前阴性影像单行折叠）无损压缩；所有异常、病理、手术、出院小结与医嘱永久保留。
- **Step A + Step B（单成员封顶 2～3 次调用）**：
  - **Step A**：1 次全量综合（Prompt < 4.5 KB），遵循温暖说人话与四级叙事规范（事实 → 趋势 → 关联 → 建议咨询医生）。
  - **Step B**：1 次独立轻复核（Prompt < 2.5 KB），仅输出 `< 1 KB` 裁决 `{ approved, criticalIssues, removeIds }`；仅当存在 `criticalIssues` 时携带问题列表调用 Step A 修订 1 次。
- **程序仅守 3 条最后防线**：JSON 基本结构解析；新增确诊 / 处方调药 / 中药偏方 3 类红线正则的**单条局部切除**（绝不整份拒发）；无效 `sourceRefs` 角标静默剥离。

### 4.4 统一无状态 `ModelClient` 与单文档独立调度
- **接口极简**：只暴露 `generateStructured<T>(req)` 与 `checkConnection()`，统一 7 类错误枚举 `ModelErrorCode`（`rate_limited | server_busy | timeout | auth_failed | context_too_large | invalid_output | fatal`），彻底拆除 Codex `thread_starting/thread_ready` 恢复契约与 `schemas/codex`。
- **流式 SSE + 三段超时**：Direct HTTP 通道（OpenAI Compatible / OpenAI Responses / Gemini / Anthropic）全量走流式 SSE，严格执行 **TTFB 90s / 流式空闲 60s / 总时长 8 分钟**三段超时，彻底杜绝 30 分钟干等；严格解析 `Retry-After` 做通道级平滑降速退避。
- **单文档独立调度**：拖入 20 份报告 = 创建 20 个独立提取任务并发执行，单份损坏 0 连坐；每 30 秒续租心跳；应用休眠或重启自动把中断任务回退 `queued` 从 `extraction_chunks` 续跑；全部提取完成后防抖触发 1 次成员综合。

### 4.5 轻交互前端闭环与 IPC 收敛
- IPC 从 75 条收敛至 **19 条请求 + 3 条增量事件推送**，消除全库 15+ SQL 重算风暴。
- 31 个防御性弹窗缩减为 **3 个轻弹窗 + 1 个原图对照抽屉**：首次发送资料一次性知情同意、精简 AI 设置、危险删除确认 + `AttentionEditDrawer`（左高清原图缩放、右直接微调数值/日期/摘要并即时保存）。
- 收件箱与队列合并为 `DocumentsQueuePage`，常驻【整理全部待处理】按钮，身份确认/改归属后直接入账或入队，彻底清除所有内部工程黑话。

---

## 五、防复杂度反弹的 7 条 KISS 红线

1. 仅保留 3 个核心包 + 1 个桌面壳（`contracts` / `engine` / `storage` + `apps/desktop`），不拆碎包。
2. Phase 0/1 先打透 Direct HTTP 统一 SSE 内核 + 1 条高频主力 CLI，其余 CLI 在 Phase 2 末期以纯插件挂载。
3. 砍掉 Tier 3 历史大事记摘要缓存与 Step B 整包 `revisedDraft` 回吐。
4. 单位换算仅保留 Top 12 家庭体检高频刚需，未收录按原单位建线。
5. 审计日志写本地轮转 JSONL，不建库表。
6. 目录自动监听与定时巡检放 Phase 2 末期直接挂载同一入队入口。
7. `.fhbackup` v2 格式升级放 Phase 2 收尾。

---

## 六、三阶段实施路线与硬性 Go/No-Go 门禁

```text
dashboardApp/ （V4 目标目录结构与硬预算 ~18,500L）
├── packages/
│   ├── contracts/src/            # 共享类型、Zod、19 IPC 与 3 事件契约 (~800L)
│   ├── engine/src/               # 脱离 Electron 的独立核心引擎（PoC 与 App 共用）
│   │   ├── ingestion/            # 转码、PDF/HEIC/DOCX 渲染、长图切片、自然分页 (~1,300L)
│   │   ├── ai/                   # ModelClient、SSE 内核、HTTP + CLI 薄驱动 (~1,500L)
│   │   ├── extraction/           # 3~4KB Prompt、双模态提取、身份判定 (~700L)
│   │   ├── normalize/            # 12 系统、136 软词典、Top12 换算、同日去重 (~900L)
│   │   ├── assessment/           # 明文组装(Tier1+2)、2 步综合与轻复核、硬底线 (~700L)
│   │   └── scheduler/            # 单文档调度、限流器、租约心跳、防抖综合 (~800L)
│   └── storage/src/              # 13 表建表、Vault 复用、5 个 Repository、V3 导入器 (~2,100L)
├── apps/desktop/src/
│   ├── preload/index.ts          # 19 IPC + 3 增量事件桥 (~180L)
│   ├── main/                     # 窗口、薄 Service、19 IPC、恢复点与监听目录 (~1,800L)
│   └── renderer/src/             # AppShell、4 主页面、展示组件、原图对照抽屉、3 轻弹窗 (~7,500L)
└── scripts/
    └── run-northstar-benchmark.ts # 20 份异构样张北极星验收脚本 (~350L)
```

- **Phase 0（2～3 天，无 UI 北极星 PoC）**：独立分支落地 `packages/engine` 与 `scripts/run-northstar-benchmark.ts`，0 修改现有 `apps/desktop`。**硬门禁**：18 份有效样张一次完成率 ≥90%、20 份 100% 达终态、坏件/429 连坐 = 0、总调用 ≤65 次、耗时 ≤10 分钟、数值一致率 ≥98%、非化验核心结论召回 ≥90%、安全红线 0 违规。**不达标严禁进 Phase 1。**
- **Phase 1（1～1.5 周，换核不破壳）**：落地 13 表 V4 存储、`legacy-v3-importer.ts`、单文档独立调度与 150～250 条高价值集成测试，北极星切入真实 SQLite 验证重启续跑与旧版 100% 留存。
- **Phase 2（1～1.5 周，接壳与物理清债）**：收敛 19 IPC + 3 事件推送，上线 `DocumentsQueuePage`、`ClinicalFindingsList`、`AttentionEditDrawer` 与 3 轻弹窗；先打 `archive/v3-legacy-baseline` 基线标签，再物理删除旧 37 个提取文件、39 个评估文件、697 个 `schemas/codex`、1.45 万行旧存储与 ~4,800+ 条旧补丁单测。

---

## 七、当前 V4 + AI 健康助手完整架构图

![家庭健康桌面看板 V4 系统架构图](../media/v4-system-architecture.svg)

在 V4 重建基线上新增 **AI 健康助手全量上下文模块** 后，存储层演进为 `user_version = 3`（共 **15 张 SQLite 表**，在原有 13 张核心表基础上新增 `chat_threads` 与 `chat_messages`，与 `members` 绑定复合外键并在成员归档删除时级联清理，同时将桌面事件总线扩充至包含 `chatStreamEvent` 的 4 类增量事件）：

```mermaid
flowchart TB
  subgraph UI[渲染进程 · React 19 + Light Mode UI]
    Overview[健康总览与 3 套人体解剖图谱]
    Axes[身体系统曲线 + 时间轴 + 生活指南]
    Drawer[原图对照与微调抽屉 AttentionEditDrawer]
    ChatUI[AI 健康助手抽屉 HealthChatDrawer<br/>成员隔离 · 全屏切换 · 10 图咨询 · 状态提炼]
  end

  subgraph Bridge[受控 Preload + Zod IPC 校验层]
    IPC[类型安全 IPC 通道 + 4 类增量事件<br/>docUpdated / jobUpdated / assessmentUpdated / chatStreamEvent]
  end

  subgraph MainEngine[主进程工作区服务 V4AppService + packages/engine]
    Ingest[多格式预处理 + 单文档心跳队列<br/>PDF / 图片 / HEIC / 长截图 / Word]
    Assess[2 步综合评估与轻复核<br/>三重医疗红线 + PII 正则脱敏]
    ChatEngine[AI 健康助手引擎<br/>全量档案组装 · 10图配额 · 出处跳原页 · 个人状态提炼]
    Gateway[双轨统一 ModelClient<br/>HTTP SSE 4协议 / Ollama-oMLX / CLI 沙盒]
  end

  subgraph Persist[本机存储与保险库 SQLite v3 · 15 表]
    DB[(SQLite WAL: 13 核心表 + chat_threads / chat_messages)]
    Vault[(SHA-256 不可变原件库 + 聊天图片保险库)]
    VaultKeys[系统钥匙串 safeStorage / AES-256-GCM]
  end

  UI <--> Bridge <--> MainEngine
  Ingest --> DB
  Ingest --> Vault
  Assess --> DB
  ChatEngine --> DB
  ChatEngine --> Vault
  Gateway --> VaultKeys
```
