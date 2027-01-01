import { useEffect, useRef, useState } from 'react';
import {
  BatteryCharging,
  BatteryFull,
  BatteryLow,
  BatteryMedium,
  Cloud,
  CloudFog,
  CloudRain,
  CloudSnow,
  LocateFixed,
  MapPin,
  RefreshCw,
  Sun,
  Thermometer,
  Zap,
} from 'lucide-react';
import { FormRange } from './FormRange';
import { FormSelect } from './FormSelect';
import { Toggle } from './settings/controls';
import {
  batteryPercent,
  weatherCities,
  weatherLocation,
  weatherPlace,
  weatherProvinces,
  weatherTemperature,
  type WeatherDraft,
} from '../lib/onlineStatusDetails';
import type { QQWriteBinding } from '../hooks/useQQWriteSession';
import { client } from '../trpc/client';

export function BatteryStatusFields({
  value,
  charging,
  onChange,
}: {
  value: string;
  charging: boolean;
  onChange: (value: string, charging: boolean) => void;
}) {
  const percent = batteryPercent(value);
  const level = percent ?? 0;
  const Icon = charging
    ? BatteryCharging
    : level <= 20
      ? BatteryLow
      : level < 80
        ? BatteryMedium
        : BatteryFull;
  return (
    <section className="weq-status-details" aria-label="电量设置">
      <div className="weq-status-details-preview">
        <span className="weq-status-details-icon">
          <Icon size={22} aria-hidden="true" />
        </span>
        <span>手机电量</span>
        <label className="weq-status-battery-number">
          <input
            className="weq-qq-write-input"
            aria-label="电量百分比"
            type="number"
            min={0}
            max={100}
            step={1}
            value={value}
            onChange={(event) => onChange(event.target.value, charging)}
          />
          <span aria-hidden="true">%</span>
        </label>
      </div>
      <FormRange
        className="weq-status-battery-range"
        aria-label="调整电量"
        aria-valuetext={`${level}%`}
        value={level}
        onChange={(event) => onChange(event.target.value, charging)}
      />
      <div className="weq-status-charging">
        <span>
          <Zap size={14} aria-hidden="true" />
          正在充电
        </span>
        <Toggle
          label="正在充电"
          checked={charging}
          onChange={(checked) => onChange(value, checked)}
        />
      </div>
    </section>
  );
}

function weatherIcon(condition: string) {
  if (/雪|冰/.test(condition)) return CloudSnow;
  if (/雨/.test(condition)) return CloudRain;
  if (/雾|霾/.test(condition)) return CloudFog;
  if (/晴/.test(condition)) return Sun;
  return Cloud;
}

function locateErrorMessage(cause: unknown) {
  const code =
    cause && typeof cause === 'object' && 'code' in cause ? Number(cause.code) : undefined;
  if (code === 1) return '未授予定位权限，请在系统或浏览器设置中允许定位';
  if (code === 2) return '暂时无法获取当前位置，请检查定位服务或手动选择地区';
  if (code === 3) return '定位超时，请重试或手动选择地区';
  if (cause instanceof Error && cause.message) return cause.message;
  return '定位失败，请手动选择地区';
}

