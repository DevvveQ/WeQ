import { Keyboard } from 'lucide-react';
import { formatDateTime } from '@weq/time';
import { accountBinding } from '../lib/clientPreferences';
import { trpc } from '../trpc/client';
import { Card, Row, Toggle } from './settings/controls';
import { MessageHistorySurface } from './MessageHistorySurface';

export function InputStatusSettings({ uid }: { uid: string }) {
  const binding = accountBinding();
  const input = {
    ...binding,
    uid,
    expectedAccountUin: binding?.expectedAccountUin ?? '',
    expectedAccountConfigId: binding?.expectedAccountConfigId ?? '',
  };
  const settings = trpc.account.inputStatus.settings.useQuery(input, { enabled: !!binding });
  const utils = trpc.useUtils();
  const save = trpc.account.inputStatus.set.useMutation({
    onSuccess(data, variables) {
      const { expectedAccountUin, expectedAccountConfigId, uid } = variables;
      utils.account.inputStatus.settings.setData(
        { expectedAccountUin, expectedAccountConfigId, uid },
        data,
      );
    },
  });
  return (
    <div className="weq-cvs-body-scroll">
      <Card title="输入状态通知" icon={<Keyboard size={15} />}>
        {(['record', 'system'] as const).map((key) => {
          const label = key === 'record' ? '本地记录' : '系统通知';
          return (
            <Row
              key={key}
              label={label}
              desc={key === 'record' ? '仅保存对方开始输入的时间' : '对方开始输入时发送私聊提醒'}
              control={
                <Toggle
                  label={label}
                  checked={settings.data?.[key] ?? false}
                  disabled={!settings.data || settings.isError || save.isLoading}
                  onChange={(value) => save.mutate({ ...input, key, value })}
                />
              }
            />
          );
        })}
        {settings.error ? (
          <p role="alert">
            读取设置失败{' '}
            <button type="button" onClick={() => void settings.refetch()}>
              重试
            </button>
          </p>
        ) : null}
        {save.error ? <p role="alert">保存设置失败，请重试</p> : null}
      </Card>
    </div>
  );
}

export function InputStatusHistory({ uid, onClose }: { uid: string; onClose: () => void }) {
  const binding = accountBinding();
  const history = trpc.account.inputStatus.history.useInfiniteQuery(
    {
      uid,
      expectedAccountUin: binding?.expectedAccountUin ?? '',
      expectedAccountConfigId: binding?.expectedAccountConfigId ?? '',
    },
    { enabled: !!binding, getNextPageParam: (page) => page.next, refetchOnMount: 'always' },
  );
  const rows = history.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <MessageHistorySurface id="weq-input-history" title="输入状态记录" onClose={onClose}>
      {history.isLoading ? <p role="status">正在读取输入状态记录…</p> : null}
      {history.error ? (
        <p role="alert">
          读取失败{' '}
          <button type="button" onClick={() => void history.refetch()}>
            重试
          </button>
        </p>
      ) : null}
      {history.isSuccess && !rows.length ? <p role="status">暂无输入状态记录</p> : null}
      {rows.length ? (
        <ul aria-label="输入状态记录列表">
          {rows.map((row) => (
            <li key={row.id}>
              <Keyboard size={16} aria-hidden />
              对方正在输入
              <time dateTime={new Date(row.at).toISOString()}>
                {formatDateTime(new Date(row.at).toISOString())}
              </time>
            </li>
          ))}
        </ul>
      ) : null}
      {history.hasNextPage ? (
        <p>
          <button
            type="button"
            disabled={history.isFetching}
            onClick={() => void history.fetchNextPage()}
          >
            {history.isFetchingNextPage ? '加载中…' : '加载更多'}
          </button>
        </p>
      ) : null}
    </MessageHistorySurface>
  );
}
