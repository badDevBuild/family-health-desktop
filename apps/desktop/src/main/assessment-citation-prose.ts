import type { MemberAssessmentCandidateV3, MemberEvidencePackageV3 } from '@contracts';

const reference = /ref(?:[2-9]|[1-9][0-9]+)?:[1-9][0-9]*/.source;
const trailingReferences = new RegExp(`^([^\\r\\n]+(?:事实|记录|结果|原文|资料|报告|数值))[ \\t]*`
  + `(${reference}(?:(?:[ \\t]*[、,，和与及][ \\t]*|[ \\t]+)${reference})*)([。.!！?？])?$`, 'u');

/** 末尾短编号与已经绑定的个人出处重复时，只移除编号，保留原正文和结构化来源。 */
export function removeRedundantRationaleReferences(candidate: MemberAssessmentCandidateV3,
  resolveReference: (alias: string) => readonly string[],
  catalog: MemberEvidencePackageV3['evidenceCatalog']) {
  const sources = new Map(catalog.filter(item => ['observation', 'source_span', 'clinical_finding', 'user_note'].includes(item.kind))
    .map(item => [item.id, item.observationId ?? item.id]));
  const changedIds: string[] = [];
  const claims = candidate.claims.map(claim => {
    const match = trailingReferences.exec(claim.rationale);
    if (!match) return claim;
    const [, text, suffix, punctuation] = match;
    const markers = suffix!.match(new RegExp(reference, 'gu')) ?? [];
    const cited = new Set(claim.evidenceIds);
    if (!markers.length || new Set(markers).size !== markers.length || markers.some(marker => {
      const evidence = resolveReference(marker);
      return !evidence.length || evidence.some(id => !sources.has(id) || !cited.has(id))
        || new Set(evidence.map(id => sources.get(id))).size !== 1;
    })) return claim;
    changedIds.push(claim.id);
    return { ...claim, rationale: text + (punctuation ?? '') };
  });
  return { candidate: changedIds.length ? { ...candidate, claims } : candidate, changedIds };
}
