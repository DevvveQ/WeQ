import { useContext } from 'react';
import { CloudSun, EyeOff, LockKeyhole, Unlink } from 'lucide-react';
import { usePrivacyStore } from '../../state/privacy';
import { useWeatherStore } from '../../state/weather';
import { Card, Row, SectionHeader, SettingsStatusBadge, Toggle } from './controls';
import { AppLockSection } from './AppLockSection';
import { clientSurface } from '../../lib/clientSurface';
import { IS_WEB } from '../../lib/target.shared';
import { NotificationSettingsLink } from './NotificationSettingsLink';
import { AiPrivacySettingsLink } from './AiPrivacySettingsLink';
import { BeforeLoginSettingsContext, OPEN_ACCOUNT_SETTINGS_HINT } from './controls.shared';

export function PrivacySection() {
  const beforeLogin = useContext(BeforeLoginSettingsContext);
  const standalone = clientSurface() === 'standalone-web';
  const enabled = usePrivacyStore((state) => state.enabled);
  const set = usePrivacyStore((state) => state.set);
  const capturePrivacy = usePrivacyStore((state) => state.capturePrivacy);
  const setCapturePrivacy = usePrivacyStore((state) => state.setCapturePrivacy);
  const weatherAuthorized = useWeatherStore((state) => state.authorized);
  const revokeWeather = useWeatherStore((state) => state.revoke);
  return (
    <>
      <div className="weq-set">
        <SectionHeader title="隐私" page="privacy" pageReset={!beforeLogin} />
      </div>
      <div className="weq-set">
        <Card
          title="隐私模式"
          icon={<EyeOff size={15} strokeWidth={1.8} />}
          settingId="privacy-mode"
        >
          <Row
            label="启用隐私模式"
            desc="仅遮盖界面中的个人信息，不加密或修改原始数据，也不改变普通导出的内容。"
            control={<Toggle label="隐私模式" checked={enabled} onChange={set} />}
          />
          <Row
            settingId="privacy-menu-capture"
            desc="仅影响菜单中的窗口截图，截图结束后恢复为当前隐私偏好，不改变普通导出的内容。"
            control={
              <Toggle
                label="在菜单中截图瞬间临时启用隐私模式"
                checked={capturePrivacy}
                onChange={setCapturePrivacy}
              />
            }
          />
        </Card>
      </div>
      <div className="weq-set">
        <Card
          title="天气定位"
          icon={<CloudSun size={15} strokeWidth={1.8} />}
          settingId="weather-location"
        >
          <Row
            settingId="weather-location-auth"
            label="使用当前位置查询天气"
            desc={
              weatherAuthorized
                ? '已授权读取位置查询天气，顶栏显示天气图标与实况，不保存坐标。'
                : '未授权。点击顶栏天气卡片并选择「授权并获取天气」后才会读取当前位置。'
            }
            control={
              <div className="weq-set-btn-group">
                <SettingsStatusBadge
                  label={weatherAuthorized ? '已授权' : '未授权'}
                  tone={weatherAuthorized ? 'ready' : 'neutral'}
                />
                {weatherAuthorized ? (
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-soft weq-set-btn-sm"
                    onClick={revokeWeather}
                  >
                    <Unlink size={14} aria-hidden />
                    取消授权
                  </button>
                ) : null}
              </div>
            }
          />
        </Card>
      </div>
      {!standalone &&
        (beforeLogin ? (
          <div className="weq-set">
            <Card
              title="应用锁"
              icon={<LockKeyhole size={15} strokeWidth={1.8} />}
              desc={OPEN_ACCOUNT_SETTINGS_HINT}
            />
          </div>
        ) : (
          <AppLockSection heading={false} />
        ))}
      {IS_WEB && (
        <div className="weq-set">
          <NotificationSettingsLink settingId="web-notifications">
            网页通知设置
          </NotificationSettingsLink>
        </div>
      )}
      <div className="weq-set">
        <Card title="AI 隐私">
          <Row
            desc="发给外部模型的称呼优先级、备注使用与匿名脱敏规则在「AI 配置 → AI 隐私」中统一设置。"
            control={<AiPrivacySettingsLink />}
          />
        </Card>
      </div>
    </>
  );
}
