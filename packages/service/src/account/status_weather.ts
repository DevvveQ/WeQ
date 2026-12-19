import { networkFetch } from '@weq/network';

interface WeatherLocation {
  province: string;
  city: string;
  district: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function text(value: unknown, maxLength: number) {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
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

/** 只发送用户所选的地区名称。桌面和 Web 共用同一服务端请求。 */
export async function fetchStatusWeather(location: WeatherLocation) {
  const url = new URL('https://i.news.qq.com/weather/common');
  url.search = new URLSearchParams({
    source: 'pc',
    weather_type: 'observe|tips|index',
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
  return {
    condition,
    conditionCode,
    temperature: Number(degree),
    tip,
    observedAt: observationTime(observe?.update_time),
  };
}
