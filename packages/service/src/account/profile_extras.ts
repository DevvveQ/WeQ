import {
  GetUserStep,
  ReportSteps,
  getProfileEnergy,
  getSignatureHistory,
  getPersonalityLabels,
  getPersonalityPhotos,
  getAnonymousQuestions,
  getEducationHistory,
  getProfileDetails,
  getProfileRegion,
  getProfileSimilarity,
  getSelfAvatarHistory,
  getSignatureLikes,
  getAnonymousQuestionDetail,
  getAnonymousComments,
  type SignatureTarget,
  type TrpcNative,
  type OidbNative,
  type YundongActivityPage,
  type YundongActivityParams,
  type YundongComposeIndex,
  type YundongComposeIndexParams,
  type YundongDayStepRecord,
  type YundongStepRecordParams,
} from '@weqbot/protocol';
import { createHash } from 'node:crypto';
import type { ContactMetricsService } from './contact_metrics';

const readers = {
  getProfileEnergy,
  getSignatureHistory,
  getPersonalityLabels,
  getPersonalityPhotos,
  getAnonymousQuestions,
  getEducationHistory,
};

export interface YundongWebQueries {
  getYundongActivityPage: (params: YundongActivityParams) => Promise<YundongActivityPage>;
  getYundongComposeIndex: (params: YundongComposeIndexParams) => Promise<YundongComposeIndex>;
  getYundongStepRecord: (params: YundongStepRecordParams) => Promise<YundongDayStepRecord[]>;
}

/** 资料扩展独立按页读取，不修改 QQ 原库或把列表塞进指标快照。 */
export class ProfileExtrasService {
  contactMetrics?: ContactMetricsService;
  private readonly inflight = new Map<string, Promise<unknown>>();
  constructor(
    private readonly nt: TrpcNative & Partial<OidbNative>,
    readonly selfUin: string,
    private readonly resolvePid: () => number,
    private readonly read: typeof readers & {
      getUserStep?: typeof GetUserStep.invoke;
      reportSteps?: typeof ReportSteps.invoke;
      getSelfAvatarHistory?: typeof getSelfAvatarHistory;
      getProfileDetails?: typeof getProfileDetails;
      getProfileRegion?: typeof getProfileRegion;
      getProfileSimilarity?: typeof getProfileSimilarity;
      getSignatureLikes?: typeof getSignatureLikes;
      getAnonymousQuestionDetail?: typeof getAnonymousQuestionDetail;
      getAnonymousComments?: typeof getAnonymousComments;
    } = readers,
    private readonly yundong?: YundongWebQueries,
  ) {}

  private reportingSteps = false;
  sports(uin: string) {
    return this.query(`sports:${uin}`, async (pid) => ({
      ...(await (this.read.getUserStep ?? GetUserStep.invoke)(this.nt, pid, { uin })),
      targetUin: uin,
    }));
  }
  private requireYundong(): YundongWebQueries {
    if (!this.yundong) throw new Error('QQ 运动查询不可用');
    return this.yundong;
  }
  yundongActivity(uin: string, date?: string) {
    return this.query(`yundong-activity:${uin}:${date ?? ''}`, async () => ({
      ...(await this.requireYundong().getYundongActivityPage({
        targetUin: uin,
        ...(date ? { date } : {}),
      })),
      targetUin: uin,
    }));
  }
  yundongRecords(uin: string, beginDate: string, endDate: string) {
    return this.query(`yundong-records:${uin}:${beginDate}:${endDate}`, async () => ({
      targetUin: uin,
      records: await this.requireYundong().getYundongStepRecord({
        targetUin: uin,
        beginDate,
        endDate,
      }),
    }));
  }
  yundongIndex(params: YundongComposeIndexParams = {}) {
    const key =
      params.date ?? (params.timestamp !== undefined ? String(params.timestamp) : 'today');
    return this.query(`yundong-index:${key}`, async () => ({
      ...(await this.requireYundong().getYundongComposeIndex(params)),
      targetUin: this.selfUin,
    }));
  }
  async reportSteps(steps: number) {
    if (!Number.isInteger(steps) || steps < 0 || steps > 0xffffffff)
      throw new Error('步数必须是 0 至 4294967295 的整数');
    if (this.reportingSteps) throw new Error('正在上报步数，请稍候');
    const pid = this.resolvePid();
    this.reportingSteps = true;
    try {
      await (this.read.reportSteps ?? ReportSteps.invoke)(this.nt, pid, {
        data: [{ time: Math.floor(Date.now() / 1000), steps }],
        model: 'WeQ',
        // 使用本应用的账号派生标识，不收集或复用手机 IMEI。
        imei: createHash('sha256').update(`weq-sports:${this.selfUin}`).digest('hex'),
      });
      if (this.resolvePid() !== pid) throw new Error('QQ 运行时已切换，请重新查询步数');
      return { targetUin: this.selfUin, state: 'accepted' as const };
    } finally {
      this.reportingSteps = false;
    }
  }

