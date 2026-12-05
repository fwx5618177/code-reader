// 通过插件宿主读写 Markdown 正文，模板只存储在本机。
const KEY_PREFIX = 'template:';
const CUSTOM_LABEL = '自定义：';
// 宿主选择列表最多容纳 200 项，名称也须适合放在确认消息里。
const MAX_CHOICES = 200;
const MAX_NAME_LENGTH = 120;

function localDate() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const starters = new Map([
  ['每日日记', (date) => `# 日记 · ${date}

## 今日重点

- [ ] 写下今天最重要的一件事

## 记录

- 记下一件值得回顾的事

## 回顾

- **今日收获：**
- **明日安排：**
`],
  ['会议纪要', (date) => `# 会议纪要

- **日期：** ${date}
- **参加者：**

## 议题

- 写下讨论的问题

## 决定

- 记录结论与依据

## 行动项

- [ ] 待办事项 · 负责人 · 截止日期
`],
  ['阅读笔记', (date) => `# 阅读笔记

- **来源：**
- **阅读日期：** ${date}

## 摘要

用自己的话概括主要观点。

## 摘录

> 记录原文与页码。

## 想法与行动

- [ ] 记录一个值得验证的问题
`],
]);

async function isMarkdownEditor(app) {
  if (await app.editor.getLanguage() === 'markdown') return true;
  await app.ui.showMessage('请在 Markdown 文档中使用笔记模板', 'warning');
  return false;
}

async function customKeys(app) {
  return (await app.storage.keys()).filter((key) => key.startsWith(KEY_PREFIX));
}

export async function activate(app) {
  await app.commands.register('insert-template', async () => {
    if (!await isMarkdownEditor(app)) return;
    const keys = (await customKeys(app)).sort((a, b) => a.localeCompare(b, 'zh-CN'));
    const custom = new Map(keys.map((key) => [CUSTOM_LABEL + key.slice(KEY_PREFIX.length), key]));
    const choice = await app.ui.showQuickPick([...starters.keys(), ...custom.keys()], { placeholder: '选择笔记模板' });
    if (choice === undefined) return;

    const starter = starters.get(choice);
    const key = custom.get(choice);
    const markdown = starter ? starter(localDate()) : key && await app.storage.get(key);
    if (typeof markdown === 'string') await app.editor.insertMarkdown(markdown);
  });

  let saving = false;
  await app.commands.register('save-template', async () => {
    if (saving) return;
    saving = true;
    try {
      if (!await isMarkdownEditor(app)) return;
      const markdown = await app.editor.getMarkdownSelection();
      if (!markdown.trim()) {
        await app.ui.showMessage('请先选择要保存的 Markdown 正文', 'warning');
        return;
      }

      const name = (await app.ui.showInput({ prompt: '保存笔记模板', placeholder: '模板名称' }))?.trim();
      if (!name) return;
      if (name.length > MAX_NAME_LENGTH) {
        await app.ui.showMessage(`模板名称最多 ${MAX_NAME_LENGTH} 个字符`, 'warning');
        return;
      }

      const key = KEY_PREFIX + name;
      const keys = await customKeys(app);
      if (keys.includes(key)) {
        if (!await app.ui.showConfirm(`要覆盖自定义模板“${name}”吗？`)) return;
      } else if (keys.length >= MAX_CHOICES - starters.size) {
        await app.ui.showMessage('自定义模板数量已达上限，可以覆盖同名模板', 'warning');
        return;
      }

      await app.storage.set(key, markdown);
      await app.ui.showMessage(`已保存模板“${name}”`);
    } finally {
      saving = false;
    }
  });
}
