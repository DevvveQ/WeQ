/**
 * `account.groupEvents.*` / `settings.groupEvents.*` — 群聊事件整理与群友出演漫画。
 *
 * 薄壳：配置、状态、分析、漫画都在 {@link GroupEventsService}（`@weq/service`）。
 * 仅群聊可用；私聊不展示入口。
 */
import { observable } from '@trpc/server/observable';
import { z } from 'zod/v3';
import { OperationError } from '@weq/service';
import {
  COMIC_IMAGE_SIZES,
  COMIC_STYLE_IDS,
  GROUP_EVENTS_ANALYSIS_MODES,
  GROUP_EVENTS_TUNING,
  GROUP_EVENTS_TUNING_KEYS,
  normalizeGroupEventsConfig,
  type GroupEventsStatus,
  type GroupEventsJobSnapshot,
} from '@weq/service';
import { normalizeSharedGroupEventsPreferences } from '@weq/service/shared-preferences';
import { agentLabModelSelectionSchema } from '../../../shared/agentlab_model_selection';
import { getAppContext, requireBootstrap, type AccountServices } from '../../context/app_context';
import { procedure, router } from '../trpc';

function requireServices(): AccountServices {
  const ctx = getAppContext();
  if (!ctx.services) {
    throw new OperationError(
      'No account session open — call bootstrap.openAccount first.',
      'expected',
    );
  }
  return ctx.services;
}

const groupIdSchema = z.string().regex(/^\d{1,20}$/, '群号无效');

const tuningPatchShape = Object.fromEntries(
  GROUP_EVENTS_TUNING_KEYS.map((key) => {
    const rule = GROUP_EVENTS_TUNING[key];
    const base = z.number().finite().min(rule.min).max(rule.max);
    return [key, ('step' in rule ? base : base.int()).optional()];
  }),
) as {
  [K in (typeof GROUP_EVENTS_TUNING_KEYS)[number]]: z.ZodOptional<z.ZodNumber>;
};

const configPatchSchema = z.object({
  enabled: z.boolean().optional(),
  analysisMode: z.enum(GROUP_EVENTS_ANALYSIS_MODES).optional(),
  textProviderRef: agentLabModelSelectionSchema.nullable().optional(),
  textReasoningEffort: z.string().max(64).optional(),
  imageProviderRef: agentLabModelSelectionSchema.nullable().optional(),
  defaultAutoAnalyze: z.boolean().optional(),
  defaultCollectQuotes: z.boolean().optional(),
  defaultAutoComic: z.boolean().optional(),
  comicStyle: z.enum(COMIC_STYLE_IDS).optional(),
  customStylePrompt: z.string().max(300).optional(),
  comicImageSize: z.enum(COMIC_IMAGE_SIZES).optional(),
  ...tuningPatchShape,
});

const groupSettingsSchema = z.object({
  enabled: z.boolean().nullable().optional(),
  autoAnalyze: z.boolean().nullable().optional(),
  autoComic: z.boolean().nullable().optional(),
  collectQuotes: z.boolean().nullable().optional(),
});

const comicRequestSchema = z.object({
  from: z.number().int().nonnegative(),
  to: z.number().int().positive(),
  eventIds: z.array(z.string().min(1).max(128)).min(1).max(20),
  style: z.enum(COMIC_STYLE_IDS).optional(),
  customStyle: z.string().max(300).optional(),
  anonymous: z.boolean().optional(),
  extraPrompt: z.string().max(600).optional(),
  characterDescriptions: z.record(z.string().max(8), z.string().max(400)).optional(),
});

export function sharedGroupEventsStatus(): GroupEventsStatus {
  const context = getAppContext();
  if (context.services) return context.services.groupEvents.getStatus();
  const boot = requireBootstrap();
  const config = normalizeSharedGroupEventsPreferences(
    boot.userConfig.getSharedPreference('groupEvents'),
  );
  const available = (ref: typeof config.textProviderRef | null) => {
    try {
      if (!ref) return false;
      boot.agentLabConfig.resolveEndpoint(ref, 'chat');
      return true;
    } catch {
      return false;
    }
  };
  const imageAvailable = (ref: typeof config.imageProviderRef | null) => {
    try {
      if (!ref) return false;
      boot.agentLabConfig.resolveEndpoint(ref, 'image');
      return true;
    } catch {
      return false;
    }
  };
  return {
    ...config,
    groupOverrides: {},
    textConfigured: available(config.textProviderRef),
    imageConfigured: imageAvailable(config.imageProviderRef),
    comicDefaultAnonymous: boot.userConfig.getSettings().aiPrivacy.comicDefaultAnonymous,
  };
}

