import type { DirectOriginalReadingRepair } from '@contracts';
import { decodeDirectOriginalInput } from './direct-original-input.js';
import { encodeDirectOriginalRepair } from './direct-original-wire.js';

/** 仅合成集成测试的模型替身；模拟明确逐目标回执，不供实际任务使用。 */
export function unchangedOriginalReview(prompt: string) {
  const wire = JSON.parse(prompt.split('REPAIR_REQUEST=')[1]!.split('\n')[0]!);
  const request = decodeDirectOriginalInput('REPAIR_REQUEST', wire) as {
    documentId: string; originalReadingHash: string; targets: Array<{ targetId: string }>;
  };
  const repair: DirectOriginalReadingRepair = { schemaVersion: 1, documentId: request.documentId,
    originalReadingHash: request.originalReadingHash,
    results: request.targets.map(target => ({ targetId: target.targetId, action: 'unchanged', replacement: null })) };
  return { threadId: `synthetic-review-${request.documentId}`, turnId: 'synthetic-original-review',
    output: encodeDirectOriginalRepair(repair) };
}
