import { parseTemplateJSON, serializeTemplates, validateTemplate } from './templates.js';

export function createTemplateSettings({ panel, onSave, onClose }) {
  const document = panel.ownerDocument;
  const get = (id) => panel.querySelector(`#template-${id}`);
  const manager = get('manager');
  const editor = get('editor');
  const status = get('status');
  const list = get('list');
  const up = get('up');
  const down = get('down');
  const confirmation = get('delete-confirmation');
  const name = get('name');
  const mode = get('mode');
  const destination = get('destination');
  const directory = get('directory');
  const notePath = get('note-path');
  const placement = get('placement');
  const rules = get('rules');
  const title = get('title');
  const markdown = get('markdown');
  const aiContext = get('ai-context');
  const implicitPrompts = get('implicit-prompts');
  const json = get('json');
  let items = [];
  let editing;
  let deletingId;

  function message(text = '', kind = 'info') {
    status.textContent = text;
    status.dataset.kind = kind;
    status.hidden = !text;
    if (kind === 'error') status.scrollIntoView?.({ block: 'nearest' });
  }

  function run(action) {
    try {
      action();
    } catch (error) {
      message(error instanceof Error ? error.message : '无法保存模板设置。', 'error');
    }
  }

  function updateSelection() {
    up.disabled = list.selectedIndex < 1;
    down.disabled = list.selectedIndex >= items.length - 1;
    deletingId = undefined;
    confirmation.hidden = true;
  }

  function renderList(selectedId) {
    list.replaceChildren(...items.map((item) => {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.name;
      return option;
    }));
    if (items.some(({ id }) => id === selectedId)) list.value = selectedId;
    get('entries').hidden = items.length === 0;
    get('empty').hidden = items.length > 0;
    manager.hidden = false;
    editor.hidden = true;
    updateSelection();
  }

  function save(next, selectedId = list.value) {
    // 整份配置都须满足数量和大小限制，写入失败时保留当前列表和表单。
    serializeTemplates(next);
    onSave(next);
    items = next;
    renderList(selectedId);
  }

  function edit(item) {
    editing = item;
    name.value = item?.name ?? '';
    mode.value = item?.mode ?? 'auto';
    destination.value = item?.destination?.kind ?? '';
    directory.value = item?.destination?.directory ?? '';
    notePath.value = item?.destination?.path ?? '';
    placement.value = item?.destination?.placement ?? 'bottom';
    presentDestination();
    rules.value = item?.rules.join('\n') ?? '';
    title.value = item?.title ?? '{{title}}';
    markdown.value = item?.markdown ?? '{{content}}';
    aiContext.value = item?.aiContext ?? '';
    implicitPrompts.checked = item?.implicitPrompts === true;
    manager.hidden = true;
    editor.hidden = false;
    editor.querySelector('details').open = false;
    get('ai-settings').open = Boolean(item?.aiContext || item?.implicitPrompts);
    message();
    name.focus();
  }

  function presentDestination() {
    const kind = destination.value;
    get('directory-field').hidden = kind !== 'new';
    get('note-path-field').hidden = kind !== 'note';
    get('placement-field').hidden = kind !== 'note' && kind !== 'daily';
  }

  function destinationValue() {
    const kind = destination.value;
    // 输入时去除首尾空白；未编辑的导入路径继续使用原文。
    if (kind === 'new') {
      const path = directory.value === editing?.destination?.directory ? directory.value : directory.value.trim();
      return path ? { kind, directory: path } : { kind };
    }
    if (kind === 'note') {
      const path = notePath.value === editing?.destination?.path ? notePath.value : notePath.value.trim();
      return { kind, path, placement: placement.value };
    }
    return kind === 'daily' ? { kind, placement: placement.value } : undefined;
  }

  function templateText(input, original) {
    // 文本框统一显示 LF；未修改的字段保留导入时的原文。
    return input.value === original?.replace(/\r\n?/gu, '\n') ? original : input.value;
  }

  function move(offset) {
    const index = list.selectedIndex;
    const target = index + offset;
    if (index < 0 || target < 0 || target >= items.length) return;
    const next = items.slice();
    [next[index], next[target]] = [next[target], next[index]];
    run(() => {
      save(next);
      list.focus();
      message('已更新匹配顺序。', 'success');
    });
  }

  function close() {
    panel.hidden = true;
    json.value = '';
  }

  get('return').addEventListener('click', () => {
    close();
    onClose();
  });
  get('new').addEventListener('click', () => edit());
  get('edit').addEventListener('click', () => {
    const item = items[list.selectedIndex];
    if (item) edit(item);
  });
  list.addEventListener('change', updateSelection);
  destination.addEventListener('change', presentDestination);
  up.addEventListener('click', () => move(-1));
  down.addEventListener('click', () => move(1));
  get('delete').addEventListener('click', () => {
    const item = items[list.selectedIndex];
    if (!item) return;
    deletingId = item.id;
    get('delete-message').textContent = `删除「${item.name}」？`;
    confirmation.hidden = false;
    get('cancel-delete').focus();
  });
  get('cancel-delete').addEventListener('click', () => {
    updateSelection();
    get('delete').focus();
  });
  get('confirm-delete').addEventListener('click', () => {
    if (!deletingId) return;
    run(() => {
      save(items.filter(({ id }) => id !== deletingId));
      (items.length ? list : get('new')).focus();
      message('模板已删除。', 'success');
    });
  });
  get('cancel').addEventListener('click', () => {
    renderList(list.value);
    get(editing ? 'edit' : 'new').focus();
    message();
  });
  editor.addEventListener('submit', (event) => {
    event.preventDefault();
    run(() => {
      const item = validateTemplate({
        id: editing?.id ?? document.defaultView.crypto.randomUUID(),
        name: name.value,
        mode: mode.value,
        rules: rules.value.split(/\r?\n/u).map((rule) => rule.trim()).filter(Boolean),
        title: templateText(title, editing?.title),
        markdown: templateText(markdown, editing?.markdown),
        aiContext: templateText(aiContext, editing?.aiContext),
        implicitPrompts: implicitPrompts.checked,
        destination: destinationValue(),
      });
      const next = editing ? items.map((previous) => previous.id === item.id ? item : previous) : [...items, item];
      save(next, item.id);
      list.focus();
      message('模板已保存。', 'success');
    });
  });
  get('export').addEventListener('click', () => run(() => {
    json.value = serializeTemplates(items);
    json.focus();
    json.select();
    message('可复制选中的 JSON。', 'success');
  }));
  get('import').addEventListener('click', () => run(() => {
    const incoming = parseTemplateJSON(json.value);
    if (!incoming.length) throw new Error('没有可导入的模板。');
    const currentIds = new Set(items.map(({ id }) => id));
    if (incoming.some(({ id }) => currentIds.has(id))) throw new Error('部分模板已存在，导入未写入任何模板。');
    save([...items, ...incoming], incoming[0].id);
    message(`已导入 ${incoming.length} 个模板。`, 'success');
  }));

  return {
    open(templates) {
      items = templates.slice();
      editing = undefined;
      renderList();
      get('transfer').open = false;
      json.value = '';
      panel.hidden = false;
      message();
      get('heading').focus();
    },
    close,
  };
}
