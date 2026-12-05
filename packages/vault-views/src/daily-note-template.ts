import { readBaseProperties, writeBaseProperty } from './base-properties.js';
import { dailyNoteContentWithoutTemplate, dailyNoteDateValues, expandDailyNoteFormat, type DailyNoteLocale } from './daily-notes.js';

export function dailyNoteContent(day: string, path: string, template?: string, now = new Date(), locale?: DailyNoteLocale): string {
  if (template === undefined) return dailyNoteContentWithoutTemplate(day);

  const pad = (value: number) => String(value).padStart(2, '0');
  const values = { ...dailyNoteDateValues(day, locale),
    HH: pad(now.getHours()), mm: pad(now.getMinutes()), ss: pad(now.getSeconds()) };
  const title = path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/iu, '');
  const source = template.replace(/\{\{\s*(title|date|time)\s*(?::\s*([^{}\r\n]+))?\s*\}\}/gu, (_, name, format) => {
    if (name === 'title') return title;
    return expandDailyNoteFormat(format?.trim() || (name === 'date' ? 'YYYY-MM-DD' : 'HH:mm'), values);
  });
  const rawTags = readBaseProperties(source).get('tags');
  const tags = Array.isArray(rawTags) ? rawTags : typeof rawTags === 'string' && rawTags.trim() ? [rawTags] : [];
  return tags.includes('日记') ? source : writeBaseProperty(source, 'tags', [...tags, '日记']);
}
