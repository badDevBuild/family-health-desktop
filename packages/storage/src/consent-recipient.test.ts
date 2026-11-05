import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { aiDataRecipientForModel } from '@contracts';
import { WorkspaceStore } from './index.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture(resolveDataRecipient?: () => 'OpenAI/Codex' | 'Google/Antigravity') {
  const root = mkdtempSync(join(tmpdir(), 'synthetic-consent-recipient-')); roots.push(root);
  const store = new WorkspaceStore({ rootDirectory: root, ...(resolveDataRecipient ? { resolveDataRecipient } : {}) });
  const personId = store.createPerson({ displayName: '合成接收方成员', relation: '本人' }).id;
  const source = store.putSourceObject({ bytes: Buffer.from('合成资料'), displayName: '合成.txt', mediaType: 'text/plain' });
  const documentId = store.registerImportedDocument({ sourceObjectId: source.id, personId }).documentId;
  return { store, personId, documentId };
}

describe('授权记录的数据接收方', () => {
  it('按模型服务方区分接收方', () => {
    expect(aiDataRecipientForModel('gpt-6.1-sol')).toBe('OpenAI/Codex');
    expect(aiDataRecipientForModel('gemini-4-argon')).toBe('Google/Antigravity');
    expect(aiDataRecipientForModel('claude-opus-5-5-high')).toBe('Google/Antigravity');
  });

  it('缺省记录为 Codex，兼容旧调用方', () => {
    const { store, personId, documentId } = fixture();
    try {
      const consentId = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint: 'synthetic', version: 1 });
      expect(store.getConsentRecipient(consentId)).toBe('OpenAI/Codex');
    } finally { store.close(); }
  });

  it('跟随当前所选模型记录 Antigravity 接收方，显式参数优先', () => {
    const { store, personId, documentId } = fixture(() => 'Google/Antigravity');
    try {
      const resolved = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint: 'synthetic', version: 1 });
      expect(store.getConsentRecipient(resolved)).toBe('Google/Antigravity');
      const explicit = store.createManualProcessingConsent({ documentIds: [documentId], personIds: [personId], accountFingerprint: 'synthetic', version: 1, recipient: 'OpenAI/Codex' });
      expect(store.getConsentRecipient(explicit)).toBe('OpenAI/Codex');
      expect(store.getConsentRecipient('missing-consent')).toBeNull();
    } finally { store.close(); }
  });
});
