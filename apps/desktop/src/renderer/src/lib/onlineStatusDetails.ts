import type { WeatherStatusDetails } from '@weqbot/protocol';
import regions from '@resources/weather/regions.json';

// 保持渲染器独立于协议包的 Node 传输入口。
export const BATTERY_STATUS = 1000;
export const WEATHER_STATUS = 1030;
export const STEPS_STATUS = 2017;

type Region = { code: string; name: string; children?: Region[] };

export const weatherProvinces: readonly Region[] = regions;
const municipalities = new Set(['11', '12', '31', '50']);

export interface WeatherDraft {
  provinceCode: string;
  cityCode: string;
  districtCode: string;
  condition: string;
  conditionCode: string;
  temperature: string;
  tip: string;
  observedAt?: number;
}

export const emptyWeatherDraft: WeatherDraft = {
  provinceCode: '',
  cityCode: '',
  districtCode: '',
  condition: '',
  conditionCode: '',
  temperature: '',
  tip: '',
};

function selectableDistricts(city: Region) {
  return (city.children ?? []).filter(
    ({ code, name }) => /^\d{6}$/.test(code) && name !== '市辖区',
  );
}

export function weatherCities(province?: Region): Region[] {
  if (!province) return [];
  if (municipalities.has(province.code))
    return [
      {
        code: `${province.code}00`,
        name: province.name,
        children: (province.children ?? []).flatMap(selectableDistricts),
      },
    ];
  return (province.children ?? []).flatMap((city) =>
    city.code.endsWith('90') ? selectableDistricts(city) : [city],
  );
}

export function weatherLocation(draft: WeatherDraft) {
  const province = weatherProvinces.find(({ code }) => code === draft.provinceCode);
  const cities = weatherCities(province);
  const city = cities.find(({ code }) => code === draft.cityCode);
  const districts = city ? selectableDistricts(city) : [];
  const district = districts.find(({ code }) => code === draft.districtCode);
  return { province, cities, city, districts, district };
}

export function weatherTemperature(value: string): number | undefined {
  if (/^-?\d{1,3}$/.test(value)) return Number(value);
}

export function batteryPercent(value: string): number | undefined {
  if (/^\d{1,3}$/.test(value) && Number(value) <= 100) return Number(value);
}

export function weatherStatusDetails(
  draft: WeatherDraft,
): Omit<WeatherStatusDetails, 'observedAt'> | undefined {
  const { city, district } = weatherLocation(draft);
  const temperature = weatherTemperature(draft.temperature);
  if (!city || temperature === undefined || !draft.condition.trim()) return;
  return {
    city: city.name,
    district: district?.name ?? '',
    regionCode: Number((district?.code ?? city.code).padEnd(6, '0')),
    condition: draft.condition.trim(),
    conditionCode: draft.conditionCode.trim() || '01',
    temperature,
    tip: draft.tip.trim(),
  };
}
