import { z } from 'zod/v3';
import {
  fetchGroupMemberOrderMetrics,
  queryOrderedGroupMembers,
  type GroupMemberOrderHelpers,
} from '@weq/service';
import { currentNoticeMembers } from '../../shared/member_notice_identity';
import { holdTaskOnPage } from '../task_page';
import { resolveDistinctFriendRemark } from '../../shared/group_member_profile';
import {
  GROUP_MEMBER_SORTS,
  GROUP_MEMBER_ONLINE_SORTS,
  compareGroupMemberValues,
  groupMemberCollator,
  displayGroupMemberName,
  groupMemberRoleOrder,
  isGroupMemberOnlineSort,
  type GroupMemberOnlineSort,
  type GroupMemberRelationshipFilter,
  type GroupMemberSort,
  type GroupMemberSortView,
} from '../../shared/group_member_order';
import {
  birthReference,
  contactBirth,
  contactBirthdayText,
  birthRangeText,
} from '../../shared/contactBirth';
import { groupMemberToWire } from '../ipc/serde';
import { archiveCompletedTask, backgroundTasks, taskError } from '../background_tasks';
import { recordAccountTask } from '../account_task_receipts';
import { albumAccessState } from '../account_resource_exports';
import { getAppContext, type AccountServices } from './app_context';

function createOrderHelpers(): GroupMemberOrderHelpers {
  const reference = birthReference();
  return {
    isOnlineSort: isGroupMemberOnlineSort,
    compareValues: compareGroupMemberValues,
    collator: groupMemberCollator,
    displayName: displayGroupMemberName,
    roleOrder: groupMemberRoleOrder,
    resolveDistinctFriendRemark,
    currentNoticeMembers,
    resolveBirth: (profile) => {
      const birth = contactBirth(profile ?? {}, reference);
      return {
        age: birth.age,
        ageOrder: birth.ageOrder,
        birthdayOrder: birth.birthdayOrder,
        dateText: contactBirthdayText(birth),
        rangeTitle: birthRangeText(birth) ?? undefined,
      };
    },
  };
}

export async function listOrderedGroupMembers(
  services: AccountServices,
  input: {
    groupCode: string;
    keyword: string;
    relationship?: GroupMemberRelationshipFilter;
    noticeView?: 'all' | 'qqMarked';
    selfUin?: string;
    sort: GroupMemberSort;
    descending: boolean;
    prioritizeAdmins: boolean;
    limit: number | 'all';
    offset: number;
  },
) {
  const result = await queryOrderedGroupMembers(services, input, createOrderHelpers());
  return {
    ...result,
    members: result.members.map(({ member, ...rest }) => ({
      member: groupMemberToWire(member),
      ...rest,
    })),
  };
}

const pendingTasks = new WeakMap<AccountServices, Map<string, string>>();
const groupMemberOrderRequest = z.object({
  groupCode: z.string().regex(/^[1-9]\d{0,9}$/),
  sort: z.enum(GROUP_MEMBER_ONLINE_SORTS),
  descending: z.boolean().optional(),
  prioritizeAdmins: z.boolean().optional(),
});

export function retryGroupMemberOrderTask(
  id: string,
  scope: { uin: string; configId?: string },
  raw: unknown,
) {
  const { groupCode, sort, ...order } = groupMemberOrderRequest.parse(raw);
  const { account, services } = getAppContext();
  const configId = scope.configId;
  const checkAccount = () => {
    const current = getAppContext();
    const record = current.services?.accountConfig.getRecord();
    if (
      current.account !== account ||
      current.services !== services ||
      record?.uin !== scope.uin ||
      record.configId !== configId
    )
      throw new Error('账号或数据源已切换，请返回原账号后继续');
  };
  if (!services || !configId) throw new Error('原数据源未打开');
  checkAccount();
  const access = albumAccessState(services);
  if (!access.qqOnline || !access.attachEnabled) throw new Error('请先连接 QQ 再补取成员资料');
  startGroupMemberOrderTask(
    services,
    { ...scope, configId },
    groupCode,
    sort,
    checkAccount,
    undefined,
    id,
    order,
  );
}

export function startGroupMemberOrderTask(
  services: AccountServices,
  scope: { uin: string; configId: string },
  groupCode: string,
  sort: GroupMemberOnlineSort,
  checkAccount: () => void,
  pageId?: string,
  existingId?: string,
  order?: GroupMemberSortView,
) {
  const directory = services.contactDirectory;
  if (!directory) throw new Error('好友/群信息缓存尚未就绪');
  const tasks = pendingTasks.get(services) ?? new Map<string, string>();
  pendingTasks.set(services, tasks);
  const key = `${groupCode}:${sort}`;
  const running = tasks.get(key);
  if (running) {
    if (existingId && running !== existingId) throw new Error('该群资料正在读取，请等待完成');
    return running;
  }
  const foreground = holdTaskOnPage(pageId, `member-sort:${scope.configId}:${key}`, () => {
    if (tasks.get(key) === taskId) backgroundTasks.setForeground(taskId, false);
  });
  const taskId =
    existingId ??
    backgroundTasks.start({
      name: `读取群 ${groupCode} 成员的${GROUP_MEMBER_SORTS[sort]}`,
      kind: 'contacts',
      scope,
      groupMemberOrder: { groupCode, sort, ...order },
      foreground,
      statusLabel: '读取成员名单',
    });
  const request = { groupCode, sort, ...order };
  const archiveRoot = getAppContext().platform?.appDataRoot?.();
  const save = recordAccountTask(taskId, scope, request);
  const retry = {
    id: 'retry',
    label: '继续补取',
    run: () => retryGroupMemberOrderTask(taskId, scope, request),
  };
  tasks.set(key, taskId);
  backgroundTasks.resume(taskId);
  backgroundTasks.update(taskId, {
    progress: undefined,
    statusLabel: '读取成员名单',
    note: undefined,
    details: [],
  });
  backgroundTasks.setActions(taskId, []);
  void (async () => {
    try {
      checkAccount();
      save();
      const outcome = await fetchGroupMemberOrderMetrics(
        { ...services, contactDirectory: directory },
        {
          selfUin: scope.uin,
          groupCode,
          sort,
          checkAccount,
          formatError: taskError,
          onProgress: (done, total) => {
            backgroundTasks.update(taskId, {
              progress: (100 * done) / total,
              statusLabel: `${done}/${total}`,
            });
          },
        },
      );
      backgroundTasks.finish(taskId, outcome.failed ? 'failed' : 'completed', {
        statusLabel: outcome.failed && outcome.done > outcome.failed ? '部分资料未取得' : undefined,
        note: outcome.total
          ? `已取得 ${outcome.done - outcome.failed}/${outcome.total} 位成员的资料`
          : '暂无需要补取的资料',
        details: outcome.errors,
      });
      if (outcome.failed) backgroundTasks.setActions(taskId, [retry]);
      else archiveCompletedTask(archiveRoot, taskId);
    } catch (error) {
      backgroundTasks.finish(taskId, 'failed', { note: taskError(error) });
      backgroundTasks.setActions(taskId, [retry]);
    } finally {
      tasks.delete(key);
      try {
        save();
      } catch (error) {
        console.warn('[群成员] 任务回执保存失败', error);
      }
    }
  })();
  return taskId;
}
