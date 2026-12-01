import { describe, expect, it } from 'vitest';
import { createDemoSnapshot } from '../../../../packages/test-fixtures/src/index.js';
import { buildDiagnosticBundle, renderDiagnosticBundle } from './diagnostic-service.js';

describe('脱敏诊断包', () => {
  it('只包含计数和运行状态，不包含成员、文件、正文或凭据哨兵', () => {
    const snapshot = createDemoSnapshot(new Date('2026-09-18T00:00:00Z'));
    snapshot.persons[0]!.displayName = 'PHI_SENTINEL_PERSON';
    snapshot.inbox[0]!.displayName = 'PHI_SENTINEL_FILE.pdf';
    snapshot.inbox[0]!.issue = 'PHI_SENTINEL_BODY';
    snapshot.account.displayLabel = 'SECRET_ACCOUNT_SENTINEL';
    const bundle = buildDiagnosticBundle({
      snapshot,
      applicationVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      now: new Date('2026-09-18T00:00:00Z')
    });
    const rendered = renderDiagnosticBundle(bundle);
    expect(bundle.workspace).toMatchObject({ personCount: 3, documentCount: snapshot.inbox.length });
    expect(rendered).not.toContain('PHI_SENTINEL');
    expect(rendered).not.toContain('SECRET_ACCOUNT_SENTINEL');
    expect(bundle.privacy).toEqual({
      telemetryEnabled: false,
      containsHealthContent: false,
      containsFileNames: false,
      containsPaths: false,
      containsCredentials: false
    });
    expect(bundle).toMatchObject({
      appVersion: '0.1.0',
      platform: 'darwin',
      arch: 'arm64',
      schemaVersion: expect.any(Number),
      recentFailedErrorCodes: [],
      recentLifecycleEvents: []
    });
  });

  it('附带环境版本、枚举错误码统计及最近 30 条脱敏生命周期事件，彻底剥离路径/姓名/正文/凭据', () => {
    const snapshot = createDemoSnapshot(new Date('2026-09-18T00:00:00Z'));
    const syntheticHostPath = ['', 'Users', 'phi_sentinel_owner', '体检报告.pdf'].join('/');
    const rawLines: string[] = [];
    for (let i = 1; i <= 35; i += 1) {
      rawLines.push(JSON.stringify({
        timestamp: `2026-09-18T00:00:${String(i).padStart(2, '0')}.000Z`,
        event: `runtime.turn_${i}`,
        status: i % 2 === 0 ? 'succeeded' : 'failed',
        errorCode: i % 2 === 0 ? undefined : `CODEX_CONNECTION_FAILED:${syntheticHostPath}`,
        cwd: syntheticHostPath,
        personName: 'PHI_LIFECYCLE_NAME',
        apiKey: 'sk_test_sentinel_credential_9999',
        message: '患者空腹血糖 7.8 mmol/L'
      }));
    }

    const bundle = buildDiagnosticBundle({
      snapshot,
      applicationVersion: '0.2.0-beta.1',
      platform: 'win32',
      arch: 'x64',
      electronVersion: '38.1.2',
      schemaVersion: 45,
      recentFailedErrorCodes: [
        { errorCode: 'CODEX_CONNECTION_FAILED', count: 3 },
        { errorCode: 'CONSENT_RECIPIENT_MISMATCH', count: 1 }
      ],
      lifecycleLogContent: rawLines.join('\n'),
      now: new Date('2026-09-18T01:00:00Z')
    });

    expect(bundle.appVersion).toBe('0.2.0-beta.1');
    expect(bundle.platform).toBe('win32');
    expect(bundle.arch).toBe('x64');
    expect(bundle.electronVersion).toBe('38.1.2');
    expect(bundle.schemaVersion).toBe(45);
    expect(bundle.recentFailedErrorCodes).toEqual([
      { errorCode: 'CODEX_CONNECTION_FAILED', count: 3 },
      { errorCode: 'CONSENT_RECIPIENT_MISMATCH', count: 1 }
    ]);
    expect(bundle.recentLifecycleEvents).toHaveLength(30);
    expect(bundle.recentLifecycleEvents[0]?.event).toBe('runtime.turn_6');
    expect(bundle.recentLifecycleEvents[29]?.event).toBe('runtime.turn_35');
    expect(bundle.recentLifecycleEvents.find((item) => item.errorCode !== null)?.errorCode)
      .toBe('CODEX_CONNECTION_FAILED');

    const rendered = renderDiagnosticBundle(bundle);
    expect(rendered).not.toContain('phi_sentinel_owner');
    expect(rendered).not.toContain('体检报告.pdf');
    expect(rendered).not.toContain('PHI_LIFECYCLE_NAME');
    expect(rendered).not.toContain('sk_test_sentinel_credential_9999');
    expect(rendered).not.toContain('空腹血糖');
  });
});