  private async query<T>(
    key: string,
    fetch: (pid: number) => Promise<T>,
    priority = 0,
  ): Promise<T> {
    const pid = this.resolvePid();
    const current = () => {
      if (this.resolvePid() !== pid) throw new Error('账号或 QQ 进程已切换，请重新读取资料');
    };
    const run = async () => {
      current();
      const value = await fetch(pid);
      current();
      return value;
    };
    let task = this.inflight.get(key) as Promise<T> | undefined;
    if (!task) {
      task = this.contactMetrics
        ? this.contactMetrics.schedule(`profile-extras:${key}`, run, priority)
        : run();
      this.inflight.set(key, task);
      void task
        .finally(() => {
          if (this.inflight.get(key) === task) this.inflight.delete(key);
        })
        .catch(() => {});
    }
    const value = await task;
    current();
    return value;
  }

  async energy(uin: string, priority = 0) {
    try {
      const result = await this.query(
        `energy:${uin}`,
        (pid) => this.read.getProfileEnergy(this.nt, pid, uin),
        priority,
      );
      await this.contactMetrics?.project(`friend:${uin}`, { energy: result.score });
      return result;
    } catch (error) {
      await this.contactMetrics?.failed(`friend:${uin}`, 'energy', error);
      throw error;
    }
  }
  async details(uin: string, priority = 0) {
    try {
      const result = await this.query(
        `details:${uin}`,
        (pid) => (this.read.getProfileDetails ?? getProfileDetails)(this.nt, pid, uin),
        priority,
      );
      await this.contactMetrics?.project(`friend:${uin}`, { profileDetails: 1 });
      return result;
    } catch (error) {
      await this.contactMetrics?.failed(`friend:${uin}`, 'profileDetails', error);
      throw error;
    }
  }
  region(uin: string) {
    return this.query(`region:${uin}`, (pid) => {
      const send = this.nt.sendOidbPacket;
      if (!send) throw new Error('当前原生模块不支持所在地读取');
      return (this.read.getProfileRegion ?? getProfileRegion)(
        { sendOidbPacket: send.bind(this.nt) },
        pid,
        uin,
      );
    });
  }
  similarity(uin: string) {
    return this.query(`similarity:${uin}`, (pid) =>
      (this.read.getProfileSimilarity ?? getProfileSimilarity)(this.nt, pid, this.selfUin, uin),
    );
  }
  avatarHistory(before?: number) {
    return this.query(`self-avatars:${before ?? ''}`, async (pid) => ({
      ...(await (this.read.getSelfAvatarHistory ?? getSelfAvatarHistory)(this.nt, pid, before)),
      targetUin: this.selfUin,
    }));
  }
  async educationHistory(uin: string, priority = 0) {
    try {
      const result = await this.query(
        `education:${uin}`,
        (pid) => this.read.getEducationHistory(this.nt, pid, uin),
        priority,
      );
      const schools = [
        ...new Set(
          result.items
            .filter((item) => uin === this.selfUin || item.hidden !== 1)
            .map((item) => item.schoolName?.trim())
            .filter((name): name is string => Boolean(name)),
        ),
      ];
      await this.contactMetrics?.project(`friend:${uin}`, { schools });
      return result;
    } catch (error) {
      await this.contactMetrics?.failed(`friend:${uin}`, 'schools', error);
      throw error;
    }
  }
  signatureHistory(uin: string, before?: number) {
    return this.query(`signatures:${uin}:${before ?? ''}`, (pid) =>
      this.read.getSignatureHistory(this.nt, pid, uin, before),
    );
  }
  signatureLikes(uin: string, signature: SignatureTarget, cursor?: string) {
    return this.query(
      `signature-likes:${uin}:${signature.id}:${signature.createdAt}:${cursor ?? ''}`,
      (pid) =>
        (this.read.getSignatureLikes ?? getSignatureLikes)(this.nt, pid, uin, signature, cursor),
    );
  }
  anonymousDetail(uin: string, questionId: string, askedAt: number) {
    return this.query(`question:${uin}:${questionId}:${askedAt}`, (pid) =>
      (this.read.getAnonymousQuestionDetail ?? getAnonymousQuestionDetail)(
        this.nt,
        pid,
        uin,
        questionId,
        askedAt,
      ),
    );
  }
  anonymousComments(uin: string, questionId: string, cursor?: string) {
    return this.query(`question-comments:${uin}:${questionId}:${cursor ?? ''}`, (pid) =>
      (this.read.getAnonymousComments ?? getAnonymousComments)(
        this.nt,
        pid,
        uin,
        questionId,
        cursor,
      ),
    );
  }
  personalityLabels(uin: string) {
    return this.query(`labels:${uin}`, (pid) => this.read.getPersonalityLabels(this.nt, pid, uin));
  }
  personalityPhotos(uin: string, labelId: string, cursor?: string) {
    return this.query(`photos:${uin}:${labelId}:${cursor ?? ''}`, (pid) =>
      this.read.getPersonalityPhotos(this.nt, pid, uin, labelId, cursor),
    );
  }
  anonymousQuestions(uin: string, filter: 'all' | 'answered', cursor?: string) {
    const effective = uin === this.selfUin ? filter : 'answered';
    return this.query(`questions:${uin}:${effective}:${cursor ?? ''}`, (pid) =>
      this.read.getAnonymousQuestions(this.nt, pid, uin, effective, cursor),
    );
  }
}
