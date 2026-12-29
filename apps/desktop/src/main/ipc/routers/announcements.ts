import { observable } from '@trpc/server/observable';
import { z } from 'zod/v3';
import { ANNOUNCEMENT_ID, MAX_ANNOUNCEMENTS } from '@weq/network/announcement-metadata';
import { getAnnouncements } from '../../announcements';
import { procedure, router } from '../trpc';

const id = z.string().regex(ANNOUNCEMENT_ID);

export const announcementsRouter = router({
  list: procedure.query(() => getAnnouncements().list()),
  detail: procedure.input(id).query(({ input }) => getAnnouncements().detail(input)),
  refresh: procedure
    .input(z.object({ ifStale: z.boolean() }).optional())
    .mutation(async ({ input }) => {
      const announcements = getAnnouncements();
      await announcements.refresh(input);
      return announcements.list();
    }),
  markRead: procedure
    .input(z.array(id).max(MAX_ANNOUNCEMENTS))
    .mutation(({ input }) => getAnnouncements().markRead(input)),
  dismissBanner: procedure
    .input(id)
    .mutation(({ input }) => getAnnouncements().dismissBanner(input)),
  changed: procedure.subscription(() =>
    observable<{ revision: number; kind: 'initial' | 'feed' | 'receipt' }>((emit) => {
      const announcements = getAnnouncements();
      let initial = true;
      return announcements.subscribe((revision) => {
        const kind = initial ? 'initial' : announcements.changeKind();
        initial = false;
        emit.next({ revision, kind });
      });
    }),
  ),
});
