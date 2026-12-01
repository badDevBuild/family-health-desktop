import { observationStructuredSlotEvidence, type DirectOriginalReadingRepair, type DirectOriginalReadingResult, type DirectOriginalRepairTarget,
  type ObservationCandidate } from '@contracts';
import type { DirectOriginalCandidateDiagnostic } from '@core';
import type { DirectOriginalRepairComparisonContext } from './direct-original-comparison.js';

export type RepairReadOnlyNode<T> = { localKey: string; access: 'authorized_target'; targetId: string }
  | { localKey: string; access: 'immutable_non_target'; value: T };
export interface DirectOriginalRepairReadOnlyContext extends DirectOriginalRepairComparisonContext {
  schemaVersion: 1;
  targetPages: { pageSourceSpanId: string; candidates: RepairReadOnlyNode<ObservationCandidate>[] }[];
  referencedExcerpts: RepairReadOnlyNode<DirectOriginalReadingResult['sourceExcerpts'][number]>[];
}
export interface RepairPartitionRequest {
  schemaVersion: number; documentId: string; originalReadingHash: string; targets: DirectOriginalRepairTarget[];
  issues: string[]; validationDiagnostics: DirectOriginalCandidateDiagnostic[]; allowedPageSourceSpanIds: string[];
}
export interface DirectOriginalRepairPartition {
  targets: DirectOriginalRepairTarget[];
  request: RepairPartitionRequest;
  targetItems: Array<DirectOriginalRepairTarget & { value: unknown }>;
  context: DirectOriginalRepairReadOnlyContext;
}

/** 模型只接收待核条目。已对回原件的行仍在本地参与完整清单校验。 */
export function projectNativeVerifiedRows(reading: DirectOriginalReadingResult, proven: readonly string[]) {
  const verified = new Set(proven);
  const frozen = new Map(reading.pageReadings.map(page => [page.sourceSpanId, (page.resultInventory ?? [])
    .filter(row => !row.classification && row.candidateKeys.length > 0 && row.candidateKeys.every(key => verified.has(key)))]));
  const projected: DirectOriginalReadingResult = { ...reading,
    pageReadings: reading.pageReadings.map(page => page.resultInventory === undefined ? page : { ...page,
      resultInventory: page.resultInventory.filter(row => !frozen.get(page.sourceSpanId)?.includes(row)) }),
    extraction: { ...reading.extraction, candidates: reading.extraction.candidates.filter(candidate => !verified.has(candidate.localKey)) } };
  const restore = (repair: DirectOriginalReadingRepair): DirectOriginalReadingRepair => ({ ...repair, results: repair.results.map(result => {
    const replacement = result.replacement;
    const rows = frozen.get(result.targetId);
    if (replacement?.nodeType !== 'page' || !rows?.length) return result;
    const { resultInventory, status } = replacement.value;
    if (status === 'no_medical_content' || status === 'unreadable'
      || resultInventory?.some(row => row.candidateKeys.some(key => verified.has(key))
        || rows.some(fixed => fixed.sourceSpanId === row.sourceSpanId))) throw new Error('DIRECT_ORIGINAL_REPAIR_NATIVE_ROW_OUTSIDE_TARGET');
    if (resultInventory === undefined) return result;
    return { ...result, replacement: { ...replacement, value: { ...replacement.value, resultInventory: [...rows, ...resultInventory] } } };
  }) });
  return { reading: projected, restore };
}

const references = (candidate: ObservationCandidate) => [...candidate.evidence,
  ...(candidate.sourceBinding?.headingEvidence ?? []), ...(candidate.sourceBinding?.findingEvidence ?? []),
  ...observationStructuredSlotEvidence(candidate), ...(candidate.clinicalContext?.conditions ?? [])].map((ref) => ref.sourceSpanId);
function sourceKeys(value: unknown, unprovableDuplicatePages?: ReadonlySet<string>): string[] {
  if (Array.isArray(value)) return value.flatMap(item => sourceKeys(item, unprovableDuplicatePages));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => {
    if (typeof child === 'string' && key === 'duplicateSourceSpanId' && unprovableDuplicatePages?.has(child)) return [];
    return (key === 'sourceSpanId' || key === 'duplicateSourceSpanId') && typeof child === 'string'
      ? [child] : sourceKeys(child, unprovableDuplicatePages);
  });
}

