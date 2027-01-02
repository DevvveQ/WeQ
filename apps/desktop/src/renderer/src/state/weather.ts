import { create } from 'zustand';
import { getDeviceLocation } from '../lib/geolocation';
import type { WeatherSnapshot } from '../lib/weather';
import { client } from '../trpc/client';

export const WEATHER_STORAGE_KEY = 'weq.weather.v1';

interface StoredWeatherState {
  authorized: boolean;
  showOnHome: boolean;
  weather: WeatherSnapshot | null;
}

interface WeatherState extends StoredWeatherState {
  loading: boolean;
  error: string;
  hydrate: () => void;
  /** 仅在用户显式点击授权或更新按钮时调用；成功后保存授权与天气。 */
  refresh: () => Promise<boolean>;
  revoke: () => void;
  setShowOnHome: (enabled: boolean) => void;
  clearError: () => void;
}

const defaults: StoredWeatherState = {
  authorized: false,
  showOnHome: true,
  weather: null,
};

let refreshSequence = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalNumber(value: unknown) {
  return value === undefined || (typeof value === 'number' && Number.isFinite(value));
}

function isOptionalString(value: unknown) {
  return value === undefined || typeof value === 'string';
}

function isWeatherSnapshot(value: unknown): value is WeatherSnapshot {
  if (!isRecord(value) || !isRecord(value.place)) return false;
  return (
    typeof value.condition === 'string' &&
    typeof value.conditionCode === 'string' &&
    typeof value.temperature === 'number' &&
    Number.isFinite(value.temperature) &&
    typeof value.tip === 'string' &&
    typeof value.fetchedAt === 'number' &&
    Number.isFinite(value.fetchedAt) &&
    (value.observedAt === undefined ||
      (typeof value.observedAt === 'number' && Number.isFinite(value.observedAt))) &&
    isOptionalNumber(value.humidity) &&
    isOptionalNumber(value.airLevel) &&
    isOptionalNumber(value.high) &&
    isOptionalNumber(value.low) &&
    isOptionalString(value.windDirection) &&
    isOptionalString(value.windPower) &&
    isOptionalString(value.airQuality) &&
    typeof value.place.province === 'string' &&
    typeof value.place.city === 'string' &&
    typeof value.place.district === 'string' &&
    (value.place.adcode === undefined || typeof value.place.adcode === 'string')
  );
}

function readStoredState(): StoredWeatherState {
  if (typeof window === 'undefined') return { ...defaults };
  try {
    const raw: unknown = JSON.parse(window.localStorage.getItem(WEATHER_STORAGE_KEY) ?? 'null');
    if (!isRecord(raw)) return { ...defaults };
    const authorized = raw.authorized === true;
    return {
      authorized,
      showOnHome: raw.showOnHome !== false,
      weather: authorized && isWeatherSnapshot(raw.weather) ? raw.weather : null,
    };
  } catch {
    return { ...defaults };
  }
}

function persist(state: StoredWeatherState) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(WEATHER_STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* 本地存储不可用时仍保留本次会话内的状态。 */
  }
}

function geolocationError(cause: unknown) {
  const code =
    cause && typeof cause === 'object' && 'code' in cause ? Number(cause.code) : undefined;
  if (code === 1) return '未授予定位权限，请允许 WeQ 读取位置后重试';
  if (code === 2) return '暂时无法获取当前位置，请检查系统定位后重试';
  if (code === 3) return '定位超时，请重试';
  if (cause instanceof Error && cause.message)
    return cause.message.replace(/，?请手动选择位置/g, '');
  return '定位失败，请重试';
}

function weatherRequestError(cause: unknown) {
  if (cause instanceof Error && cause.message) {
    const message = cause.message.replace(/，?请(?:手动)?(?:选择地区|填写)/g, '').trim();
    if (message) return `获取天气失败：${message}`;
  }
  return '获取天气失败，请稍后重试';
}

export const useWeatherStore = create<WeatherState>((set, get) => ({
  ...defaults,
  loading: false,
  error: '',
  hydrate: () => {
    const stored = readStoredState();
    set({ ...stored, loading: false, error: '' });
  },
  refresh: async () => {
    if (get().loading) return false;
    const sequence = ++refreshSequence;
    set({ loading: true, error: '' });
    let location: Awaited<ReturnType<typeof getDeviceLocation>>;
    try {
      location = await getDeviceLocation();
    } catch (cause) {
      if (sequence === refreshSequence) {
        set({ loading: false, error: geolocationError(cause) });
      }
      return false;
    }
    if (sequence !== refreshSequence) return false;
    try {
      const result = await client.weather.currentByLocation.query({
        latitude: location.wgs84.latitude,
        longitude: location.wgs84.longitude,
      });
      if (sequence !== refreshSequence) return false;
      const weather: WeatherSnapshot = {
        condition: result.condition,
        conditionCode: result.conditionCode,
        temperature: result.temperature,
        tip: result.tip,
        ...(result.observedAt !== undefined ? { observedAt: result.observedAt } : {}),
        ...(result.humidity !== undefined ? { humidity: result.humidity } : {}),
        ...(result.windDirection ? { windDirection: result.windDirection } : {}),
        ...(result.windPower ? { windPower: result.windPower } : {}),
        ...(result.airQuality ? { airQuality: result.airQuality } : {}),
        ...(result.airLevel !== undefined ? { airLevel: result.airLevel } : {}),
        ...(result.high !== undefined ? { high: result.high } : {}),
        ...(result.low !== undefined ? { low: result.low } : {}),
        place: {
          province: result.place.province,
          city: result.place.city,
          district: result.place.district,
          ...(result.place.adcode ? { adcode: result.place.adcode } : {}),
        },
        fetchedAt: Date.now(),
      };
      const stored: StoredWeatherState = {
        authorized: true,
        showOnHome: get().showOnHome,
        weather,
      };
      persist(stored);
      set({ ...stored, loading: false, error: '' });
      return true;
    } catch (cause) {
      if (sequence === refreshSequence) {
        set({ loading: false, error: weatherRequestError(cause) });
      }
      return false;
    }
  },
  revoke: () => {
    refreshSequence += 1;
    const stored: StoredWeatherState = {
      authorized: false,
      showOnHome: get().showOnHome,
      weather: null,
    };
    persist(stored);
    set({ ...stored, loading: false, error: '' });
  },
  setShowOnHome: (enabled) => {
    const stored: StoredWeatherState = {
      authorized: get().authorized,
      showOnHome: enabled,
      weather: get().weather,
    };
    persist(stored);
    set({ showOnHome: enabled });
  },
  clearError: () => set({ error: '' }),
}));

if (typeof window !== 'undefined') {
  useWeatherStore.getState().hydrate();
  window.addEventListener('storage', (event) => {
    if (event.key === WEATHER_STORAGE_KEY || event.key === null)
      useWeatherStore.getState().hydrate();
  });
}
