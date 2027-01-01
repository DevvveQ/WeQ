import {
  collectSliceEasterEggs,
  collectSliceFiles,
  collectSliceMails,
  collectSliceMilestones,
  collectSlicePhotos,
  collectSliceQzone,
  type OnThisDayBirthdayItem,
  type OnThisDayModuleKey,
  type OnThisDayOnlineEnrichmentResponse,
  type OnThisDayPreferences,
  type OnThisDayYearSliceExt,
} from './types';

/** 汇总某张切片在当前实况拥有即可渲染的模块集，供模块筛选与懒加载判断。 */
export function availableModulesForSlice(
  slice: OnThisDayYearSliceExt | null | undefined,
  options: {
    enrichment?: OnThisDayOnlineEnrichmentResponse | null;
    responseBirthdays?: readonly OnThisDayBirthdayItem[];
    includeResponseBirthdays?: boolean;
    hasExternalConversations?: boolean;
    preferences: OnThisDayPreferences;
  },
): Set<OnThisDayModuleKey> {
  const modules = new Set<OnThisDayModuleKey>();
  if (options.hasExternalConversations) modules.add('conversations');
  if (!slice) return modules;

  if (
    collectSliceMilestones(
      slice,
      options.enrichment,
      options.responseBirthdays,
      options.includeResponseBirthdays,
    ).length > 0
  ) {
    modules.add('milestones');
  }
  if (slice.conversations.length > 0) modules.add('conversations');
  if (slice.highlights.length > 0) modules.add('highlights');
  const photos = collectSlicePhotos(slice, options.enrichment);
  if (photos.length > 0 || (slice.expiredPhotoCount ?? 0) > 0) {
    modules.add('photos');
  }
  if (options.preferences.showQzone && collectSliceQzone(slice, options.enrichment).length > 0) {
    modules.add('qzone');
  }
  if (
    options.preferences.showCollections &&
    ((slice.collections?.length ?? 0) > 0 ||
      (slice.groupEssences?.length ?? 0) > 0 ||
      (slice.groupBulletins?.length ?? 0) > 0)
  ) {
    modules.add('collections');
  }
  if (options.preferences.showFilesAndEggs) {
    const hasFiles = collectSliceFiles(slice).length > 0;
    const hasEggs = collectSliceEasterEggs(slice).length > 0;
    const hasMails =
      options.preferences.includeMail && collectSliceMails(slice, options.enrichment).length > 0;
    if (hasFiles || hasEggs || hasMails) {
      modules.add('filesAndEggs');
    }
  }
  return modules;
}
