// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { migrateReaderPositions, readerIndex, readerPositionKey, storeReaderIndex } from '../reader-position';
import { pathAfterRelocation } from '../vault-paths';

it('移动目录时把 PDF/EPUB 阅读位置迁到新路径，保留其他知识库和同前缀的资料', () => {
  const key = readerPositionKey;
  const book = '来源/研究/书.epub';
  const pdf = '来源/研究/论文.pdf';
  storeReaderIndex(key('vault', book), 7);
  storeReaderIndex(key('vault', pdf), 19);
  storeReaderIndex(key('vault', '来源/研究备份/书.epub'), 2);
  storeReaderIndex(key('other', book), 4);
  storeReaderIndex(key('vault', '存档/研究/论文.pdf'), 3);

  const move = (path: string) => pathAfterRelocation(path, '来源/研究', '存档/研究', true);
  migrateReaderPositions('vault', move);
  migrateReaderPositions('vault', move);

  expect(readerIndex(key('vault', '存档/研究/书.epub'), null, 'chapter', 30)).toBe(7);
  expect(readerIndex(key('vault', '存档/研究/论文.pdf'), null, 'page', 30)).toBe(19);
  expect(readerIndex(key('vault', pdf), null, 'page', 30)).toBe(1);
  expect(readerIndex(key('other', book), null, 'chapter', 30)).toBe(4);
  expect(readerIndex(key('vault', '来源/研究备份/书.epub'), null, 'chapter', 30)).toBe(2);
  localStorage.clear();
});
