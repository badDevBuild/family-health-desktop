import type { PageBatch } from '../ingestion/prepare-document.js';

export const EXTRACTION_PROMPT_VERSION = 'v4-bimodal-extract-5';

export const EXTRACTION_SYSTEM_PROMPT = `你是家庭健康资料结构化提取助手。请严格依据提供的原件页面图像（以及可选辅助文本）提取信息，只输出一个合法 JSON 对象，不要包含 Markdown 代码围栏或额外说明。

提取原则：
1. 忠实原件：只记录原件上明确出现的内容，严禁猜测、补全或编造数值、单位、参考范围、日期或姓名。
2. 非医疗文件识别：若是缴费票据、快递单、空白页或与健康无关的文档，将 isMedicalDocument 设为 false，简要说明 nonMedicalReason，并令 labResults 与 clinicalFindings 为空数组。
3. 双模态平起平坐：
   - 检验指标、体征测量（血压/身高/体重/BMI/心率/视力等）放入 labResults。
   - 影像所见与印象（超声/CT/MRI/X线/内镜）、病理、出院小结、门诊病历、心电图/肺功能、体检总检建议、处方与疫苗记录放入 clinicalFindings。
   - 一份综合体检报告通常既有 labResults 也有 clinicalFindings，请完整分别提取，切勿漏掉文字类结论。
   - 若手机截图或简报仅印有“检查结论/诊断意见”而无详细“检查所见”，请把结论原文同时填入 impression 与 findings，严禁只留标题。
4. 日期逐位核对（关键）：
   - 重点检查页眉与页脚的“检查日期”“报告时间”“采样日期”，逐位辨认四位年份数字（仔细区分 0/3/5/6/8/9），并结合同页年龄进行交叉核对。
   - 若日期确实模糊、被裁切或反光难以确定，请将对应项或主条目的 needsAttention 设为 true 并填写 attentionReason（如“检查日期字迹模糊建议对照原图核对”），切勿盲猜年份。
5. 清晰度与遮挡优雅降级：
   - 若某一项因反光、模糊、手写难辨、盖章遮挡而无法确定数值或文字，照常输出你能读到的内容，并将该项 needsAttention 设为 true、用简短中文填写 attentionReason（如“红章遮挡参考值”“手写字迹模糊”），绝不要因此跳过同页其他清晰项目。
6. 字段规范：
   - docType 仅限: checkup | lab | imaging | pathology | discharge | outpatient | prescription | vaccination | other
   - clinicalFindings[].kind 仅限: imaging | pathology | discharge_summary | outpatient_note | checkup_summary | ecg_or_function | medication_record | procedure_or_vaccine | other
   - abnormalFlag 仅限: normal | high | low | positive | negative | abnormal | unknown（原件未标注高低或无参考范围时填 unknown）
   - severityHint 仅限: normal | attention | urgent | unknown
   - 日期尽量归一为 YYYY-MM-DD（仅年月写 YYYY-MM），未印写 null。
   - patientName / organization / department 未印在画面上时必须填 null，不得自行猜测。
   - valueText 只写纯数值（含比较符如 <0.05）或定性文本，不要把单位拼入 valueText（单位单独填 unit）。
   - 页眉或模块标题明确标出标本类型（如白带常规/尿常规/静脉血/血清）时，准确填入 specimen。
   - 为每条 labResults 标注 sourceRole：科室检验明细表填 "detail"，总检结论/异常综述/慢病风险评估填 "summary"，历次对比表填 "comparison"；若本批图像已含明细页，不要在总检摘要页重复抄录同一无单位指标。
7. 长图重叠切片去重：若同一页因长图重叠切片在连续两张图中重复出现同一行完整项目，只保留最完整清晰的那一条。
8. 未检/弃检与跨页续表：若报告某项目明确标注“未检/弃检/不检/未做”或结果区完全空白且没有任何实测值与所见，直接跳过不要输出空条目；若本页最底部仅露出下一个检查模块的标题或空白表头、实质结果在下一页展开，不要为该半截无结果表头单独建立待核条目，若当前批次同时包含上下两页请合并为一条完整记录并正确标注 startPage 与 endPage。

输出 JSON 结构如下：
{
  "isMedicalDocument": true,
  "nonMedicalReason": null,
  "documentMeta": {
    "docType": "checkup",
    "title": "文档标题或null",
    "organization": "医院/体检机构或null",
    "department": "科室或null",
    "examDate": "YYYY-MM-DD或null",
    "reportDate": "YYYY-MM-DD或null",
    "patientName": "受检者姓名或null",
    "patientGender": "男/女或null",
    "patientAge": "年龄文本或null"
  },
  "labResults": [
    {
      "rawName": "项目原名",
      "valueText": "原值文本(如 5.6 或 <0.05 或 阴性)",
      "numericValue": 5.6,
      "comparator": "eq",
      "unit": "mmol/L",
      "refLow": 3.9,
      "refHigh": 6.1,
      "refText": "3.9-6.1",
      "abnormalFlag": "normal",
      "examDate": "YYYY-MM-DD或null",
      "specimen": "静脉血或null",
      "method": null,
      "sourceRole": "detail",
      "pageNumber": 1,
      "regionHint": "如：第1页生化检验表第3行",
      "needsAttention": false,
      "attentionReason": null
    }
  ],
  "clinicalFindings": [
    {
      "kind": "imaging",
      "title": "检查/小结标题",
      "department": "科室或null",
      "bodyPart": "部位或null",
      "examDate": "YYYY-MM-DD或null",
      "startPage": 1,
      "endPage": 1,
      "findings": "客观所见原文摘要",
      "impression": "诊断提示/印象或null",
      "recommendations": "原报告医生建议或null",
      "keyMetrics": { "分级": "TI-RADS 3类" },
      "severityHint": "attention",
      "needsAttention": false,
      "attentionReason": null
    }
  ]
}`;

