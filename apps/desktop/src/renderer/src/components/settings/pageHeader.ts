import { SETTINGS_FIELDS } from '@weq/service/settings-catalog';
import { SETTINGS_RESET_CARDS } from '../../../../shared/settings_reset';
import { IS_WEB } from '../../lib/target.shared';
import {
  SETTINGS_PAGE_LABELS,
  settingsScopeFor,
  type SettingsPageId,
  type SettingsScope,
} from './navigation';

/** 依赖已打开 QQ 账号的设置页及其登录前说明。 */
export const ACCOUNT_ONLY_PAGE_DETAILS: Partial<Record<SettingsPageId, string>> = {
  credentials: '打开 QQ 账号后，可以查看和管理该账号的数据库密钥与会话密钥。',
  'qq-storage': '打开本机的 QQ 账号后，可以查看缓存占用、浏览和清理资源。',
  onebot: '打开 QQ 账号后，可以为该账号配置 OneBot 连接，并查看服务状态。',
};

export const SETTINGS_PAGE_DESCRIPTIONS: Partial<Record<SettingsPageId, string>> = {
  credentials: '当前账号的敏感凭据，默认隐藏。',
  'contact-card': '拖动把手调整顺序。群内资料仅在群聊中显示。',
  mcp: '支持 MCP 的 AI 客户端通过本机接口读取已授权账号的聊天数据。',
  sse: '通过 HTTP POST 将 QQ 新消息推送到指定地址。',
  feedback: '写清复现步骤。通过 GitHub 提交时，正文会附上 WeQ 版本和系统等运行环境。',
};

export const BACKUP_BEFORE_LOGIN_DESC = '打开账号后可导入备份、应用恢复或恢复全局默认设置。';

export const SETTINGS_PAGE_BADGES: Partial<Record<SettingsPageId, string>> = {
  mail: '自动保存',
  sse: '自动保存',
};

export function pageSupportsResetProvider(page: string, remote: boolean): boolean {
  return (
    page === 'overview' ||
    SETTINGS_RESET_CARDS.some(
      ([id, card]) =>
        id === page &&
        (!IS_WEB ||
          remote ||
          SETTINGS_FIELDS.some((field) => field.card === card && !field.desktopOnly)),
    )
  );
}

export function pageShowsResetButton(
  page: SettingsPageId,
  { beforeLogin, remote }: { beforeLogin: boolean; remote: boolean },
): boolean {
  if (page === 'overview') return false;
  if (beforeLogin && Object.hasOwn(ACCOUNT_ONLY_PAGE_DETAILS, page)) return false;
  if (page === 'privacy' && beforeLogin) return false;
  if (page === 'diagnostics' && remote) return false;
  return pageSupportsResetProvider(page, remote);
}

export interface SettingsPageHeaderSpec {
  title: string;
  scope: SettingsScope | null;
  badge?: string;
  desc?: string;
  hasPageReset: boolean;
}

/**
 * 与真实页面的 `SectionHeader` 保持单源一致，确保懒加载占位与正文页首完全对齐、不跳变。
 */
export function getSettingsPageHeader(
  page: SettingsPageId,
  options: { beforeLogin: boolean; remote: boolean },
): SettingsPageHeaderSpec {
  const accountOnly = options.beforeLogin && Object.hasOwn(ACCOUNT_ONLY_PAGE_DETAILS, page);
  const desc = accountOnly
    ? undefined
    : page === 'backup'
      ? options.beforeLogin
        ? BACKUP_BEFORE_LOGIN_DESC
        : undefined
      : SETTINGS_PAGE_DESCRIPTIONS[page];
  return {
    title: SETTINGS_PAGE_LABELS[page],
    scope: settingsScopeFor(page),
    badge: accountOnly ? undefined : SETTINGS_PAGE_BADGES[page],
    desc,
    hasPageReset: pageShowsResetButton(page, options),
  };
}
