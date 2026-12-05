export interface ObsidianAppearance {
  mode?: 'system' | 'light' | 'dark';
  accent?: string;
}

export function parseObsidianAppearance(text: string): { appearance: ObsidianAppearance; issues: string[] } {
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/u, '')); }
  catch { throw new Error('Obsidian 外观设置不是有效的 JSON。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Obsidian 外观设置格式无效。');
  const fields = parsed as Record<string, unknown>;
  const appearance: ObsidianAppearance = {};
  const issues: string[] = [];
  if (fields.theme === 'system') appearance.mode = 'system';
  else if (fields.theme === 'obsidian' || fields.theme === 'dark') appearance.mode = 'dark';
  else if (fields.theme === 'moonstone' || fields.theme === 'light') appearance.mode = 'light';
  else if (fields.theme != null) issues.push('无法识别 Obsidian 的基础配色。');
  if (typeof fields.accentColor === 'string' && /^#[0-9a-f]{6}$/iu.test(fields.accentColor)) {
    appearance.accent = fields.accentColor.toLowerCase();
  } else if (fields.accentColor) issues.push('Obsidian 强调色需要六位十六进制颜色。');
  if (fields.cssTheme || (Array.isArray(fields.enabledCssSnippets) && fields.enabledCssSnippets.length)) {
    issues.push('社区主题和 CSS 片段没有可直接对应的外观设置。');
  }
  return { appearance, issues };
}
