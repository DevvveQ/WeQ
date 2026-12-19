import type { AgentLabModelCapability } from '@weq/agentlab';
import { isDefaultModelSelection } from '@weq/agentlab/model-selection';
import type { AgentLabModelSelection } from '@weq/agentlab/model-selection';
import { trpc } from '../../trpc/client';
import { useTabActive } from '../RetainedTabs.shared';

/** 读取供应商与独立模型集合，供各设置页按引用查找模型。 */
export function useConversationModels() {
  const active = useTabActive();
  const providers = trpc.bootstrap.listAgentLabProviders.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const models = trpc.bootstrap.listAgentLabModels.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const defaults = trpc.bootstrap.getAgentLabDefaultModel.useQuery(undefined, {
    enabled: active,
    refetchOnWindowFocus: false,
  });
  const findModel = (
    model: AgentLabModelSelection | null | undefined,
    capability: AgentLabModelCapability = 'chat',
  ) => {
    const ref = !model || isDefaultModelSelection(model) ? defaults.data?.ref : model;
    return (
      ref &&
      models.data?.find(
        (item) =>
          item.providerId === ref.providerId &&
          item.id === ref.model &&
          item.capabilities?.includes(capability) !== false,
      )
    );
  };
  return { providers, models, findModel };
}

/** 按能力过滤后的模型集合，带供应商名用于展示。 */
export function modelsByCapability(
  providers: readonly { id: string; name: string }[] | undefined,
  models:
    | readonly { providerId: string; id: string; label?: string; capabilities: string[] }[]
    | undefined,
  capability: AgentLabModelCapability = 'chat',
) {
  const names = new Map((providers ?? []).map((provider) => [provider.id, provider.name]));
  return (models ?? [])
    .filter((model) => model.capabilities.includes(capability))
    .map((model) => ({
      providerId: model.providerId,
      model: model.id,
      label: model.label || model.id,
      providerName: names.get(model.providerId) ?? model.providerId,
    }));
}
