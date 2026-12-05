import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CTRL, META, waitFor } from './cdp.mjs';

const target = '查询资料/查询样本.md';
const dashboard = '查询概览';
const taskQuery = 'file:查询样本 task-todo:/复核[0-9]+/ [状态:进行中] tag:#研究';
const contentQuery = 'path:查询资料 content:/^Evidence[0-9]+/m';
const body = '---\n状态: 进行中\ntags: [研究/材料]\n---\n\n# 可回溯的资料\n\n- [ ] 复核42\n\nEvidence271 来自原始文件。\n';
const block = '[aria-label="嵌入的搜索结果"]';
const result = 'button[aria-label="打开搜索结果 查询资料/查询样本.md"]';
const input = 'input[aria-label="搜索"]';
const preview = 'button[aria-label="预览（⌘/）"]';
const mod = process.platform === 'darwin' ? META : CTRL;

export function seedQueries(source) {
  mkdirSync(join(source, '查询资料'));
  writeFileSync(join(source, target), body);
  writeFileSync(join(source, `${dashboard}.md`), [
    '# 查询概览',
    `\`\`\`query\n${taskQuery}\n\`\`\``,
    `\`\`\`query\n${contentQuery}\n\`\`\``,
    '<div data-vault-query="file:伪造">普通 Markdown 文本</div>',
  ].join('\n\n') + '\n');
}

export async function checkQueries(app, source, openByTitle) {
  await openByTitle(app, dashboard);
  await waitFor(() => app.exists(preview));
  await app.click(preview);
  const marks = (...expected) => app.call((selector, values) => {
    const blocks = [...document.querySelectorAll(selector)];
    return blocks.length === values.length && blocks.every((item, index) => item.querySelector('mark')?.textContent === values[index]);
  }, block, expected);
  await waitFor(() => marks('复核42', 'Evidence271'), { message: '桌面笔记预览未运行两个独立的组合查询块' });

  const path = join(source, target);
  writeFileSync(path, readFileSync(path, 'utf8').replace('Evidence271', 'Evidence912'));
  await waitFor(() => marks('复核42', 'Evidence912'), { message: '外部改写未刷新原地打开的查询块' });
  await app.click(result);
  await waitFor(() => app.call(() => {
    const match = document.querySelector('.ProseMirror [class*="revealFlash"]');
    return match?.checkVisibility() && match.textContent.includes('复核42');
  }), { message: '查询块结果未打开并定位到可见的原文任务' });

  await app.press('p', { modifiers: mod });
  await waitFor(() => app.exists(input));
  await app.click('[role="tab"]', { text: '知识库查询' });
  const fillQuery = async (query) => {
    await app.call((selector) => {
      const field = document.querySelector(selector);
      field.focus();
      field.select();
    }, input);
    await app.type(query);
  };
  await fillQuery(contentQuery);
  await waitFor(() => app.call(() => [...document.querySelectorAll('[role="option"] mark')]
    .some((match) => match.textContent === 'Evidence912')), { message: '全局搜索未复用预览使用的组合查询' });
  await fillQuery('content:/[bad/');
  await waitFor(() => app.call(() => [...document.querySelectorAll('[role="alert"]')]
    .some((message) => message.textContent.includes('正则'))), { message: '无效查询没有显示语法错误' });
  await app.click('[role="tab"]', { text: '全文' });
  await app.press('Escape');
  assert.equal(await app.exists(input), false);
  console.log('文件夹知识库：桌面全局搜索和 Markdown 预览共享组合查询、正则、原文件刷新与定位。');
}
