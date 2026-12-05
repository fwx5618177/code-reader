import { expect, it } from 'vitest';
import { createCommonMarkParser } from '../src';

it('按需返回行内地址与引用定义的原始源码区间', () => {
  const source = '> [内联](\r\n>   <路线 一.md#段> "标题")\r\n>\r\n> [引用][共享]\r\n>\r\n> [共享]:\r\n>   <相对 二.md#节> \'引用标题\'\r\n> [共享]: 不应选用.md\r\n';
  const parser = createCommonMarkParser();
  const { document, references } = parser.parse(source, { linkDestinations: true });
  const [inline, reference] = document.children?.[0]?.children ?? [];
  const span = inline?.inline?.[0]?.destination;
  const definition = references.get('共享')?.destination;
  expect(span && source.slice(span.start, span.end)).toBe('路线 一.md#段');
  expect(definition && source.slice(definition.start, definition.end)).toBe('相对 二.md#节');
  expect(reference?.inline?.[0]?.url).toBe('相对 二.md#节');
  expect(reference?.inline?.[0]?.destination).toBeUndefined();
  expect(parser.parse(source).references.get('共享')?.destination).toBeUndefined();
});
