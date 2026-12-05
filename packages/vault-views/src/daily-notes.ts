import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import moment from 'moment';
import 'moment/locale/en-gb.js';
import 'moment/locale/zh-cn.js';
import 'moment/locale/zh-tw.js';

// Moment 加载区域模块时会切换默认区域，恢复此前其他工具使用的英文默认值。
moment.locale('en');

export const dailyNoteLocaleNames = { en: '英语（美国）', 'en-gb': '英语（英国）', 'zh-cn': '简体中文', 'zh-tw': '繁体中文（台湾）' } as const;
export type DailyNoteLocale = keyof typeof dailyNoteLocaleNames;

export interface DailyNoteLocation {
  directory: string;
  format: string;
  locale?: DailyNoteLocale;
}

export interface DailyNoteOptions extends DailyNoteLocation {
  template: string;
}

export interface DailyNoteSettings extends DailyNoteOptions {
  previous: readonly DailyNoteLocation[];
  savedPaths?: Readonly<Record<string, string>>;
}

export const DEFAULT_DAILY_NOTE_SETTINGS: DailyNoteSettings = { directory: '', format: '日记 YYYY-MM-DD', template: '', previous: [] };
const PREFERENCE_PREFIX = 'code-reader:daily-notes:';
export const dailyNoteSettingsChanged = 'code-reader:daily-notes-changed';
const SETTINGS_HISTORY_LIMIT = 16;
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;

const formatRun = /\[([^\[\]\r\n]*)\]|[A-Za-z]+|[^]/gu;
const abbreviation = /YYYY|GGGG|gggg|MMMM|MMM|Mo|MM|M|DDDo|DDDD|DDD|Do|DD|D|dddd|ddd|dd|d|WW|Wo|W|ww|wo|w|E|e|Qo|Q|LL|ll|L|l|HH|mm|ss/gu;
const dateTokens = abbreviation.source.split('|').filter((token) => !['HH', 'mm', 'ss'].includes(token));
const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/u;
const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const lookupKey = (path: string) => path.normalize('NFC').toLowerCase();
export const dailyNoteSettingsKey = (scope: string) => `${PREFERENCE_PREFIX}${scope}`;

