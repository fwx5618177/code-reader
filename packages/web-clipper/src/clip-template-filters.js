const MAX_OUTPUT = 4_194_304;
const graphemeSegmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : undefined;
const dateTokens = new Set(['YYYY', 'YY', 'MM', 'M', 'DD', 'D', 'HH', 'mm', 'ss']);
const standardFilters = new Map([
  ['trim', (value) => value.trim()],
  ['lower', (value) => boundedCase(value, 'toLowerCase')],
  ['upper', (value) => boundedCase(value, 'toUpperCase')],
  ['capitalize', capitalize],
  ['encode_uri', encodeUri],
  ['decode_uri', decodeUri],
  ['safe_name', safeName],
]);

function guardLength(length) {
  if (length > MAX_OUTPUT) throw new Error('剪藏筛选器输出过大。');
}

function argumentError(name, expected) {
  return new Error(`「${name}」筛选器${expected}。`);
}

function graphemePrefix(text, limit) {
  let end = 0;
  let count = 0;
  for (const part of graphemeSegmenter?.segment(text) ?? text) {
    if (count === limit) break;
    end += (typeof part === 'string' ? part : part.segment).length;
    count++;
  }
  return { end, count };
}

function boundedCase(value, method) {
  guardLength(value.length);
  // 避免对临近上限的 Unicode 扩写先分配整串。最终转换仍整体进行，以保留字母的上下文规则。
  if (value.length > MAX_OUTPUT / 3) {
    let units = 0;
    for (const symbol of value) {
      units += symbol[method]().length;
      guardLength(units);
    }
  }
  return value[method]();
}

function capitalize(value) {
  const lower = boundedCase(value, 'toLowerCase');
  const { end } = graphemePrefix(lower, 1);
  const first = boundedCase(lower.slice(0, end), 'toUpperCase');
  guardLength(first.length + lower.length - end);
  return first + lower.slice(end);
}

function truncateCharacters(limit, suffix) {
  const tail = graphemePrefix(suffix, limit);
  const ending = suffix.slice(0, tail.end);
  return (value) => {
    if (value.length <= limit || graphemePrefix(value, limit).end === value.length) return value;
    const { end } = graphemePrefix(value, limit - tail.count);
    guardLength(end + ending.length);
    return value.slice(0, end) + ending;
  };
}

function truncateWords(limit, ending) {
  return (value) => {
    let end = 0;
    let count = 0;
    for (const word of value.matchAll(/\S+/gu)) {
      if (count === limit) {
        guardLength(end + ending.length);
        return value.slice(0, end) + ending;
      }
      end = word.index + word[0].length;
      count++;
    }
    return value;
  };
}

function literalReplacement(needle, replacement) {
  const increase = replacement.length - needle.length;
  const literal = replacement.replace(/\$/g, '$$$$');
  return (value) => {
    let units = value.length;
    if (increase >= 0) guardLength(units);
    if (increase > 0 || units > MAX_OUTPUT) {
      for (let found = value.indexOf(needle); found !== -1; found = value.indexOf(needle, found + needle.length)) {
        units += increase;
        if (increase > 0) guardLength(units);
      }
      guardLength(units);
    }
    return value.replaceAll(needle, literal);
  };
}

function indentBy(width) {
  const prefix = ' '.repeat(width);
  return (value) => {
    guardLength(value.length);
    if (!width) return value;
    const starts = /(^|\r\n|[\r\n])(?=[^\r\n])/gu;
    let units = value.length;
    for (const _line of value.matchAll(starts)) {
      units += width;
      guardLength(units);
    }
    return value.replace(starts, '$1' + prefix);
  };
}

function utf8Width(codePoint) {
  return codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
}

