import { Storage } from 'happy-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  GROUP_TODO_HISTORY_CHANGED,
  groupTodoHistoryKey,
  groupTodoStates,
  mergeGroupTodoHistory,
  mergeGroupTodoSources,
  readGroupTodoHistory,
  saveGroupTodoHistory,
} from '../src/renderer/src/lib/groupTodoHistory';

describe('已完成群待办记录', () => {
  it('在线只返回部分横幅时保留本地待办，同一序号采用在线状态且不重复', () => {
    const local = { sequence: '123', sourceId: '123_1', text: '本地摘要', completed: false };
    const online = { ...local, sourceId: '123_-1', text: '在线正文', completed: true };
    const other = { sequence: '456', text: '仅本地待办' };
    expect(mergeGroupTodoSources([local, other], [online])).toEqual([online, other]);
    expect(mergeGroupTodoSources([local], [])).toEqual([local]);
  });
  const done = {
    sourceId: '123_1',
    sequence: '123',
    text: '已完成事项',
    completed: true,
    updatedAt: 10,
  };
  it('完成后横幅缺席仍保留，旧的待完成快照不会覆盖已确认完成', () => {
    expect(mergeGroupTodoHistory([], [done])).toEqual([done]);
    expect(mergeGroupTodoHistory([{ ...done, completed: false, updatedAt: 9 }], [done])).toEqual([
      done,
    ]);
    expect(mergeGroupTodoHistory([done], [done])).toHaveLength(1);
    expect(
      mergeGroupTodoHistory([{ ...done, completed: false, updatedAt: 11 }], [done])[0]?.completed,
    ).toBe(false);
  });
  it('按账号、数据源及群隔离，保存后重新读取只恢复合法完成项', () => {
    const storage = new Storage();
    const key = groupTodoHistoryKey('10001', 'source-a', 123);
    saveGroupTodoHistory(
      key,
      [done, { ...done, sequence: '456', sourceId: '456_1', completed: false }],
      storage,
    );
    expect(readGroupTodoHistory(key, storage)).toEqual([done]);
    for (const other of [
      groupTodoHistoryKey('20002', 'source-a', 123),
      groupTodoHistoryKey('10001', 'source-b', 123),
      groupTodoHistoryKey('10001', 'source-a', 456),
    ])
      expect(readGroupTodoHistory(other, storage)).toEqual([]);
    storage.setItem(key, '[{"completed":true,"sequence":123,"text":"坏记录"}]');
    expect(readGroupTodoHistory(key, storage)).toEqual([]);
    storage.setItem(key, '{bad');
    expect(readGroupTodoHistory(key, storage)).toEqual([]);
  });
  it('按消息序号汇总待办状态，不同 sourceId 的旧未完成记录不覆盖完成态', () => {
    expect(
      groupTodoStates([
        { sequence: '', text: '缺序号', completed: false },
        { sequence: '10', sourceId: '10_1', text: '本地进行中', completed: false, updatedAt: 5 },
        { sequence: '10', sourceId: '10_-1', text: '在线已完成', completed: true, updatedAt: 5 },
        { sequence: '20', sourceId: '20_1', text: '旧完成', completed: true, updatedAt: 8 },
        { sequence: '20', sourceId: '20_2', text: '重新设待办', completed: false, updatedAt: 12 },
        { sequence: '30', text: '进行中' },
      ]),
    ).toEqual({
      '10': 'completed',
      '20': 'active',
      '30': 'active',
    });
  });
  it('写入默认 localStorage 时通知同页监听者，自定义 storage 不派发全局事件', () => {
    const defaultStorage = new Storage();
    vi.stubGlobal('localStorage', defaultStorage);
    let events = 0;
    const onChange = () => {
      events += 1;
    };
    window.addEventListener(GROUP_TODO_HISTORY_CHANGED, onChange);
    try {
      saveGroupTodoHistory('custom-key', [done], new Storage());
      expect(events).toBe(0);
      saveGroupTodoHistory('local-key', [done]);
      expect(events).toBe(1);
    } finally {
      window.removeEventListener(GROUP_TODO_HISTORY_CHANGED, onChange);
      vi.unstubAllGlobals();
    }
  });
  it('写入失败交由界面明确提示，不冒称记录已持久化', () => {
    expect(() =>
      saveGroupTodoHistory('key', [done], {
        setItem: () => {
          throw new Error('quota');
        },
      }),
    ).toThrow('quota');
  });
});