/** 有已知原页的复核包携带所有实际引用页。身份、日期全局核查另走完整原件。 */
export function directOriginalRepairInputPages(reading: DirectOriginalReadingResult, packet: DirectOriginalRepairPartition): string[] | null {
  if (packet.targets.some(target => target.nodeType === 'subject' || target.nodeType === 'metadata')) return null;
  const permitted = new Set(packet.request.allowedPageSourceSpanIds);
  const excerpts = new Map(reading.sourceExcerpts.map(excerpt => [excerpt.localKey, excerpt.pageSourceSpanId]));
  const references = [...sourceKeys(packet.targetItems), ...sourceKeys(packet.context.targetPages),
    ...packet.context.targetPages.map(page => page.pageSourceSpanId),
    ...packet.context.referencedExcerpts.map(excerpt => excerpt.localKey),
    ...packet.targets.filter(target => target.nodeType === 'page' || target.nodeType === 'excerpt').map(target => target.targetId)];
  const pages = new Set(references.map(key => excerpts.get(key) ?? key));
  if (!pages.size || [...pages].some(page => !permitted.has(page))) return null;
  return packet.request.allowedPageSourceSpanIds.filter(page => pages.has(page));
}

/** 按页发出的补丁只能使用本包给过的原页、只读摘录及本包从原页新增的摘录。 */
export function assertDirectOriginalRepairPageReferences(reading: DirectOriginalReadingResult, repair: DirectOriginalReadingRepair,
  packet: DirectOriginalRepairPartition, pages: readonly string[]): void {
  const readable = new Set([...pages, ...packet.context.referencedExcerpts.map(excerpt => excerpt.localKey)]);
  const excerptKeys = new Set(reading.sourceExcerpts.map(excerpt => excerpt.localKey));
  for (const result of repair.results) {
    const replacement = result.replacement;
    if (replacement?.nodeType === 'page') for (const excerpt of replacement.value.newExcerpts ?? []) {
      readable.add(excerpt.localKey); excerptKeys.add(excerpt.localKey);
    }
  }
  // 把页号误填为重复项出处无法证明重复，交给最终清单校验记为未确认。这里仍阻断未提供的真实摘录。
  const unprovableDuplicatePages = new Set(packet.request.allowedPageSourceSpanIds.filter(page => !excerptKeys.has(page)));
  if (repair.results.some(result => sourceKeys(result.replacement, unprovableDuplicatePages).some(key => !readable.has(key)))) {
    throw new Error('DIRECT_ORIGINAL_REPAIR_PAGE_REFERENCE_OUTSIDE_INPUT');
  }
}

