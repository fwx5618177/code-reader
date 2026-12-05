import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import moment from 'moment';
import { dailyNoteFormatParts, dailyNoteLocaleNames, dailyNotePath,
  parseDailyNoteOptions, type DailyNoteLocale, type DailyNoteOptions } from './daily-notes.js';

const markdownExtension = (path: string) => DOCUMENT_EXTENSIONS.markdown.find((extension) => path.toLowerCase().endsWith(extension));

/** Obsidian 允许模板以省略扩展名的库内路径保存，保留原盘路径的 Unicode 与扩展名。 */
function templatePath(configured: string, markdownPaths: readonly string[]): string {
  if (!configured) return '';
  const extension = markdownExtension(configured);
  const fallback = extension ? configured : `${configured}.md`;
  if (markdownPaths.includes(fallback)) return fallback;
  const requested = configured.normalize('NFC');
  const candidates = new Set(markdownPaths.filter((path) => {
    const ext = markdownExtension(path);
    return !!ext && (extension ? path : path.slice(0, -ext.length)).normalize('NFC') === requested;
  }));
  if (candidates.size > 1) throw new Error('Obsidian 日记模板对应多个文件，请在日记设置中选择路径。');
  return candidates.values().next().value ?? fallback;
}

export function parseObsidianDailyNoteSettings(text: string, markdownPaths: readonly string[], dateLocale?: DailyNoteLocale): DailyNoteOptions {
  let parsed: unknown;
  try { parsed = JSON.parse(text.replace(/^\uFEFF/u, '')); }
  catch { throw new Error('Obsidian 日记设置不是有效的 JSON。'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Obsidian 日记设置无效。');
  const fields = parsed as Record<string, unknown>;
  function setting(key: string): string {
    const value = fields[key];
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw new Error('Obsidian 日记配置中的目录、日期格式或模板路径无效。');
    return value.trim();
  }
  const format = setting('format') || 'YYYY-MM-DD';
  const bare = format.replace(/\.md$/iu, '');
  const unescaped = bare.replace(/\[[^\[\]\r\n]*\]/gu, ' ');
  const parts = dailyNoteFormatParts(bare).filter(({ text }) => text !== '');
  if (parts.some(({ word, token }) => word || (token && ['HH', 'mm', 'ss'].includes(token))) || /[\[\]]|YYYYY|GGGGG|ggggg|MMMMM|DDDDD|ddddd|LLL|lll|WWW|www/u.test(unescaped)) {
    throw new Error('该 Obsidian 日期格式暂不支持。可使用完整日历日期或周年日期，并把固定文字放在方括号中。');
  }
  const variableDigits = new Set(['M', 'D', 'Do', 'Mo', 'DDD', 'DDDo', 'W', 'w', 'Wo', 'wo']);
  if (parts.some(({ token }, index) => variableDigits.has(token ?? '') && variableDigits.has(parts[index + 1]?.token ?? ''))) {
    throw new Error('请用标点或目录分隔未补零的数字，避免日记文件名表示多个日期。');
  }
  const locale = dateLocale ?? setting('locale').toLowerCase();
  const normalizedLocale = locale === 'en-us' ? 'en' : locale;
  if (normalizedLocale && !Object.hasOwn(dailyNoteLocaleNames, normalizedLocale)) throw new Error('该 Obsidian 日期区域暂不支持。');
  return parseDailyNoteOptions({ directory: setting('folder'), format, template: templatePath(setting('template'), markdownPaths),
    ...(normalizedLocale ? { locale: normalizedLocale } : {}) });
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const alternatives = (values: readonly string[]) => `(?:${values.map(literal).join('|')})`;
const normalizedPath = (path: string) => path.normalize('NFC').replace(/\.md$/iu, '.md');

/** 把已有日记原路径还原为日期，供复制导入时登记重名后的实际文件。 */
export function createObsidianDailyNoteDateLookup(options: DailyNoteOptions): (path: string) => string | undefined {
  const { directory, format, locale = 'en' } = parseDailyNoteOptions(options);
  const data = moment.localeData(locale);
  const names: Record<string, string[]> = { MMM: data.monthsShort(), MMMM: data.months(),
    dd: data.weekdaysMin(), ddd: data.weekdaysShort(), dddd: data.weekdays() };
  const patterns: Record<string, string> = { YYYY: '\\d{4}', GGGG: '(?:10000|\\d{4})', gggg: '(?:10000|\\d{4})',
    D: '\\d{1,2}', DD: '\\d{2}', Do: '\\d{1,2}[^\\d/]{0,2}', DDD: '\\d{1,3}', DDDD: '\\d{3}', DDDo: '\\d{1,3}[^\\d/]{0,2}',
    M: '\\d{1,2}', MM: '\\d{2}', Mo: '\\d{1,2}[^\\d/]{0,2}', Q: '[1-4]', Qo: '[1-4][^\\d/]{0,2}',
    W: '\\d{1,2}', WW: '\\d{2}', Wo: '\\d{1,2}[^\\d/]{0,2}',
    w: '\\d{1,2}', ww: '\\d{2}', wo: '\\d{1,2}[^\\d/]{0,2}', E: '[1-7]', d: '[0-6]', e: '[0-6]' };
  for (const [token, values] of Object.entries(names)) patterns[token] = alternatives(values);
  const captured = new Set<string>();
  const pattern = dailyNoteFormatParts(format).flatMap((part) => {
    const { token } = part;
    return token === 'L' || token === 'l' || token === 'LL' || token === 'll' ? dailyNoteFormatParts(data.longDateFormat(token)) : [part];
  }).map(({ text, token }) => {
    if (!token || !patterns[token]) return literal(text.normalize('NFC'));
    if (captured.has(token)) return `\\k<${token}>`;
    captured.add(token);
    return `(?<${token}>${patterns[token]})`;
  }).join('');
  const prefix = directory ? `${literal(directory.normalize('NFC'))}/` : '';
  const filename = /\\\.md$/iu.test(pattern) ? pattern.replace(/\\\.md$/iu, '\\.md') : `${pattern}\\.md`;
  const expression = new RegExp(`^${prefix}${filename}$`, 'u');
  return (path) => {
    const normalized = normalizedPath(path);
    const match = expression.exec(normalized)?.groups;
    if (!match) return undefined;
    const integer = (...tokens: string[]) => Number.parseInt(tokens.map((token) => match[token]).find(Boolean) ?? '', 10);
    const nameIndex = (...tokens: string[]) => {
      const token = tokens.find((key) => match[key] !== undefined);
      return token ? names[token]!.indexOf(match[token]!) : NaN;
    };
    const month = match.MMM || match.MMMM ? nameIndex('MMM', 'MMMM') + 1 : integer('M', 'MM', 'Mo');
    const dayOfMonth = integer('D', 'DD', 'Do');
    const ordinalDay = integer('DDD', 'DDDD', 'DDDo');
    const isoWeek = integer('W', 'WW', 'Wo');
    const localeWeek = integer('w', 'ww', 'wo');
    let date = moment.utc([2000, 2, 6]).locale(locale);
    if (match.YYYY && Number.isFinite(ordinalDay)) date = moment.utc([Number(match.YYYY), 0, 1]).dayOfYear(ordinalDay);
    else if (match.YYYY && Number.isFinite(month) && Number.isFinite(dayOfMonth)) date = moment.utc([Number(match.YYYY), month - 1, dayOfMonth]);
    else if (match.GGGG && match.E && Number.isFinite(isoWeek)) date.isoWeekYear(Number(match.GGGG)).isoWeek(isoWeek).isoWeekday(Number(match.E));
    else if (match.gggg && Number.isFinite(localeWeek)) {
      const weekday = match.e !== undefined ? Number(match.e) :
        ((match.d !== undefined ? Number(match.d) : nameIndex('dd', 'ddd', 'dddd')) - data.firstDayOfWeek() + 7) % 7;
      if (!Number.isFinite(weekday)) return undefined;
      date.weekYear(Number(match.gggg)).week(localeWeek).weekday(weekday);
    } else return undefined;
    if (!date.isValid()) return undefined;
    const day = date.locale('en').format('YYYY-MM-DD');
    try {
      return normalizedPath(dailyNotePath(day, options)) === normalized ? day : undefined;
    }
    catch { return undefined; }
  };
}
