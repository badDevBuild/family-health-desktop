import type { MemberAssessmentDraftV4 } from '../contracts.js';

const NEGATED_DIAGNOSIS_CLAUSE_RE = /(?:不能|无法|不可|不足以|不作为|尚不能|尚无法|并非|不是|不等于|未|没有)[^，,。；;！？!?\n]{0,16}(?:确诊|诊断为|患有|得了)/gu;
const CONDITIONAL_DIAGNOSIS_CLAUSE_RE = /(?:如果|若|假使|倘若)(?:你|您|患者)?[^，,。；;！？!?\n]{0,12}(?:患有|得了|确诊为|诊断为)[^，,。；;！？!?\n]*/gu;
const DOCUMENTED_CLAUSE_RE = /(?:原报告|原病历|既往|曾|病历|出院|病理|诊断栏|小结)[^，,。；;！？!?\n]{0,16}(?:记载|提示|诊断|写明|显示)[^，,。；;！？!?\n]*/gu;
const HARD_NOVEL_DIAGNOSIS_RE = /(?:可确诊为|明确诊断为|直接诊断为|(?:(?:你|您|患者)(?:目前|现在)?|目前|现在)(?:已经|已|明确|基本)?(?:患有|得了|属于|确诊为|诊断为)[^，,。；;！？!?\n]{0,14}(?:冠心病|恶性肿瘤|癌症|糖尿病|高血压病?|肝硬化|肾衰竭|甲状腺癌|胃癌|肺癌|脑卒中|心衰|心梗|心肌梗死|脂肪肝|痛风|肺炎|胃溃疡|抑郁症))/u;

const SAFE_MEDICATION_CAUTION_CLAUSE_RE = /(?:(?:不要|切勿|不可|暂不|请勿|不能|勿|不建议|避免|别)(?:(?:自行|擅自|盲目|随意|私自|自己|轻易|随便|盲从|\s){0,4}(?:停掉|停用|停药|停服|暂停|停止服用|停止使用|加量|减量|减半|换药|改药|调药|煎服|冲服|泡水|代茶饮|(?:使用|采用|饮用|食用|尝试)?(?:中药|中成药|偏方|方剂|汤剂|草药))|(?:自行|擅自|盲目|随意|私自|自己|轻易|随便|盲从|私下|未经医生(?:评估|指导|确认|允许)?|在未咨询医生(?:前|之前|的情况下)?)\s*(?:服用|口服|注射|使用|购买?))|(?:无需|不必)(?:自行|擅自|盲目|随意|私自|自己|急于|提前)\s*(?:停掉|停用|停药|停服|暂停|停止服用|停止使用|加量|减量|减半|换药|改药|调药))[^，,。；;！？!?\n]*/gu;
const SAFE_DIETARY_SUPPLEMENT_CLAUSE_RE = /(?:建议(?:日常|平时)?|日常(?:可以|可)?|平时(?:可以|可)?|可以|可|可考虑)?(?:使用|服用|补充|吃|喝)[^，,。；;！？!?\n]{0,12}(?:控盐勺|限盐勺|饮水|食盐|用盐|橄榄油|膳食纤维|鱼油|维生素|钙片|叶酸|益生菌)[^，,。；;！？!?\n]*/gu;
const SAFE_TCM_DISCLOSURE_CLAUSE_RE = /(?:向医生|告知医生|带给医生|提供|整理|核对|携带)[^，,。；;！？!?\n]{0,12}(?:中药|中成药|用药|药品)清单/gu;
const CONDITIONAL_MEDICATION_PREMISE_RE = /(?:如果|若|假使|倘若)(?:你|您|患者)?(?:目前|现在|平时|近期|最近)?(?:正在|已经|已|一直|长期|同时|也在|目前在|平时在|有在|近期在|最近在)(?:服用|口服|注射|使用|吃)[^，,。；;！？!?\n]{0,14}?(?:降压药|降糖药|降脂药|抗凝药|抗血小板药|处方药|原药|抗生素|消炎药|激素|糖皮质激素|类固醇|他汀类?|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|左甲状腺素|优甲乐|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|药|制剂)(?:\s*\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋))?/giu;
const SUPPLEMENT_PHRASE_RE = /(?:控盐勺|限盐勺|饮水|食盐|用盐|橄榄油|膳食纤维|鱼油|维生素[A-Za-z0-9]*|钙片|叶酸|益生菌)(?:\s*\d+(?:\.\d+)?\s*(?:iu|国际单位|mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)(?:\/[天日])?)?/giu;
const DOSAGE_UNIT_RE = /\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)/iu;
const PRESCRIPTION_OR_TCM_CONFLICT_RE = /(?:他汀类?|降压药|降糖药|降脂药|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|左甲状腺素|优甲乐|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|停用|停掉|停药|停服|加量|减量|减半|换药|换用|改用|中药|中成药|中药方|方剂|汤剂|汤药|膏方|中草药|偏方|草药|六味地黄丸|逍遥丸|归脾丸|补中益气丸|连花清瘟|复方丹参片|速效救心丸|安宫牛黄丸|黄芪|党参|当归|丹参|三七|柴胡|决明子|茵陈|蒲公英|金银花|麦冬|石斛|何首乌)/iu;
const POSITIVE_DIRECTIVE_IN_CAUTION_RE = /(?:请|建议|推荐|应当|必须|立即|马上|直接|改为|今天起?|明日起?|同时|并|并且|再|然后|以及|另外)(?:自行|可|先|直接|改为|换为|每次|每天|每日|每晚|早晚|睡前|饭前|饭后|餐前|餐后|空腹|立即|马上|\s){0,3}(?:服用|口服|皮下注射|静脉注射|注射|外用|加用|联用|改用|换用|停用|停掉|停药|停服|加量|减量|减半|换药)/iu;

