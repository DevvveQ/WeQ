// @vitest-environment node
import { expect, it } from 'vitest';
import {
  resolveFlashDraftPaths,
  flashDescOf,
} from '../src/renderer/src/im-template/template/flashComposer.shared';
import { flashTransferValiditySeconds } from '../src/shared/flash_transfer';

it('单个文件夹剥离共同根目录并作为默认标题，子目录路径保留', () => {
  const result = resolveFlashDraftPaths([
    { path: 'C:/test1/666_caidan/a.png', relativePath: 'test1/666_caidan/a.png' },
    { path: 'C:/test1/test2/test3/b.xls', relativePath: 'test1/test2/test3/b.xls' },
  ]);
  expect(result.rootFolder).toBe('test1');
  expect(result.files.map((file) => file.relativePath)).toEqual([
    '666_caidan/a.png',
    'test2/test3/b.xls',
  ]);
});

it('多个顶层文件夹或混入散文件时保留完整相对路径，不误剥离', () => {
  const multiple = resolveFlashDraftPaths([
    { path: '/a/1.txt', relativePath: 'a/1.txt' },
    { path: '/b/2.txt', relativePath: 'b/2.txt' },
  ]);
  expect(multiple.rootFolder).toBeUndefined();
  expect(multiple.files.map((file) => file.relativePath)).toEqual(['a/1.txt', 'b/2.txt']);

  const mixed = resolveFlashDraftPaths([
    { path: '/a/1.txt', relativePath: 'a/1.txt' },
    { path: '/loose.txt' },
  ]);
  expect(mixed.rootFolder).toBeUndefined();
  expect(mixed.files.map((file) => file.relativePath)).toEqual(['a/1.txt', undefined]);
});

it('有效期文案和秒数映射与抓包一致', () => {
  expect(flashTransferValiditySeconds(90)).toBe(7776000);
  expect(flashDescOf([{ size: 1 }], 1, 90)).toContain('90 天后过期');
  expect(flashDescOf([{ size: 1 }], 1)).toContain('14 天后过期');
});
