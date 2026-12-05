import { clipPayload, MAX_TITLE_LENGTH, parsePairing, sendClip, sendMobileClip, webUrl } from './protocol.js';
import { sameClipDestination } from './clip-destination.js';
import { createClipAiTransport } from './clip-ai.js';
import { createTemplateAiPanel } from './template-ai-panel.js';
import { createTemplateSettings } from './template-settings.js';
import { matchTemplate, parseTemplateJSON, prepareClipTemplate, TEMPLATE_STORAGE_KEY, writeTemplates } from './templates.js';

const get = (id) => document.getElementById(id);
const pairingForm = get('pairing-form');
const pairingCode = get('pairing-code');
const pairSettings = get('pair-settings');
const unpairButton = get('unpair');
const cancelPair = get('cancel-pair');
const openTemplatesButton = get('open-templates');
const templateChoice = get('template-choice');
const templateSelect = get('clip-template');
const templateHint = get('template-hint');
const destinationHint = get('destination-hint');
const captureForm = get('capture-form');
const title = get('clip-title');
const sourceUrl = get('source-url');
const options = [...document.querySelectorAll('input[name="mode"]')];
const availability = get('availability');
const preview = get('preview');
const markdown = get('markdown');
const linkHint = get('link-hint');
const save = get('save');
const status = get('status');
const PAIRING_KEY = 'codeReaderClipPairing';
const SAFARI_APP = 'com.codereader.web-clipper';
const IOS_APP = 'com.codereader.mobile';
const iosNative = typeof __CODE_READER_IOS__ !== 'undefined' && __CODE_READER_IOS__;
const extension = globalThis.browser ?? globalThis.chrome;
const storage = iosNative ? undefined : extension.storage?.local;
const trustedStorage = typeof storage?.setAccessLevel === 'function' ? storage : undefined;
const safariNative = !iosNative && extension.runtime.getManifest().permissions?.includes('nativeMessaging');
const nativeMessage = safariNative ? (message) => extension.runtime.sendNativeMessage(SAFARI_APP, message) : undefined;

if (iosNative) {
  document.documentElement.classList.add('ios-clipper');
  pairingForm.remove();
  pairSettings.remove();
}

let pairing;
let page;
let privateWindow = false;
let settingsOpen = false;
let templatesOpen = false;
let saving = false;
let lastPayload;
let savedId;
let templates = [];
let templateSnapshot;
let activeTemplate;
let templatePreview;
let currentMarkdown = '';
let templatePreviewError = '';
const today = new Date();
const drafts = new Map();
const titleDrafts = new Map();
const templateSettings = createTemplateSettings({ panel: get('template-panel'), onSave: saveTemplates, onClose: closeTemplates });
const aiPanel = createTemplateAiPanel({ panel: get('clip-ai'), mobile: iosNative, onChange: updatePreview,
  transport: createClipAiTransport({ getPairing: () => pairing, mobile: iosNative,
    nativeMessage: iosNative ? (request) => extension.runtime.sendNativeMessage(IOS_APP, request) : nativeMessage }) });

function message(text, kind = 'info') {
  status.innerText = text;
  status.dataset.kind = kind;
  status.hidden = !text;
}

function canCapture() {
  return Boolean(page && !privateWindow && !templatesOpen && (iosNative || (pairing && !settingsOpen)));
}

function present() {
  captureForm.hidden = !canCapture();
  openTemplatesButton.hidden = privateWindow || settingsOpen || templatesOpen;
  openTemplatesButton.disabled = saving;
  if (!iosNative) {
    pairSettings.hidden = privateWindow || !pairing || settingsOpen || templatesOpen;
    pairSettings.disabled = saving;
    pairingForm.hidden = privateWindow || templatesOpen || (!settingsOpen && Boolean(pairing));
    cancelPair.hidden = !pairing;
    unpairButton.hidden = !pairing;
  }
}

function selectedMode() {
  return options.find((option) => option.checked)?.value ?? 'link';
}