/** 分包只缩小本次可改目标，保留完整的相关跨页来源和只读对照。 */
export function sliceDirectOriginalRepairPartition(input: {
  reading: DirectOriginalReadingResult; request: RepairPartitionRequest; context: DirectOriginalRepairReadOnlyContext;
}, targets: DirectOriginalRepairTarget[]): DirectOriginalRepairPartition {
  const { reading } = input;
  const targetIds = new Set(targets.map((target) => target.targetId));
  const excerpts = new Map(reading.sourceExcerpts.map((excerpt) => [excerpt.localKey, excerpt]));
  const candidates = new Map(reading.extraction.candidates.map((candidate) => [candidate.localKey, candidate]));
  const scopedNode = <T extends { localKey: string }>(node: T): RepairReadOnlyNode<T> => targetIds.has(node.localKey)
    ? { localKey: node.localKey, access: 'authorized_target', targetId: node.localKey }
    : { localKey: node.localKey, access: 'immutable_non_target', value: node };
  const targetPages = input.context.targetPages.filter((page) => targetIds.has(page.pageSourceSpanId)
    || page.candidates.some((node) => targetIds.has(node.localKey))).map((page) => ({
      pageSourceSpanId: page.pageSourceSpanId,
      candidates: page.candidates.map((node) => scopedNode(candidates.get(node.localKey)!))
    }));
  const includedCandidates = new Set([...targetIds, ...targetPages.flatMap((page) => page.candidates.map((node) => node.localKey))]);
  const referenced = new Set(reading.extraction.candidates.filter((candidate) => includedCandidates.has(candidate.localKey)).flatMap(references));
  for (const target of targets) {
    if (target.nodeType === 'excerpt') referenced.add(target.targetId);
    if (target.nodeType === 'page') for (const item of reading.pageReadings.find((page) => page.sourceSpanId === target.targetId)?.resultInventory ?? []) {
      referenced.add(item.sourceSpanId);
      for (const ref of item.classification?.evidence ?? []) referenced.add(ref.sourceSpanId);
      if (item.classification?.duplicateSourceSpanId) referenced.add(item.classification.duplicateSourceSpanId);
    }
    if (target.nodeType === 'metadata') sourceKeys(reading.extraction.reportMetadata).forEach((key) => referenced.add(key));
    if (target.nodeType === 'subject') sourceKeys(reading.extraction.subject).forEach((key) => referenced.add(key));
  }
  const reconciliationDiagnostics = input.context.reconciliationDiagnostics.filter((diagnostic) => targetIds.has(diagnostic.targetId));
  const recordIds = new Set(reconciliationDiagnostics.flatMap((diagnostic) => diagnostic.comparisonRefs));
  const comparisonRecords = input.context.comparisonRecords.filter((record) => recordIds.has(record.localKey));
  const comparisonSourceIds = new Set(comparisonRecords.flatMap((record) => [
    ...record.sourceExcerpts.map((ref) => ref.localKey), ...sourceKeys(record.value)]));
  return { targets, request: { ...input.request, targets,
    validationDiagnostics: input.request.validationDiagnostics.filter((diagnostic) => targetIds.has(diagnostic.targetId)) },
  targetItems: targets.map((target) => ({ ...target, value: target.nodeType === 'candidate' ? candidates.get(target.targetId)
    : target.nodeType === 'excerpt' ? excerpts.get(target.targetId) ?? null
      : target.nodeType === 'metadata' ? reading.extraction.reportMetadata ?? null
        : target.nodeType === 'subject' ? reading.extraction.subject
          : reading.pageReadings.find((page) => page.sourceSpanId === target.targetId) ?? null })),
  context: { schemaVersion: 1, targetPages,
    referencedExcerpts: reading.sourceExcerpts.filter((excerpt) => referenced.has(excerpt.localKey)).map(scopedNode),
    reconciliationDiagnostics, comparisonRecords,
    comparisonSourceExcerpts: input.context.comparisonSourceExcerpts.filter((source) => comparisonSourceIds.has(source.localKey)),
    reservedLocalKeys: input.context.reservedLocalKeys } };
}

