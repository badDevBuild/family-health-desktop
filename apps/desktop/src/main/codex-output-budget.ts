// 本地传输保护，不裁剪后接纳；超限必须核实原轮次并留下未完成断点。
export const STRUCTURED_OUTPUT_MAX_BYTES = 4 * 1024 * 1024;
export const STRUCTURED_OUTPUT_MAX_WHITESPACE = 64 * 1024;
export type StructuredOutputLimit = {
  reason: 'total_bytes' | 'consecutive_whitespace'; observed: number; limit: number
};

export class StructuredOutputBudget {
  private readonly items = new Map<string, { bytes: number; whitespace: number }>();
  private totalBytes = 0;
  private rejected: StructuredOutputLimit | null = null;

  get failure(): StructuredOutputLimit | null { return this.rejected && { ...this.rejected }; }

  accept(id: string, text: string, append: boolean): boolean {
    this.rejected = null;
    const prior = this.items.get(id) ?? { bytes: 0, whitespace: 0 };
    const bytes = Buffer.byteLength(text, 'utf8') + (append ? prior.bytes : 0);
    const total = this.totalBytes - prior.bytes + bytes;
    if (total > STRUCTURED_OUTPUT_MAX_BYTES) {
      this.rejected = { reason: 'total_bytes', observed: total, limit: STRUCTURED_OUTPUT_MAX_BYTES };
      return false;
    }
    let whitespace = append ? prior.whitespace : 0;
    for (let index = 0; index < text.length; index += 1) {
      whitespace = /[\t\n\r ]/.test(text[index]!) ? whitespace + 1 : 0;
      if (whitespace > STRUCTURED_OUTPUT_MAX_WHITESPACE) {
        this.rejected = { reason: 'consecutive_whitespace', observed: whitespace, limit: STRUCTURED_OUTPUT_MAX_WHITESPACE };
        return false;
      }
    }
    this.items.set(id, { bytes, whitespace });
    this.totalBytes = total;
    return true;
  }
}
