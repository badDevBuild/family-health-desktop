import { createHash } from 'node:crypto';
import type {
  BodySystemId,
  BodySystemRegistryItem,
  ConceptDefinition,
  ConceptMapping,
  HealthEventV2,
  MemberEvidenceRef,
  MetricSeriesSummary,
  TrendFacts,
  TrendPointV2
} from '@contracts';

export const MEMBER_MODEL_VERSION = 'member-v2';
export const BODY_SYSTEM_REGISTRY_VERSION = 'body-systems-v2';
export const CONCEPT_DICTIONARY_VERSION = 'concepts-v1';

/** 只据已验证的报告描述归类；缺少分类依据时不能默认成实验室检验。 */
export function classifyHealthEventType(input: {
  verifiedReportText: string;
  fallbackObservationTexts?: readonly string[];
}): HealthEventV2['type'] {
  const reportText = input.verifiedReportText.normalize('NFKC').trim();
  // 体检是父事件，其中的一项影像或检验不改变整份报告的类型。
  if (/体检|健康检查/i.test(reportText)) return 'checkup';
  if (/住院|出院/i.test(reportText)) return 'inpatient';
  if (/门诊|急诊|复诊/i.test(reportText)) return 'outpatient';
  const texts = reportText ? [reportText] : input.fallbackObservationTexts ?? [];
  if (!reportText) {
    if (texts.some((text) => /住院|出院/i.test(text))) return 'inpatient';
    if (texts.some((text) => /门诊|急诊|复诊/i.test(text))) return 'outpatient';
  }
  // 英文缩写需独立出现，避免把 ACTH、HCT、HLA-DR 等检验项目误认作影像。
  const imaging = texts.some((text) => /影像|超声|彩超|磁共振|[xX]线|(?:^|[^a-z-])(?:ct|mri?|mra|mrv|mrcp|dr|x[ -]?ray)(?=$|[^a-z])/i.test(text));
  const laboratory = texts.some((text) => /检验|化验|实验室|(?:^|[^a-z])(?:laboratory|lab report)(?=$|[^a-z])/i.test(text));
  // 普通检查、未知资料以及没有父类别的混合报告均保持中性，不推断就诊方式。
  return imaging === laboratory ? 'other' : imaging ? 'imaging' : 'laboratory';
}

export const bodySystemRegistry: readonly BodySystemRegistryItem[] = [
  { id: 'cardiovascular', version: BODY_SYSTEM_REGISTRY_VERSION, name: '心血管系统', shortName: '心血管', description: '血压、血脂、心脏与血管相关记录。', order: 10, topics: [{ id: 'blood-pressure', name: '血压', description: '收缩压、舒张压及相关记录。' }, { id: 'blood-lipids', name: '血脂', description: '胆固醇、甘油三酯及脂蛋白。' }, { id: 'cardiac', name: '心脏', description: '心率、心电与心脏影像。' }] },
  { id: 'endocrine_metabolic', version: BODY_SYSTEM_REGISTRY_VERSION, name: '内分泌与代谢系统', shortName: '内分泌 / 代谢', description: '血糖、甲状腺、尿酸和体重代谢相关记录。', order: 20, topics: [{ id: 'thyroid', name: '甲状腺', description: '甲状腺功能、抗体与影像记录。' }, { id: 'glucose-metabolism', name: '血糖代谢', description: '葡萄糖、糖化血红蛋白与胰岛素。' }, { id: 'weight-metabolism', name: '体重代谢', description: '体重、BMI 与代谢相关记录。' }] },
  { id: 'hepatobiliary', version: BODY_SYSTEM_REGISTRY_VERSION, name: '肝胆系统', shortName: '肝胆', description: '肝功能、胆红素与肝胆影像。', order: 30, topics: [] },
  { id: 'renal_urinary', version: BODY_SYSTEM_REGISTRY_VERSION, name: '肾脏与泌尿系统', shortName: '肾脏 / 泌尿', description: '肾功能、尿检和泌尿系统影像。', order: 40, topics: [] },
  { id: 'digestive', version: BODY_SYSTEM_REGISTRY_VERSION, name: '消化系统', shortName: '消化', description: '胃肠道、消化酶与相关检查。', order: 50, topics: [] },
  { id: 'respiratory', version: BODY_SYSTEM_REGISTRY_VERSION, name: '呼吸系统', shortName: '肺 / 呼吸', description: '肺部影像、肺功能和呼吸相关记录。', order: 60, topics: [] },
  { id: 'hematology_immune', version: BODY_SYSTEM_REGISTRY_VERSION, name: '血液与免疫系统', shortName: '血液 / 免疫', description: '血常规、凝血、免疫与感染相关记录。', order: 70, topics: [] },
  { id: 'musculoskeletal', version: BODY_SYSTEM_REGISTRY_VERSION, name: '肌肉骨骼系统', shortName: '肌肉 / 骨骼', description: '骨、关节和肌肉相关记录。', order: 80, topics: [] },
  { id: 'neurological', version: BODY_SYSTEM_REGISTRY_VERSION, name: '神经系统', shortName: '神经', description: '脑、神经和认知相关记录。', order: 90, topics: [] },
  { id: 'sensory_oral', version: BODY_SYSTEM_REGISTRY_VERSION, name: '感官与口腔系统', shortName: '眼耳鼻喉 / 口腔', description: '眼、耳、鼻、咽喉和口腔相关记录。', order: 100, topics: [] },
  { id: 'reproductive', version: BODY_SYSTEM_REGISTRY_VERSION, name: '生殖系统', shortName: '生殖', description: '生殖系统和相关筛查记录。', order: 110, topics: [] },
  { id: 'dermatological', version: BODY_SYSTEM_REGISTRY_VERSION, name: '皮肤系统', shortName: '皮肤', description: '皮肤、毛发和指甲相关记录。', order: 120, topics: [] }
] as const;

interface ConceptSeed {
  id: string;
  canonicalName: string;
  aliases: readonly string[];
  specimen: string | null;
  method?: string | null;
  bodySite?: string | null;
  compatibleUnits: readonly string[];
  systemLinks: ReadonlyArray<{ systemId: BodySystemId; relation: 'direct' | 'context' }>;
  topicId?: string | null;
}