/** 共享可变来源及其全部引用者是一个原子组；只读引用可跨组复用，不扩大改写权限。 */
export function directOriginalRepairDependencyGroups(input: {
  reading: DirectOriginalReadingResult; request: RepairPartitionRequest; context: DirectOriginalRepairReadOnlyContext;
}): DirectOriginalRepairTarget[][] {
  const { reading } = input;
  const targets = input.request.targets;
  const parents = new Map(targets.map((target) => [target.targetId, target.targetId]));
  const root = (key: string): string => {
    let current = key;
    while (parents.get(current) !== current) current = parents.get(current)!;
    return current;
  };
  const join = (left: string, right: string) => {
    if (parents.has(left) && parents.has(right)) parents.set(root(right), root(left));
  };
  const pageTargets = new Set(targets.filter(target => target.nodeType === 'page').map(target => target.targetId));
  const joinReferencedPages = (owner: string, keys: string[]) => {
    for (const key of keys) if (pageTargets.has(key)) join(key, owner);
  };
  // 误用原页编号的节点要与该页同包复核，才能从这页补出可核实的摘录并重新绑定。
  for (const candidate of reading.extraction.candidates) joinReferencedPages(candidate.localKey, references(candidate));
  joinReferencedPages('subject', sourceKeys(reading.extraction.subject));
  joinReferencedPages('metadata', sourceKeys(reading.extraction.reportMetadata));
  for (const target of targets) if (target.nodeType === 'excerpt') {
    for (const candidate of reading.extraction.candidates) if (references(candidate).includes(target.targetId)) join(target.targetId, candidate.localKey);
    if (sourceKeys(reading.extraction.subject).includes(target.targetId)) join(target.targetId, 'subject');
    if (sourceKeys(reading.extraction.reportMetadata).includes(target.targetId)) join(target.targetId, 'metadata');
    const page = reading.sourceExcerpts.find((excerpt) => excerpt.localKey === target.targetId)?.pageSourceSpanId;
    if (page) join(target.targetId, page);
  }
  for (const page of input.context.targetPages) for (const candidate of page.candidates) join(page.pageSourceSpanId, candidate.localKey);
  // 比较记录是不可变的只读依赖，允许多个包各自取得完整副本。
  // 不把共用只读对照误当成可变节点，否则常见表格的候选会全部串成超大组。
  // 所有分包回包合并后仍统一验证映射一对一、真实同格冲突及旧版本CAS。
  const groups = new Map<string, DirectOriginalRepairTarget[]>();
  for (const target of targets) {
    const key = root(target.targetId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(target);
  }
  return [...groups.values()];
}

/** 按真实最终提示词试装箱；任何不可分依赖组过大都明确拒绝，绝不删原文凑预算。 */
export function planDirectOriginalRepairPartitions(input: {
  reading: DirectOriginalReadingResult; request: RepairPartitionRequest; context: DirectOriginalRepairReadOnlyContext;
  maxBytes: number; separatePages?: boolean;
  buildPrompt: (partition: DirectOriginalRepairPartition, index: number, total: number) => string;
  fitsRequest?: (partition: DirectOriginalRepairPartition, index: number, total: number) => boolean;
}): DirectOriginalRepairPartition[] {
  if (!Number.isSafeInteger(input.maxBytes) || input.maxBytes <= 0) throw new Error('DIRECT_ORIGINAL_PROMPT_BUDGET_INVALID');
  const groups = directOriginalRepairDependencyGroups(input);
  const packets: DirectOriginalRepairPartition[] = [];
  let pending: DirectOriginalRepairTarget[] = [];
  // 总包数不超过目标数。先用最大位宽预留提示元数据，最终再逐包验证实际完整提示。
  const totalBound = input.request.targets.length;
  const packetFits = (packet: DirectOriginalRepairPartition, index: number, total: number) =>
    Buffer.byteLength(input.buildPrompt(packet, index, total), 'utf8') <= input.maxBytes
      && (input.fitsRequest?.(packet, index, total) ?? true);
  const fits = (targets: DirectOriginalRepairTarget[]) =>
    packetFits(sliceDirectOriginalRepairPartition(input, targets), packets.length, totalBound);
  const targetPages = (target: DirectOriginalRepairTarget): string[] => {
    if (target.nodeType === 'page') return [target.targetId];
    const candidate = input.reading.extraction.candidates.find(item => item.localKey === target.targetId);
    const keys = target.nodeType === 'candidate' && candidate
      ? (candidate.sourceBinding?.findingEvidence ?? candidate.evidence).map(ref => ref.sourceSpanId)
      : target.nodeType === 'excerpt' ? [target.targetId] : [];
    return input.reading.sourceExcerpts.filter(item => keys.includes(item.localKey)).map(item => item.pageSourceSpanId);
  };
  for (const group of groups) {
    // 同一次P03按原页分担注意力；共享可变来源闭包仍不可拆。
    const pages = new Set([...pending, ...group].flatMap(targetPages));
    if (pending.length && (input.separatePages && pages.size > 1 || !fits([...pending, ...group]))) {
      packets.push(sliceDirectOriginalRepairPartition(input, pending)); pending = [];
    }
    if (!fits(group)) throw new Error('DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED');
    pending.push(...group);
  }
  if (pending.length) packets.push(sliceDirectOriginalRepairPartition(input, pending));
  for (const [index, packet] of packets.entries()) if (!packetFits(packet, index, packets.length)) {
    throw new Error('DIRECT_ORIGINAL_CONTEXT_LIMIT_EXCEEDED');
  }
  return packets;
}
