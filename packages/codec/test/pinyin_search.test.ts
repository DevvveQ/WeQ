import { describe, expect, it } from 'vitest';
import {
  clearPinyinSearchCache,
  compilePinyinText,
  createPinyinMatcher,
} from '../src/pinyin_search';

describe('名称拼音匹配', () => {
  it.each([
    '厦门dx',
    'xm大学',
    '厦门 daxue',
    'x门大学',
    'xmdaxue',
    'xiamendx',
    '厦m大xue',
    '厦门dax',
  ])('按逐字规则匹配 %s 并高亮原文', (query) => {
    const matcher = createPinyinMatcher(query)!;
    expect(matcher.test('厦门大学')).toBe(true);
    expect(matcher.rank('厦门大学')).toBe(1.5);
    expect(matcher.findRanges('🌊 厦门大学、厦门大学')).toEqual([
      [3, 7],
      [8, 12],
    ]);
  });

  it('在同一名称内连续匹配，只允许末尾音节输入全拼前缀', () => {
    expect(createPinyinMatcher('xi门dx')?.test('厦门大学')).toBe(false);
    const matcher = createPinyinMatcher('厦门dx')!;
    expect(matcher.test('厦门', '大学')).toBe(false);
    expect(matcher.test('厦门某大学')).toBe(false);
    expect(matcher.test('厦门-大学')).toBe(false);
  });

  it('保留输入单个字母的行为，以及相同起点取较长的高亮', () => {
    expect(createPinyinMatcher('x')).toBeUndefined();
    expect(createPinyinMatcher('厦门')).toBeUndefined();
    expect(createPinyinMatcher('sh')?.findRanges('上海')).toEqual([[0, 2]]);
  });

  it('预计算结构与字符串接口在多音字、混合输入及首选名加分上完全等价，并缓存标准读音', () => {
    clearPinyinSearchCache();
    const candidates = [
      '厦门大学',
      '重庆火锅',
      '长城汽车',
      '银行账单',
      '音乐播放器',
      '绿色植物',
      'Alice Wang',
      '上海交通大学 2026',
      '🌊 厦门 大学',
    ];
    const queries = [
      'xmdx',
      'xiamendx',
      '厦门dx',
      'cqhg',
      'chongqing',
      'zhongqing',
      'changcheng',
      'zhangcheng',
      'yinhang',
      'yinxing',
      'yinyue',
      'yinle',
      'lvse',
      'lüse',
      'shjt',
      'zznotfound',
    ];
    const compiled = candidates.map((name) => compilePinyinText(name));
    for (const q of queries) {
      const matcher = createPinyinMatcher(q)!;
      for (let i = 0; i < candidates.length; i++) {
        const name = candidates[i]!;
        const token = compiled[i]!;
        expect(matcher.testCompiled(token)).toBe(matcher.test(name));
        expect(matcher.rankCompiled(token)).toBe(matcher.rank(name));
        const otherIdx = (i + 1) % candidates.length;
        expect(matcher.rankCompiledWithPreferredName(token, compiled[otherIdx])).toBe(
          matcher.rankWithPreferredName(name, candidates[otherIdx]!),
        );
      }
    }
    // 多音字「重庆火锅」在首次 rank 后应缓存在 compiled.standardParts 上。
    const cq = compilePinyinText('重庆火锅');
    expect(cq.hasAlternateReadings).toBe(true);
    expect(cq.standardParts).not.toBeNull();
    const cachedRef = cq.standardParts;
    expect(createPinyinMatcher('chongqing')!.rankCompiled(cq)).toBe(1.5);
    expect(createPinyinMatcher('zhongqing')!.rankCompiled(cq)).toBe(1);
    expect(cq.standardParts).toBe(cachedRef);
  });
});
