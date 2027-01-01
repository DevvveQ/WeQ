import { useCallback, useId, useRef, useState } from 'react';
import {
  CloudSun,
  LoaderCircle,
  LocateFixed,
  MapPin,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { OverlayLayer } from './OverlayLayer';
import { weatherPlaceLabel, weatherUpdatedText, weatherVisual } from '../lib/weather';
import { useWeatherStore } from '../state/weather';
import '../styles/weather-menu.css';

export function WeatherMenu() {
  const authorized = useWeatherStore((state) => state.authorized);
  const snapshot = useWeatherStore((state) => state.weather);
  const loading = useWeatherStore((state) => state.loading);
  const error = useWeatherStore((state) => state.error);
  const refresh = useWeatherStore((state) => state.refresh);
  const clearError = useWeatherStore((state) => state.clearError);
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const current = authorized && snapshot ? snapshot : null;
  const visual = weatherVisual(current?.condition ?? '');
  const Icon = current ? visual.icon : CloudSun;
  const label = current ? visual.label : '天气';
  const place = current ? weatherPlaceLabel(current.place) : '';
  const updated = current ? weatherUpdatedText(current) : '';
  const close = useCallback(() => {
    setOpen(false);
    clearError();
  }, [clearError]);

  return (
    <div className="weq-weather-entry">
      <button
        ref={trigger}
        type="button"
        className={`weq-weather-trigger${current ? ' is-ready' : ''}`}
        title={
          current
            ? `${current.condition} ${current.temperature}°C${place ? ` · ${place}` : ''}`
            : '查看天气'
        }
        aria-label={current ? `天气：${current.condition}` : '天气'}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon size={15} strokeWidth={2} aria-hidden />
        <span className="weq-weather-trigger-label">{label}</span>
      </button>
      {open ? (
        <OverlayLayer
          fade
          presentation="popover"
          anchor={trigger.current}
          anchorPlacement="below"
          className="weq-weather-layer"
          onClose={close}
        >
          <section
            className="weq-weather-card"
            role="dialog"
            aria-modal="false"
            aria-labelledby={titleId}
            tabIndex={-1}
          >
            <header className="weq-weather-card-head">
              <h2 id={titleId}>
                <span className="weq-weather-card-head-icon" aria-hidden>
                  <Icon size={15} strokeWidth={2} />
                </span>
                {current ? '当前天气' : '天气'}
              </h2>
              <button
                type="button"
                className="weq-weather-close"
                title="关闭天气卡片"
                aria-label="关闭天气卡片"
                onClick={close}
              >
                <X size={15} aria-hidden />
              </button>
            </header>

            {current ? (
              <>
                <div className="weq-weather-now">
                  <span className="weq-weather-now-icon" aria-hidden>
                    <Icon size={34} strokeWidth={1.7} />
                  </span>
                  <div className="weq-weather-now-main">
                    <div className="weq-weather-now-temperature">
                      <strong>{current.temperature}</strong>
                      <span>°C</span>
                    </div>
                    <div className="weq-weather-now-condition">{current.condition}</div>
                  </div>
                </div>
                <div className="weq-weather-place">
                  <MapPin size={13} strokeWidth={2} aria-hidden />
                  <span>{place || '当前位置'}</span>
                </div>
                {current.tip ? <p className="weq-weather-tip">{current.tip}</p> : null}
                <div className="weq-weather-meta">
                  <span>
                    <ShieldCheck size={12} strokeWidth={2} aria-hidden />
                    已授权读取位置
                  </span>
                  {updated ? <span>更新于 {updated}</span> : null}
                </div>
                {error ? (
                  <p className="weq-weather-error" role="alert">
                    {error}
                  </p>
                ) : null}
                <div className="weq-weather-actions">
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-soft weq-weather-refresh"
                    disabled={loading}
                    aria-busy={loading}
                    onClick={() => void refresh()}
                  >
                    {loading ? (
                      <LoaderCircle size={15} className="weq-weather-spin" aria-hidden />
                    ) : (
                      <RefreshCw size={15} aria-hidden />
                    )}
                    {loading ? '正在更新…' : '更新天气'}
                  </button>
                </div>
                <p className="weq-weather-footnote">位置仅用于查询天气，可在设置中取消授权。</p>
              </>
            ) : (
              <>
                <div className="weq-weather-auth">
                  <div className="weq-weather-auth-art" aria-hidden>
                    <span className="weq-weather-auth-art-main">
                      <CloudSun size={30} strokeWidth={1.7} />
                    </span>
                    <span className="weq-weather-auth-art-badge">
                      <LocateFixed size={13} strokeWidth={2.2} />
                    </span>
                  </div>
                  <h3>使用当前位置获取天气</h3>
                  <p>授权后将在顶栏和主页显示所在地区的实况天气。</p>
                  <p className="weq-weather-auth-note">
                    只在你点击时读取位置，不保存坐标；可随时在设置中取消授权。
                  </p>
                </div>
                {error ? (
                  <p className="weq-weather-error" role="alert">
                    {error}
                  </p>
                ) : null}
                <div className="weq-weather-actions">
                  <button
                    type="button"
                    className="weq-set-btn weq-set-btn-primary weq-weather-authorize"
                    disabled={loading}
                    aria-busy={loading}
                    onClick={() => void refresh()}
                  >
                    {loading ? (
                      <LoaderCircle size={15} className="weq-weather-spin" aria-hidden />
                    ) : (
                      <LocateFixed size={15} aria-hidden />
                    )}
                    {loading ? '正在获取…' : '授权并获取天气'}
                  </button>
                </div>
              </>
            )}
          </section>
        </OverlayLayer>
      ) : null}
    </div>
  );
}