function fillTemplateChoices() {
  const previous = templateSelect.value;
  const choices = [['auto', '自动匹配'], ['raw', '原样剪藏'], ...templates.map(({ id, name }) => [id, name])];
  templateSelect.replaceChildren(...choices.map(([value, name]) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = name;
    return option;
  }));
  templateSelect.value = choices.some(([value]) => value === previous) ? previous : 'auto';
  if (templateChoice) templateChoice.hidden = templates.length === 0;
}

function chooseTemplate(useDefaultMode = false) {
  if (!page) return;
  const selected = templateSelect.value;
  const next = selected === 'auto' ? matchTemplate(templates, page) : templates.find(({ id }) => id === selected);
  const changed = activeTemplate?.id !== next?.id || activeTemplate?.mode !== next?.mode;
  activeTemplate = next;
  if (useDefaultMode || changed) {
    const preferred = activeTemplate?.mode;
    const mode = preferred === 'link' || (preferred && preferred !== 'auto' && page[preferred])
      ? preferred : page.selection ? 'selection' : page.article ? 'article' : 'link';
    options.find((option) => option.value === mode).checked = true;
  }
  templatePreview = undefined;
  if (next) {
    try {
      const program = prepareClipTemplate(next);
      templatePreview = { program, loading: program.requests.length > 0 };
      if (templatePreview.loading) void readTemplateFields(templatePreview);
    } catch (error) {
      templatePreview = { error: error.message };
    }
  }
  updatePreview();
}

async function readTemplateFields(state) {
  try {
    if (typeof page.navigation !== 'string' || !page.navigation) throw new Error('当前网页限制读取模板字段，可以切换到原样剪藏。');
    const [injected] = await extension.scripting.executeScript({
      target: { tabId: page.tabId },
      ...(!iosNative && { world: 'ISOLATED' }),
      func: (requests, expected) => globalThis.CodeReaderPage?.captureTemplateFields(document, requests, expected),
      args: [state.program.requests, { url: page.url, navigation: page.navigation }],
    });
    if (injected?.result?.error) throw new Error(injected.result.error);
    if (!Array.isArray(injected?.result?.items)) throw new Error('无法读取模板的网页字段，请重新打开剪藏。');
    state.items = injected.result.items;
  } catch (error) {
    state.error = error.message || '无法读取模板的网页字段，请重新打开剪藏。';
  } finally {
    state.loading = false;
    // 选择或编辑模板后，仍在运行的旧字段读取不能覆盖当前预览。
    if (templatePreview === state) updatePreview();
  }
}

function destinationSuggestion(destination) {
  if (!destination) return '';
  if (destination.kind === 'new') return `建议保存到 ${destination.directory ?? '知识库根目录'}（新建笔记）`;
  const target = destination.kind === 'note' ? destination.path : '今日日记';
  return `建议保存到 ${target} · ${destination.placement === 'top' ? '文首' : '文末'}`;
}

function updatePreview() {
  const mode = selectedMode();
  let rendered;
  const loading = Boolean(templatePreview?.loading);
  templatePreviewError = templatePreview?.error ?? '';
  const program = templatePreview?.program;
  const renderOptions = { page, mode, now: today, fieldItems: templatePreview?.items };
  try {
    if (program?.prompts.length && !loading && !templatePreviewError && canCapture()) {
      aiPanel.show(templatePreview, mode, () => program.aiContext(renderOptions));
    } else aiPanel.hide();
    if (program && !loading && !templatePreviewError) rendered = program.render({ ...renderOptions, aiAnswers: aiPanel.answers });
  } catch (error) {
    templatePreviewError = error.message;
  }
  const matched = templateSelect.value === 'auto' && activeTemplate ? `已匹配 ${activeTemplate.name}` : '';
  templateHint.innerText = templatePreviewError || (loading ? '正在提取模板字段…' : matched);
  templateHint.hidden = !templateHint.innerText;
  destinationHint.textContent = destinationSuggestion(activeTemplate?.destination);
  destinationHint.hidden = !destinationHint.textContent;
  const templateId = activeTemplate?.id ?? 'raw';
  title.value = titleDrafts.get(templateId) ?? rendered?.title ?? page.title.slice(0, MAX_TITLE_LENGTH).replace(/[\ud800-\udbff]$/u, '');
  const rawBody = mode === 'link' ? '' : page[mode] ?? '';
  currentMarkdown = drafts.get(`${templateId}:${mode}`) ?? rendered?.markdown ?? (templatePreviewError || loading ? '' : rawBody);
  markdown.value = currentMarkdown;
  preview.hidden = mode === 'link' && !activeTemplate?.markdown.trim() && !currentMarkdown;
  linkHint.hidden = !preview.hidden;
  markdown.scrollTop = 0;
  const hint = page?.articleUnavailable || (!page?.selection ? '选中文字后，重新打开扩展即可剪藏选区。' : '');
  availability.innerText = hint;
  availability.hidden = !hint;
  updateSave();
}

