type DraftFrame = { kind: 'object'; system: boolean; keys: Set<string>; field?: string }
  | { kind: 'array'; systems: boolean; limitations: boolean };
type Token = { text: string; index: number; limitsEnd: boolean };

/** 完整综合草稿中，系统末尾的 limitations 后若紧接下一系统，只补回唯一缺失的对象右括号。 */
export function restoreAssessmentSystemBraces(text: string): Record<string, unknown> | undefined {
  const frames: DraftFrame[] = [];
  const insertions: number[] = [];
  let last: Token | undefined;
  let previous: Token | undefined;
  const whitespace = /^[ \t\r\n]*$/u;
  const tokens = text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]/gu);
  for (const token of tokens) {
    const value = token[0];
    const index = token.index;
    let frame = frames.at(-1);
    let limitsEnd = false;
    if (value === '{') {
      const parent = frames.at(-2);
      if (frame?.kind === 'object' && frame.system && parent?.kind === 'array' && parent.systems
        && last?.text === ',' && previous?.limitsEnd
        && whitespace.test(text.slice(previous.index + 1, last.index))
        && whitespace.test(text.slice(last.index + 1, index))) {
        insertions.push(last.index);
        frames.pop();
        frame = parent;
      }
      frames.push({ kind: 'object', system: frame?.kind === 'array' && frame.systems, keys: new Set() });
    } else if (value === '[') {
      frames.push({ kind: 'array',
        systems: frames.length === 1 && frame?.kind === 'object' && frame.field === 'systems' && last?.text === ':',
        limitations: frame?.kind === 'object' && frame.system && frame.field === 'limitations' && last?.text === ':' });
    } else if (value === '}' || value === ']') {
      if (frame?.kind !== (value === '}' ? 'object' : 'array')) return;
      limitsEnd = frame.kind === 'array' && frame.limitations;
      frames.pop();
    } else if (value === ':') {
      if (frame?.kind !== 'object' || !last?.text.startsWith('"')) return;
      // 转义等价的键也算重复；原字段及出处不能被 JSON.parse 的后值覆盖。
      let key: string;
      try { key = JSON.parse(last.text) as string; } catch { return; }
      if (frame.keys.has(key)) return;
      frame.keys.add(key);
      frame.field = key;
    }
    previous = last;
    last = { text: value, index, limitsEnd };
  }
  if (frames.length || !insertions.length) return;
  const pieces = insertions.map((at, index) => text.slice(insertions[index - 1] ?? 0, at));
  pieces.push(text.slice(insertions.at(-1)));
  try {
    const parsed: unknown = JSON.parse(pieces.join('}'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      && 'systems' in parsed && Array.isArray(parsed.systems)) return parsed as Record<string, unknown>;
  } catch { /* 其他语法问题不从回包猜测。 */ }
}