export function localDayKey(date: Date): string {
  const year = date.getFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) throw new Error('日记日期无效。');
  return `${String(year).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function diaryDate(day: string): Date {
  const match = dayPattern.exec(day);
  if (!match) throw new Error('日记日期无效。');
  const date = new Date(0);
  date.setHours(12, 0, 0, 0);
  date.setFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (localDayKey(date) !== day) throw new Error('日记日期无效。');
  return date;
}

export function dailyNoteHeading(day: string): string {
  return diaryDate(day).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
}

/** 为每次格式化指定区域，避免受其他模块对 Moment 全局区域的设置影响。 */
export function dailyNoteDateValues(day: string, locale: DailyNoteLocale = 'en'): Record<string, string> {
  const date = moment(diaryDate(day)).locale(locale);
  return Object.fromEntries(dateTokens.map((token) => [token, date.format(token)]));
}

export function dailyNoteFileName(day: string): string {
  return dailyNotePath(day, DEFAULT_DAILY_NOTE_SETTINGS);
}

function validRelativePath(path: string): boolean {
  return path.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !/[. ]$/u.test(part) &&
    !/[\\:*?"<>|\u0000-\u001f\u007f]/u.test(part) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) &&
    new TextEncoder().encode(part).length <= 255);
}

export function dailyNoteFormatParts(pattern: string): Array<{ text: string; token?: string; word?: true }> {
  return [...pattern.matchAll(formatRun)].flatMap(([text, literal]): Array<{ text: string; token?: string; word?: true }> => {
    if (literal !== undefined) return [{ text: literal }];
    if (!/^[A-Za-z]/u.test(text)) return [{ text }];
    const tokens = text.match(abbreviation);
    return tokens?.join('') === text ? tokens.map((token) => ({ text: token, token })) : [{ text, word: true }];
  });
}

export function expandDailyNoteFormat(pattern: string, values: Readonly<Record<string, string>>): string {
  return dailyNoteFormatParts(pattern).map(({ text, token }) => token ? values[token] ?? text : text).join('');
}

/** 文件名需要包含完整日历日期，允许通过斜杠按年、月建立目录。 */
export function dailyNotePath(day: string, settings: DailyNoteLocation = DEFAULT_DAILY_NOTE_SETTINGS): string {
  const directory = settings.directory.trim().replace(/\/+$/u, '');
  const format = settings.format.trim();
  const tokens = new Set(dailyNoteFormatParts(format).map(({ token }) => token));
  const includes = (...choices: string[]) => choices.some((token) => tokens.has(token));
  const calendar = tokens.has('YYYY') && (includes('DDD', 'DDDD', 'DDDo') ||
    (includes('M', 'Mo', 'MM', 'MMM', 'MMMM') && includes('D', 'DD', 'Do')));
  const isoWeek = tokens.has('GGGG') && includes('W', 'WW', 'Wo') && tokens.has('E');
  const localeWeek = tokens.has('gggg') && includes('w', 'ww', 'wo') && includes('e', 'd', 'dd', 'ddd', 'dddd');
  if (!calendar && !isoWeek && !localeWeek && !includes('L', 'l', 'LL', 'll')) {
    throw new Error('日记格式需要完整的年、月、日，或完整的周年、周数和星期。');
  }
  const date = moment(diaryDate(day)).locale(settings.locale ?? 'en');
  const output = dailyNoteFormatParts(format).map(({ text, token }) => token && dateTokens.includes(token) ? date.format(token) : text).join('');
  const path = [directory, /\.md$/iu.test(output) ? output : `${output}.md`].filter(Boolean).join('/');
  if (!validRelativePath(path)) throw new Error('日记目录或文件名包含无效字符。');
  return path;
}

function parseLocation(value: unknown): DailyNoteLocation {
  if (!value || typeof value !== 'object') throw new Error('日记配置无效。');
  const location = value as Partial<DailyNoteLocation>;
  if (typeof location.directory !== 'string' || typeof location.format !== 'string') throw new Error('日记配置无效。');
  const locale = location.locale;
  if (locale !== undefined && !Object.hasOwn(dailyNoteLocaleNames, locale)) throw new Error('日记日期区域无效。');
  const normalized = { directory: location.directory.trim().replace(/\/+$/u, ''), format: location.format.trim(), ...(locale ? { locale } : {}) };
  dailyNotePath('2000-12-31', normalized);
  return normalized;
}

export function parseDailyNoteOptions(value: unknown): DailyNoteOptions {
  const location = parseLocation(value);
  const template = (value as Partial<DailyNoteOptions>).template;
  if (typeof template !== 'string') throw new Error('日记模板无效。');
  const path = template.trim();
  if (path && (!validRelativePath(path) || !DOCUMENT_EXTENSIONS.markdown.some((ext) => path.toLowerCase().endsWith(ext)))) {
    throw new Error('模板应是知识库中的 Markdown 路径。');
  }
  return { ...location, template: path };
}

/** 批量导入有冲突时保留同一目录内的实际文件名。 */
function parseSavedPaths(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([path, stored]) =>
    typeof stored === 'string' && stored !== path && validRelativePath(path) && validRelativePath(stored) &&
    /\.md$/iu.test(path) && DOCUMENT_EXTENSIONS.markdown.some((extension) => stored.toLowerCase().endsWith(extension)) &&
    path.slice(0, path.lastIndexOf('/')).normalize('NFC') === stored.slice(0, stored.lastIndexOf('/')).normalize('NFC')));
}

export function readDailyNoteSettings(scope: string, storage: StorageAccess = localStorage): DailyNoteSettings {
  try {
    const value = JSON.parse(storage.getItem(dailyNoteSettingsKey(scope)) ?? 'null');
    if (value?.version !== 1) return DEFAULT_DAILY_NOTE_SETTINGS;
    const options = parseDailyNoteOptions(value);
    const previous = Array.isArray(value.previous) ? value.previous.slice(0, SETTINGS_HISTORY_LIMIT).flatMap((entry: unknown) => {
      try { return [parseLocation(entry)]; } catch { return []; }
    }) : [];
    const savedPaths = parseSavedPaths(value.savedPaths);
    return { ...options, previous, ...(Object.keys(savedPaths).length ? { savedPaths } : {}) };
  } catch { return DEFAULT_DAILY_NOTE_SETTINGS; }
}

export function saveDailyNoteSettings(scope: string, options: DailyNoteOptions, storage: StorageAccess = localStorage,
  importedPaths?: Readonly<Record<string, string>>): DailyNoteSettings {
  const next = parseDailyNoteOptions(options);
  const current = readDailyNoteSettings(scope, storage);
  const equivalent = (a: DailyNoteLocation, b: DailyNoteLocation) => a.directory === b.directory && a.format === b.format &&
    (a.locale ?? 'en') === (b.locale ?? 'en');
  const previous = [current, ...current.previous].filter((entry, index, all) =>
    !equivalent(entry, next) && all.findIndex((other) => equivalent(entry, other)) === index
  ).slice(0, SETTINGS_HISTORY_LIMIT).map(({ directory, format, locale }) => ({ directory, format, ...(locale ? { locale } : {}) }));
  const savedPaths = { ...current.savedPaths, ...parseSavedPaths(importedPaths) };
  const result = { ...next, previous, ...(Object.keys(savedPaths).length ? { savedPaths } : {}) };
  storage.setItem(dailyNoteSettingsKey(scope), JSON.stringify({ version: 1, ...result }));
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(dailyNoteSettingsChanged, { detail: scope }));
  return result;
}

export function dailyNoteCandidatePaths(day: string, settings: DailyNoteSettings = DEFAULT_DAILY_NOTE_SETTINGS): string[] {
  return [...new Set([settings, ...settings.previous, DEFAULT_DAILY_NOTE_SETTINGS].flatMap((location) => {
    const path = dailyNotePath(day, location);
    const saved = settings.savedPaths?.[path];
    return saved ? [path, saved] : [path];
  }))];
}

function appendIndex(index: Map<string, string[]>, name: string, path: string) {
  const key = lookupKey(name);
  const paths = index.get(key);
  if (paths) paths.push(path);
  else index.set(key, [path]);
}

/** 日历可复用索引探查整个月的日记，不必为每一天重新遍历整个知识库。 */
export function createDailyNoteLookup(paths: readonly string[]) {
  const exact = new Set(paths);
  const full = new Map<string, string[]>();
  const names = new Map<string, string[]>();
  for (const path of exact) {
    appendIndex(full, path, path);
    appendIndex(names, basename(path), path);
  }
  function unique(matches: readonly string[]): string | undefined {
    if (matches.length > 1) throw new Error('找到多篇同日日记，请明确选择要打开的笔记。');
    return matches[0];
  }
  return (day: string, settings: DailyNoteSettings = DEFAULT_DAILY_NOTE_SETTINGS, opts?: { strictLegacy?: boolean }) => {
    const legacy = dailyNoteFileName(day);
    const legacyMatches = names.get(lookupKey(legacy)) ?? [];
    for (const path of dailyNoteCandidatePaths(day, settings)) {
      if (path === legacy && opts?.strictLegacy && legacyMatches.length > 1) return unique(legacyMatches);
      if (exact.has(path)) return path;
      const named = unique(full.get(lookupKey(path)) ?? []);
      if (named) return named;
    }
    return unique(legacyMatches);
  };
}

export function findDailyNotePath(day: string, settings: DailyNoteSettings, paths: readonly string[], opts?: { strictLegacy?: boolean }): string | undefined {
  return createDailyNoteLookup(paths)(day, settings, opts);
}

export function dailyNoteContentWithoutTemplate(day: string): string {
  return `---\ntags: [日记]\n---\n\n# ${dailyNoteHeading(day)}\n\n`;
}
