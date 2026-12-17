// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import { OutgoingQueue } from '../src/renderer/src/lib/outgoingQueue';

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('逐条发送队列', () => {
  it('确认失败后新提交的消息立即发送，不自动重试失败消息', async () => {
    const queue = new OutgoingQueue();
    const first = vi.fn().mockRejectedValue(new Error('失败'));
    const second = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    await flush();
    queue.add('b', 'chat', second);
    expect(second).toHaveBeenCalledOnce();
    await flush();
    expect(first).toHaveBeenCalledOnce();
  });

  it('越过失败和此前多条排队消息，新分支仍逐条等待回执', async () => {
    const queue = new OutgoingQueue();
    const first = vi.fn().mockRejectedValueOnce(new Error('失败')).mockResolvedValue(undefined);
    const second = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    let finish!: () => void;
    const fourth = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const fifth = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', second);
    queue.add('c', 'chat', third);
    await flush();
    queue.add('d', 'chat', fourth);
    queue.add('e', 'chat', fifth);
    expect(fourth).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    expect(fifth).not.toHaveBeenCalled();
    queue.start('d');
    finish();
    await flush();
    expect(fourth).toHaveBeenCalledOnce();
    expect(fifth).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    queue.start('a');
    await flush();
    await flush();
    expect(first).toHaveBeenCalledTimes(2);
    expect(second).toHaveBeenCalledOnce();
    expect(third).toHaveBeenCalledOnce();
    expect(fourth).toHaveBeenCalledOnce();
    expect(fifth).toHaveBeenCalledOnce();
  });

  it('前驱正在重试时，新消息等待重试结果，不越过正在发送的消息', async () => {
    const queue = new OutgoingQueue();
    let finish!: () => void;
    const first = vi
      .fn()
      .mockRejectedValueOnce(new Error('失败'))
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
    const second = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', second);
    await flush();
    queue.start('a');
    queue.add('c', 'chat', third);
    expect(second).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    finish();
    await flush();
    await flush();
    expect(second).toHaveBeenCalledOnce();
    expect(third).toHaveBeenCalledOnce();
  });

  it('前一条失败不放行，重试成功只放行直接后继', async () => {
    const queue = new OutgoingQueue();
    const first = vi.fn().mockRejectedValueOnce(new Error('失败')).mockResolvedValue(undefined);
    let finish!: () => void;
    const second = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const third = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', second);
    queue.add('c', 'chat', third);
    await flush();
    expect(second).not.toHaveBeenCalled();
    queue.start('a');
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    finish();
    await flush();
    expect(third).toHaveBeenCalledTimes(1);
  });

  it('可手动越过前驱，重复点击不重复发；不同会话互不阻塞', async () => {
    const queue = new OutgoingQueue();
    const pending = () => new Promise<void>(() => {});
    const second = vi.fn(pending);
    const third = vi.fn().mockResolvedValue(undefined);
    const other = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', pending);
    queue.add('b', 'chat', second);
    queue.add('c', 'chat', third);
    queue.add('d', 'other', other);
    queue.start('b');
    queue.start('b');
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
    expect(third).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });

  it('手动发送中间条成功后，仅放行它的后继；更早条的回执不重复发送', async () => {
    const queue = new OutgoingQueue();
    let firstFinish!: () => void;
    const second = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    queue.add(
      'a',
      'chat',
      () =>
        new Promise<void>((resolve) => {
          firstFinish = resolve;
        }),
    );
    queue.add('b', 'chat', second);
    queue.add('c', 'chat', third);
    queue.start('b');
    await flush();
    expect(third).toHaveBeenCalledOnce();
    firstFinish();
    await flush();
    expect(second).toHaveBeenCalledOnce();
    expect(third).toHaveBeenCalledOnce();
  });

  it('切账号清空后，旧回执和手动触发均不能继续旧队列', async () => {
    const queue = new OutgoingQueue();
    let finish!: () => void;
    const second = vi.fn().mockResolvedValue(undefined);
    queue.add(
      'a',
      'chat',
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    queue.add('b', 'chat', second);
    queue.clear();
    finish();
    queue.start('b');
    await flush();
    expect(second).not.toHaveBeenCalled();
  });

  it('移除失败记录释放重试任务，但不视为成功放行后继', async () => {
    const queue = new OutgoingQueue();
    const first = vi.fn().mockRejectedValue(new Error('失败'));
    const second = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', second);
    await flush();
    queue.retain(new Set(['b']));
    queue.start('a');
    expect(first).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    queue.start('b');
    await flush();
    expect(second).toHaveBeenCalledOnce();
  });

  it('取消排队中的消息不调用发送，后继改等原前驱成功', async () => {
    const queue = new OutgoingQueue();
    let finish!: () => void;
    const first = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const canceled = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', canceled);
    queue.add('c', 'chat', third);
    expect(queue.cancel('b')).toBe(true);
    expect(queue.cancel('b')).toBe(false);
    expect(canceled).not.toHaveBeenCalled();
    expect(third).not.toHaveBeenCalled();
    finish();
    await flush();
    await flush();
    expect(canceled).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledOnce();
  });

  it('只有确认可取消后才放行正在发送的任务，普通失败不能取消', async () => {
    const queue = new OutgoingQueue();
    const pending = new Promise<void>(() => {});
    queue.add('sending', 'chat', () => pending);
    queue.add('waiting', 'chat', vi.fn().mockResolvedValue(undefined));
    expect(queue.cancel('sending')).toBe(true);
    queue.add('failed', 'other', vi.fn().mockRejectedValue(new Error('失败')));
    await flush();
    expect(queue.cancel('failed')).toBe(false);
  });

  it('取消队尾后，新提交的消息仍排在未完成的前驱之后', async () => {
    const queue = new OutgoingQueue();
    let finish!: () => void;
    const first = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const canceled = vi.fn().mockResolvedValue(undefined);
    const next = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', canceled);
    expect(queue.cancel('b')).toBe(true);
    queue.add('c', 'chat', next);
    expect(next).not.toHaveBeenCalled();
    finish();
    await flush();
    await flush();
    expect(canceled).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledOnce();
  });

  it('取消中间条后，后继与新提交的消息仍逐条等待同一前驱', async () => {
    const queue = new OutgoingQueue();
    let finishFirst!: () => void;
    let finishThird!: () => void;
    const first = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishFirst = resolve;
        }),
    );
    const canceled = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishThird = resolve;
        }),
    );
    const fourth = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', canceled);
    queue.add('c', 'chat', third);
    queue.add('d', 'chat', fourth);
    expect(queue.cancel('b')).toBe(true);
    finishFirst();
    await flush();
    await flush();
    expect(third).toHaveBeenCalledOnce();
    expect(fourth).not.toHaveBeenCalled();
    finishThird();
    await flush();
    await flush();
    expect(canceled).not.toHaveBeenCalled();
    expect(fourth).toHaveBeenCalledOnce();
  });

  it('取消失败前驱后的排队条，后继要等重试成功才继续', async () => {
    const queue = new OutgoingQueue();
    const first = vi.fn().mockRejectedValueOnce(new Error('失败')).mockResolvedValue(undefined);
    const canceled = vi.fn().mockResolvedValue(undefined);
    const third = vi.fn().mockResolvedValue(undefined);
    queue.add('a', 'chat', first);
    queue.add('b', 'chat', canceled);
    queue.add('c', 'chat', third);
    await flush();
    expect(queue.cancel('b')).toBe(true);
    expect(third).not.toHaveBeenCalled();
    queue.start('a');
    await flush();
    await flush();
    expect(canceled).not.toHaveBeenCalled();
    expect(third).toHaveBeenCalledOnce();
  });
});

it('确认取消后，正在发送的任务失败也放行后继', async () => {
  const queue = new OutgoingQueue();
  let reject!: (error: Error) => void;
  const next = vi.fn().mockResolvedValue(undefined);
  queue.add(
    'sending',
    'chat',
    () =>
      new Promise<void>((_, fail) => {
        reject = fail;
      }),
  );
  queue.add('next', 'chat', next);
  expect(queue.cancel('sending', true)).toBe(true);
  reject(new Error('已取消发送'));
  await flush();
  expect(next).toHaveBeenCalledOnce();
});

it('取消的发送移除占位后仍放行后继', async () => {
  const queue = new OutgoingQueue();
  const next = vi.fn().mockResolvedValue(undefined);
  queue.add('sending', 'chat', () => new Promise<void>(() => {}));
  queue.add('next', 'chat', next);
  expect(queue.cancel('sending', true)).toBe(true);
  queue.retain(new Set(['next']));
  await flush();
  expect(next).toHaveBeenCalledOnce();
});
