import {
  changePreference,
  preferenceValue,
  useClientPreferences,
} from '../../lib/clientPreferences';
import { AutoSave } from './AutoSave';
import { Row, Toggle } from './controls';
import { useNumericSettingDraft } from './useNumericSettingDraft';
import '../../styles/chat-image-cache-settings.css';

const MAX_PREVIEW_ORIGINAL_MIB = 1048576;

export function PreviewOriginalSettings() {
  const ready = useClientPreferences((state) => state.ready);
  useClientPreferences((state) => state.tick);
  const enabled = preferenceValue('autoDownloadPreviewOriginal', true);
  const saved = preferenceValue('autoDownloadPreviewOriginalMaxMiB', 5);
  const [draft, setDraft] = useNumericSettingDraft(
    'preview-original-max-mib',
    ready ? saved : undefined,
    saved,
  );
  const value = draft.trim() === '' ? NaN : Number(draft);
  const valid = Number.isInteger(value) && value >= 0 && value <= MAX_PREVIEW_ORIGINAL_MIB;
  return (
    <>
      <Row
        settingId="auto-download-preview-original"
        desc="打开聊天图片时自动下载缺失的原图；超过上限仍可手动查看。省流量期间同时受「省流量模式」中的同名设置约束。"
        control={
          <span
            data-setting-fallback={!enabled ? 'auto-download-preview-original-max-mib' : undefined}
          >
            <Toggle
              label="预览时自动获取原图"
              checked={enabled}
              disabled={!ready}
              onChange={(next) => void changePreference('autoDownloadPreviewOriginal', next)}
            />
          </span>
        }
      />
      {enabled ? (
        <Row
          settingId="auto-download-preview-original-max-mib"
          indent
          desc="设为 0 时不限制大小。未标注大小的原图仍会自动获取。"
          control={
            <AutoSave
              value={draft.trim() ? value : ''}
              saved={saved}
              ready={ready}
              valid={valid}
              save={async (next) => {
                if (!(await changePreference('autoDownloadPreviewOriginalMaxMiB', Number(next))))
                  throw new Error('大小上限未保存，请重试');
              }}
              reset={() => setDraft(String(saved))}
              resetKeys={['autoDownloadPreviewOriginalMaxMiB']}
            >
              <div className="weq-image-cache-setting">
                <input
                  type="number"
                  min={0}
                  max={MAX_PREVIEW_ORIGINAL_MIB}
                  step={1}
                  value={draft}
                  aria-label="自动获取原图大小上限"
                  aria-invalid={!valid}
                  disabled={!ready}
                  onChange={(event) => setDraft(event.target.value)}
                />
                <span>MiB</span>
              </div>
            </AutoSave>
          }
        />
      ) : null}
    </>
  );
}
