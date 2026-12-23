import type { NotificationEvents } from '@weq/service/notification-settings';

type Channels = NotificationEvents['directMessage'];

export function messageChannels(channels: Channels, focused: boolean): Channels {
  if (!channels.banner || !channels.system) return channels;
  return { banner: focused, system: !focused };
}
