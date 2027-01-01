import { useCallback, useId, useRef, useState } from 'react';
import {
  CloudSun,
  Droplets,
  Leaf,
  Lightbulb,
  LoaderCircle,
  LocateFixed,
  MapPin,
  RefreshCw,
  ShieldCheck,
  Wind,
  X,
  type LucideIcon,
} from 'lucide-react';
import { OverlayLayer } from './OverlayLayer';
import {
  weatherPlaceLabel,
  weatherRangeText,
  weatherTone,
  weatherUpdatedText,
  weatherVisual,
  weatherWindText,
} from '../lib/weather';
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
  const tone = weatherTone(current?.condition ?? '');
  const range = current ? weatherRangeText(current) : '';
  const details: Array<{ key: string; icon: LucideIcon; text: string }> = [];
  if (current) {
    const wind = weatherWindText(current);
    if (wind) details.push({ key: 'wind', icon: Wind, text: wind });
    if (typeof current.humidity === 'number')
      details.push({ key: 'humidity', icon: Droplets, text: `湿度 ${current.humidity}%` });
    if (current.airQuality)
      details.push({ key: 'air', icon: Leaf, text: `空气${current.airQuality}` });
  }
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
            data-tone={tone}
            role="dialog"
            aria-modal="false"
            aria-labelledby={titleId}
            tabIndex={-1}
          >
            {current ? (
              <span className="weq-weather-art" aria-hidden>
                <Icon size={152} strokeWidth={1.1} />
              </span>
            ) : null}
            <header className="weq-weather-card-head">
              <h2 id={titleId}>
                {current ? (
                  <>
                    <MapPin size={14} strokeWidth={2.1} aria-hidden />
                    <span className="weq-weather-place-name">{place || '当前位置'}</span>
                    <span className="sr-only">当前天气</span>
                  </>
                ) : (
                  <>
                    <span className="weq-weather-head-icon" aria-hidden>
                      <Icon size={15} strokeWidth={2} />
                    </span>
                    <span>天气</span>
                  </>
                )}
              </h2>
              <div className="weq-weather-head-right">
                {current && updated ? (
                  <span className="weq-weather-updated">更新于 {updated}</span>
                ) : null}
                <button
                  type="button"
                  className="weq-weather-close"
                  title="关闭天气卡片"
                  aria-label="关闭天气卡片"
                  onClick={close}
                >
                  <X size={15} aria-hidden />
                </button>
              </div>
            </header>

            {current ? (
              <>
                <div className="weq-weather-hero">
                  <div className="weq-weather-hero-main">
                    <div className="weq-weather-now-temperature">
                      <strong>{current.temperature}</strong>
                      <span>°C</span>
                    </div>
                    <div className="weq-weather-condition-pill">
                      <Icon size={15} strokeWidth={2} aria-hidden />
                      <span>{current.condition}</span>
                      {range ? <span className="weq-weather-range">· {range}</span> : null}
                    </div>
                  </div>
                  {details.length ? (
                    <ul className="weq-weather-details">
                      {details.map((item) => {
                        const DetailIcon = item.icon;
                        return (
                          <li key={item.key} className="weq-weather-detail">
                            <DetailIcon size={14} strokeWidth={2} aria-hidden />
                            <span>{item.text}</span>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>
                {current.tip ? (
                  <p className="weq-weather-tip">
                    <Lightbulb size={13} strokeWidth={2} aria-hidden />
                    <span>{current.tip}</span>
                  </p>
                ) : null}
                {error ? (
                  <p className="weq-weather-error" role="alert">
                    {error}
                  </p>
                ) : null}
                <footer className="weq-weather-foot">
                  <button
                    type="button"
                    className="weq-weather-refresh"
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
                  <p className="weq-weather-footnote">
                    <ShieldCheck size={12} strokeWidth={2} aria-hidden />
                    <span>已授权读取位置 · 仅用于查询天气，可在设置中取消授权</span>
                  </p>
                </footer>
              </>
            ) : (
              <>
                <div className="weq-weather-auth">
                  <div className="weq-weather-auth-art" aria-hidden>
                    <span className="weq-weather-auth-art-main">
                      <CloudSun size={32} strokeWidth={1.6} />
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
                    className="weq-weather-authorize"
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