function updateSave() {
  const mode = selectedMode();
  const body = currentMarkdown;
  const alreadySaved = savedId && lastPayload?.id === savedId
    && lastPayload.title === title.value.trim() && lastPayload.mode === mode && lastPayload.markdown === body
    && sameClipDestination(lastPayload.destination, activeTemplate?.destination);
  const loading = Boolean(templatePreview?.loading);
  save.disabled = !canCapture() || saving || loading || aiPanel.blocksSave || Boolean(templatePreviewError) || !title.value.trim()
    || (mode !== 'link' && !body.trim()) || Boolean(alreadySaved);
  save.innerText = saving ? '正在保存…' : alreadySaved ? '已保存' : '保存到收件箱';
  title.disabled = saving || loading;
  markdown.disabled = saving || loading;
  templateSelect.disabled = saving;
  for (const option of options) {
    option.disabled = saving || (option.value !== 'link' && !page?.[option.value]);
  }
}

async function currentPage() {
  const [tab] = await extension.tabs.query({ active: true, currentWindow: true });
  if (tab?.incognito === true || (iosNative && tab && tab.incognito !== false)) {
    privateWindow = true;
    return null;
  }
  const url = webUrl(tab?.url);
  if (!url || tab.id === undefined) return null;
  try {
    const [injected] = await extension.scripting.executeScript({
      target: { tabId: tab.id },
      ...(!iosNative && { world: 'ISOLATED' }),
      files: ['capture.js'],
    });
    if (injected?.result?.url) return { ...injected.result, tabId: tab.id };
  } catch {
    // 某些网页允许读取地址，但限制扩展访问正文。
  }
  return { url, title: tab.title || new URL(url).hostname, articleUnavailable: '此网页限制扩展访问正文，可以保存链接。' };
}

async function restorePairing() {
  let code;
  if (trustedStorage) {
    await trustedStorage.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    ({ [PAIRING_KEY]: code } = await trustedStorage.get(PAIRING_KEY));
  } else {
    // Firefox 的扩展页面有独立的存储来源。注入网页的脚本只能读取网页自己的 localStorage。
    code = localStorage.getItem(PAIRING_KEY);
  }
  return typeof code === 'string' ? parsePairing(code) : undefined;
}

async function storePairing(code) {
  if (trustedStorage) {
    if (code === undefined) await trustedStorage.remove(PAIRING_KEY);
    else await trustedStorage.set({ [PAIRING_KEY]: code });
  } else if (code === undefined) localStorage.removeItem(PAIRING_KEY);
  else localStorage.setItem(PAIRING_KEY, code);
}

function resetMessage() {
  if (privateWindow) message(iosNative || safariNative ? '请在 Safari 的普通窗口剪藏。' : '请在普通窗口剪藏。');
  else if (!page && (iosNative || pairing)) message('切换到一个 HTTP 或 HTTPS 网页，再打开扩展。');
  else message('');
}

async function init() {
  const [stored, captured] = await Promise.allSettled([iosNative ? undefined : restorePairing(), currentPage()]);
  pairing = stored.status === 'fulfilled' ? stored.value : undefined;
  page = captured.status === 'fulfilled' ? captured.value : null;
  const templateError = privateWindow ? '' : loadTemplates();
  fillTemplateChoices();
  if (page) {
    sourceUrl.innerText = page.url;
    sourceUrl.title = page.url;
    chooseTemplate(true);
  }
  present();
  resetMessage();
  if (stored.status === 'rejected' && !privateWindow) message('无法读取配对设置，请重新配对。', 'error');
  else if (templateError) message(templateError, 'error');
}