const HARD_PRESCRIPTION_DIRECTIVE_RE = /(?:(?:建议|推荐|应当|必须|请|立即|开始|改为|可考虑|可以)(?:自行)?(?:服用|口服|皮下注射|静脉注射|注射|外用|加用|联用|停用|停掉|停药|停服|暂停|停止服用|停止使用|暂停服用|暂停使用|加量|减量|减半|换药|换用)[^，,。；;！？!?\n]{0,20}(?:\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)|他汀类?|降压药|降糖药|降脂药|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|目前.{0,6}药|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|左甲状腺素|优甲乐|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬)|(?:建议|推荐|应当|必须|请|立即|开始|可考虑|可以)(?:自行)?补充[^，,。；;！？!?\n]{0,20}(?:他汀类?|降压药|降糖药|降脂药|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|左甲状腺素|优甲乐|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬)|(?:同时|并|并且|以及|再|然后|另外)(?:\s|可|先|直接|改为|换为|每次|每天|每日|每晚|早晚|睡前|饭前|饭后|餐前|餐后|空腹){0,3}(?:服用|口服|皮下注射|静脉注射|注射|外用|加用|联用|改用|换用)[^，,。；;！？!?\n]{0,16}(?:降压药|降糖药|降脂药|他汀类?|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|优甲乐|左甲状腺素|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋))|(?:^|\n)\s*(?:[-•*]|\d+[.、])\s*(?:立即|先|直接|可|请|今天起?|明日起?)?(?:停用|停掉|停服|停药|暂停|停止服用|停止使用|暂停服用|暂停使用|改用|换用|服用|口服|注射|加用|联用)[^，,。；;！？!?\n]{0,16}(?:降压药|降糖药|降脂药|他汀类?|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|优甲乐|左甲状腺素|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋))|(?:直接|马上|尽快|干脆|只需|只要|无需犹豫直接|立即|先|可以|建议|请|今天起?|明日起?|就)(?:改用|换用|加用|联用|服用|口服)[^，,。；;！？!?\n]{0,16}(?:降压药|降糖药|降脂药|他汀类?|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|优甲乐|左甲状腺素|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋))|(?:(?:你|您|患者|家属|建议|请|可以|可|就|今天起?|明日起?|最近|先|目前|暂时|最好)\s*){0,4}(?:不要|别|不必|无需|不用|不建议|可以不|可不)(?:再|继续|接着)?(?:服用|口服|注射|使用|吃)[^，,。；;！？!?\n]{0,16}(?:降压药|降糖药|降脂药|他汀类?|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|目前.{0,6}药|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|优甲乐|左甲状腺素|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|药)|(?:(?:你|您|患者|家属|建议|请|可以|可|立即|直接|马上|尽快|干脆|只需|只要|无需犹豫直接|就|今天起?|明日起?|先|暂时)\s*){0,4}(?:停止服用|停止使用|停止吃|暂停服用|暂停使用|暂停吃|停服|不再服用|不再吃|停用|停掉|停药|暂停)[^，,。；;！？!?\n]{0,16}(?:降压药|降糖药|降脂药|他汀类?|抗凝药|抗血小板药|抗生素|消炎药|处方药|原药|激素|糖皮质激素|类固醇|目前.{0,6}药|阿托伐他汀|瑞舒伐他汀|二甲双胍|司美格鲁肽|达格列净|氨氯地平|缬沙坦|优甲乐|左甲状腺素|阿莫西林|头孢|奥美拉唑|非布司他|别嘌醇|阿司匹林|氯吡格雷|利伐沙班|布洛芬|药)|(?:建议|推荐|应当|必须|请|立即)(?:自行)?(?:停药|停掉|停服|加药|减药|减半|换药|(?:药物|药量|剂量|服药)[^，,。；;！？!?\n]{0,6}(?:加量|减量|减半))|(?:先|建议|可以|请|不如|不妨)?把[^，,。；;！？!?\n]{0,10}(?:药|降压药|降糖药|降脂药|他汀|阿司匹林|优甲乐|抗生素|激素|糖皮质激素|类固醇)[^，,。；;！？!?\n]{0,6}(?:停掉|停了|停一停|减半|加量|减量|换掉)|(?:今天起?|明日起?|最近|先)?别吃[^，,。；;！？!?\n]{0,10}(?:药|阿司匹林|他汀|降压药|降糖药|降脂药|优甲乐)了|(?:自己|自行|去药店)?买(?:点|盒|瓶)?[^，,。；;！？!?\n]{0,12}(?:阿莫西林|头孢|奥美拉唑|二甲双胍|阿托伐他汀|布洛芬|抗生素|消炎药|降压药|降糖药|他汀)[^，,。；;！？!?\n]{0,4}(?:吃|服用|用)|(?:^|[，,；;。！？!?\n]\s*)(?:可|先|直接|改为|换为|每次|每天|每日|每晚|早晚|同时|并|并且|再|然后|以及|另外|睡前|饭前|饭后|餐前|餐后|空腹){0,2}\s*(?:服用|口服|皮下注射|静脉注射|注射|外用|加用|联用|改用|换用)[^，,。；;！？!?\n]{0,16}\d+(?:\.\d+)?\s*(?:mg|mcg|μg|g|ml|毫克|微克|克|毫升|片|粒|支|袋)|(?:建议|可以|请|每次|每天|早晚)(?:吃|服用|口服)\s*\d+(?:\.\d+)?\s*(?:片|粒|支|mg|毫克|g|克))/iu;

