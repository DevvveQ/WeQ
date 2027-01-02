import {
  Cloud,
  CloudFog,
  CloudHail,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  Haze,
  Sun,
  Tornado,
  Wind,
  type LucideIcon,
} from 'lucide-react';

export interface WeatherPlace {
  province: string;
  city: string;
  district: string;
  adcode?: string;
}

export interface WeatherNow {
  condition: string;
  conditionCode: string;
  temperature: number;
  tip: string;
  observedAt?: number;
  place: WeatherPlace;
  humidity?: number;
  windDirection?: string;
  windPower?: string;
  airQuality?: string;
  airLevel?: number;
  high?: number;
  low?: number;
}

export interface WeatherSnapshot extends WeatherNow {
  fetchedAt: number;
}

export interface WeatherVisual {
  icon: LucideIcon;
  label: string;
}

export type WeatherTone = 'clear' | 'cloudy' | 'rain' | 'snow' | 'storm' | 'fog' | 'wind';

function precipitationLabel(value: string, fallback: string) {
  if (/阵/.test(value)) return `阵${fallback}`;
  if (/小/.test(value)) return `小${fallback}`;
  if (/中/.test(value)) return `中${fallback}`;
  if (/暴/.test(value)) return `暴${fallback}`;
  if (/大/.test(value)) return `大${fallback}`;
  return fallback;
}

/** 顶栏只显示一两个字：晴、阴、多云、小雨、雾、沙尘等。 */
export function weatherVisual(condition: string): WeatherVisual {
  const value = condition.trim();
  if (!value) return { icon: CloudSun, label: '天气' };
  const primary = value.split(/转/)[0]?.trim() || value;
  if (/雷/.test(primary)) {
    return { icon: CloudLightning, label: /雨/.test(primary) ? '雷雨' : '雷电' };
  }
  if (/雨夹雪|雨雪/.test(primary)) return { icon: CloudSnow, label: '雨雪' };
  if (/冰雹/.test(primary)) return { icon: CloudHail, label: '冰雹' };
  if (/雪/.test(primary)) return { icon: CloudSnow, label: precipitationLabel(primary, '雪') };
  if (/雨/.test(primary)) return { icon: CloudRain, label: precipitationLabel(primary, '雨') };
  if (/雾/.test(primary)) return { icon: CloudFog, label: '雾' };
  if (/霾/.test(primary)) return { icon: Haze, label: '霾' };
  if (/沙尘暴/.test(primary)) return { icon: Tornado, label: '沙尘' };
  if (/沙尘|浮尘|扬沙/.test(primary)) return { icon: Wind, label: '沙尘' };
  if (/台风/.test(primary)) return { icon: Tornado, label: '台风' };
  if (/大风|风/.test(primary)) return { icon: Wind, label: '大风' };
  if (/多云/.test(primary)) return { icon: CloudSun, label: '多云' };
  if (/晴/.test(primary)) return { icon: Sun, label: '晴' };
  if (/阴/.test(primary)) return { icon: Cloud, label: '阴' };
  return { icon: Cloud, label: Array.from(primary).slice(0, 2).join('') };
}

/** 卡片背景按天气现象分色，营造对应的天空氛围。 */
export function weatherTone(condition: string): WeatherTone {
  const value = condition.trim();
  if (!value) return 'cloudy';
  const primary = value.split(/转/)[0]?.trim() || value;
  if (/雷/.test(primary)) return 'storm';
  if (/雨夹雪|雨雪|雪|冰雹/.test(primary)) return 'snow';
  if (/雨/.test(primary)) return 'rain';
  if (/雾|霾/.test(primary)) return 'fog';
  if (/沙尘|浮尘|扬沙|台风|大风|风/.test(primary)) return 'wind';
  if (/晴/.test(primary)) return 'clear';
  return 'cloudy';
}

export function weatherPlaceLabel(place: WeatherPlace) {
  const city = place.city.trim() || place.province.trim();
  const district = place.district.trim();
  if (!city) return district;
  if (!district || district === city) return city;
  return `${city} ${district}`;
}

export function weatherWindText(weather: Pick<WeatherNow, 'windDirection' | 'windPower'>) {
  const direction = weather.windDirection?.trim();
  const power = weather.windPower?.trim();
  if (!direction && !power) return '';
  if (!direction) return `风力 ${power}`;
  return power ? `${direction} ${power}` : direction;
}

export function weatherRangeText(weather: Pick<WeatherNow, 'high' | 'low'>) {
  if (typeof weather.high !== 'number' || typeof weather.low !== 'number') return '';
  return `${weather.high}/${weather.low}°C`;
}

export function weatherUpdatedText(snapshot: WeatherSnapshot) {
  const timestamp = snapshot.observedAt ? snapshot.observedAt * 1000 : snapshot.fetchedAt;
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Shanghai',
    }).format(timestamp);
  } catch {
    return '';
  }
}
