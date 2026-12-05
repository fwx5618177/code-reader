/**
 * 用双字与三字串构造布隆过滤器。查询只用它排除肯定不匹配的正文，
 * 命中由原始文本逐字符确认。
 */
export function makeSignature(text: string): Uint32Array {
  const size = Math.min(1024, Math.max(32, 2 ** Math.ceil(Math.log2(Math.max(1, text.length / 10)))));
  const bits = new Uint32Array(size);
  for (let i = 1; i < text.length; i++) {
    const pair = mix(text.charCodeAt(i - 1), text.charCodeAt(i));
    add(bits, pair);
    if (i > 1) add(bits, mix(text.charCodeAt(i - 2), pair));
  }
  return bits;
}

export function mightContain(bits: Uint32Array, query: string): boolean {
  if (query.length < 2) return true;
  if (query.length === 2) return has(bits, mix(query.charCodeAt(0), query.charCodeAt(1)));
  for (let i = 2; i < query.length; i++) {
    const pair = mix(query.charCodeAt(i - 1), query.charCodeAt(i));
    if (!has(bits, mix(query.charCodeAt(i - 2), pair))) return false;
  }
  return true;
}

function mix(a: number, b: number): number {
  const value = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(b, 0xc2b2ae35);
  return value ^ (value >>> 15);
}

function add(bits: Uint32Array, hash: number) {
  const word = (hash >>> 5) & (bits.length - 1);
  bits[word] = bits[word]! | (1 << (hash & 31));
  const extra = (hash >>> 17) & (bits.length - 1);
  bits[extra] = bits[extra]! | (1 << ((hash >>> 12) & 31));
}

function has(bits: Uint32Array, hash: number): boolean {
  const word = (hash >>> 5) & (bits.length - 1);
  const extra = (hash >>> 17) & (bits.length - 1);
  return Boolean((bits[word]! & (1 << (hash & 31))) && (bits[extra]! & (1 << ((hash >>> 12) & 31))));
}