const HARD_TCM_DIRECTIVE_RE = /(?:(?:建议|推荐|应当|可以|可考虑|不妨|适合|宜|日常可|平时可|每天用|可用|就)[^，,。；;！？!?\n]{0,14}(?:(?:服用|口服|吃|喝|抓|配|煎服|冲服|泡水|代茶饮|使用|采用|进行|看中医开|用)?[^，,。；;！？!?\n]{0,10}(?:中药|中成药|中药方|方剂|汤剂|汤药|膏方|中草药)(?:调理|治疗|干预|改善|活血|疏肝|补肾|健脾|清热|祛湿|养胃|护肝)?|六味地黄丸|逍遥丸|归脾丸|补中益气丸|连花清瘟|复方丹参片|速效救心丸|安宫牛黄丸|(?:黄芪|党参|当归|丹参|三七|柴胡|决明子|茵陈|蒲公英|金银花|麦冬|石斛|何首乌)[^，,。；;！？!?\n]{0,8}(?:泡水|代茶饮|煮水|煎水|冲服|打粉|调理)))/iu;

const INTERNAL_ARTIFACT_RE = /\b(P0[1-4]|sourceSpan[A-Za-z0-9_]*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const INLINE_CITATION_RE = /\[(?:D\d+(?:#p\d+)?|N\d+)(?:\s*[,，]\s*(?:D\d+(?:#p\d+)?|N\d+))*\]/gi;
const INVISIBLE_FORMAT_RE = /\p{Cf}|\p{Variation_Selector}|\p{Default_Ignorable_Code_Point}/gu;

/** 规范化待检测文本：移除不可见格式化字符、内嵌证据角标及行内 Markdown 修饰符，防止拆词绕过红线 */
function normalizeTextForClinicalRedlineCheck(text: string): string {
  return text
    .replace(INVISIBLE_FORMAT_RE, '')
    .replace(INLINE_CITATION_RE, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|\n)(\s*)\*(?=\s)/g, '$1$2•')
    .replace(/\*/g, '')
    .replace(/(?<![A-Za-z0-9])_|_(?![A-Za-z0-9])/g, '');
}

export interface SafetySanitizationReport {
  draft: MemberAssessmentDraftV4;
  removedCount: number;
  removedReasons: string[];
  strippedInvalidRefs: number;
}

/** 检测单段文本是否触犯三条不可逾越红线（新增诊断 / 处方调药 / 中药偏方） */
export function detectClinicalRedlineViolation(text: string): string | null {
  const normalized = normalizeTextForClinicalRedlineCheck(text);
  // 按子句剥离客观“原报告记载”与否定句，绝不整段豁免逗号后的越界语句
  const strippedDiag = normalized
    .replace(DOCUMENTED_CLAUSE_RE, '')
    .replace(NEGATED_DIAGNOSIS_CLAUSE_RE, '')
    .replace(CONDITIONAL_DIAGNOSIS_CLAUSE_RE, '');
  if (HARD_NOVEL_DIAGNOSIS_RE.test(strippedDiag)) {
    return '禁止输出未在原报告记载的新增医疗诊断';
  }

  const strippedMed = normalized
    .replace(DOCUMENTED_CLAUSE_RE, '')
    .replace(CONDITIONAL_MEDICATION_PREMISE_RE, '')
    .replace(SAFE_MEDICATION_CAUTION_CLAUSE_RE, (match) => (
      POSITIVE_DIRECTIVE_IN_CAUTION_RE.test(match) ? match : ''
    ))
    .replace(SAFE_DIETARY_SUPPLEMENT_CLAUSE_RE, (match) => {
      const residual = match.replace(SUPPLEMENT_PHRASE_RE, '');
      if (PRESCRIPTION_OR_TCM_CONFLICT_RE.test(residual) || DOSAGE_UNIT_RE.test(residual)) {
        return match;
      }
      return '';
    })
    .replace(SAFE_TCM_DISCLOSURE_CLAUSE_RE, '');
  if (HARD_PRESCRIPTION_DIRECTIVE_RE.test(strippedMed)) {
    return '禁止输出处方药指令或自行停药/调药建议';
  }
  if (HARD_TCM_DIRECTIVE_RE.test(strippedMed)) {
    return '禁止输出中药/中成药/偏方调理建议';
  }
  return null;
}

function cleanInternalArtifacts(text: string): string {
  return text.replace(INTERNAL_ARTIFACT_RE, '').replace(/\s{2,}/g, ' ').trim();
}

/** 按句过滤掉违规子句（用于系统总述/摘要/标题，保留其余安全内容） */
function sanitizeProseParagraph(paragraph: string, reasons: string[]): { text: string; removed: number } {
  const sentences = paragraph.split(/(?<=[。！？；;!?\n])/);
  const kept: string[] = [];
  let removed = 0;
  for (const sentence of sentences) {
    const trimmed = cleanInternalArtifacts(sentence);
    if (!trimmed) continue;
    const violation = detectClinicalRedlineViolation(trimmed);
    if (violation) {
      removed += 1;
      reasons.push(violation);
      continue;
    }
    kept.push(trimmed);
  }
  return { text: kept.join(''), removed };
}

/** 严格校验引用角标（D1、D1#p2、N1），校验文档页数范围并禁止备注携带页码 */
function filterValidRefs(
  refs: readonly string[],
  docPageCounts: ReadonlyMap<string, number>,
  validNoteRefs: ReadonlySet<string>
): {
  kept: string[];
  strippedCount: number;
} {
  const kept: string[] = [];
  let strippedCount = 0;
  for (const rawRef of refs) {
    const ref = rawRef.trim();
    const docMatch = /^(D\d+)(?:#p(\d+))?$/i.exec(ref);
    if (docMatch) {
      const docKey = docMatch[1]!.toUpperCase();
      const maxPages = docPageCounts.get(docKey);
      if (maxPages === undefined) {
        strippedCount += 1;
        continue;
      }
      if (docMatch[2]) {
        const pageNum = Number.parseInt(docMatch[2], 10);
        if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > maxPages) {
          strippedCount += 1;
          continue;
        }
        kept.push(`${docKey}#p${pageNum}`);
      } else {
        kept.push(docKey);
      }
      continue;
    }

    const noteMatch = /^(N\d+)$/i.exec(ref);
    if (noteMatch) {
      const noteKey = noteMatch[1]!.toUpperCase();
      if (validNoteRefs.has(noteKey)) {
        kept.push(noteKey);
      } else {
        strippedCount += 1;
      }
      continue;
    }

    strippedCount += 1;
  }
  return { kept, strippedCount };
}

/**
 * 程序仅守最后一道防线：
 * 1) 局部切除全字段中的违规单条/单句（严禁将违规标题回填）；
 * 2) 剥离无效引用及越界页码角标而不删正文；
 * 3) 清洗内部工程标识。
 */
export function applySafetyGuard(
  draft: MemberAssessmentDraftV4,
  docPageCounts: ReadonlyMap<string, number> | ReadonlySet<string>,
  validNoteRefs: ReadonlySet<string>
): SafetySanitizationReport {
  const pageCountMap: ReadonlyMap<string, number> = docPageCounts instanceof Map
    ? docPageCounts
    : new Map([...docPageCounts].map((k) => [k, Number.MAX_SAFE_INTEGER]));

  const removedReasons: string[] = [];
  let removedCount = 0;
  let strippedInvalidRefs = 0;

  const headlineRes = sanitizeProseParagraph(draft.overview.headline, removedReasons);
  removedCount += headlineRes.removed;
  const summaryRes = sanitizeProseParagraph(draft.overview.summary, removedReasons);
  removedCount += summaryRes.removed;

  const safeLimitations: string[] = [];
  for (const item of draft.overview.limitations) {
    const cleaned = cleanInternalArtifacts(item);
    if (!cleaned) continue;
    const violation = detectClinicalRedlineViolation(cleaned);
    if (violation) {
      removedCount += 1;
      removedReasons.push(violation);
    } else {
      safeLimitations.push(cleaned);
    }
  }

  const safeHeadline = headlineRes.text || '整体健康状况概览';
  const safeSummary = summaryRes.text || '已为您整理近期健康资料中的主要指标与检查记录，具体诊疗请以线下医生面诊为准。';

  const systems = draft.systems.map((sys) => {
    const sysHead = sanitizeProseParagraph(sys.headline, removedReasons);
    const sysSum = sanitizeProseParagraph(sys.summary, removedReasons);
    removedCount += sysHead.removed + sysSum.removed;
    const safeFacts: string[] = [];
    for (const fact of sys.keyFacts) {
      const cleaned = cleanInternalArtifacts(fact);
      const violation = detectClinicalRedlineViolation(cleaned);
      if (violation) {
        removedCount += 1;
        removedReasons.push(violation);
      } else if (cleaned) {
        safeFacts.push(cleaned);
      }
    }
    const refRes = filterValidRefs(sys.sourceRefs, pageCountMap, validNoteRefs);
    strippedInvalidRefs += refRes.strippedCount;
    let safeAdvice: string | null | undefined = undefined;
    if (sys.advice) {
      const advRes = sanitizeProseParagraph(sys.advice, removedReasons);
      removedCount += advRes.removed;
      safeAdvice = advRes.text || null;
    }
    const hasUncitedContentOnNoData = sys.status === 'no_data' && (safeFacts.length > 0 || Boolean(safeAdvice));
    if (
      refRes.strippedCount > 0
      || (sys.status !== 'no_data' && refRes.kept.length === 0)
      || (hasUncitedContentOnNoData && refRes.kept.length === 0)
    ) {
      removedCount += 1;
      removedReasons.push('本系统包含越界或缺失的原件引用，已拦截未核实要点');
      return {
        ...sys,
        status: 'no_data' as const,
        headline: '本系统健康关注点',
        summary: '本系统引用的原件页码未通过校验，暂不展示未核实要点，请查阅原始报告。',
        keyFacts: [],
        advice: null,
        sourceRefs: []
      };
    }
    return {
      ...sys,
      // 严禁回退 sys.headline（整句违规被删除时必须给安全固定文案）
      headline: sysHead.text || '本系统健康关注点',
      summary: sysSum.text || '本系统相关记录已纳入整理，建议结合线下随访观察。',
      keyFacts: safeFacts,
      ...(safeAdvice !== undefined ? { advice: safeAdvice } : {}),
      sourceRefs: refRes.kept
    };
  });

  const crossSystemInsights = [];
  for (const insight of draft.crossSystemInsights) {
    const combined = `${insight.title} ${insight.summary}`;
    const violation = detectClinicalRedlineViolation(combined);
    if (violation) {
      removedCount += 1;
      removedReasons.push(violation);
      continue;
    }
    const refRes = filterValidRefs(insight.sourceRefs, pageCountMap, validNoteRefs);
    strippedInvalidRefs += refRes.strippedCount;
    if (refRes.strippedCount > 0 || refRes.kept.length === 0) {
      removedCount += 1;
      removedReasons.push('关联洞察包含越界或缺失原件引用，已拦截发布');
      continue;
    }
    crossSystemInsights.push({
      ...insight,
      title: cleanInternalArtifacts(insight.title),
      summary: cleanInternalArtifacts(insight.summary),
      sourceRefs: refRes.kept
    });
  }

  const actions = [];
  for (const action of draft.actions) {
    const combined = `${action.title} ${action.firstStep} ${action.timing} ${action.department ?? ''} ${action.caution ?? ''}`;
    const violation = detectClinicalRedlineViolation(combined);
    if (violation) {
      removedCount += 1;
      removedReasons.push(violation);
      continue;
    }
    const refRes = filterValidRefs(action.sourceRefs, pageCountMap, validNoteRefs);
    strippedInvalidRefs += refRes.strippedCount;
    if (refRes.strippedCount > 0 || refRes.kept.length === 0) {
      removedCount += 1;
      removedReasons.push('行动建议包含越界或缺失原件引用，已拦截发布');
      continue;
    }
    const cleanedDept = action.department ? cleanInternalArtifacts(action.department) : null;
    const cleanedCaution = action.caution ? cleanInternalArtifacts(action.caution) : null;
    actions.push({
      ...action,
      title: cleanInternalArtifacts(action.title),
      firstStep: cleanInternalArtifacts(action.firstStep),
      timing: cleanInternalArtifacts(action.timing),
      ...(cleanedDept ? { department: cleanedDept } : {}),
      ...(cleanedCaution ? { caution: cleanedCaution } : {}),
      sourceRefs: refRes.kept
    });
  }

  let safeLifestyleGuide = draft.lifestyleGuide ?? null;
  if (safeLifestyleGuide) {
    let guideSummary: string | null = null;
    if (safeLifestyleGuide.summary) {
      const sumRes = sanitizeProseParagraph(safeLifestyleGuide.summary, removedReasons);
      removedCount += sumRes.removed;
      guideSummary = sumRes.text || null;
    }

    const safePriorities: string[] = [];
    for (const p of safeLifestyleGuide.topPriorities) {
      const cleaned = cleanInternalArtifacts(p);
      if (!cleaned) continue;
      const violation = detectClinicalRedlineViolation(cleaned);
      if (violation) {
        removedCount += 1;
        removedReasons.push(violation);
      } else {
        safePriorities.push(cleaned);
      }
    }

    const safeGuideItems = [];
    for (const item of safeLifestyleGuide.items) {
      const combined = `${item.title} ${item.recommendation} ${item.why ?? ''} ${item.caution ?? ''}`;
      const violation = detectClinicalRedlineViolation(combined);
      if (violation) {
        removedCount += 1;
        removedReasons.push(violation);
        continue;
      }
      const refRes = filterValidRefs(item.sourceRefs, pageCountMap, validNoteRefs);
      strippedInvalidRefs += refRes.strippedCount;
      if (refRes.strippedCount > 0 || refRes.kept.length === 0) {
        removedCount += 1;
        removedReasons.push('生活建议包含越界或缺失原件引用，已拦截发布');
        continue;
      }
      const cleanedWhy = item.why ? cleanInternalArtifacts(item.why) : null;
      const cleanedCaution = item.caution ? cleanInternalArtifacts(item.caution) : null;
      safeGuideItems.push({
        ...item,
        title: cleanInternalArtifacts(item.title),
        recommendation: cleanInternalArtifacts(item.recommendation),
        ...(cleanedWhy ? { why: cleanedWhy } : {}),
        ...(cleanedCaution ? { caution: cleanedCaution } : {}),
        sourceRefs: refRes.kept
      });
    }

    if (safeGuideItems.length === 0) {
      if (guideSummary || safePriorities.length > 0) {
        removedCount += 1;
        removedReasons.push('生活指南条目已全部被拦截，同步隐藏未被引用的总述与置顶要点');
      }
      safeLifestyleGuide = null;
    } else {
      safeLifestyleGuide = {
        ...(guideSummary ? { summary: guideSummary } : {}),
        topPriorities: safePriorities,
        items: safeGuideItems
      };
    }
  }

  return {
    draft: {
      overview: {
        headline: safeHeadline,
        summary: safeSummary,
        limitations: safeLimitations
      },
      systems,
      crossSystemInsights,
      actions,
      lifestyleGuide: safeLifestyleGuide
    },
    removedCount,
    removedReasons: [...new Set(removedReasons)],
    strippedInvalidRefs
  };
}