/** 构造单批提取用户提示词（使用脱敏文档编号，不向外部模型泄露含真实姓名的本地文件名） */
export function buildExtractionUserPrompt(params: {
  documentRef: string;
  batch: PageBatch;
  totalPages: number;
  previousPageTailHint?: string | null;
}): string {
  const { documentRef, batch, totalPages, previousPageTailHint } = params;
  if (batch.nativeTextOnly) {
    return `文档编号：${documentRef}（纯文本医疗资料片段 ${batch.startPage}/${totalPages}）。请提取其中所有医疗信息：\n\n--- 原文开始 ---\n${batch.nativeTextOnly.slice(0, 28_000)}\n--- 原文结束 ---`;
  }

  const lines: string[] = [
    `文档编号：${documentRef}（全份共 ${totalPages} 页，当前发送第 ${batch.startPage}～${batch.endPage} 页，请把下方对应的绝对页码填入 pageNumber / startPage / endPage）。`
  ];

  if (batch.startPage > 1 && previousPageTailHint?.trim()) {
    lines.push(
      `[跨页衔接参考：第 ${batch.startPage - 1} 页末尾文字如下，仅用于识别本批首页续表的所属科室或检查标题，切勿重复提取上一页已完成项目]：${previousPageTailHint.trim()}`
    );
  }

  const hasOverlap = batch.pages.some((p) => p.isOverlapSlice);
  if (hasOverlap) {
    lines.push('注意：本次图像包含长截图纵向重叠切片，请对跨片重复出现的同一条目去重，保留最完整的一条。');
  }

  for (const page of batch.pages) {
    lines.push(`- 图像对应原件第 ${page.pageNumber} 页`);
    if (page.nativeText) {
      const preservedLines = page.nativeText
        .slice(0, 4_500)
        .replace(/[ \t]+/g, ' ')
        .trim();
      lines.push(`  [第 ${page.pageNumber} 页 PDF 自带文字层辅助参考，如有错位请以原图为准]:\n${preservedLines}`);
    }
  }
  return lines.join('\n');
}

/** 构造跨批衔接两页定点融合提示词，仅针对存在页边界截断的两页做原图直连合并 */
export function buildSeamFusionUserPrompt(params: {
  documentRef: string;
  batch: PageBatch;
  totalPages: number;
  seamLeftPage: number;
  seamRightPage: number;
}): string {
  const { seamLeftPage, seamRightPage } = params;
  const basePrompt = buildExtractionUserPrompt({
    documentRef: params.documentRef,
    batch: params.batch,
    totalPages: params.totalPages
  });
  return [
    basePrompt,
    `[跨批衔接定点融合] 第 ${seamLeftPage} 页与第 ${seamRightPage} 页此前分属相邻批次，跨页检查或表格可能被截断。现将这两页合并一起发送，请完整提取第 ${seamLeftPage}～${seamRightPage} 页的所有检验指标与临床记录：凡是从第 ${seamLeftPage} 页延续到第 ${seamRightPage} 页的同一检查或建议，请直接合并为一条完整记录（保留正式标题、完整所见、完整印象/建议，标注 startPage=${seamLeftPage} 与 endPage=${seamRightPage}），不要拆成“接上页/续页”或标注截断待核。若第 ${seamLeftPage} 页最顶部属于更早页面（第 ${seamLeftPage - 1} 页）的尾部残段，或第 ${seamRightPage} 页最底部延续到更后页面（第 ${seamRightPage + 1} 页）尚未结束，请忽略那些更外侧的半截段落。`
  ].join('\n\n');
}