export const groupEventsFeatureProcedures = {
  /** 全局配置与模型可用性（设置页使用，不依赖账号）。 */
  getStatus: procedure.query(() => sharedGroupEventsStatus()),

  setConfig: procedure.input(configPatchSchema).mutation(async ({ input }) => {
    const { textProviderRef, imageProviderRef, ...rest } = input;
    const patch = {
      ...rest,
      ...(textProviderRef !== undefined
        ? { textProviderRef: textProviderRef ?? { useDefault: true as const } }
        : {}),
      ...(imageProviderRef !== undefined
        ? { imageProviderRef: imageProviderRef ?? { useDefault: true as const } }
        : {}),
    };
    const services = getAppContext().services;
    if (services) return services.groupEvents.setConfig(patch);
    const owner = requireBootstrap().userConfig;
    const next = normalizeGroupEventsConfig({
      ...normalizeSharedGroupEventsPreferences(owner.getSharedPreference('groupEvents')),
      ...patch,
    });
    const { groupOverrides: _rules, ...shared } = next;
    owner.patchSharedPreference('groupEvents', shared);
    return sharedGroupEventsStatus();
  }),

  /** 群聊事件状态：设置、事件、漫画、检查时间、进度。 */
  getGroupSettings: procedure.input(z.object({ groupId: groupIdSchema })).query(({ input }) => {
    const service = requireServices().groupEvents;
    const status = service.getStatus();
    return {
      settings: service.getGroupSettings(input.groupId),
      overrides: service.getGroupSettingOverrides(input.groupId),
      globalDefaults: {
        enabled: status.enabled,
        autoAnalyze: status.defaultAutoAnalyze,
        autoComic: status.defaultAutoComic,
        collectQuotes: status.defaultCollectQuotes,
      },
      textConfigured: status.textConfigured,
      imageConfigured: status.imageConfigured,
      analysisMode: status.analysisMode,
      autoCheckIntervalHours: status.autoCheckIntervalHours,
      firstWindowHours: status.firstWindowHours,
      summary: service.getGroupSummary(input.groupId),
    };
  }),

  getGroupState: procedure
    .input(z.object({ groupId: groupIdSchema }))
    .query(({ input }) => requireServices().groupEvents.getGroupState(input.groupId)),

  /** 群会话设置：总开关、自动整理、自动生成漫画（按账号和群隔离）。 */
  setGroupSettings: procedure
    .input(z.object({ groupId: groupIdSchema, patch: groupSettingsSchema }))
    .mutation(({ input }) =>
      requireServices().groupEvents.setGroupSettings(input.groupId, input.patch),
    ),

  /** 进入已启用群时检查是否到期；不阻塞界面。 */
  onEnterGroup: procedure
    .input(z.object({ groupId: groupIdSchema }))
    .mutation(({ input }) => requireServices().groupEvents.onEnterGroup(input.groupId)),

  /** 手动重新整理指定时间范围（忽略间隔，成功后替换对应范围）。 */
  reanalyze: procedure
    .input(
      z.object({
        groupId: groupIdSchema,
        from: z.number().int().nonnegative(),
        to: z.number().int().positive(),
      }),
    )
    .mutation(({ input }) =>
      requireServices().groupEvents.reanalyze(input.groupId, { from: input.from, to: input.to }),
    ),

  cancel: procedure
    .input(z.object({ groupId: groupIdSchema }))
    .mutation(({ input }) => requireServices().groupEvents.cancel(input.groupId)),

  retry: procedure
    .input(z.object({ groupId: groupIdSchema }))
    .mutation(({ input }) => requireServices().groupEvents.retry(input.groupId)),

  dismissLastFailed: procedure
    .input(z.object({ groupId: groupIdSchema }))
    .mutation(({ input }) => requireServices().groupEvents.dismissLastFailed(input.groupId)),

  deleteEvent: procedure
    .input(z.object({ groupId: groupIdSchema, eventId: z.string().min(1).max(128) }))
    .mutation(({ input }) =>
      requireServices().groupEvents.deleteEvent(input.groupId, input.eventId),
    ),

  deleteQuote: procedure
    .input(z.object({ groupId: groupIdSchema, quoteId: z.string().min(1).max(128) }))
    .mutation(({ input }) =>
      requireServices().groupEvents.deleteQuote(input.groupId, input.quoteId),
    ),

  /** 生成前准备角色表与选中事件片段（不请求模型）。 */
  prepareComic: procedure
    .input(
      z.object({
        groupId: groupIdSchema,
        from: z.number().int().nonnegative(),
        to: z.number().int().positive(),
        eventIds: z.array(z.string().min(1).max(128)).min(1).max(20),
        anonymous: z.boolean().optional(),
      }),
    )
    .mutation(({ input }) =>
      requireServices().groupEvents.prepareComic(input.groupId, {
        from: input.from,
        to: input.to,
        eventIds: input.eventIds,
        anonymous: input.anonymous,
      }),
    ),

  generateComic: procedure
    .input(z.object({ groupId: groupIdSchema, request: comicRequestSchema }))
    .mutation(({ input }) =>
      requireServices().groupEvents.generateComic(input.groupId, input.request),
    ),

  retryComic: procedure
    .input(z.object({ groupId: groupIdSchema, comicId: z.string().min(1).max(128) }))
    .mutation(({ input }) =>
      requireServices().groupEvents.retryComic(input.groupId, input.comicId),
    ),

  deleteComic: procedure
    .input(z.object({ groupId: groupIdSchema, comicId: z.string().min(1).max(128) }))
    .mutation(({ input }) =>
      requireServices().groupEvents.deleteComic(input.groupId, input.comicId),
    ),

  getComicImage: procedure
    .input(z.object({ groupId: groupIdSchema, comicId: z.string().min(1).max(128) }))
    .query(({ input }) =>
      requireServices().groupEvents.getComicImage(input.groupId, input.comicId),
    ),

  locateSource: procedure
    .input(
      z.object({
        groupId: groupIdSchema,
        messageId: z.string().min(1).max(256),
      }),
    )
    .query(({ input }) =>
      requireServices().groupEvents.locateSource(input.groupId, input.messageId),
    ),

  onJob: procedure
    .input(z.object({ groupId: groupIdSchema.optional() }).optional())
    .subscription(({ input }) => {
      return observable<GroupEventsJobSnapshot>((emit) => {
        const services = requireServices();
        return services.groupEvents.onJob((job) => {
          if (input?.groupId && job.groupId !== input.groupId) return;
          emit.next(job);
        });
      });
    }),
};

export const groupEventsRouter = router(groupEventsFeatureProcedures);