const CONCEPT_SEEDS: readonly ConceptSeed[] = [
  // ── 血脂与心血管 ─────────────────────────────────────────────
  { id: 'loinc-like-ldl-c', canonicalName: '低密度脂蛋白胆固醇', aliases: ['低密度脂蛋白胆固醇', '低密度脂蛋白', '血清低密度脂蛋白胆固醇', 'ldl-c', 'ldlc', 'ldl'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }], topicId: 'blood-lipids' },
  { id: 'loinc-like-hdl-c', canonicalName: '高密度脂蛋白胆固醇', aliases: ['高密度脂蛋白胆固醇', '高密度脂蛋白', '血清高密度脂蛋白胆固醇', 'hdl-c', 'hdlc', 'hdl'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'loinc-like-total-cholesterol', canonicalName: '总胆固醇', aliases: ['总胆固醇', '血清总胆固醇', '胆固醇', 'tc', 'total cholesterol', 'chol', 'tcho'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'loinc-like-triglyceride', canonicalName: '甘油三酯', aliases: ['甘油三酯', '甘油三脂', '血清甘油三酯', 'tg', 'triglyceride', 'triglycerides'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'lipid-apoa1', canonicalName: '载脂蛋白A1', aliases: ['载脂蛋白a1', '载脂蛋白ai', 'apoa1', 'apoa-i'], specimen: '血清', compatibleUnits: ['g/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'lipid-apob', canonicalName: '载脂蛋白B', aliases: ['载脂蛋白b', '载脂蛋白b100', 'apob'], specimen: '血清', compatibleUnits: ['g/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'lipid-lpa', canonicalName: '脂蛋白(a)', aliases: ['脂蛋白(a)', '血清脂蛋白a', 'lp(a)'], specimen: '血清', compatibleUnits: ['mg/l', 'mg/dl', 'nmol/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'lipid-non-hdl-c', canonicalName: '非高密度脂蛋白胆固醇', aliases: ['非高密度脂蛋白胆固醇', 'non-hdl-c'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'lipid-sdldl', canonicalName: '小而密低密度脂蛋白胆固醇', aliases: ['小而密低密度脂蛋白胆固醇', '小而密低密度脂蛋白', 'sdldl-c', 'sdldl'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-lipids' },
  { id: 'vital-systolic-bp', canonicalName: '收缩压', aliases: ['收缩压', '高压', 'sbp', 'systolic blood pressure'], specimen: null, bodySite: '上臂', compatibleUnits: ['mmhg', 'kpa'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-pressure' },
  { id: 'vital-diastolic-bp', canonicalName: '舒张压', aliases: ['舒张压', '低压', 'dbp', 'diastolic blood pressure'], specimen: null, bodySite: '上臂', compatibleUnits: ['mmhg', 'kpa'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'blood-pressure' },
  { id: 'cardio-hcy', canonicalName: '同型半胱氨酸', aliases: ['同型半胱氨酸', '血清同型半胱氨酸', '血同型半胱氨酸', 'hcy', 'homocysteine'], specimen: '血清', compatibleUnits: ['umol/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }, { systemId: 'neurological', relation: 'context' }], topicId: 'cardiac' },
  { id: 'cardio-bnp', canonicalName: 'B型钠尿肽', aliases: ['b型钠尿肽', '脑钠肽', 'b型利钠肽', 'bnp'], specimen: '血浆', compatibleUnits: ['pg/ml', 'ng/l', 'pmol/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'cardiac' },
  { id: 'cardio-nt-probnp', canonicalName: '氨基末端脑钠肽前体', aliases: ['氨基末端脑钠肽前体', 'n末端b型利钠肽原', '氨基末端b型利钠肽前体', 'nt-probnp'], specimen: '血清', compatibleUnits: ['pg/ml', 'ng/l', 'pmol/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'cardiac' },
  { id: 'cardio-ctni', canonicalName: '肌钙蛋白I', aliases: ['肌钙蛋白i', '超敏肌钙蛋白i', '高敏肌钙蛋白i', 'ctni', 'hs-ctni', 'troponin i'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l', 'pg/ml', 'ng/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'cardiac' },
  { id: 'cardio-ck', canonicalName: '肌酸激酶', aliases: ['肌酸激酶', '磷酸肌酸激酶', 'ck', 'cpk', 'creatine kinase'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }, { systemId: 'musculoskeletal', relation: 'context' }], topicId: 'cardiac' },
  { id: 'cardio-ckmb', canonicalName: '肌酸激酶同工酶', aliases: ['肌酸激酶同工酶', '肌酸激酶同工酶mb', 'ck-mb'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l', 'ng/ml', 'ug/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'cardiac' },
  { id: 'cardio-ldh', canonicalName: '乳酸脱氢酶', aliases: ['乳酸脱氢酶', 'ldh', 'lactate dehydrogenase'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }], topicId: 'cardiac' },

  // ── 肝胆功能 ────────────────────────────────────────────────
  { id: 'liver-alt', canonicalName: '丙氨酸氨基转移酶', aliases: ['丙氨酸氨基转移酶', '谷丙转氨酶', '血清丙氨酸氨基转移酶', 'alt', 'gpt', 'sgpt'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-ast', canonicalName: '天门冬氨酸氨基转移酶', aliases: ['天门冬氨酸氨基转移酶', '门冬氨酸氨基转移酶', '天冬氨酸氨基转移酶', '谷草转氨酶', 'ast', 'got', 'sgot'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'liver-ast-alt-ratio', canonicalName: '谷草/谷丙比值', aliases: ['谷草/谷丙', '谷草谷丙比值', 'ast/alt'], specimen: '血清', compatibleUnits: [], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-ggt', canonicalName: 'γ-谷氨酰转移酶', aliases: ['γ-谷氨酰转移酶', 'γ-谷氨酰基转移酶', '谷氨酰转肽酶', 'ggt', 'γ-gt', 'r-gt'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-alp', canonicalName: '碱性磷酸酶', aliases: ['碱性磷酸酶', '血清碱性磷酸酶', 'alp', 'akp'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }, { systemId: 'musculoskeletal', relation: 'context' }] },
  { id: 'liver-tbil', canonicalName: '总胆红素', aliases: ['总胆红素', '血清总胆红素', 'tbil', 'tbili'], specimen: '血清', compatibleUnits: ['umol/l', 'mg/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-dbil', canonicalName: '直接胆红素', aliases: ['直接胆红素', '结合胆红素', '血清直接胆红素', 'dbil'], specimen: '血清', compatibleUnits: ['umol/l', 'mg/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-ibil', canonicalName: '间接胆红素', aliases: ['间接胆红素', '非结合胆红素', '血清间接胆红素', 'ibil'], specimen: '血清', compatibleUnits: ['umol/l', 'mg/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-tp', canonicalName: '总蛋白', aliases: ['总蛋白', '血清总蛋白', 'tp', 'total protein'], specimen: '血清', compatibleUnits: ['g/l', 'g/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-alb', canonicalName: '白蛋白', aliases: ['白蛋白', '血清白蛋白', 'alb', 'albumin'], specimen: '血清', compatibleUnits: ['g/l', 'g/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-glb', canonicalName: '球蛋白', aliases: ['球蛋白', '血清球蛋白', 'glb', 'glob', 'globulin'], specimen: '血清', compatibleUnits: ['g/l', 'g/dl'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }] },
  { id: 'liver-ag-ratio', canonicalName: '白球比', aliases: ['白球比', '白蛋白/球蛋白', '白球比例', 'a/g'], specimen: '血清', compatibleUnits: [], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-tba', canonicalName: '总胆汁酸', aliases: ['总胆汁酸', '血清总胆汁酸', 'tba', 'total bile acid'], specimen: '血清', compatibleUnits: ['umol/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-che', canonicalName: '胆碱酯酶', aliases: ['胆碱酯酶', '血清胆碱酯酶', 'che', 'cholinesterase'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l', 'ku/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },
  { id: 'liver-pab', canonicalName: '前白蛋白', aliases: ['前白蛋白', '血清前白蛋白', 'pab', 'prealbumin'], specimen: '血清', compatibleUnits: ['mg/l', 'mg/dl', 'g/l'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }] },

  // ── 肾功能与尿常规 ──────────────────────────────────────────
  { id: 'renal-creatinine', canonicalName: '血清肌酐', aliases: ['血清肌酐', '血清肌酐测定', '血肌酐', '肌酐', 'creatinine', 'scr', 'crea', 'cr'], specimen: '血清', compatibleUnits: ['umol/l', 'mg/dl'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'renal-bun', canonicalName: '尿素氮', aliases: ['尿素', '尿素氮', '血尿素氮', '血清尿素', '血清尿素氮', 'bun', 'urea'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'renal-ua', canonicalName: '尿酸', aliases: ['尿酸', '血尿酸', '血清尿酸', '血清尿酸测定', 'ua', 'uric acid'], specimen: '血清', compatibleUnits: ['umol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'renal_urinary', relation: 'context' }], topicId: 'weight-metabolism' },
  { id: 'renal-egfr', canonicalName: '估算肾小球滤过率', aliases: ['估算肾小球滤过率', '肾小球滤过率', 'egfr', 'gfr'], specimen: '血清', compatibleUnits: ['ml/min/1.73m2', 'ml/min'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'renal-cysc', canonicalName: '胱抑素C', aliases: ['胱抑素c', '血清胱抑素c', '半胱氨酸蛋白酶抑制剂c', 'cysc', 'cystatin c'], specimen: '血清', compatibleUnits: ['mg/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'renal-beta2-mg', canonicalName: 'β2-微球蛋白', aliases: ['β2-微球蛋白', '血清β2微球蛋白', 'b2-mg', 'beta2-microglobulin'], specimen: '血清', compatibleUnits: ['mg/l', 'ug/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }] },
  { id: 'urine-protein', canonicalName: '尿蛋白', aliases: ['尿蛋白', '尿蛋白质', '尿蛋白定性', 'pro', 'urine protein'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-occult-blood', canonicalName: '尿潜血', aliases: ['尿潜血', '尿隐血', '尿红细胞潜血', 'bld', 'ery', 'urine occult blood'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-glucose', canonicalName: '尿糖', aliases: ['尿糖', '尿葡萄糖', '尿糖定性', 'uglu', 'urine glucose'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }] },
  { id: 'urine-leukocyte', canonicalName: '尿白细胞', aliases: ['尿白细胞', '尿白细胞酯酶', '尿白细胞计数', 'leu', 'urine leukocyte'], specimen: '尿液', compatibleUnits: ['/ul', '个/ul', '/hpf', '个/hp', 'cells/ul'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-rbc-count', canonicalName: '尿红细胞计数', aliases: ['尿红细胞', '尿红细胞计数', '镜检红细胞', '尿沉渣红细胞'], specimen: '尿液', compatibleUnits: ['/ul', '个/ul', '/hpf', '个/hp', 'cells/ul'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-sg', canonicalName: '尿比重', aliases: ['尿比重', 'sg', 'specific gravity'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-ph', canonicalName: '尿酸碱度', aliases: ['尿ph', '尿酸碱度', '尿ph值', 'urine ph'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-ketone', canonicalName: '尿酮体', aliases: ['尿酮体', '酮体', 'ket', 'urine ketone'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }] },
  { id: 'urine-urobilinogen', canonicalName: '尿胆原', aliases: ['尿胆原', 'uro', 'ubg'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }] },
  { id: 'urine-bilirubin', canonicalName: '尿胆红素', aliases: ['尿胆红素', 'ubil'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }] },
  { id: 'urine-nitrite', canonicalName: '尿亚硝酸盐', aliases: ['尿亚硝酸盐', '亚硝酸盐', 'nit', 'urine nitrite'], specimen: '尿液', compatibleUnits: [], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'urine-microalbumin', canonicalName: '尿微量白蛋白', aliases: ['尿微量白蛋白', '微量白蛋白尿', 'malb', 'umalb'], specimen: '尿液', compatibleUnits: ['mg/l', 'mg/24h', 'ug/min'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'urine-acr', canonicalName: '尿白蛋白/肌酐比值', aliases: ['尿白蛋白肌酐比值', '尿微量白蛋白/肌酐', '尿白蛋白/肌酐比值', 'uacr', 'acr'], specimen: '尿液', compatibleUnits: ['mg/g', 'mg/mmol'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }] },

  // ── 血常规 ──────────────────────────────────────────────────
  { id: 'cbc-wbc', canonicalName: '白细胞计数', aliases: ['白细胞计数', '白细胞', '白细胞总数', 'wbc', 'leukocytes'], specimen: '全血', compatibleUnits: ['10^9/l', 'g/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-rbc', canonicalName: '红细胞计数', aliases: ['红细胞计数', '红细胞', '红细胞总数', 'rbc', 'erythrocytes'], specimen: '全血', compatibleUnits: ['10^12/l', 't/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-hgb', canonicalName: '血红蛋白', aliases: ['血红蛋白', '血红蛋白浓度', '血色素', 'hgb', 'hb', 'hemoglobin'], specimen: '全血', compatibleUnits: ['g/l', 'g/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-plt', canonicalName: '血小板计数', aliases: ['血小板计数', '血小板', '血小板总数', 'plt', 'platelets'], specimen: '全血', compatibleUnits: ['10^9/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-hct', canonicalName: '红细胞压积', aliases: ['红细胞压积', '红细胞比容', '血细胞比容', 'hct', 'hematocrit'], specimen: '全血', compatibleUnits: ['%', 'l/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mcv', canonicalName: '平均红细胞体积', aliases: ['平均红细胞体积', '红细胞平均体积', 'mcv'], specimen: '全血', compatibleUnits: ['fl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mch', canonicalName: '平均红细胞血红蛋白含量', aliases: ['平均红细胞血红蛋白含量', '平均血红蛋白量', '红细胞平均血红蛋白量', 'mch'], specimen: '全血', compatibleUnits: ['pg'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mchc', canonicalName: '平均红细胞血红蛋白浓度', aliases: ['平均红细胞血红蛋白浓度', '平均血红蛋白浓度', '红细胞平均血红蛋白浓度', 'mchc'], specimen: '全血', compatibleUnits: ['g/l', 'g/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-rdw-cv', canonicalName: '红细胞分布宽度CV', aliases: ['红细胞分布宽度', '红细胞分布宽度变异系数', '红细胞体积分布宽度cv', 'rdw-cv', 'rdw'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-rdw-sd', canonicalName: '红细胞分布宽度SD', aliases: ['红细胞分布宽度标准差', '红细胞体积分布宽度sd', 'rdw-sd'], specimen: '全血', compatibleUnits: ['fl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-neut-pct', canonicalName: '中性粒细胞百分比', aliases: ['中性粒细胞百分比', '中性粒细胞比率', '中性粒细胞%', 'neut%', 'neu%', 'gran%'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-neut-abs', canonicalName: '中性粒细胞绝对值', aliases: ['中性粒细胞绝对值', '中性粒细胞计数', '中性粒细胞数', 'neut#', 'neu#', 'anc'], specimen: '全血', compatibleUnits: ['10^9/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-lymph-pct', canonicalName: '淋巴细胞百分比', aliases: ['淋巴细胞百分比', '淋巴细胞比率', '淋巴细胞%', 'lymph%', 'lym%'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-lymph-abs', canonicalName: '淋巴细胞绝对值', aliases: ['淋巴细胞绝对值', '淋巴细胞计数', '淋巴细胞数', 'lymph#', 'lym#'], specimen: '全血', compatibleUnits: ['10^9/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mono-pct', canonicalName: '单核细胞百分比', aliases: ['单核细胞百分比', '单核细胞比率', '单核细胞%', 'mono%', 'mon%'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mono-abs', canonicalName: '单核细胞绝对值', aliases: ['单核细胞绝对值', '单核细胞计数', '单核细胞数', 'mono#', 'mon#'], specimen: '全血', compatibleUnits: ['10^9/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-eos-pct', canonicalName: '嗜酸性粒细胞百分比', aliases: ['嗜酸性粒细胞百分比', '嗜酸性粒细胞比率', '嗜酸粒细胞%', 'eo%', 'eos%'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-baso-pct', canonicalName: '嗜碱性粒细胞百分比', aliases: ['嗜碱性粒细胞百分比', '嗜碱性粒细胞比率', '嗜碱粒细胞%', 'baso%', 'bas%'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-mpv', canonicalName: '平均血小板体积', aliases: ['平均血小板体积', '血小板平均体积', 'mpv'], specimen: '全血', compatibleUnits: ['fl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-pdw', canonicalName: '血小板分布宽度', aliases: ['血小板分布宽度', '血小板体积分布宽度', 'pdw'], specimen: '全血', compatibleUnits: ['%', 'fl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'cbc-pct', canonicalName: '血小板压积', aliases: ['血小板压积', '血小板比容', 'thrombocrit'], specimen: '全血', compatibleUnits: ['%'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },

  // ── 糖代谢与甲状腺 ──────────────────────────────────────────
  { id: 'metabolic-fasting-glucose', canonicalName: '空腹血糖', aliases: ['空腹血糖', '空腹葡萄糖', '空腹葡萄糖测定', '血清葡萄糖', '血糖', 'fpg', 'glu', 'fasting glucose'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }], topicId: 'glucose-metabolism' },
  { id: 'metabolic-2h-glucose', canonicalName: '餐后2小时血糖', aliases: ['餐后2小时血糖', '餐后两小时血糖', '餐后血糖', 'ogtt2h血糖', '2hpg', 'ppg', 'pbg'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }], topicId: 'glucose-metabolism' },
  { id: 'metabolic-hba1c', canonicalName: '糖化血红蛋白', aliases: ['糖化血红蛋白', '糖化血红蛋白a1c', 'hba1c', 'a1c', 'ghb'], specimen: '全血', compatibleUnits: ['%', 'mmol/mol'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }], topicId: 'glucose-metabolism' },
  { id: 'metabolic-fasting-insulin', canonicalName: '空腹胰岛素', aliases: ['空腹胰岛素', '胰岛素', '血清胰岛素', 'fins', 'ins', 'fasting insulin'], specimen: '血清', compatibleUnits: ['uiu/ml', 'miu/l', 'pmol/l'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'glucose-metabolism' },
  { id: 'metabolic-c-peptide', canonicalName: 'C肽', aliases: ['c肽', '空腹c肽', '血清c肽', 'c-peptide', 'cps'], specimen: '血清', compatibleUnits: ['ng/ml', 'nmol/l', 'pmol/l'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'glucose-metabolism' },
  { id: 'metabolic-ga', canonicalName: '糖化白蛋白', aliases: ['糖化白蛋白', '糖化血清蛋白', '果糖胺', 'ga', 'gsp'], specimen: '血清', compatibleUnits: ['%', 'mmol/l', 'umol/l'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'glucose-metabolism' },
  { id: 'thyroid-tsh', canonicalName: '促甲状腺激素', aliases: ['促甲状腺激素', '血清促甲状腺激素', '促甲状腺素', 'tsh'], specimen: '血清', compatibleUnits: ['miu/l', 'uiu/ml', 'miu/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },
  { id: 'thyroid-ft3', canonicalName: '游离三碘甲状腺原氨酸', aliases: ['游离三碘甲状腺原氨酸', '血清游离三碘甲状原氨酸', '游离t3', 'ft3'], specimen: '血清', compatibleUnits: ['pmol/l', 'pg/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },
  { id: 'thyroid-total-t3', canonicalName: '总三碘甲状腺原氨酸', aliases: ['总三碘甲状腺原氨酸', '血清三碘甲状腺原氨酸', '总t3', 't3'], specimen: '血清', compatibleUnits: ['nmol/l', 'ng/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },
  { id: 'thyroid-ft4', canonicalName: '游离甲状腺素', aliases: ['游离甲状腺素', '血清游离甲状腺素', '游离t4', 'ft4'], specimen: '血清', compatibleUnits: ['pmol/l', 'ng/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },
  { id: 'thyroid-total-t4', canonicalName: '总甲状腺素', aliases: ['总甲状腺素', '血清甲状腺素', '总t4', 't4'], specimen: '血清', compatibleUnits: ['nmol/l', 'ug/dl', 'ng/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },
  { id: 'thyroid-tpoab', canonicalName: '甲状腺过氧化物酶抗体', aliases: ['甲状腺过氧化物酶抗体', '抗甲状腺过氧化物酶抗体', 'tpoab', 'kiu/l-tpoab'], specimen: '血清', compatibleUnits: ['iu/ml', 'kiu/l', 'u/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }], topicId: 'thyroid' },
  { id: 'thyroid-tgab', canonicalName: '抗甲状腺球蛋白抗体', aliases: ['抗甲状腺球蛋白抗体', '甲状腺球蛋白抗体', 'tgab', 'a-tg'], specimen: '血清', compatibleUnits: ['iu/ml', 'kiu/l', 'u/ml'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }], topicId: 'thyroid' },
  { id: 'thyroid-trab', canonicalName: '促甲状腺激素受体抗体', aliases: ['促甲状腺激素受体抗体', 'tsh受体抗体', 'trab'], specimen: '血清', compatibleUnits: ['iu/l', 'u/l'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }], topicId: 'thyroid' },
  { id: 'thyroid-tg', canonicalName: '甲状腺球蛋白', aliases: ['甲状腺球蛋白', '血清甲状腺球蛋白', 'thyroglobulin'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'thyroid' },

  // ── 电解质 ──────────────────────────────────────────────────
  { id: 'electrolyte-k', canonicalName: '血清钾', aliases: ['钾', '血钾', '血清钾', '钾离子', 'k', 'k+', 'potassium'], specimen: '血清', compatibleUnits: ['mmol/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'electrolyte-na', canonicalName: '血清钠', aliases: ['钠', '血钠', '血清钠', '钠离子', 'na', 'na+', 'sodium'], specimen: '血清', compatibleUnits: ['mmol/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }] },
  { id: 'electrolyte-cl', canonicalName: '血清氯', aliases: ['氯', '血氯', '血清氯', '氯化物', '氯离子', 'cl', 'chloride'], specimen: '血清', compatibleUnits: ['mmol/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }] },
  { id: 'electrolyte-ca', canonicalName: '血清钙', aliases: ['钙', '血钙', '血清钙', '总钙', 'ca', 'ca2+', 'calcium'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'musculoskeletal', relation: 'context' }] },
  { id: 'electrolyte-mg', canonicalName: '血清镁', aliases: ['镁', '血镁', '血清镁', '镁离子', 'mg', 'mg2+', 'magnesium'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'electrolyte-p', canonicalName: '血清无机磷', aliases: ['无机磷', '磷', '血磷', '血清磷', 'phos', 'phosphorus'], specimen: '血清', compatibleUnits: ['mmol/l', 'mg/dl'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'musculoskeletal', relation: 'context' }, { systemId: 'renal_urinary', relation: 'context' }] },
  { id: 'electrolyte-co2', canonicalName: '二氧化碳结合力', aliases: ['二氧化碳结合力', '总二氧化碳', '碳酸氢根', 'co2cp', 'tco2', 'hco3'], specimen: '血清', compatibleUnits: ['mmol/l'], systemLinks: [{ systemId: 'renal_urinary', relation: 'direct' }, { systemId: 'respiratory', relation: 'context' }] },

  // ── 营养、铁代谢与维生素 ─────────────────────────────────────
  { id: 'nutrition-ferritin', canonicalName: '血清铁蛋白', aliases: ['铁蛋白', '血清铁蛋白', 'ferritin', 'fer', 'sf'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }] },
  { id: 'nutrition-serum-iron', canonicalName: '血清铁', aliases: ['血清铁', '铁测定', 'serum iron', 'fe'], specimen: '血清', compatibleUnits: ['umol/l', 'ug/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'nutrition-tibc', canonicalName: '总铁结合力', aliases: ['总铁结合力', 'tibc'], specimen: '血清', compatibleUnits: ['umol/l', 'ug/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'nutrition-folate', canonicalName: '叶酸', aliases: ['叶酸', '血清叶酸', 'folate', 'folic acid'], specimen: '血清', compatibleUnits: ['ng/ml', 'nmol/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'neurological', relation: 'context' }] },
  { id: 'nutrition-vit-b12', canonicalName: '维生素B12', aliases: ['维生素b12', '血清维生素b12', '钴胺素', 'vb12', 'vitb12', 'vitamin b12'], specimen: '血清', compatibleUnits: ['pg/ml', 'pmol/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'neurological', relation: 'context' }] },
  { id: 'nutrition-25oh-vitd', canonicalName: '25-羟基维生素D', aliases: ['25-羟基维生素d', '25-羟维生素d', '总25-羟基维生素d', '维生素d', '25(oh)d', '25-oh-vd'], specimen: '血清', compatibleUnits: ['ng/ml', 'nmol/l'], systemLinks: [{ systemId: 'musculoskeletal', relation: 'direct' }, { systemId: 'endocrine_metabolic', relation: 'context' }] },

  // ── 炎性、免疫与凝血 ─────────────────────────────────────────
  { id: 'inflam-crp', canonicalName: 'C反应蛋白', aliases: ['c反应蛋白', '全血c反应蛋白', 'crp', 'c-reactive protein'], specimen: '血清', compatibleUnits: ['mg/l', 'mg/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'inflam-hs-crp', canonicalName: '超敏C反应蛋白', aliases: ['超敏c反应蛋白', '高敏c反应蛋白', 'hs-crp'], specimen: '血清', compatibleUnits: ['mg/l', 'mg/dl'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }] },
  { id: 'inflam-esr', canonicalName: '红细胞沉降率', aliases: ['红细胞沉降率', '血沉', 'esr'], specimen: '全血', compatibleUnits: ['mm/h', 'mm/1h'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'musculoskeletal', relation: 'context' }] },
  { id: 'inflam-procalcitonin', canonicalName: '降钙素原', aliases: ['降钙素原', 'procalcitonin'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'immuno-rf', canonicalName: '类风湿因子', aliases: ['类风湿因子', 'rf', 'rheumatoid factor'], specimen: '血清', compatibleUnits: ['iu/ml', 'u/ml'], systemLinks: [{ systemId: 'musculoskeletal', relation: 'direct' }, { systemId: 'hematology_immune', relation: 'context' }] },
  { id: 'coag-pt', canonicalName: '凝血酶原时间', aliases: ['凝血酶原时间', 'pt', 'prothrombin time'], specimen: '血浆', compatibleUnits: ['s'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }] },
  { id: 'coag-inr', canonicalName: '国际标准化比值', aliases: ['国际标准化比值', '凝血酶原国际标准化比值', 'inr'], specimen: '血浆', compatibleUnits: [], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'coag-aptt', canonicalName: '活化部分凝血活酶时间', aliases: ['活化部分凝血活酶时间', '部分凝血活酶时间', 'aptt'], specimen: '血浆', compatibleUnits: ['s'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }] },
  { id: 'coag-fib', canonicalName: '纤维蛋白原', aliases: ['纤维蛋白原', '血浆纤维蛋白原', 'fib', 'fg', 'fibrinogen'], specimen: '血浆', compatibleUnits: ['g/l', 'mg/dl'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'coag-ddimer', canonicalName: 'D-二聚体', aliases: ['d-二聚体', 'd-dimer'], specimen: '血浆', compatibleUnits: ['mg/l', 'ug/ml', 'ng/ml', 'ug/l'], systemLinks: [{ systemId: 'hematology_immune', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },

  // ── 消化酶与胃黏膜 ───────────────────────────────────────────
  { id: 'digestive-amy', canonicalName: '淀粉酶', aliases: ['淀粉酶', '血清淀粉酶', '血淀粉酶', 'amy', 'amylase'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }] },
  { id: 'digestive-lps', canonicalName: '脂肪酶', aliases: ['脂肪酶', '血清脂肪酶', 'lps', 'lipase'], specimen: '血清', compatibleUnits: ['u/l', 'iu/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }] },
  { id: 'digestive-pg1', canonicalName: '胃蛋白酶原I', aliases: ['胃蛋白酶原i', '胃蛋白酶原1', 'pgi', 'pg1'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }] },
  { id: 'digestive-pg2', canonicalName: '胃蛋白酶原II', aliases: ['胃蛋白酶原ii', '胃蛋白酶原2', 'pgii', 'pg2'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }] },

  // ── 常见肿瘤标志物 ───────────────────────────────────────────
  { id: 'tumor-afp', canonicalName: '甲胎蛋白', aliases: ['甲胎蛋白', '血清甲胎蛋白', 'afp', 'alpha-fetoprotein'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l', 'iu/ml'], systemLinks: [{ systemId: 'hepatobiliary', relation: 'direct' }, { systemId: 'reproductive', relation: 'context' }] },
  { id: 'tumor-cea', canonicalName: '癌胚抗原', aliases: ['癌胚抗原', '血清癌胚抗原', 'cea', 'carcinoembryonic antigen'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }, { systemId: 'respiratory', relation: 'context' }] },
  { id: 'tumor-ca199', canonicalName: '糖类抗原19-9', aliases: ['糖类抗原19-9', '癌抗原19-9', 'ca19-9'], specimen: '血清', compatibleUnits: ['u/ml', 'ku/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }, { systemId: 'hepatobiliary', relation: 'context' }] },
  { id: 'tumor-ca125', canonicalName: '糖类抗原125', aliases: ['糖类抗原125', '癌抗原125', 'ca125'], specimen: '血清', compatibleUnits: ['u/ml', 'ku/l'], systemLinks: [{ systemId: 'reproductive', relation: 'direct' }] },
  { id: 'tumor-ca153', canonicalName: '糖类抗原15-3', aliases: ['糖类抗原15-3', '癌抗原15-3', 'ca15-3'], specimen: '血清', compatibleUnits: ['u/ml', 'ku/l'], systemLinks: [{ systemId: 'reproductive', relation: 'direct' }] },
  { id: 'tumor-ca724', canonicalName: '糖类抗原72-4', aliases: ['糖类抗原72-4', '癌抗原72-4', 'ca72-4'], specimen: '血清', compatibleUnits: ['u/ml', 'ku/l'], systemLinks: [{ systemId: 'digestive', relation: 'direct' }] },
  { id: 'tumor-cyfra211', canonicalName: '细胞角蛋白19片段', aliases: ['细胞角蛋白19片段', '非小细胞肺癌相关抗原', 'cyfra21-1'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'respiratory', relation: 'direct' }] },
  { id: 'tumor-nse', canonicalName: '神经元特异性烯醇化酶', aliases: ['神经元特异性烯醇化酶', 'nse'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'respiratory', relation: 'direct' }, { systemId: 'neurological', relation: 'context' }] },
  { id: 'tumor-tpsa', canonicalName: '总前列腺特异性抗原', aliases: ['总前列腺特异性抗原', '前列腺特异性抗原', '总psa', 'tpsa', 'psa'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'reproductive', relation: 'direct' }, { systemId: 'renal_urinary', relation: 'context' }] },
  { id: 'tumor-fpsa', canonicalName: '游离前列腺特异性抗原', aliases: ['游离前列腺特异性抗原', '游离psa', 'fpsa'], specimen: '血清', compatibleUnits: ['ng/ml', 'ug/l'], systemLinks: [{ systemId: 'reproductive', relation: 'direct' }, { systemId: 'renal_urinary', relation: 'context' }] },

  // ── 体征、眼压与肺功能 ───────────────────────────────────────
  { id: 'vital-bmi', canonicalName: '体重指数', aliases: ['体重指数', '身体质量指数', '体质指数', 'bmi', 'body mass index'], specimen: null, compatibleUnits: ['kg/m2'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }], topicId: 'weight-metabolism' },
  { id: 'vital-weight', canonicalName: '体重', aliases: ['体重', 'body weight'], specimen: null, compatibleUnits: ['kg'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }], topicId: 'weight-metabolism' },
  { id: 'vital-height', canonicalName: '身高', aliases: ['身高', 'body height'], specimen: null, compatibleUnits: ['cm', 'm'], systemLinks: [{ systemId: 'musculoskeletal', relation: 'direct' }] },
  { id: 'vital-waist', canonicalName: '腰围', aliases: ['腰围', '腹围', 'wc', 'waist circumference'], specimen: null, compatibleUnits: ['cm'], systemLinks: [{ systemId: 'endocrine_metabolic', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }], topicId: 'weight-metabolism' },
  { id: 'vital-heart-rate', canonicalName: '心率', aliases: ['心率', '脉搏', '静息心率', '脉率', 'hr', 'pulse', 'heart rate'], specimen: null, compatibleUnits: ['次/分', '/min'], systemLinks: [{ systemId: 'cardiovascular', relation: 'direct' }], topicId: 'cardiac' },
  { id: 'vital-spo2', canonicalName: '血氧饱和度', aliases: ['血氧饱和度', '脉搏血氧饱和度', '指脉氧', 'spo2', 'sao2'], specimen: null, compatibleUnits: ['%'], systemLinks: [{ systemId: 'respiratory', relation: 'direct' }, { systemId: 'cardiovascular', relation: 'context' }] },
  { id: 'eye-iop-right', canonicalName: '右眼眼压', aliases: ['右眼眼压', '右眼非接触眼压', '眼压(右)', '右眼压'], specimen: null, bodySite: '右眼', compatibleUnits: ['mmhg', 'kpa'], systemLinks: [{ systemId: 'sensory_oral', relation: 'direct' }] },
  { id: 'eye-iop-left', canonicalName: '左眼眼压', aliases: ['左眼眼压', '左眼非接触眼压', '眼压(左)', '左眼压'], specimen: null, bodySite: '左眼', compatibleUnits: ['mmhg', 'kpa'], systemLinks: [{ systemId: 'sensory_oral', relation: 'direct' }] },
  { id: 'eye-iop', canonicalName: '眼压', aliases: ['眼压', '眼内压', 'iop', 'intraocular pressure'], specimen: null, compatibleUnits: ['mmhg', 'kpa'], systemLinks: [{ systemId: 'sensory_oral', relation: 'direct' }] },
  { id: 'lung-fvc', canonicalName: '用力肺活量', aliases: ['用力肺活量', 'fvc'], specimen: null, compatibleUnits: ['l', 'ml'], systemLinks: [{ systemId: 'respiratory', relation: 'direct' }] },
  { id: 'lung-fev1', canonicalName: '第一秒用力呼气容积', aliases: ['第一秒用力呼气容积', '一秒量', 'fev1'], specimen: null, compatibleUnits: ['l', 'ml'], systemLinks: [{ systemId: 'respiratory', relation: 'direct' }] }
];

export const conceptDictionary: readonly ConceptDefinition[] = CONCEPT_SEEDS.map((seed) => ({
  id: seed.id,
  version: CONCEPT_DICTIONARY_VERSION,
  canonicalName: seed.canonicalName,
  aliases: [...seed.aliases],
  specimen: seed.specimen,
  method: seed.method ?? null,
  bodySite: seed.bodySite ?? null,
  compatibleUnits: [...seed.compatibleUnits],
  systemLinks: [...seed.systemLinks],
  topicId: seed.topicId ?? null
}));

function compact(value: string): string {
  return value.normalize('NFKC').toLocaleLowerCase('zh-CN').replace(/[\s_()（）\-—–]/g, '');
}

const UNKNOWN_CONTEXT_TOKENS = new Set(['', 'unknown', 'null', 'none', 'na', 'n/a', '未知', '未注明', '未记录', '不详']);

function isUnknownContextToken(value: string | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  return UNKNOWN_CONTEXT_TOKENS.has(compact(value));
}

function normalizeSpecimenToken(value: string | null | undefined): string {
  if (isUnknownContextToken(value)) return 'unknown';
  const token = compact(value!);
  const specimenAliases: Record<string, string> = {
    serum: '血清',
    plasma: '血浆',
    wholeblood: '全血',
    '静脉全血': '全血',
    '抗凝全血': '全血',
    'edta抗凝血': '全血',
    '静脉血': '血液',
    '外周血': '血液',
    blood: '血液',
    urine: '尿液',
    '尿': '尿液',
    '清洁中段尿': '尿液',
    '中段尿': '尿液',
    '晨尿': '尿液',
    '随机尿': '尿液'
  };
  return specimenAliases[token] ?? token;
}

const ROUTINE_BLOOD_OR_URINE_SPECIMENS = new Set(['血清', '全血', '血浆', '血液', '尿液']);

export function normalizeUnit(value: string | null): string | null {
  if (!value) return null;
  const normalized = value.normalize('NFKC').toLocaleLowerCase('zh-CN')
    .replace(/[µμ]/g, 'u')
    .replace(/[×*]/g, 'x')
    .replace(/／/g, '/')
    .replace(/㎡|m²/g, 'm2')
    .replace(/\s+/g, '');
  if (!normalized) return null;
  const aliases: Record<string, string> = {
    '毫摩尔/升': 'mmol/l',
    '毫克/分升': 'mg/dl',
    '微摩尔/升': 'umol/l',
    '纳摩尔/升': 'nmol/l',
    '皮摩尔/升': 'pmol/l',
    '千帕': 'kpa',
    '毫米汞柱': 'mmhg',
    '克/升': 'g/l',
    '克/分升': 'g/dl',
    '毫克/升': 'mg/l',
    '微克/升': 'ug/l',
    '微克/分升': 'ug/dl',
    '纳克/毫升': 'ng/ml',
    '皮克/毫升': 'pg/ml',
    '单位/升': 'u/l',
    '国际单位/升': 'iu/l',
    '国际单位/毫升': 'iu/ml',
    '微国际单位/毫升': 'uiu/ml',
    '毫国际单位/升': 'miu/l',
    '10e9/l': '10^9/l',
    'x10e9/l': '10^9/l',
    'x10^9/l': '10^9/l',
    '10e12/l': '10^12/l',
    'x10e12/l': '10^12/l',
    'x10^12/l': '10^12/l',
    '秒': 's',
    'sec': 's',
    '次/分钟': '次/分',
    'beats/min': '次/分',
    'bpm': '次/分',
    '厘米': 'cm',
    '千克': 'kg',
    '公斤': 'kg'
  };
  return aliases[normalized] ?? normalized;
}

export function mapConcept(input: {
  rawName: string;
  standardName?: string | null;
  specimen?: string | null;
  method?: string | null;
  bodySite?: string | null;
  unit?: string | null;
}): ConceptMapping {
  const rawName = compact(input.rawName);
  const candidateName = input.standardName ? compact(input.standardName) : null;
  const rawExact = conceptDictionary.find((definition) => definition.aliases.some((alias) => compact(alias) === rawName));
  const candidateExact = candidateName
    ? conceptDictionary.find((definition) => definition.aliases.some((alias) => compact(alias) === candidateName))
    : undefined;
  const exact = rawExact ?? candidateExact;
  if (!exact) {
    return {
      rawName: input.rawName,
      normalizedName: input.standardName?.trim() || input.rawName.trim(),
      conceptId: null,
      canonicalName: null,
      status: 'unmapped',
      confidence: 0,
      reasons: ['术语词典中没有经过验证的精确映射；原始名称仍会保留。']
    };
  }

  const unit = normalizeUnit(input.unit ?? null);
  const unitKnownButIncompatible = Boolean(unit && exact.compatibleUnits.length > 0 && !exact.compatibleUnits.includes(unit));
  const inputSpecimen = normalizeSpecimenToken(input.specimen);
  const expectedSpecimen = normalizeSpecimenToken(exact.specimen);
  const genericBloodCompatible = inputSpecimen === '血液' && (expectedSpecimen === '血清' || expectedSpecimen === '全血');
  const specimenConflict = Boolean(
    inputSpecimen !== 'unknown'
      && expectedSpecimen !== 'unknown'
      && inputSpecimen !== expectedSpecimen
      && !genericBloodCompatible
  );
  const candidateOnly = !rawExact && Boolean(candidateExact);
  const candidateConflictsWithRaw = Boolean(rawExact && candidateExact && rawExact.id !== candidateExact.id);
  if (candidateOnly || candidateConflictsWithRaw || unitKnownButIncompatible || specimenConflict) {
    return {
      rawName: input.rawName,
      normalizedName: exact.canonicalName,
      conceptId: exact.id,
      canonicalName: exact.canonicalName,
      status: 'proposed',
      confidence: 0.65,
      reasons: [
        ...(candidateOnly ? ['只有模型候选名命中词典；原报告名称尚未核实为同一概念。'] : []),
        ...(candidateConflictsWithRaw ? ['原报告名称与模型候选名指向不同概念。'] : []),
        ...(unitKnownButIncompatible ? [`单位 ${input.unit} 与已验证定义不一致。`] : []),
        ...(specimenConflict ? [`标本 ${input.specimen} 与已验证定义不一致。`] : [])
      ]
    };
  }
  return {
    rawName: input.rawName,
    normalizedName: exact.canonicalName,
    conceptId: exact.id,
    canonicalName: exact.canonicalName,
    status: 'verified',
    confidence: 1,
    reasons: ['名称与经过验证的术语别名精确匹配。']
  };
}

const fallbackSystemMatchers: ReadonlyArray<[BodySystemId, RegExp]> = [
  ['cardiovascular', /血压|心率|心律|心电|胆固醇|甘油三酯|脂蛋白|ldl|hdl/i],
  ['endocrine_metabolic', /甲状腺|血糖|葡萄糖|糖化|胰岛素|体重指数|bmi|尿酸|tsh|ft3|ft4/i],
  ['hepatobiliary', /肝|胆|谷丙|谷草|转氨酶|胆红素|白蛋白|ggt|alt|ast/i],
  ['renal_urinary', /肾|尿|肌酐|尿素|egfr|前列腺|膀胱|输尿管/i],
  ['digestive', /胃|肠|幽门|便潜血|消化|胰|淀粉酶|脂肪酶/i],
  ['respiratory', /肺|呼吸|胸部|fev|fvc/i],
  ['hematology_immune', /白细胞|红细胞|血红蛋白|血小板|中性粒|淋巴|抗体|免疫/i],
  ['musculoskeletal', /骨|关节|肌肉|脊柱|颈椎|腰椎/i],
  ['neurological', /脑|神经|认知|头颅/i],
  ['sensory_oral', /视力|眼|耳|鼻|咽|喉|口腔|牙/i],
  ['reproductive', /子宫|卵巢|乳腺|宫颈|前列腺|睾丸|生殖/i],
  ['dermatological', /皮肤|皮疹|毛发|指甲/i]
];

/**
 * 使用与未映射健康事实相同的可审查关键词规则，判断一段用户文本明确涉及哪些身体系统。
 * 这不是语义猜测；无匹配时返回空集，由上层按资料类型决定是否应当全局生效。
 */
export function linkTextToSystems(text: string): BodySystemId[] {
  // “电脑验光”等设备名称里的“脑”不是身体部位；仍保留脑电图、脑神经等真实检查词。
  const normalized = text.normalize('NFKC').replace(/电脑|電腦/g, '');
  return fallbackSystemMatchers
    .filter(([, matcher]) => matcher.test(normalized))
    .map(([systemId]) => systemId);
}

export function selectContextSystems(input: {
  kind: 'history' | 'allergy' | 'medication' | 'self_measurement' | 'goal' | 'constraint' | 'free_text';
  text: string;
  structuredFields: Record<string, string>;
}): { systemIds: BodySystemId[]; basis: 'explicit' | 'keyword' | 'global_safety' | 'global_history' | 'unscoped' } {
  const valid = new Set(bodySystemRegistry.map((system) => system.id));
  const explicit = [...new Set([input.structuredFields.systemId, input.structuredFields.systemIds]
    .filter(Boolean)
    .join(',')
    .split(/[,;\s]+/)
    .filter((value): value is BodySystemId => valid.has(value as BodySystemId)))];
  if (explicit.length > 0) return { systemIds: explicit, basis: 'explicit' };
  // 过敏、用药和身体限制是全局安全背景。即使文本中命中了某个系统关键词，
  // 也不能把它缩小到单一系统，否则其他系统的建议可能遗漏安全限制。
  if (['allergy', 'medication', 'constraint'].includes(input.kind)) {
    return { systemIds: bodySystemRegistry.map((system) => system.id), basis: 'global_safety' };
  }
  const matched = linkTextToSystems([input.text, ...Object.values(input.structuredFields)].join(' '));
  if (matched.length > 0) return { systemIds: matched, basis: 'keyword' };
  if (['history', 'free_text'].includes(input.kind)) {
    return { systemIds: bodySystemRegistry.map((system) => system.id), basis: 'global_history' };
  }
  return { systemIds: [], basis: 'unscoped' };
}

export function linkConceptToSystems(mapping: ConceptMapping): Array<{ systemId: BodySystemId; relation: 'direct' | 'context' }> {
  const definition = mapping.status === 'verified' && mapping.conceptId
    ? conceptDictionary.find((item) => item.id === mapping.conceptId)
    : null;
  if (definition) return [...definition.systemLinks];
  // 候选映射不能按已确认概念进入正式系统分组。仍可根据原始名称做可审查的临时归类。
  const fallbackName = mapping.status === 'verified' ? mapping.normalizedName : mapping.rawName;
  return linkTextToSystems(fallbackName)
    .map((systemId) => ({ systemId, relation: 'direct' as const }));
}

/**
 * 旧版数据只保留了模型给出的标准名候选，没有保留原报告项目名。
 * 这里只用候选名恢复“可查看的背景归类”，永远不把它升格为已验证概念或直接事实。
 */
export function linkLegacyCandidateToSystems(
  mapping: ConceptMapping,
  candidateName: string | null
): Array<{ systemId: BodySystemId; relation: 'context' }> {
  if (!candidateName?.trim()) return [];
  const definition = mapping.conceptId
    ? conceptDictionary.find((item) => item.id === mapping.conceptId)
    : null;
  const systemIds = definition
    ? definition.systemLinks.map((link) => link.systemId)
    : linkTextToSystems(candidateName);
  return [...new Set(systemIds)].map((systemId) => ({ systemId, relation: 'context' as const }));
}

export interface TrendObservationInput {
  id: string;
  personId: string;
  rawName: string;
  standardName?: string | null;
  resolvedMapping?: ConceptMapping;
  rawText: string;
  numericValue: number | null;
  comparator: 'eq' | 'lt' | 'lte' | 'gt' | 'gte' | null;
  unit: string | null;
  referenceLow: number | null;
  referenceHigh: number | null;
  referenceRangeStatus?: TrendPointV2['referenceRangeStatus'];
  detectionLimitRaw?: TrendPointV2['detectionLimitRaw'];
  abnormalFlag: 'high' | 'low' | 'positive' | 'negative' | 'normal' | 'unknown';
  clinicalDate: string | null;
  documentTime?: TrendPointV2['documentTime'];
  effectiveTime?: TrendPointV2['time'];
  dateRole?: 'specimen' | 'measurement' | 'exam' | 'report' | 'onset' | 'unknown';
  specimen: string | null;
  method: string | null;
  bodySite: string | null;
  documentId: string | null;
  sourceSpanId: string | null;
  sourceLabel: string;
  quote?: string | null;
  evidenceSources?: MemberEvidenceRef[];
  duplicateSourceCount?: number;
}

function stableId(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 24);
}

function parseTimestamp(date: string | null): number | null {
  if (!date) return null;
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function buildTrendFacts(points: TrendPointV2[]): TrendFacts {
  const eligible = points.filter((point) => point.comparable && point.numericValue !== null && point.timestamp !== null);
  const dateCounts = new Map<number, number>();
  for (const point of eligible) dateCounts.set(point.timestamp!, (dateCounts.get(point.timestamp!) ?? 0) + 1);
  // 同日多次测量没有先后或代表值证明，保留全部记录，但不能按入库顺序制造时间趋势。
  const repeatedDates = [...dateCounts.values()].some(count => count > 1);
  const numeric = eligible.filter(point => dateCounts.get(point.timestamp!) === 1);
  const repeatedDateReason = '同日多条测量均保留，未指定代表值，因此不参与跨日期趋势计算。';
  const hasUnknownContext = points.some((point) => point.comparabilityReasons.includes('comparison_context_unknown'));
  const hasReportDate = points.some((point) => point.comparabilityReasons.includes('report_date_used'));
  const status: TrendFacts['status'] = numeric.length < 2
    ? 'not_comparable'
    : hasUnknownContext || hasReportDate || repeatedDates ? 'conditional' : 'comparable';
  if (numeric.length < 2) {
    return {
      status,
      direction: 'insufficient',
      pointCount: points.length,
      usablePointCount: numeric.length,
      spanDays: null,
      firstValue: numeric[0]?.numericValue ?? null,
      latestValue: numeric.at(-1)?.numericValue ?? null,
      absoluteChange: null,
      relativeChangePercent: null,
      latestChange: null,
      segmentDirections: [],
      reportedFlagChanges: 0,
      referenceBoundaryCrossings: 0,
      reasons: [...(repeatedDates ? [repeatedDateReason] : []), '至少需要两个不同日期、每个日期可唯一对应的数值记录。'],
      statement: repeatedDates ? '存在同日多条测量，现有不同日期的独立记录不足，暂不能判断时间趋势。'
        : numeric.length === 1 ? '目前只有 1 次可比较记录，暂不能判断变化。' : '现有记录不能形成可比较的时间序列。'
    };
  }
  const first = numeric[0]!;
  const latest = numeric.at(-1)!;
  const firstValue = first.numericValue!;
  const latestValue = latest.numericValue!;
  const change = latestValue - firstValue;
  const relative = firstValue === 0 ? null : (change / Math.abs(firstValue)) * 100;
  const spanDays = Math.round((latest.timestamp! - first.timestamp!) / 86_400_000);
  const rangeState = (point: TrendPointV2): 'low' | 'within' | 'high' | 'unknown' => {
    if (point.numericValue === null) return 'unknown';
    if (point.referenceLow !== null && point.numericValue < point.referenceLow) return 'low';
    if (point.referenceHigh !== null && point.numericValue > point.referenceHigh) return 'high';
    if (point.referenceLow !== null || point.referenceHigh !== null) return 'within';
    return 'unknown';
  };
  const boundaryStates = numeric.map(rangeState);
  const boundaryCrossings = boundaryStates.slice(1).reduce((count, value, index) => {
    const previous = boundaryStates[index]!;
    return count + (value !== 'unknown' && previous !== 'unknown' && value !== previous ? 1 : 0);
  }, 0);
  const reportStates = numeric.map((point) => point.abnormalFlag);
  const reportedFlagChanges = reportStates.slice(1).reduce((count, value, index) => {
    const previous = reportStates[index]!;
    return count + (value !== 'unknown' && previous !== 'unknown' && value !== previous ? 1 : 0);
  }, 0);
  const deltas = numeric.slice(1).map((point, index) => point.numericValue! - numeric[index]!.numericValue!);
  const segmentDirections = deltas.map((delta) => delta > 0 ? 'up' as const : delta < 0 ? 'down' as const : 'flat' as const);

  let direction: TrendFacts['direction'] = 'insufficient';
  if (numeric.length >= 3) {
    if (deltas.every((delta) => delta === 0)) direction = 'stable';
    else if (deltas.every((delta) => delta > 0)) direction = 'increasing';
    else if (deltas.every((delta) => delta < 0)) direction = 'decreasing';
    else if (deltas.some((delta) => delta > 0) && deltas.some((delta) => delta < 0)) direction = 'fluctuating';
    else direction = 'mixed';
  }

  const directionText: Record<TrendFacts['direction'], string> = {
    insufficient: `已有 ${numeric.length} 次可比较记录，可查看前后变化，但不足以判断长期趋势。`,
    stable: `已有 ${numeric.length} 次可比较记录，整体变化不大。`,
    increasing: `已有 ${numeric.length} 次可比较记录，数值连续上升。`,
    decreasing: `已有 ${numeric.length} 次可比较记录，数值连续下降。`,
    fluctuating: `已有 ${numeric.length} 次可比较记录，期间有升有降。`,
    mixed: `已有 ${numeric.length} 次可比较记录，变化方向不一致。`
  };
  return {
    status,
    direction,
    pointCount: points.length,
    usablePointCount: numeric.length,
    spanDays,
    firstValue,
    latestValue,
    absoluteChange: change,
    relativeChangePercent: relative,
    latestChange: deltas.at(-1) ?? null,
    segmentDirections,
    reportedFlagChanges,
    referenceBoundaryCrossings: boundaryCrossings,
    reasons: [
      ...(repeatedDates ? [repeatedDateReason] : []),
      ...(hasUnknownContext ? ['部分标本、方法或部位未记录，因此比较结果需保留条件。'] : []),
      ...(hasReportDate ? ['部分结果按报告日期记录，可比较报告期变化，不推定精确检查间隔。'] : []),
      ...(numeric.length === 2 ? ['两点只能说明前后差异，不能证明长期趋势。'] : [])
    ],
    statement: `${directionText[direction]}${repeatedDates ? ' 同日多条测量单独保留，上述趋势仅使用其余不同日期记录。' : ''}`
  };
}

export function buildMetricSeries(observations: TrendObservationInput[]): MetricSeriesSummary[] {
  const preparedRows = observations.map((observation) => {
    const mapping = observation.resolvedMapping ?? mapConcept({
      rawName: observation.rawName,
      ...(observation.standardName === undefined ? {} : { standardName: observation.standardName }),
      specimen: observation.specimen,
      method: observation.method,
      bodySite: observation.bodySite,
      unit: observation.unit
    });
    const identity = mapping.status === 'verified' && mapping.conceptId
      ? mapping.conceptId
      : `raw:${compact(mapping.rawName)}`;
    const unitToken = normalizeUnit(observation.unit) ?? 'unknown';
    const specimenToken = normalizeSpecimenToken(observation.specimen);
    const methodToken = isUnknownContextToken(observation.method) ? 'unknown' : compact(observation.method!);
    const siteToken = isUnknownContextToken(observation.bodySite) ? 'unknown' : compact(observation.bodySite!);
    return { observation, mapping, identity, unitToken, specimenToken, methodToken, siteToken };
  });

  // 统计同一 (identity, unit, bodySite) 桶下的显式标本与显式方法：
  // 若无标本冲突且无方法学冲突，且常规标本属于血液/尿液，将未印标本（unknown）的报告合并入同一连续趋势序列。
  const bucketMeta = new Map<string, { specimens: Set<string>; methods: Set<string>; routineCompatible: boolean }>();
  for (const row of preparedRows) {
    const bucketId = `${row.identity}\u0000${row.unitToken}\u0000${row.siteToken}`;
    let meta = bucketMeta.get(bucketId);
    if (!meta) {
      const def = row.mapping.status === 'verified' && row.mapping.conceptId
        ? conceptDictionary.find((item) => item.id === row.mapping.conceptId)
        : null;
      const defaultRoutine = Boolean(def?.specimen && ROUTINE_BLOOD_OR_URINE_SPECIMENS.has(normalizeSpecimenToken(def.specimen)));
      meta = { specimens: new Set(), methods: new Set(), routineCompatible: defaultRoutine };
      bucketMeta.set(bucketId, meta);
    }
    if (row.specimenToken !== 'unknown') {
      meta.specimens.add(row.specimenToken);
      if (ROUTINE_BLOOD_OR_URINE_SPECIMENS.has(row.specimenToken)) meta.routineCompatible = true;
    }
    if (row.methodToken !== 'unknown') {
      meta.methods.add(row.methodToken);
    }
  }

  const grouped = new Map<string, { mapping: ConceptMapping; rows: TrendObservationInput[] }>();
  for (const row of preparedRows) {
    const bucketId = `${row.identity}\u0000${row.unitToken}\u0000${row.siteToken}`;
    const meta = bucketMeta.get(bucketId)!;
    const canCoalesceRoutineSpecimen = meta.routineCompatible && meta.specimens.size <= 1 && meta.methods.size <= 1;
    const effectiveSpecimen = canCoalesceRoutineSpecimen
      ? ([...meta.specimens][0] ?? 'unknown')
      : row.specimenToken;
    const effectiveMethod = row.methodToken;
    const key = `${row.identity}\u0000${[row.unitToken, effectiveSpecimen, effectiveMethod, row.siteToken].join('|')}`;
    const current = grouped.get(key) ?? { mapping: row.mapping, rows: [] };
    current.rows.push(row.observation);
    grouped.set(key, current);
  }

  return [...grouped.entries()].map(([key, group]) => {
    const contextUnknown = group.rows.some((row) => isUnknownContextToken(row.specimen) || isUnknownContextToken(row.method) || isUnknownContextToken(row.bodySite));
    const definition = group.mapping.status === 'verified' && group.mapping.conceptId
      ? conceptDictionary.find((item) => item.id === group.mapping.conceptId)
      : null;
    const requiresKnownUnit = Boolean(definition && definition.compatibleUnits.length > 0);
    const points: TrendPointV2[] = group.rows.map((row): TrendPointV2 => {
      const time: TrendPointV2['time'] = row.clinicalDate ? { value: row.clinicalDate, endValue: null, precision: 'day' as const,
        role: row.dateRole ?? 'unknown', source: 'explicit' as const, displayLabel: row.clinicalDate }
        : row.effectiveTime ?? { value: null, endValue: null, precision: 'unknown' as const,
          role: 'unknown' as const, source: 'unknown' as const, displayLabel: '日期待确认' };
      // 月/年精度仍可展示，但不能补成月初/年初参与日级趋势。
      const timestamp = time.precision === 'day' ? parseTimestamp(time.value) : null;
      const evidence: MemberEvidenceRef = {
        id: `evidence-${row.sourceSpanId ?? row.id}`,
        kind: 'observation',
        observationId: row.id,
        eventId: null,
        documentId: row.documentId,
        sourceSpanId: row.sourceSpanId,
        knowledgeId: null,
        label: row.sourceLabel,
        locator: null,
        quote: row.quote ?? null
      };
      return {
        id: `point-${row.id}`,
        observationId: row.id,
        time,
        timestamp,
        ...(row.documentTime ? { documentTime: row.documentTime } : {}),
        displayValue: row.rawText,
        numericValue: row.comparator === 'eq' ? row.numericValue : null,
        comparator: row.comparator,
        unit: normalizeUnit(row.unit),
        referenceLow: row.referenceLow,
        referenceHigh: row.referenceHigh,
        ...(row.referenceRangeStatus ? { referenceRangeStatus: row.referenceRangeStatus } : {}),
        ...(row.detectionLimitRaw !== undefined ? { detectionLimitRaw: row.detectionLimitRaw } : {}),
        abnormalFlag: row.abnormalFlag,
        comparable: row.numericValue !== null && row.comparator === 'eq' && timestamp !== null
          && (!requiresKnownUnit || normalizeUnit(row.unit) !== null),
        comparabilityReasons: [
          ...(row.numericValue === null ? ['not_numeric'] : []),
          ...(row.comparator && row.comparator !== 'eq' ? ['bounded_value_not_exact'] : []),
          ...(timestamp === null ? ['clinical_date_unknown'] : []),
          ...(time.basis === 'report' ? ['report_date_used'] : []),
          ...(requiresKnownUnit && normalizeUnit(row.unit) === null ? ['unit_unknown_for_dimensional_concept'] : []),
          ...(contextUnknown ? ['comparison_context_unknown'] : [])
        ],
        evidence,
        evidenceSources: row.evidenceSources ?? [evidence],
        duplicateSourceCount: row.duplicateSourceCount ?? 0
      };
    }).sort((left, right) => (left.timestamp ?? Number.MAX_SAFE_INTEGER) - (right.timestamp ?? Number.MAX_SAFE_INTEGER));
    const facts = buildTrendFacts(points);
    const latest = [...points].filter((point) => point.timestamp !== null).at(-1) ?? points.at(-1);
    return {
      id: `series-${stableId(key)}`,
      conceptId: group.mapping.status === 'verified' ? group.mapping.conceptId : null,
      name: group.mapping.status === 'verified'
        ? group.mapping.canonicalName ?? group.mapping.normalizedName
        : group.mapping.rawName,
      unit: points.find((point) => point.unit)?.unit ?? null,
      latestValue: latest?.displayValue ?? null,
      latestDate: latest?.time.value ?? null,
      latestAbnormalFlag: latest?.abnormalFlag ?? 'unknown',
      mappingStatus: group.mapping.status,
      trendFacts: facts,
      points
    };
  }).sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
}
