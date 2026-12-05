import { RE2JS } from 're2js';
import type { SourceRange } from './search-text.js';

const flagsByName = new Map([['i', RE2JS.CASE_INSENSITIVE], ['m', RE2JS.MULTILINE], ['s', RE2JS.DOTALL]]);
const MAX_REGEX_LENGTH = 2_048;

export interface SearchPattern {
  instructions: number;
  test: (source: string) => boolean;
  find: (source: string) => SourceRange | undefined;
}

export function isRegexFlag(flag: string): boolean {
  return flagsByName.has(flag);
}

export function compileSearchPattern(source: string, options: string): SearchPattern {
  let flags = 0;
  for (const option of options) {
    const flag = flagsByName.get(option);
    if (flag === undefined || (flags & flag) !== 0) throw new Error(`不支持或重复的正则表达式标志：${option}（支持 i、m、s）`);
    flags |= flag;
  }
  // RE2JS 自身限制重复展开和程序大小。移动端另限制查询输入和可保留的程序大小。
  if (source.length > MAX_REGEX_LENGTH) throw new Error(`正则表达式过长（最多 ${MAX_REGEX_LENGTH} 个 UTF-16 单元）`);
  let expression: RE2JS;
  try {
    expression = RE2JS.compile(source, flags);
  } catch (error) {
    throw new Error(`正则表达式无效：${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    instructions: expression.programSize(),
    test: (input) => expression.test(input),
    find: (input) => {
      const match = expression.matcher(input);
      return match.find() ? { from: match.start(), to: match.end() } : undefined;
    },
  };
}
