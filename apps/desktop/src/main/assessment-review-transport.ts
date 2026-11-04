/** 可逆的复核传输表示；不摘要、不截断，不改变任何原文、数值或引用关系。 */
export const REVIEW_TRANSPORT_VERSION = 'assessment-review-table-v1';
export const REVIEW_TRANSPORT_PREFIX_VERSION = 'assessment-review-table-v2';
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface ReviewTransport {
  format: typeof REVIEW_TRANSPORT_VERSION;
  strings: string[];
  columns: string[][];
  values: Json[];
  data: Json;
}
export interface PrefixReviewTransport extends Omit<ReviewTransport, 'format'> {
  format: typeof REVIEW_TRANSPORT_PREFIX_VERSION;
  prefixes: string[];
}

function compactMaterial(input: unknown, withPrefixes: boolean): ReviewTransport | PrefixReviewTransport {
  const source = JSON.parse(JSON.stringify(input)) as Json;
  const strings = new Map<string, number>(), containers = new Map<string, number>();
  const scan = (value: Json): void => {
    if (typeof value === 'string' && value.length >= 24) strings.set(value, (strings.get(value) ?? 0) + 1);
    if (value === null || typeof value !== 'object') return;
    const key = JSON.stringify(value);
    if (key.length >= 120) containers.set(key, (containers.get(key) ?? 0) + 1);
    Object.values(value).forEach(scan);
  };
  scan(source);
  const dictionary = [...strings].filter(([, count]) => count > 1).map(([value]) => value);
  const stringIds = new Map(dictionary.map((value, index) => [value, index]));
  // 不同来源ID常有很长的共同前缀，但完整字符串各不相同。按字节表示共享，不推断来源语义。
  const candidates = new Map<string, string[]>();
  if (withPrefixes) for (const [value, count] of strings) {
    if (count !== 1) continue;
    for (let index = 16; index < value.length - 4; index++) {
      if (![':', '/', '|', '-'].includes(value[index]!)) continue;
      const prefix = value.slice(0, index + 1);
      const members = candidates.get(prefix) ?? [];
      members.push(value); candidates.set(prefix, members);
    }
  }
  const prefixes: string[] = [], prefixIds = new Map<string, number>();
  for (const [prefix, values] of [...candidates].sort((left, right) => right[0].length - left[0].length)) {
    const remaining = values.filter(value => !prefixIds.has(value));
    if (remaining.length < 3 || (prefix.length - 16) * remaining.length <= prefix.length + 16) continue;
    const index = prefixes.length; prefixes.push(prefix);
    remaining.forEach(value => prefixIds.set(value, index));
  }
  const columns: string[][] = [], values: Json[] = [];
  const columnIds = new Map<string, number>(), valueIds = new Map<string, number>();
  const encode = (value: Json, inline = false): Json => {
    if (typeof value === 'string' && stringIds.has(value)) return { $s: stringIds.get(value)! };
    if (typeof value === 'string' && prefixIds.has(value)) {
      const index = prefixIds.get(value)!;
      return { $p: [index, value.slice(prefixes[index]!.length)] };
    }
    if (value === null || typeof value !== 'object') return value;
    const signature = JSON.stringify(value);
    if (!inline && (containers.get(signature) ?? 0) > 1) {
      if (!valueIds.has(signature)) {
        const id = values.length;
        valueIds.set(signature, id);
        values.push(null);
        values[id] = encode(value, true);
      }
      return { $v: valueIds.get(signature)! };
    }
    if (Array.isArray(value)) return value.map((item) => encode(item));
    const keys = Object.keys(value), shape = JSON.stringify(keys);
    if (!columnIds.has(shape)) { columnIds.set(shape, columns.length); columns.push(keys); }
    // 每个原对象都编码为行，原文中的 $s/$v/$r 同名字段不会被误认成传输标记。
    return { $r: [columnIds.get(shape)!, keys.map((key) => encode(value[key]!))] };
  };
  const data = encode(source);
  return withPrefixes
    ? { format: REVIEW_TRANSPORT_PREFIX_VERSION, strings: dictionary, columns, values, prefixes, data }
    : { format: REVIEW_TRANSPORT_VERSION, strings: dictionary, columns, values, data };
}

