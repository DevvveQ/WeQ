interface OutgoingJob {
  conversationId: string;
  previous?: string;
  state: 'queued' | 'sending' | 'failed' | 'cancelled';
  /** 成功后放行后继；文件上传等长任务不占用队列。 */
  blocking: boolean;
  run: () => Promise<void>;
}

/** 旧队列只由直接前驱成功放行；失败后新提交的消息可越过阻塞，独立接续发送。 */
export class OutgoingQueue {
  private jobs = new Map<string, OutgoingJob>();
  /** 每个会话最近一条仍会阻塞队列的任务；不阻塞的任务不登记成前驱。 */
  private tails = new Map<string, string>();

  /**
   * @param blocking 为 false 时仍等前一条阻塞任务确认成功再开始，
   *   但自己的完成不再挡住后面提交的消息（例如上传可能需要很久的文件）。
   */
  add(id: string, conversationId: string, run: () => Promise<void>, blocking = true): void {
    const previous = this.tails.get(conversationId);
    let predecessor = previous ? this.jobs.get(previous) : undefined;
    while (predecessor?.state === 'queued')
      predecessor = predecessor.previous ? this.jobs.get(predecessor.previous) : undefined;
    this.jobs.set(id, { conversationId, previous, state: 'queued', run, blocking });
    if (blocking) this.tails.set(conversationId, id);
    if (!previous || predecessor?.state === 'failed') this.start(id);
  }

  start(id: string): void {
    const job = this.jobs.get(id);
    if (!job || job.state === 'sending' || job.state === 'cancelled') return;
    job.state = 'sending';
    void job.run().then(
      () => this.settle(id, job),
      () => {
        if (this.jobs.get(id) !== job) return;
        if (job.state === 'cancelled') this.settle(id, job);
        else job.state = 'failed';
      },
    );
  }

  private settle(id: string, job: OutgoingJob) {
    if (this.jobs.get(id) !== job) return;
    this.jobs.delete(id);
    if (this.tails.get(job.conversationId) === id) this.tails.delete(job.conversationId);
    for (const [nextId, next] of this.jobs)
      if (next.previous === id && next.state === 'queued') this.start(nextId);
  }

  clear(): void {
    this.jobs.clear();
    this.tails.clear();
  }

  /**
   * 取消排队中的一条；进行中的任务只在调用方确认可取消后结清。
   *
   * 后继改接被取消条的前驱：前驱仍在发送就继续等它的回执，前驱已失败则同样等待；
   * 不会因为取消而越过前驱自动发送。
   */
  cancel(id: string, confirmed = false): boolean {
    const job = this.jobs.get(id);
    if (confirmed && job?.state === 'failed') {
      job.state = 'cancelled';
      this.settle(id, job);
      return true;
    }
    if (job?.state !== 'queued' && job?.state !== 'sending') return false;
    if (job.state === 'sending') {
      job.state = 'cancelled';
      return true;
    }
    const previous = job.previous && this.jobs.has(job.previous) ? job.previous : undefined;
    this.jobs.delete(id);
    for (const next of this.jobs.values())
      if (next.conversationId === job.conversationId && next.previous === id)
        next.previous = previous;
    if (this.tails.get(job.conversationId) === id) {
      if (previous) this.tails.set(job.conversationId, previous);
      else this.tails.delete(job.conversationId);
    }
    return true;
  }

  retain(ids: ReadonlySet<string>): void {
    for (const [id, job] of this.jobs) {
      if (ids.has(id) || job.state === 'sending') continue;
      if (job.state === 'cancelled') {
        this.settle(id, job);
        continue;
      }
      this.jobs.delete(id);
      if (this.tails.get(job.conversationId) === id) this.tails.delete(job.conversationId);
    }
  }
}

/** 文件消息可能上传很久，不占住逐条发送队列；图片、视频等仍在原队列逐条确认。 */
export function outgoingBlocksQueue(elements: readonly unknown[]): boolean {
  return !elements.some((element) => (element as { type?: string } | null)?.type === 'file');
}
