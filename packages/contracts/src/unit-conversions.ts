/** 高频检验单位换算规则，供标准化引擎与前端原图抽屉共享，保持判定与换算口径一致 */
export interface UnitConversionRule {
  ruleId: string;
  conceptIds: readonly string[];
  rawNamePattern: RegExp;
  excludeRawNamePattern?: RegExp;
  fromUnit: string;
  toUnit: string;
  factor: number;
}

/**
 * 家庭体检高频单位换算表（全部 conceptIds 严格对齐词典）：
 * - 显式区分 尿素氮(BUN, MW 28.01, ×0.357) 与 尿素(Urea, MW 60.06, ×0.1665)
 * - 英文缩写全部加词边界 \b 防误命中（如 Creatine vs Creatinine）
 */
export const TOP_12_UNIT_CONVERSIONS: readonly UnitConversionRule[] = [
  {
    ruleId: 'glucose',
    conceptIds: ['metabolic-fasting-glucose', 'metabolic-2h-glucose'],
    rawNamePattern: /血糖|葡萄糖|\bfpg\b|\b2hpg\b|\bglu\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 18.018
  },
  {
    ruleId: 'cholesterol',
    conceptIds: [
      'loinc-like-total-cholesterol',
      'loinc-like-ldl-c',
      'loinc-like-hdl-c',
      'lipid-non-hdl-c',
      'lipid-sdldl'
    ],
    rawNamePattern: /胆固醇|\bldl(?:-?c)?\b|\bhdl(?:-?c)?\b|\btcho\b|\btc\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 38.67
  },
  {
    ruleId: 'triglycerides',
    conceptIds: ['loinc-like-triglyceride'],
    rawNamePattern: /甘油三[酯脂]|\btg\b|triglyceride/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 1 / 88.57
  },
  {
    ruleId: 'uric-acid',
    conceptIds: ['renal-ua'],
    rawNamePattern: /尿酸|\bua\b|uric\s*acid/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 59.48
  },
  {
    ruleId: 'creatinine',
    conceptIds: ['renal-creatinine'],
    rawNamePattern: /肌酐|\bscr\b|\bcrea\b|creatinine/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 88.4
  },
  {
    ruleId: 'bilirubin',
    conceptIds: ['liver-tbil', 'liver-dbil', 'liver-ibil'],
    rawNamePattern: /胆红素|\btbil\b|\bdbil\b|\bibil\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'umol/l',
    factor: 17.1
  },
  {
    ruleId: 'bun',
    conceptIds: ['renal-bun'],
    rawNamePattern: /尿素氮|\bbun\b|\b(?:blood\s+)?urea\s+nitrogen\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 0.357
  },
  {
    ruleId: 'urea',
    conceptIds: ['renal-bun'],
    rawNamePattern: /尿素|\burea\b/i,
    excludeRawNamePattern: /尿素氮|\bbun\b|\b(?:blood\s+)?urea\s+nitrogen\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mmol/l',
    factor: 0.1665
  },
  {
    ruleId: 'vitamin-d',
    conceptIds: ['nutrition-25oh-vitd'],
    rawNamePattern: /维生素\s*d|25(?:-|\s*\()?\s*oh/i,
    fromUnit: 'ng/ml',
    toUnit: 'nmol/l',
    factor: 2.496
  },
  {
    ruleId: 'ft3',
    conceptIds: ['thyroid-ft3'],
    rawNamePattern: /游离三碘|\bft3\b/i,
    fromUnit: 'pg/ml',
    toUnit: 'pmol/l',
    factor: 1.536
  },
  {
    ruleId: 'ft4',
    conceptIds: ['thyroid-ft4'],
    rawNamePattern: /游离甲状腺素|\bft4\b/i,
    fromUnit: 'ng/dl',
    toUnit: 'pmol/l',
    factor: 12.87
  },
  {
    ruleId: 'proteins-gdl-to-gl',
    conceptIds: ['cbc-hgb', 'cbc-mchc', 'liver-alb', 'liver-tp', 'liver-glb'],
    rawNamePattern: /血红蛋白|白蛋白|总蛋白|球蛋白|\bhgb\b|\b(?:hb|alb|tp)\b/i,
    fromUnit: 'g/dl',
    toUnit: 'g/l',
    factor: 10
  },
  {
    ruleId: 'crp',
    conceptIds: ['inflam-crp', 'inflam-hs-crp'],
    rawNamePattern: /c反应蛋白|\b(?:hs-)?crp\b/i,
    fromUnit: 'mg/dl',
    toUnit: 'mg/l',
    factor: 10
  },
  {
    ruleId: 'tsh-uiu-to-miu-l',
    conceptIds: ['thyroid-tsh'],
    rawNamePattern: /促甲状腺|\btsh\b/i,
    fromUnit: 'uiu/ml',
    toUnit: 'miu/l',
    factor: 1
  }
];

function canonicalizeUnitForConversion(value: string | null | undefined): string | null {
  if (!value) return null;
  const normalized = value
    .normalize('NFKC')
    .toLocaleLowerCase('zh-CN')
    .replace(/[µμ]/g, 'u')
    .replace(/[×*]/g, 'x')
    .replace(/／/g, '/')
    .replace(/㎡|m²|m\^2/g, 'm2')
    .replace(/10~(\d+)\/l/g, '10^$1/l')
    .replace(/\s+/g, '');
  if (!normalized) return null;
  const aliases: Record<string, string> = {
    '毫摩尔/升': 'mmol/l',
    '毫克/分升': 'mg/dl',
    '微摩尔/升': 'umol/l',
    '纳摩尔/升': 'nmol/l',
    '皮摩尔/升': 'pmol/l',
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
    '/min': '次/分',
    '厘米': 'cm',
    '千克': 'kg',
    '公斤': 'kg',
    '个/hp': '/hp',
    '个/hpf': '/hp',
    '/hpf': '/hp'
  };
  return aliases[normalized] ?? normalized;
}

/** 若 valueText 尾部重复携带了与 unit 等价的单位后缀，则剥除后返回干净值文本 */
export function stripRedundantTrailingUnit(valueText: string, unit: string | null | undefined): string {
  const trimmed = valueText.trim();
  if (!trimmed || !unit) return valueText;
  const targetUnit = canonicalizeUnitForConversion(unit);
  if (!targetUnit) return valueText;

  const normalized = trimmed.normalize('NFKC');
  const m = /^([<>≤≥=]?\s*[+-]?(?:\d+\.?\d*|\.\d+))\s*([^\d\s].*)$/.exec(normalized);
  if (!m) return valueText;

  const numPart = m[1]!.trim();
  const suffixRaw = m[2]!.trim();
  const suffixUnit = canonicalizeUnitForConversion(suffixRaw);
  if (!suffixUnit) return valueText;

  if (suffixUnit === targetUnit) {
    return numPart;
  }
  return valueText;
}

/** 识别检验标本大类（同时支持中文与英文标本命名，隔离尿液/粪便/浆膜腔积液/生殖道分泌物与血液序列，不误伤“尿酸”“尿素”） */
export function inferSpecimenGroup(
  specimen: string | null | undefined,
  rawName: string
): 'urine' | 'stool' | 'fluid' | 'secretion' | 'blood' {
  const specText = (specimen ?? '').normalize('NFKC').trim();
  if (specText) {
    if (/尿|\burin(?:e|ary|alysis)\b/i.test(specText)) return 'urine';
    if (/粪|大便|\b(?:stool|feces|faeces|fecal|faecal)\b/i.test(specText)) return 'stool';
    if (/白带|阴道分泌物|分泌物|宫颈|拭子|涂片|\b(?:vaginal|discharge|cervical|swab)\b/i.test(specText)) return 'secretion';
    if (/脑脊液|胸水|胸腔积液|腹水|腹腔积液|关节液|\b(?:csf|cerebrospinal|pleural|ascit(?:es|ic)|peritoneal|synovial)\b/i.test(specText)) {
      return 'fluid';
    }
  }
  const strippedName = rawName.normalize('NFKC').replace(/尿酸(?!碱度)|尿素(?:氮)?/g, '');
  if (/尿|\burin(?:e|ary|alysis)\b/i.test(strippedName)) return 'urine';
  if (/粪|大便|便潜血|\b(?:stool|feces|faeces|fecal|faecal)\b/i.test(strippedName)) return 'stool';
  if (/白带|阴道分泌物|分泌物|宫颈|拭子|涂片|清洁度|线索细胞|滴虫|霉菌|\b(?:vaginal|discharge|cervical|swab)\b/i.test(strippedName)) {
    return 'secretion';
  }
  if (/脑脊液|胸水|胸腔积液|腹水|腹腔积液|关节液|\b(?:csf|cerebrospinal|pleural|ascit(?:es|ic)|peritoneal|synovial)\b/i.test(strippedName)) {
    return 'fluid';
  }
  return 'blood';
}

/** 按项目名、标准编码与规范单位查找适用换算规则（非血液标本不做血清换算） */
export function findApplicableUnitConversion(params: {
  rawName: string;
  unit: string | null | undefined;
  canonicalCode?: string | null;
  specimen?: string | null;
}): UnitConversionRule | undefined {
  const normUnit = canonicalizeUnitForConversion(params.unit);
  if (!normUnit) return undefined;
  if (inferSpecimenGroup(params.specimen, params.rawName) !== 'blood') return undefined;

  const candidates = TOP_12_UNIT_CONVERSIONS.filter(
    (rule) => rule.fromUnit === normUnit && !rule.excludeRawNamePattern?.test(params.rawName)
  );

  const byName = candidates.find((rule) => rule.rawNamePattern.test(params.rawName));
  if (byName) return byName;

  const code = params.canonicalCode;
  if (code) {
    return candidates.find((rule) => rule.conceptIds.includes(code));
  }
  return undefined;
}

export type LabComparatorKind = 'lt' | 'lte' | 'gt' | 'gte' | 'eq';

/** 解析带比较符前缀（如 <90、≥1.5）或纯数值检验结果文本 */
export function parseLabValueWithComparator(raw: string): {
  comparator: LabComparatorKind | null;
  numericValue: number | null;
} {
  const trimmed = raw.normalize('NFKC').trim();
  const compMatch = /^(<=|>=|<|>|=|≤|≥)\s*([+-]?(?:\d+\.?\d*|\.\d+))$/.exec(trimmed);
  if (compMatch) {
    const op = compMatch[1]!;
    const comparator: LabComparatorKind =
      op === '<=' || op === '≤'
        ? 'lte'
        : op === '>=' || op === '≥'
          ? 'gte'
          : op === '<'
            ? 'lt'
            : op === '>'
              ? 'gt'
              : 'eq';
    return { comparator, numericValue: Number(compMatch[2]!) };
  }
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    return { comparator: null, numericValue: Number(trimmed) };
  }
  return { comparator: null, numericValue: null };
}

