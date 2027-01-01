import { useRef, useState } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { OverlayLayer } from '../../components/OverlayLayer';
import { SegmentedControl } from '../../components/SegmentedControl';
import type { OnThisDayChatScope, OnThisDayPreferences } from './types';

const CHAT_SCOPE_OPTIONS: readonly { value: OnThisDayChatScope; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'c2c', label: '仅私聊' },
  { value: 'group', label: '仅群聊' },
];

export function SourceFilterPopover({
  preferences,
  onChange,
  showYearRange = true,
  showChatScope = true,
  includeHidden,
  includeDeleted,
  onIncludeHiddenChange,
  onIncludeDeletedChange,
  disabled = false,
}: {
  preferences: OnThisDayPreferences;
  onChange: (next: OnThisDayPreferences) => void;
  showYearRange?: boolean;
  showChatScope?: boolean;
  includeHidden?: boolean;
  includeDeleted?: boolean;
  onIncludeHiddenChange?: (checked: boolean) => void;
  onIncludeDeletedChange?: (checked: boolean) => void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const hasNonDefault =
    preferences.chatScope !== 'all' ||
    !preferences.includeCurrentYear ||
    preferences.includeMail ||
    !preferences.showQzone ||
    !preferences.showCollections ||
    !preferences.showFilesAndEggs;

  const update = (patch: Partial<OnThisDayPreferences>) => {
    onChange({ ...preferences, ...patch });
  };

  return (
    <div className="weq-otd-prefs-wrap">
      <button
        ref={triggerRef}
        type="button"
        className={`weq-calendar-inline-btn weq-otd-prefs-trigger${open ? ' is-active' : ''}${hasNonDefault ? ' has-filter' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="记忆来源与偏好"
        title="记忆来源与偏好"
        disabled={disabled}
        onClick={() => setOpen((prev) => !prev)}
      >
        <SlidersHorizontal size={14} aria-hidden />
        <span>来源</span>
        {hasNonDefault ? <span className="weq-otd-prefs-dot" aria-hidden /> : null}
      </button>

      <OverlayLayer
        open={open}
        presentation="popover"
        anchor={triggerRef.current}
        anchorPlacement="below"
        viewportAware={false}
        consumeOutsidePress={false}
        className="weq-otd-picker-layer"
        onClose={() => setOpen(false)}
      >
        <div className="weq-otd-prefs-pop" role="dialog" aria-label="记忆来源与偏好设置">
          <div className="weq-otd-prefs-head">
            <strong>来源与筛选</strong>
            <small>修改即时生效</small>
          </div>

          {showChatScope ? (
            <div className="weq-otd-prefs-group">
              <span className="weq-otd-prefs-label">聊天范围</span>
              <SegmentedControl
                label="记忆聊天范围"
                options={CHAT_SCOPE_OPTIONS}
                value={preferences.chatScope}
                onChange={(chatScope) => update({ chatScope })}
              />
            </div>
          ) : null}

          {showYearRange ? (
            <div className="weq-otd-prefs-group">
              <span className="weq-otd-prefs-label">历年范围</span>
              <div className="weq-otd-prefs-toggle-row" role="group" aria-label="历年范围">
                <button
                  type="button"
                  className={`weq-otd-chip-toggle${preferences.includeCurrentYear ? ' is-on' : ''}`}
                  aria-pressed={preferences.includeCurrentYear}
                  onClick={() => update({ includeCurrentYear: true })}
                >
                  含今年
                </button>
                <button
                  type="button"
                  className={`weq-otd-chip-toggle${!preferences.includeCurrentYear ? ' is-on' : ''}`}
                  aria-pressed={!preferences.includeCurrentYear}
                  onClick={() => update({ includeCurrentYear: false })}
                >
                  仅往年
                </button>
              </div>
            </div>
          ) : null}

          <div className="weq-otd-prefs-group">
            <span className="weq-otd-prefs-label">展示模块</span>
            <label className="weq-otd-prefs-check">
              <input
                type="checkbox"
                checked={preferences.showQzone}
                onChange={(e) => update({ showQzone: e.target.checked })}
              />
              <span>空间动态（联网查看今日时按需补充）</span>
            </label>
            <label className="weq-otd-prefs-check">
              <input
                type="checkbox"
                checked={preferences.showCollections}
                onChange={(e) => update({ showCollections: e.target.checked })}
              />
              <span>收藏、群精华与群公告</span>
            </label>
            <label className="weq-otd-prefs-check">
              <input
                type="checkbox"
                checked={preferences.showFilesAndEggs}
                onChange={(e) => update({ showFilesAndEggs: e.target.checked })}
              />
              <span>文件记录与彩蛋（彩蛋默认折叠）</span>
            </label>
            <label className="weq-otd-prefs-check">
              <input
                type="checkbox"
                checked={preferences.includeMail}
                onChange={(e) => update({ includeMail: e.target.checked })}
              />
              <span>QQ 邮箱同日邮件（默认关闭）</span>
            </label>
          </div>

          {onIncludeHiddenChange || onIncludeDeletedChange ? (
            <div className="weq-otd-prefs-group is-divider">
              <span className="weq-otd-prefs-label">当日会话统计</span>
              {onIncludeHiddenChange ? (
                <label className="weq-otd-prefs-check">
                  <input
                    type="checkbox"
                    checked={Boolean(includeHidden)}
                    onChange={(e) => onIncludeHiddenChange(e.target.checked)}
                  />
                  <span>包含隐藏会话</span>
                </label>
              ) : null}
              {onIncludeDeletedChange ? (
                <label className="weq-otd-prefs-check">
                  <input
                    type="checkbox"
                    checked={Boolean(includeDeleted)}
                    onChange={(e) => onIncludeDeletedChange(e.target.checked)}
                  />
                  <span>包含已删除会话</span>
                </label>
              ) : null}
            </div>
          ) : null}
        </div>
      </OverlayLayer>
    </div>
  );
}
