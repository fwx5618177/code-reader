import { describe, expect, it } from 'vitest';
import { compileBaseExpression } from '@code-reader/vault-views/base-expression';
import { addBaseViewFilter, evaluateBaseView, parseBase, setBaseViewProperty, type BaseRow } from '@code-reader/vault-views/base-query';

const row = (id: string, score: number, progress: string, folder = '读书'): BaseRow => ({
  id,
  note: new Map<string, unknown>([['score', score], ['status', progress], ['书 名', id]]),
  file: new Map<string, unknown>([
    ['name', id], ['ext', 'md'], ['folder', folder], ['path', `${folder}/${id}.md`], ['tags', ['#book/fiction']],
  ]),
});
const fixture = [
  'filters:',
  '  and:',
  '    - file.hasTag("book")',
  '    - file.inFolder(this.file.folder)',
  'formulas:',
  '  rank: "score * 2"',
  'views:',
  '  - type: table',
  '    name: 清单',
  '    filters:',
  '      not:',
  `        - 'status == "归档"'`,
  '    order: [file.name, note.status, formula.rank]',
  '    groupBy: {property: note.status, direction: ASC}',
  '    sort: [{property: formula.rank, direction: DESC}]',
  '    summaries: {formula.rank: Sum}',
].join('\n');

describe('Bases 视图计算', () => {
  it('连接全局和视图筛选，支持当前文件、计算列、分组、排序与汇总', () => {
    const first = row('低', 2, '进行中');
    const high = row('高', 5, '进行中');
    const result = evaluateBaseView(parseBase(fixture), 0,
      [first, row('归档书', 10, '归档'), high, row('其他', 9, '在读', '日记')], first);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.rows.map(({ row: source }) => source.id)).toEqual(['高', '低']);
    expect(result.groups[0]?.rows[0]?.values.get('formula.rank')).toBe(10);
    expect(result.groups[0]?.summary.get('formula.rank')).toBe(14);
  });

  it('识别方括号属性和惰性条件，不执行宿主 JS', () => {
    const root = row('标题', 5, '在读');
    expect(compileBaseExpression('if(score > 3, note["书 名"].lower(), "低")')({
      row: root, source: root, formula: () => undefined,
    })).toBe('标题');
    expect(() => compileBaseExpression('globalThis.constructor.constructor("return 1")()')).toThrow();
    expect(() => compileBaseExpression('score +')).toThrow();
  });

  it('保留 false 筛选、正确创建默认视图和清理旧分组顺序', () => {
    const root = row('样例', 5, '在读');
    const falseFilter = 'views: [{type: table, filters: false}]';
    const next = parseBase(addBaseViewFilter(falseFilter, 0, 'true'));
    expect(evaluateBaseView(next, 0, [root], root).shown).toBe(0);
    const added = setBaseViewProperty('filters: true\n', 1, null, { type: 'cards', name: '卡片' });
    expect(added).not.toContain('- null');
    expect(parseBase(added).views.map((view) => view.name)).toEqual(['表格', '卡片']);
    const grouped = 'views: [{type: table, groupBy: {property: status}, groupOrder: [在读]}]';
    const switched = parseBase(setBaseViewProperty(grouped, 0, 'groupBy', { property: 'score', direction: 'ASC' }));
    expect(evaluateBaseView(switched, 0, [root], root).shown).toBe(1);
  });

  it('仅替换视图名称，逐字节保留精确的未知属性、注释、BOM 和 CRLF', () => {
    const source = '\uFEFF# 配置备注\r\nplugin: {score: 0.123456789012345678901, list: [  x,  y  ]}\r\n' +
      'views:\r\n  - name: 原名   # 视图备注\r\n    type: table\r\n    plugin: 1234567890.0000000001\r\n' +
      '  - {type: table, name: 其他, score: 1.234567891234567891}\r\n';
    expect(setBaseViewProperty(source, 0, 'name', '新名')).toBe(source.replace('原名', '新名'));
  });

  it('局部更新块状和流式视图，并保留其他视图与文档边界', () => {
    const header = '# 保留\nviews:\n  - type: table\n';
    const trailer = '# 文档边界\nplugin: { score: 0.123456789012345678901 }\n...\n';
    const block = header + trailer;
    expect(setBaseViewProperty(block, 0, 'name', '新名')).toBe(header + '    name: 新名\n' + trailer);
    expect(parseBase(setBaseViewProperty(block, 0, 'name', '新名\n\n')).views[0]?.name).toBe('新名\n\n');
    const appended = setBaseViewProperty(block, 1, null, { type: 'cards', name: '另一个' });
    expect(appended.startsWith(header)).toBe(true);
    expect(appended.endsWith(trailer)).toBe(true);
    expect(parseBase(appended).views.map(({ name }) => name)).toEqual(['视图 1', '另一个']);

    const flow = 'views: [{type: table, groupBy: {property: status}, groupOrder: [在读],  plugin: 0.123456789012345678901}] # 保留\n';
    const regrouped = setBaseViewProperty(flow, 0, 'groupBy', { property: 'score', direction: 'ASC' });
    expect(regrouped).toContain('  plugin: 0.123456789012345678901}] # 保留\n');
    expect(parseBase(regrouped).views[0]).toMatchObject({ groupBy: { property: 'score', direction: 'ASC' }, groupOrder: undefined });
    const added = setBaseViewProperty(flow, 1, null, { type: 'list', name: '列表' });
    expect(added).toContain(flow.slice(0, flow.indexOf('}]') + 1));
    expect(added).toMatch(/\] # 保留\n$/);
    expect(parseBase(added).views.map(({ name }) => name)).toEqual(['视图 1', '列表']);
  });

  it('拒绝重写锚点、视图别名和重复属性', () => {
    expect(() => setBaseViewProperty('views: [{name: &title 原名}]\nplugin: *title\n', 0, 'name', '新名')).toThrow(/锚点/);
    expect(() => setBaseViewProperty('plugin: &view {name: 原名}\nviews: [*view]\n', 0, 'name', '新名')).toThrow(/别名/);
    expect(() => setBaseViewProperty('views: [{name: 原名, name: 其他}]\n', 0, 'name', '新名')).toThrow();
    const merged = '%YAML 1.1\n---\nplugin: &defaults {views: [{name: 原有一}, {name: 原有二}]}\n<<: *defaults\n';
    expect(() => setBaseViewProperty(merged, 0, 'name', '新名')).toThrow(/别名/);
  });

  it('按原有 YAML 版本写入新值，避免布尔词替换视图名称', () => {
    const source = '%YAML 1.1\n---\nviews:\n  - name: old\n...\n';
    const output = setBaseViewProperty(source, 0, 'name', 'off');
    expect(output).toBe(source.replace('name: old', 'name: "off"'));
    expect(parseBase(output).views[0]?.name).toBe('off');
    const empty = '%YAML 1.1\n---\n# 文档备注\n...\n';
    const added = setBaseViewProperty(empty, 1, null, { type: 'cards', name: 'off' });
    expect(parseBase(added).views.map(({ name }) => name)).toEqual(['表格', 'off']);
    expect(added).toMatch(/# 文档备注\nviews:/);
    const filtered = addBaseViewFilter(source.replace('name: old', 'name: old\n    filters: true'), 0, 'false');
    const repeated = parseBase(addBaseViewFilter(filtered, 0, 'true'));
    expect(evaluateBaseView(repeated, 0, [row('样例', 1, '在读')]).shown).toBe(0);
  });
});