/** 基于区间数学判定含比较符与开闭参考范围的异常标记（不确定时返回 unknown 而非误判偏高/偏低） */
export function evaluateLabAbnormalFlag(params: {
  value: number | null;
  comparator: LabComparatorKind | null;
  refLow: number | null;
  refHigh: number | null;
  refText?: string | null;
}): 'normal' | 'high' | 'low' | 'unknown' | null {
  const { value, comparator, refLow, refHigh, refText } = params;
  if (value === null || !Number.isFinite(value) || (refLow === null && refHigh === null)) {
    return null;
  }
  const cleanRef = (refText ?? '').normalize('NFKC').trim();
  const strictUpper = Boolean(cleanRef && /^(?:<|小于)\s*(?!=)/.test(cleanRef));
  const strictLower = Boolean(cleanRef && /^(?:>|大于)\s*(?!=)/.test(cleanRef));

  if (comparator === null || comparator === 'eq') {
    if (refLow !== null && (strictLower ? value <= refLow : value < refLow)) return 'low';
    if (refHigh !== null && (strictUpper ? value >= refHigh : value > refHigh)) return 'high';
    return 'normal';
  }
  if (comparator === 'lt') {
    if (refLow !== null && value <= refLow) return 'low';
    if (refLow === null && refHigh !== null && value <= refHigh) return 'normal';
    return 'unknown';
  }
  if (comparator === 'lte') {
    if (refLow !== null && (strictLower ? value <= refLow : value < refLow)) return 'low';
    if (refLow === null && refHigh !== null && (strictUpper ? value < refHigh : value <= refHigh)) return 'normal';
    return 'unknown';
  }
  if (comparator === 'gt') {
    if (refHigh !== null && value >= refHigh) return 'high';
    if (refHigh === null && refLow !== null && value >= refLow) return 'normal';
    return 'unknown';
  }
  // gte (x >= value)
  if (refHigh !== null && (strictUpper ? value >= refHigh : value > refHigh)) return 'high';
  if (refHigh === null && refLow !== null && (strictLower ? value > refLow : value >= refLow)) return 'normal';
  return 'unknown';
}

/** 查找适用于数值换算的倍率（供前端原图抽屉实时预判高低与后端共享口径） */
export function findUnitConversionFactor(params: {
  rawName: string;
  unit: string | null | undefined;
  canonicalCode?: string | null;
  specimen?: string | null;
}): number | null {
  return findApplicableUnitConversion(params)?.factor ?? null;
}
