import {
  validateProviderConfig,
  type AgentLabModelConfig,
  type AgentLabProviderConfig,
} from '@weq/agentlab';
import type { AppSettings } from '@weq/service';
import {
  normalizeSharedGroupEventsPreferences,
  normalizeSharedIntentPreferences,
} from '@weq/service/shared-preferences';
import { requireBootstrap } from '../../context/app_context';

const missingChatApi = '尚未配置 API，请在「设置 → AI 配置 → API 服务」添加服务商与聊天模型';

function chatApiBlockedReason(
  providers: AgentLabProviderConfig[],
  models: AgentLabModelConfig[],
): string | null {
  const configured = providers.some((provider) => {
    try {
      validateProviderConfig(provider);
      return models.some(
        (model) =>
          model.providerId === provider.id &&
          model.id.trim() &&
          model.capabilities?.includes('chat') !== false,
      );
    } catch {
      return false;
    }
  });
  return configured ? null : missingChatApi;
}

export function aiApiStatus(settings: AppSettings) {
  const blockedReason = chatApiBlockedReason(settings.agentLab.providers, settings.agentLab.models);
  if (!blockedReason) return { blockedReason, pending: false };
  const { enabled, suggestionsEnabled, profileEnabled } = normalizeSharedIntentPreferences(
    settings.sharedPreferences.intent,
  );
  const groupEvents = normalizeSharedGroupEventsPreferences(settings.sharedPreferences.groupEvents);
  return {
    blockedReason,
    pending: enabled || suggestionsEnabled || profileEnabled || groupEvents.enabled,
  };
}

export function requireChatApi(): void {
  const agentLab = requireBootstrap().userConfig.getSetting('agentLab');
  const reason = chatApiBlockedReason(agentLab.providers, agentLab.models);
  if (reason) throw new Error(reason);
}
