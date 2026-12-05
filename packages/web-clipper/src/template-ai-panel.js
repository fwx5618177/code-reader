import { validAiContext } from './clip-ai.js';

export function createTemplateAiPanel({ panel, transport, onChange, mobile }) {
  const document = panel.ownerDocument;
  const get = (id) => panel.querySelector(`#ai-${id}`);
  const target = get('target');
  const context = get('context');
  const questionList = get('questions');
  const note = get('note');
  const status = get('status');
  const generate = get('generate');
  const skip = get('skip');
  const refresh = get('refresh');
  let active;

  function render(state) {
    target.textContent = state.target ? `${state.target.label} · ${state.target.model} · ${state.target.origin}`
      : state.checking ? '正在读取 AI 目标…' : mobile ? '请在 Code Reader 的 AI 设置中开启 Safari 剪藏。'
        : '请在 Code Reader 中配置默认 AI 服务和模型。';
    note.hidden = !state.shortened;
    status.textContent = state.error || (state.running ? '正在生成…' : state.answers ? '已生成，可编辑下方剪藏。'
      : state.skipped ? '已跳过 AI。' : '');
    status.dataset.kind = state.error ? 'error' : 'info';
    status.hidden = !status.textContent;
    context.disabled = state.running;
    generate.textContent = state.answers ? '重新生成' : '确认发送并生成';
    generate.disabled = state.running || state.checking || !state.target || !validAiContext(context.value);
    refresh.hidden = Boolean(state.target || state.checking || state.running);
    skip.disabled = state.running || state.skipped;
  }

  async function checkTarget(state) {
    state.checking = true;
    state.target = undefined;
    render(state);
    try {
      state.target = await transport.status(state.controller.signal);
    } catch (error) {
      state.error = error.message;
    } finally {
      state.checking = false;
      if (active === state) render(state);
    }
  }

  function hide() {
    active?.controller.abort();
    active = undefined;
    panel.hidden = true;
  }

  function show(programState, mode, makeContext) {
    if (active?.programState === programState && active.mode === mode) return;
    hide();
    const prompts = programState.program.prompts;
    const state = { programState, mode, prompts, controller: new AbortController() };
    active = state;
    context.value = '';
    try {
      const input = makeContext();
      context.value = input.text;
      state.shortened = input.shortened;
    } catch (error) {
      state.error = error.message;
    }
    questionList.replaceChildren(...prompts.map(({ question }) => {
      const entry = document.createElement('li');
      entry.textContent = question;
      return entry;
    }));
    panel.hidden = false;
    void checkTarget(state);
  }

  context.addEventListener('input', () => {
    if (!active || active.running) return;
    active.answers = undefined;
    active.skipped = false;
    active.shortened = false;
    active.error = '';
    render(active);
    onChange();
  });
  refresh.addEventListener('click', () => {
    if (!active || active.running || active.checking) return;
    active.error = '';
    void checkTarget(active);
  });
  skip.addEventListener('click', () => {
    if (!active || active.running) return;
    active.skipped = true;
    active.answers = undefined;
    active.error = '';
    render(active);
    onChange();
  });
  generate.addEventListener('click', async () => {
    const state = active;
    if (!state || generate.disabled) return;
    const approvedContext = context.value;
    const revision = state.target.revision;
    state.running = true;
    state.error = '';
    render(state);
    onChange();
    try {
      state.answers = await transport.generate({ revision, context: approvedContext, prompts: state.prompts }, state.controller.signal);
      state.skipped = false;
    } catch (error) {
      state.error = error.message;
      if (active === state && error.status === 409) void checkTarget(state);
    } finally {
      state.running = false;
      if (active === state) {
        render(state);
        onChange();
      }
    }
  });

  return {
    show, hide,
    get answers() { return active?.answers; },
    get blocksSave() { return Boolean(active && (active.running || (!active.answers && !active.skipped))); },
  };
}