function loadTemplates() {
  try {
    templateSnapshot = localStorage.getItem(TEMPLATE_STORAGE_KEY);
    templates = templateSnapshot === null ? [] : parseTemplateJSON(templateSnapshot);
    return '';
  } catch {
    templates = [];
    return '无法读取剪藏模板。可以在模板管理中重新保存。';
  }
}

function saveTemplates(next) {
  if (localStorage.getItem(TEMPLATE_STORAGE_KEY) !== templateSnapshot) {
    throw new Error('模板已在其他窗口更新，请返回后重新打开模板管理。');
  }
  writeTemplates(localStorage, next);
  templateSnapshot = localStorage.getItem(TEMPLATE_STORAGE_KEY);
  templates = next;
}

function openTemplates() {
  if (privateWindow || saving || settingsOpen || templatesOpen) return;
  const templateError = loadTemplates();
  aiPanel.hide();
  templatesOpen = true;
  templateSettings.open(templates);
  present();
  message(templateError, 'error');
}

function closeTemplates() {
  templatesOpen = false;
  fillTemplateChoices();
  chooseTemplate();
  present();
  resetMessage();
  openTemplatesButton.focus();
}

function openPairing() {
  settingsOpen = true;
  aiPanel.hide();
  present();
  message('');
  pairingCode.focus();
}

function closePairing() {
  settingsOpen = false;
  pairingCode.value = '';
  present();
  if (page) updatePreview();
  resetMessage();
}

async function savePairing(event) {
  event.preventDefault();
  try {
    const code = pairingCode.value.trim();
    const parsed = parsePairing(code);
    await storePairing(code);
    pairing = parsed;
    pairingCode.value = '';
    settingsOpen = false;
    aiPanel.hide();
    present();
    if (page) updatePreview();
    else updateSave();
    resetMessage();
  } catch (error) {
    message(error.message === '请输入 Code Reader 中生成的完整配对码。' ? error.message : '无法保存配对设置，请重试。', 'error');
  }
}

async function clearPairing() {
  try {
    await storePairing();
    pairing = undefined;
    settingsOpen = false;
    pairingCode.value = '';
    aiPanel.hide();
    present();
    resetMessage();
    pairingCode.focus();
  } catch {
    message('无法解除配对，请重试。', 'error');
  }
}

if (!iosNative) {
  pairSettings.addEventListener('click', openPairing);
  cancelPair.addEventListener('click', closePairing);
  pairingForm.addEventListener('submit', savePairing);
  unpairButton.addEventListener('click', clearPairing);
}

openTemplatesButton.addEventListener('click', openTemplates);
templateSelect.addEventListener('change', () => {
  chooseTemplate(true);
  resetMessage();
});

for (const option of options) {
  option.addEventListener('change', () => {
    updatePreview();
    resetMessage();
  });
}
title.addEventListener('input', () => {
  titleDrafts.set(activeTemplate?.id ?? 'raw', title.value);
  updateSave();
  resetMessage();
});
markdown.addEventListener('input', () => {
  currentMarkdown = markdown.value;
  drafts.set(`${activeTemplate?.id ?? 'raw'}:${selectedMode()}`, currentMarkdown);
  updateSave();
  resetMessage();
});

captureForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (saving || !canCapture() || save.disabled) return;
  try {
    const mode = selectedMode();
    lastPayload = clipPayload({ title: title.value, url: page.url, mode, markdown: currentMarkdown,
      destination: activeTemplate?.destination }, lastPayload);
    saving = true;
    present();
    updateSave();
    message('');
    savedId = iosNative
      ? await sendMobileClip(lastPayload, (request) => extension.runtime.sendNativeMessage(IOS_APP, request))
      : await sendClip(pairing, lastPayload, nativeMessage);
    message('已保存到 Code Reader 收件箱。', 'success');
  } catch (error) {
    message(error.message, 'error');
  } finally {
    saving = false;
    present();
    updateSave();
  }
});

void init();