/** 旧请求的表示与签名保持不变。 */
export function compactReviewMaterial(input: unknown): ReviewTransport {
  return compactMaterial(input, false) as ReviewTransport;
}

export function compactReviewMaterialV2(input: unknown): PrefixReviewTransport {
  return compactMaterial(input, true) as PrefixReviewTransport;
}

/** 验证和本机诊断使用；不接受未知标记、越界或循环共享值。 */
export function expandReviewMaterial<T = unknown>(packet: ReviewTransport | PrefixReviewTransport): T {
  if (packet.format !== REVIEW_TRANSPORT_VERSION && packet.format !== REVIEW_TRANSPORT_PREFIX_VERSION) throw new Error('REVIEW_TRANSPORT_INVALID');
  const active = new Set<number>();
  const at = <V>(items: V[], index: Json): V => {
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= items.length) {
      throw new Error('REVIEW_TRANSPORT_REFERENCE_INVALID');
    }
    return items[index]!;
  };
  const decode = (value: Json): Json => {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(decode);
    if (Object.keys(value).length !== 1) throw new Error('REVIEW_TRANSPORT_INVALID');
    if ('$s' in value) return at(packet.strings, value.$s!);
    if ('$p' in value) {
      if (packet.format !== REVIEW_TRANSPORT_PREFIX_VERSION || !Array.isArray(value.$p) || value.$p.length !== 2
        || typeof value.$p[1] !== 'string') throw new Error('REVIEW_TRANSPORT_PREFIX_INVALID');
      const prefix = at(packet.prefixes, value.$p[0]!);
      if (typeof prefix !== 'string' || !prefix.length) throw new Error('REVIEW_TRANSPORT_PREFIX_INVALID');
      return prefix + value.$p[1];
    }
    if ('$v' in value) {
      const child = at(packet.values, value.$v!);
      const id = value.$v as number;
      if (active.has(id)) throw new Error('REVIEW_TRANSPORT_CYCLE');
      active.add(id);
      const result = decode(child);
      active.delete(id);
      return result;
    }
    if (!Array.isArray(value.$r) || value.$r.length !== 2) throw new Error('REVIEW_TRANSPORT_INVALID');
    const keys = at(packet.columns, value.$r[0]!);
    const cells = value.$r[1];
    if (!Array.isArray(cells) || cells.length !== keys.length || new Set(keys).size !== keys.length) {
      throw new Error('REVIEW_TRANSPORT_ROW_INVALID');
    }
    return Object.fromEntries(keys.map((key, index) => [key, decode(cells[index]!)]));
  };
  return decode(packet.data) as T;
}

export const REVIEW_TRANSPORT_INSTRUCTIONS = `## 无损共享资料表
REVIEW_MATERIAL 是 SOURCE_CONTEXT 与 TARGET_NODES 的无损表示，format=assessment-review-table-v1。先按以下规则理解完整资料，不能把传输编号当作医学值或来源ID：
strings 是原字符串字典；{"$s":n} 表示 strings[n] 的完整字符串。values 是共享值；{"$v":n} 表示递归展开 values[n]。
columns 是对象字段表；{"$r":[n,cells]} 表示把 columns[n] 的字段名与 cells 的各值逐项配对，递归展开得到原对象。普通数组保持原顺序，其他标量保持原值。data 是根对象，展开后其 sourceContext 就是 SOURCE_CONTEXT，targetNodes 就是 TARGET_NODES。
每个共享原文、日期和来源只储存一次，但每处引用仍代表完整相同内容。必须核对所有目标及其跨系统前提。输出遵守既有schema，使用展开后的真实目标ID和来源ID、完整正文；绝不输出$s/$v/$r标记或字典下标。`;

export const REVIEW_TRANSPORT_V2_INSTRUCTIONS = `${REVIEW_TRANSPORT_INSTRUCTIONS.replace('format=assessment-review-table-v1', 'format=assessment-review-table-v2')}
v2另有prefixes字符串表；{"$p":[n,suffix]}表示prefixes[n]与suffix原样连接，不加空格、不解码或规范化。这只是长来源标识等原字符串的无损表示，完整ID必须先还原再引用，不能把短尾串或$n当来源。原始对象中的$p字段仍按$r编码，不能混淆。输出绝不保留$p标记。`;
