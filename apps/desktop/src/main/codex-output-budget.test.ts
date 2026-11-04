import { describe, expect, it } from 'vitest';
import { StructuredOutputBudget, STRUCTURED_OUTPUT_MAX_BYTES, STRUCTURED_OUTPUT_MAX_WHITESPACE } from './codex-output-budget.js';

describe('结构化输出传输预算', () => {
  it('跨增量累计空白，不把大量空白当持续有效进展', () => {
    const budget = new StructuredOutputBudget();
    expect(budget.accept('a', '{"ok":', true)).toBe(true);
    expect(budget.accept('a', ' '.repeat(STRUCTURED_OUTPUT_MAX_WHITESPACE), true)).toBe(true);
    expect(budget.accept('a', '\n', true)).toBe(false);
    expect(budget.failure).toEqual({ reason: 'consecutive_whitespace', observed: STRUCTURED_OUTPUT_MAX_WHITESPACE + 1,
      limit: STRUCTURED_OUTPUT_MAX_WHITESPACE });
    expect(budget.accept('a', 'true}', true)).toBe(true);
    expect(budget.failure).toBeNull();
  });
  it('按UTF8字节限制整轮多个条目，完成条目替换增量而非重复计数', () => {
    const budget = new StructuredOutputBudget();
    const text = '字'.repeat(Math.floor(STRUCTURED_OUTPUT_MAX_BYTES / 3));
    expect(budget.accept('a', text, true)).toBe(true);
    expect(budget.accept('a', text, false)).toBe(true);
    expect(budget.accept('b', '字', true)).toBe(false);
    expect(budget.failure).toEqual({ reason: 'total_bytes', observed: Buffer.byteLength(text) + 3,
      limit: STRUCTURED_OUTPUT_MAX_BYTES });
  });
  it('正常大结果、行间空白、不同轮次相互独立', () => {
    for (const budget of [new StructuredOutputBudget(), new StructuredOutputBudget()]) {
      expect(budget.accept('a', ('{"value":"合成结果"}\n').repeat(20000), true)).toBe(true);
    }
  });
});
