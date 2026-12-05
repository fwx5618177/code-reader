import { DOCUMENT_EXTENSIONS } from '@code-reader/reading-formats/document-extensions';
import { normalizeVaultPath } from '@code-reader/reading-formats/vault-path';

const editableExtensions = new Set(Object.values(DOCUMENT_EXTENSIONS).flat());
const extension = (path: string): string => {
  const name = fileName(path);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot).toLowerCase() : '';
};
const editableExtension = (path: string) => {
  const value = extension(path);
  return editableExtensions.has(value) ? value : '';
};

export const isMarkdown = (path: string): boolean => DOCUMENT_EXTENSIONS.markdown.includes(extension(path));
export const isLatex = (path: string): boolean => DOCUMENT_EXTENSIONS.latex.includes(extension(path));
export const fileName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
export const folderName = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
export const noteTitle = (path: string): string => {
  const name = fileName(path);
  return name.slice(0, name.length - editableExtension(name).length);
};

function normalize(path: string): string | null {
  return /[\\\u0000]/.test(path) ? null : normalizeVaultPath(path);
}

export const pathKey = (path: string): string => path.normalize('NFC').toLowerCase();

export function resolveNoteLink(target: string, origin: string, files: readonly string[]): string | undefined {
  return resolveFileLink(target, origin, files, editableExtension);
}

export function createNoteLinkResolver(files: readonly string[]) {
  return createFileLinkResolver(files, editableExtension);
}

export function createFileLinkResolver(files: readonly string[], extensionOf: (path: string) => string) {
  const tables = Array.from({ length: 4 }, () => ({
    exact: new Map<string, string | null>(),
    folded: new Map<string, string | null>(),
  }));
  const add = (map: Map<string, string | null>, key: string, path: string) => {
    map.set(key, map.has(key) ? null : path);
  };
  for (const path of files) {
    const stem = path.slice(0, path.length - extensionOf(path).length);
    const values = [path, fileName(path), stem, fileName(stem)];
    for (const [index, value] of values.entries()) {
      const table = tables[index]!;
      add(table.exact, value.normalize('NFC'), path);
      add(table.folded, pathKey(value), path);
    }
  }
  return (target: string, origin: string) => resolveLink(target, origin, extensionOf, (value, basename, explicit) => {
    const table = tables[(explicit ? 0 : 2) + Number(basename)]!;
    const exact = table.exact.get(value.normalize('NFC'));
    return (exact === undefined ? table.folded.get(pathKey(value)) : exact) ?? undefined;
  });
}

export function resolveFileLink(target: string, origin: string, files: readonly string[], extensionOf: (path: string) => string): string | undefined {
  return resolveLink(target, origin, extensionOf, (value, basenameOnly, explicit) => {
    const key = value.normalize('NFC');
    const foldedKey = key.toLowerCase();
    const exact: string[] = [];
    const folded: string[] = [];
    for (const file of files) {
      const path = basenameOnly ? fileName(file) : file;
      const stem = explicit ? path : path.slice(0, path.length - extensionOf(path).length);
      const candidate = stem.normalize('NFC');
      if (candidate === key) exact.push(file);
      if (candidate.toLowerCase() === foldedKey) folded.push(file);
    }
    const found = exact.length > 0 ? exact : folded;
    return found.length === 1 ? found[0] : undefined;
  });
}

export function decodeVaultAddress(target: string): string {
  try { return decodeURIComponent(target); } catch { return target; }
}

function resolveLink(target: string, origin: string, extensionOf: (path: string) => string,
  matches: (value: string, basenameOnly: boolean, explicit: boolean) => string | undefined): string | undefined {
  if (!target) return origin || undefined;
  const decoded = decodeVaultAddress(target);
  if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(decoded)) return undefined;
  const explicit = Boolean(extensionOf(decoded));
  const directory = folderName(origin);
  const absolute = decoded.startsWith('/');
  const relative = /^\.{1,2}\//.test(decoded);
  const parent = directory ? `${directory}/` : '';
  const candidates = absolute ? [normalize(decoded)] : relative ? [normalize(parent + decoded)]
    : decoded.includes('/') ? [normalize(decoded), normalize(parent + decoded)] : [normalize(parent + decoded)];
  for (const path of candidates) {
    if (!path) continue;
    const matched = matches(path, false, explicit);
    if (matched) return matched;
  }
  return absolute || relative || decoded.includes('/') ? undefined : matches(decoded, true, explicit);
}

export function titleAsPath(title: string, origin: string, suffix: '.md' | '.tex' | '.canvas' | '.base' = '.md'): string | undefined {
  const clean = validName(title);
  if (!clean) return undefined;
  const leaf = extension(clean) === suffix ? clean : `${clean}${suffix}`;
  return inDirectory(folderName(origin), leaf);
}

function validName(name: string): string | undefined {
  const clean = name.trim().normalize('NFC');
  return !clean || clean.startsWith('.') || /[\\/:*?"<>|\u0000-\u001f]/.test(clean) || /[ .]$/.test(clean) ? undefined : clean;
}

function inDirectory(directory: string, leaf: string): string {
  return directory ? `${directory}/${leaf}` : leaf;
}

export function directoryPath(parent: string, name: string): string | undefined {
  const leaf = validName(name);
  return leaf && inDirectory(parent, leaf);
}

export function relocatedPath(path: string, action: { rename: string } | { directory: string }): string | undefined {
  const leaf = fileName(path);
  if ('directory' in action) return inDirectory(action.directory, leaf);
  const suffix = leaf.slice(leaf.lastIndexOf('.'));
  const entered = action.rename.trim();
  const stem = validName(entered.toLowerCase().endsWith(suffix.toLowerCase()) ? entered.slice(0, -suffix.length) : entered);
  return stem && inDirectory(folderName(path), `${stem}${suffix}`);
}

export function isAtOrBelow(path: string, directory: string): boolean {
  return path === directory || Boolean(directory && path.startsWith(`${directory}/`));
}

export function pathAfterRelocation(path: string, from: string, to: string, directory: boolean): string {
  return ((directory && isAtOrBelow(path, from)) || path === from) ? to + path.slice(from.length) : path;
}

export function relocatedDirectoryPath(path: string, action: { rename: string } | { directory: string }): string | undefined {
  if (!path) return undefined;
  if ('rename' in action) return directoryPath(folderName(path), action.rename);
  return isAtOrBelow(action.directory, path) ? undefined : inDirectory(action.directory, fileName(path));
}
