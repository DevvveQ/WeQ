import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../../shared/router';

export type GuildOutput = inferRouterOutputs<AppRouter>['account']['guild'];
export type GuildInfo = GuildOutput['info'];
export type GuildSubchannel = GuildInfo['channels'][number];
export type GuildMembership = GuildOutput['memberships'][number];

export type SubchannelKind = 'text' | 'voice' | 'forum' | 'other';
export type PortraitRootTab = 'feed' | 'guilds';
export type PortraitGuildTab = 'channels' | 'feed';
export type PortraitChannelScreen = 'root' | 'guild' | 'subchannel' | 'search';

export function resolveSubchannelKind(type: number): SubchannelKind {
  if (type === 1) return 'text';
  if (type === 2) return 'voice';
  if (type === 7) return 'forum';
  return 'other';
}

export function subchannelKindMeta(kind: SubchannelKind): {
  shortLabel: string;
  subtitleLabel: string;
} {
  switch (kind) {
    case 'text':
      return { shortLabel: '文字', subtitleLabel: '文字子频道 · 只读' };
    case 'voice':
      return { shortLabel: '语音', subtitleLabel: '语音房间 · 只读' };
    case 'forum':
      return { shortLabel: '论坛', subtitleLabel: '论坛子频道' };
    case 'other':
      return { shortLabel: '子频道', subtitleLabel: '子频道' };
  }
}

export interface GroupedSubchannels {
  id: string;
  name: string;
  channels: GuildSubchannel[];
}

export function groupGuildSubchannels(info: GuildInfo): GroupedSubchannels[] {
  const channels = new Map(info.channels.map((channel) => [channel.id, channel]));
  const listed = new Set<string>();
  const groups: GroupedSubchannels[] = info.categories
    .map((category) => ({
      id: category.id,
      name: category.name,
      channels: category.channelIds.flatMap((id) => {
        const channel = channels.get(id);
        if (!channel || listed.has(id)) return [];
        listed.add(id);
        return [channel];
      }),
    }))
    .filter((group) => group.channels.length > 0);
  const remaining = info.channels.filter(({ id }) => !listed.has(id));
  if (remaining.length > 0) {
    groups.push({ id: 'remaining', name: '', channels: remaining });
  }
  return groups;
}

export function resolvePortraitScreen({
  searchKeyword,
  guild,
  channelId,
}: {
  searchKeyword: string;
  guild: string | undefined;
  channelId: string | undefined;
}): PortraitChannelScreen {
  if (searchKeyword) return 'search';
  if (guild && channelId) return 'subchannel';
  if (guild) return 'guild';
  return 'root';
}
