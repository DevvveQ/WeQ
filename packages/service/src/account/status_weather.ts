import { networkFetch } from '@weq/network';

interface WeatherLocation {
  province: string;
  city: string;
  district: string;
}

export interface StatusWeatherPlace {
  province: string;
  city: string;
  district: string;
  adcode: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function text(value: unknown, maxLength: number) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function boundedInteger(value: unknown, min: number, max: number) {
  const raw = typeof value === 'number' ? String(value) : text(value, 8);
  if (!/^-?\d+$/.test(raw)) return;
  const parsed = Number(raw);
  return parsed >= min && parsed <= max ? parsed : undefined;
}

/** 腾讯天气的 YYYYMMDDHHmm 为北京时间，转换时不依赖宿主时区。 */
function observationTime(value: unknown): number | undefined {
  if (typeof value !== 'string') return;
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(value);
  if (!match) return;
  const [, year, month, day, hour, minute] = match;
  const time = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:00+08:00`) / 1000;
  if (Number.isInteger(time) && time > 0 && time <= 0xffffffff) return time;
}

function windPowerText(value: unknown) {
  const raw = text(value, 16);
  if (!raw) return;
  return /^\d+(?:-\d+)?$/.test(raw) ? `${raw}级` : raw;
}

/** 取观测当日对应预报的最高／最低温；接口偶有前一日条目，按日期匹配并回退首条。 */
function forecastRange(data: Record<string, unknown> | undefined, observedDate: string) {
  const entries = Array.isArray(data?.forecast_24h)
    ? data.forecast_24h
        .map((entry) => object(entry))
        .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    : [];
  const entry =
    (observedDate ? entries.find((item) => text(item.time, 10) === observedDate) : undefined) ??
    entries[0];
  if (!entry) return {};
  const high = boundedInteger(entry.max_degree, -99, 99);
  const low = boundedInteger(entry.min_degree, -99, 99);
  if (high === undefined || low === undefined) return {};
  return { high, low };
}

/** 只发送用户所选的地区名称。桌面和 Web 共用同一服务端请求。 */
export async function fetchStatusWeather(location: WeatherLocation) {
  const url = new URL('https://i.news.qq.com/weather/common');
  url.search = new URLSearchParams({
    source: 'pc',
    weather_type: 'observe|tips|index|air|forecast_24h',
    province: location.province,
    city: location.city,
    county: location.district,
  }).toString();
  const response = await networkFetch(url, {
    credentials: 'omit',
    signal: AbortSignal.timeout(8000),
  }).catch(() => {
    throw new Error('腾讯天气暂时无法连接，可以手动填写');
  });
  if (!response.ok) throw new Error('腾讯天气加载失败，可以手动填写');
  const payload = object(await response.json().catch(() => null));
  const data = object(payload?.data);
  const observe = object(data?.observe);
  const condition = text(observe?.weather, 24);
  const conditionCode = text(observe?.weather_code, 16);
  const degree = text(observe?.degree, 4);
  if (payload?.status !== 200 || !condition || !conditionCode || !/^-?\d{1,3}$/.test(degree))
    throw new Error('所选地区暂无实况天气，可以手动填写');

  const tips = object(object(data?.tips)?.observe);
  const clothes = object(object(data?.index)?.clothes);
  const tip =
    Object.values(tips ?? {})
      .map((value) => text(value, 120))
      .find(Boolean) ?? text(clothes?.detail, 120);
  const observedAt = observationTime(observe?.update_time);
  const updateMatch = /^(\d{4})(\d{2})(\d{2})/.exec(text(observe?.update_time, 12));
  const observedDate = updateMatch ? `${updateMatch[1]}-${updateMatch[2]}-${updateMatch[3]}` : '';
  const humidity = boundedInteger(observe?.humidity, 0, 100);
  const windDirection = text(observe?.wind_direction_name, 16);
  const windPower = windPowerText(observe?.wind_power);
  const air = object(data?.air);
  const airQuality = text(air?.aqi_name, 16);
  const airLevel = boundedInteger(air?.aqi_level, 1, 6);
  return {
    condition,
    conditionCode,
    temperature: Number(degree),
    tip,
    observedAt,
    ...(humidity !== undefined ? { humidity } : {}),
    ...(windDirection ? { windDirection } : {}),
    ...(windPower ? { windPower } : {}),
    ...(airQuality ? { airQuality } : {}),
    ...(airLevel !== undefined ? { airLevel } : {}),
    ...forecastRange(data, observedDate),
  };
}

function chineseRegion(entry: Record<string, unknown> | undefined, level: string) {
  if (entry?.country_code !== 'CN' || entry.level !== level) return;
  const province = text(entry.province, 32);
  const city = text(entry.city, 32);
  const district = level === 'district' ? text(entry.district, 32) : '';
  const adcode = text(entry.adcode, 6);
  if (!province || !city || (level === 'district' && !district) || !/^\d{6}$/.test(adcode)) return;
  return { province, city, district, adcode };
}

/** 用坐标反查大陆省市区名称，供天气地区选择器匹配随包区划数据。 */
export async function reverseStatusWeatherLocation(
  latitude: number,
  longitude: number,
): Promise<StatusWeatherPlace> {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude))
    throw new Error('定位坐标无效，请手动选择地区');
  const url = new URL('https://uapis.cn/api/v1/misc/district');
  url.search = new URLSearchParams({
    lat: String(latitude),
    lng: String(longitude),
    limit: '20',
  }).toString();
  const response = await networkFetch(url, {
    credentials: 'omit',
    signal: AbortSignal.timeout(8000),
  }).catch(() => {
    throw new Error('定位服务暂时无法连接，请手动选择地区');
  });
  if (!response.ok) throw new Error('定位服务加载失败，请手动选择地区');
  const payload = object(await response.json().catch(() => null));
  const results = Array.isArray(payload?.results) ? payload.results.map(object) : [];
  const place =
    results.map((entry) => chineseRegion(entry, 'district')).find(Boolean) ??
    results.map((entry) => chineseRegion(entry, 'city')).find(Boolean);
  if (!place) throw new Error('当前位置暂不支持自动填写，请手动选择地区');
  return place;
}

/** 按坐标反查地区并读取当地实况天气；只返回地区名称和天气，不保存坐标。 */
export async function fetchStatusWeatherByLocation(latitude: number, longitude: number) {
  const place = await reverseStatusWeatherLocation(latitude, longitude);
  const weather = await fetchStatusWeather(place);
  return {
    ...weather,
    place: {
      province: place.province,
      city: place.city,
      district: place.district,
      adcode: place.adcode,
    },
  };
}