export function WeatherStatusFields({
  binding,
  draft,
  onChange,
  loading,
  onLoading,
}: {
  binding: QQWriteBinding;
  draft: WeatherDraft;
  onChange: (patch: Partial<WeatherDraft>) => void;
  loading: boolean;
  onLoading: (value: boolean) => void;
}) {
  const { province, cities, city, districts, district } = weatherLocation(draft);
  const pending = useRef<AbortController | null>(null);
  const locateSequence = useRef(0);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState('');
  useEffect(
    () => () => {
      locateSequence.current += 1;
      pending.current?.abort();
    },
    [],
  );

  function change(patch: Partial<WeatherDraft>) {
    locateSequence.current += 1;
    pending.current?.abort();
    pending.current = null;
    onLoading(false);
    setLocating(false);
    setError('');
    onChange(patch);
  }

  async function loadWeather() {
    if (!province || !city || pending.current || locating) return;
    const controller = new AbortController();
    pending.current = controller;
    onLoading(true);
    setError('');
    try {
      const result = await client.account.qqWrite.statusWeather.query(
        { ...binding, province: province.name, city: city.name, district: district?.name ?? '' },
        { signal: controller.signal },
      );
      if (!controller.signal.aborted)
        onChange({
          condition: result.condition,
          conditionCode: result.conditionCode,
          temperature: String(result.temperature),
          tip: result.tip,
          observedAt: result.observedAt,
        });
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : '实况天气加载失败');
    } finally {
      if (pending.current === controller && !controller.signal.aborted) {
        pending.current = null;
        onLoading(false);
      }
    }
  }

  async function locateWeather() {
    if (pending.current || locating) return;
    if (!('geolocation' in navigator) || !navigator.geolocation) {
      setError('当前环境不支持定位，请手动选择地区');
      return;
    }
    const sequence = ++locateSequence.current;
    setLocating(true);
    setError('');
    let controller: AbortController | undefined;
    try {
      const position = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          enableHighAccuracy: false,
          timeout: 10_000,
          maximumAge: 300_000,
        });
      });
      if (sequence !== locateSequence.current) return;
      controller = new AbortController();
      pending.current = controller;
      onLoading(true);
      const located = await client.account.qqWrite.statusWeatherLocation.query(
        {
          ...binding,
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
        },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || sequence !== locateSequence.current) return;
      const place = weatherPlace(located);
      if (!place) throw new Error('当前位置暂不支持自动填写，请手动选择地区');
      const result = await client.account.qqWrite.statusWeather.query(
        { ...binding, province: place.province, city: place.city, district: place.district },
        { signal: controller.signal },
      );
      if (controller.signal.aborted || sequence !== locateSequence.current) return;
      onChange({
        provinceCode: place.provinceCode,
        cityCode: place.cityCode,
        districtCode: place.districtCode,
        condition: result.condition,
        conditionCode: result.conditionCode,
        temperature: String(result.temperature),
        tip: result.tip,
        observedAt: result.observedAt,
      });
    } catch (cause) {
      if (sequence === locateSequence.current) setError(locateErrorMessage(cause));
    } finally {
      if (sequence === locateSequence.current) {
        if (pending.current === controller) pending.current = null;
        onLoading(false);
        setLocating(false);
      }
    }
  }

  function editWeather(patch: Partial<WeatherDraft>) {
    change({ ...patch, observedAt: undefined });
  }

  function changeLocation(patch: Partial<WeatherDraft>) {
    editWeather({ condition: '', conditionCode: '', temperature: '', tip: '', ...patch });
  }

  const Icon = weatherIcon(draft.condition);
  const temperature = weatherTemperature(draft.temperature);
  const location = [city?.name, district?.name].filter(Boolean).join(' ');
  return (
    <section className="weq-status-details" aria-label="天气设置">
      <div className="weq-status-details-preview">
        <span className="weq-status-details-icon">
          <Icon size={22} aria-hidden="true" />
        </span>
        <div className="weq-status-weather-preview-text">
          <strong>{draft.condition.trim() || '今日天气'}</strong>
          {location ? (
            <span>
              <MapPin size={12} aria-hidden="true" />
              {location}
            </span>
          ) : null}
        </div>
        {temperature !== undefined ? (
          <strong className="weq-status-weather-degree">{temperature}°C</strong>
        ) : null}
      </div>
      <div className="weq-status-weather-grid">
        <label>
          <span>省份</span>
          <FormSelect
            aria-label="天气省份"
            className="weq-qq-write-input"
            value={draft.provinceCode}
            onChange={({ target }) => {
              const selected = weatherProvinces.find(({ code }) => code === target.value);
              const options = weatherCities(selected);
              changeLocation({
                provinceCode: target.value,
                cityCode: options.length === 1 ? options[0]!.code : '',
                districtCode: '',
              });
            }}
          >
            <option value="" data-placeholder disabled>
              选择省份
            </option>
            {weatherProvinces.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </FormSelect>
        </label>
        <label>
          <span>城市</span>
          <FormSelect
            aria-label="天气城市"
            className="weq-qq-write-input"
            value={draft.cityCode}
            disabled={!province}
            onChange={({ target }) => changeLocation({ cityCode: target.value, districtCode: '' })}
          >
            <option value="" data-placeholder disabled>
              选择城市
            </option>
            {cities.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </FormSelect>
        </label>
        <label>
          <span>区县</span>
          <FormSelect
            aria-label="天气区县"
            className="weq-qq-write-input"
            value={draft.districtCode}
            disabled={!districts.length}
            onChange={({ target }) => changeLocation({ districtCode: target.value })}
          >
            <option value="">全市</option>
            {districts.map(({ code, name }) => (
              <option key={code} value={code}>
                {name}
              </option>
            ))}
          </FormSelect>
        </label>
        <button
          type="button"
          className="weq-set-btn weq-set-btn-sm weq-status-weather-fetch"
          disabled={!city || loading || locating}
          aria-busy={loading}
          onClick={() => void loadWeather()}
        >
          <RefreshCw size={14} aria-hidden="true" />
          {loading ? '查询中…' : '填入实况'}
        </button>
        <button
          type="button"
          className="weq-set-btn weq-set-btn-sm weq-status-weather-fetch weq-status-weather-locate"
          disabled={loading || locating}
          aria-busy={locating}
          aria-label="使用当前位置获取天气"
          onClick={() => void locateWeather()}
        >
          <LocateFixed size={14} aria-hidden="true" />
          {locating ? '定位中…' : '使用当前位置'}
        </button>
      </div>
      {error ? (
        <p className="weq-status-weather-error" role="alert">
          {error}
        </p>
      ) : null}
      <label>
        <span>天气</span>
        <input
          aria-label="天气名称"
          className="weq-qq-write-input"
          maxLength={24}
          placeholder="如 多云"
          value={draft.condition}
          onChange={({ target }) => editWeather({ condition: target.value })}
        />
      </label>
      <div className="weq-status-weather-grid">
        <label>
          <span>
            <Thermometer size={13} aria-hidden="true" />
            温度（°C）
          </span>
          <input
            aria-label="天气温度"
            className="weq-qq-write-input"
            type="number"
            min={-999}
            max={999}
            step={1}
            value={draft.temperature}
            onChange={({ target }) => editWeather({ temperature: target.value })}
          />
        </label>
        <label>
          <span>天气编码</span>
          <input
            className="weq-qq-write-input"
            maxLength={16}
            placeholder="默认 01"
            value={draft.conditionCode}
            onChange={({ target }) => editWeather({ conditionCode: target.value })}
          />
        </label>
      </div>
      <label>
        <span>天气提示</span>
        <textarea
          className="weq-qq-write-input"
          maxLength={120}
          placeholder="可选"
          rows={2}
          value={draft.tip}
          onChange={({ target }) => editWeather({ tip: target.value })}
        />
      </label>
    </section>
  );
}