function encodeUri(value) {
  guardLength(value.length);
  let units = 0;
  for (const symbol of value) {
    const code = symbol.codePointAt(0);
    if (code >= 0xd800 && code <= 0xdfff) throw new Error('URI 编码筛选器需要有效的 Unicode 文本。');
    units += /^[A-Za-z0-9_.!~*'()-]$/u.test(symbol) ? 1 : utf8Width(code) * 3;
    guardLength(units);
  }
  return encodeURIComponent(value);
}

function decodeUri(value) {
  try { return decodeURIComponent(value); }
  catch { return value; }
}

const fileNameEdge = /[.\s]/u;

function trimFileName(value) {
  let start = 0;
  let end = value.length;
  while (start < end && fileNameEdge.test(value[start])) start++;
  while (end > start && fileNameEdge.test(value[end - 1])) end--;
  return value.slice(start, end);
}

function safeName(value) {
  guardLength(value.length);
  const clean = trimFileName(value.normalize('NFC').replace(/[<>:"/\\|?*\p{Cc}\u2028-\u202e\u2066-\u2069\uD800-\uDFFF]+/gu, '-'));
  const stem = clean.split('.', 1)[0].trimEnd();
  const reserved = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/iu.test(stem);
  const limit = reserved ? 254 : 255;
  let end = 0;
  let bytes = 0;
  for (const symbol of clean) {
    bytes += utf8Width(symbol.codePointAt(0));
    if (bytes > limit) break;
    end += symbol.length;
  }
  const leaf = trimFileName(clean.slice(0, end));
  return reserved ? '_' + leaf : leaf;
}

function isoDate(value) {
  const source = value.trim();
  if (source.length > 35) return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|([+-])(\d{2}):(\d{2}))?)?$/u.exec(source);
  if (!match) return undefined;
  const [, year, month, day, hour = '0', minute = '0', second = '0', offset = '+', offsetHour = '0', offsetMinute = '0'] = match;
  if (+hour > 23 || +minute > 59 || +second > 59 || +offsetHour > 23 || +offsetMinute > 59) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(+year, +month - 1, +day);
  if (date.getUTCFullYear() !== +year || date.getUTCMonth() !== +month - 1 || date.getUTCDate() !== +day) return undefined;
  date.setUTCHours(+hour, +minute, +second);
  // 不带时区的日期和时间也按 UTC 读取，避免使用设备时区。
  date.setUTCMinutes(date.getUTCMinutes() - (offset === '+' ? 1 : -1) * (+offsetHour * 60 + +offsetMinute));
  if (date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9_999) return undefined;
  return date;
}

function dateFormat(format) {
  const parts = [];
  const formatError = () => argumentError('date', '只支持 YYYY、YY、MM、M、DD、D、HH、mm、ss 和方括号字面量');
  for (let cursor = 0; cursor < format.length;) {
    const start = cursor++;
    const character = format[start];
    if (character === '[') {
      const end = format.indexOf(']', cursor);
      if (end === -1) throw formatError();
      parts.push({ literal: format.slice(cursor, end) });
      cursor = end + 1;
    } else if (character === ']') throw formatError();
    else if (/[A-Za-z]/u.test(character)) {
      while (format[cursor] === character) cursor++;
      const token = format.slice(start, cursor);
      if (!dateTokens.has(token)) throw formatError();
      parts.push({ token });
    } else {
      while (cursor < format.length && !/[A-Za-z\[\]]/u.test(format[cursor])) cursor++;
      parts.push({ literal: format.slice(start, cursor) });
    }
  }

  return (value) => {
    const date = isoDate(value);
    if (!date) return '';
    const year = String(date.getUTCFullYear()).padStart(4, '0');
    const month = String(date.getUTCMonth() + 1);
    const day = String(date.getUTCDate());
    const padded = (number) => String(number).padStart(2, '0');
    const tokens = { YYYY: year, YY: year.slice(-2), MM: padded(month), M: month, DD: padded(day), D: day,
      HH: padded(date.getUTCHours()), mm: padded(date.getUTCMinutes()), ss: padded(date.getUTCSeconds()) };
    return parts.map(({ token, literal }) => literal ?? tokens[token]).join('');
  };
}

function compile(name, args) {
  const [first, second] = args;
  if (standardFilters.has(name)) {
    if (args.length) throw argumentError(name, '不接受参数');
    return standardFilters.get(name);
  }
  switch (name) {
    case 'truncate':
    case 'truncatewords': {
      if (args.length < 1 || args.length > 2 || !Number.isSafeInteger(first) || first < 0 || first > MAX_OUTPUT ||
          (args.length === 2 && typeof second !== 'string')) throw argumentError(name, '需要非负整数上限，可附加字符串后缀');
      return (name === 'truncate' ? truncateCharacters : truncateWords)(first, second ?? '…');
    }
    case 'replace':
      if (args.length !== 2 || typeof first !== 'string' || !first || typeof second !== 'string') {
        throw argumentError(name, '需要非空的查找字符串和替换字符串');
      }
      return literalReplacement(first, second);
    case 'date':
      if (args.length !== 1 || typeof first !== 'string' || !first.trim() || first.length > 256) {
        throw argumentError(name, '需要一个不超过 256 字符的输出格式字符串');
      }
      return dateFormat(first);
    case 'indent':
      if (args.length > 1 || (args.length === 1 && (!Number.isInteger(first) || first < 0 || first > 64))) {
        throw argumentError(name, '只接受 0 至 64 的整数宽度');
      }
      return indentBy(first ?? 2);
    case 'default':
      if (args.length !== 1 || typeof first !== 'string') throw argumentError(name, '需要一个默认值字符串');
      return (value) => value.trim() ? value : first;
    default: throw new Error('剪藏模板含有不支持的筛选器。');
  }
}

export function compileClipFilter(name, args = []) {
  if (!Array.isArray(args) || args.length > 2 || args.some((arg) => typeof arg === 'string' && arg.length > MAX_OUTPUT)) {
    throw new Error('剪藏筛选器参数无效或过大。');
  }
  const apply = compile(name, args);
  return (value) => {
    if (typeof value !== 'string') throw new Error('剪藏筛选器需要文本输入。');
    const result = apply(value);
    guardLength(result.length);
    return result;
  };
}
