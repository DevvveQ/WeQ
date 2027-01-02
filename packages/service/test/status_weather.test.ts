import { withNetworkTransport } from '@weq/network';
import { describe, expect, it } from 'vitest';
import {
  fetchStatusWeatherByLocation,
  reverseStatusWeatherLocation,
} from '../src/account/status_weather';

describe('status weather location', () => {
  it('按坐标反查大陆区县并优先选择区县级结果', async () => {
    let requested = '';
    const place = await withNetworkTransport(
      async (input) => {
        requested = String(input);
        return new Response(
          JSON.stringify({
            total: 4,
            results: [
              {
                name: 'Tokyo',
                level: 'city',
                country_code: 'JP',
                province: 'Tokyo',
                city: 'Tokyo',
                adcode: '999999',
              },
              {
                name: '北京市',
                level: 'province',
                country_code: 'CN',
                province: '北京市',
                adcode: '110000',
              },
              {
                name: '东城区',
                level: 'district',
                country_code: 'CN',
                province: '北京市',
                city: '北京城区',
                district: '东城区',
                adcode: '110101',
              },
              {
                name: '朝阳区',
                level: 'district',
                country_code: 'CN',
                province: '北京市',
                city: '北京城区',
                district: '朝阳区',
                adcode: '110105',
              },
            ],
          }),
          { status: 200 },
        );
      },
      () => reverseStatusWeatherLocation(39.9042, 116.4074),
    );
    const url = new URL(requested);
    expect(url.origin + url.pathname).toBe('https://uapis.cn/api/v1/misc/district');
    expect(url.searchParams.get('lat')).toBe('39.9042');
    expect(url.searchParams.get('lng')).toBe('116.4074');
    expect(place).toEqual({
      province: '北京市',
      city: '北京城区',
      district: '东城区',
      adcode: '110101',
    });
  });

  it('只有市级结果时返回市级并留空区县', async () => {
    const place = await withNetworkTransport(
      async () =>
        new Response(
          JSON.stringify({
            results: [
              {
                name: '成都市',
                level: 'city',
                country_code: 'CN',
                province: '四川省',
                city: '成都市',
                adcode: '510100',
              },
            ],
          }),
          { status: 200 },
        ),
      () => reverseStatusWeatherLocation(30.57, 104.06),
    );
    expect(place).toEqual({
      province: '四川省',
      city: '成都市',
      district: '',
      adcode: '510100',
    });
  });

  it('境外或缺少有效结果时提示手动选择地区', async () => {
    await expect(
      withNetworkTransport(
        async () =>
          new Response(
            JSON.stringify({
              results: [
                {
                  name: 'Tokyo',
                  level: 'city',
                  country_code: 'JP',
                  province: 'Tokyo',
                  city: 'Tokyo',
                },
              ],
            }),
            { status: 200 },
          ),
        () => reverseStatusWeatherLocation(35.6762, 139.6503),
      ),
    ).rejects.toThrow('暂不支持自动填写');
  });

  it('按坐标先反查地区再读取当地实况天气', async () => {
    const requested: string[] = [];
    const weather = await withNetworkTransport(
      async (input) => {
        const url = String(input);
        requested.push(url);
        if (url.startsWith('https://uapis.cn/api/v1/misc/district')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  level: 'district',
                  country_code: 'CN',
                  province: '北京市',
                  city: '北京市',
                  district: '东城区',
                  adcode: '110101',
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            status: 200,
            data: {
              observe: {
                weather: '晴',
                weather_code: '01',
                degree: '18',
                humidity: '46',
                wind_direction_name: '西北风',
                wind_power: '3-4',
                update_time: '202612021010',
              },
              air: { aqi_name: '良', aqi_level: 2 },
              forecast_24h: [
                { time: '2026-12-01', min_degree: '2', max_degree: '10' },
                { time: '2026-12-02', min_degree: '-3', max_degree: '8' },
              ],
              tips: { observe: { tip: '昼夜温差较大' } },
            },
          }),
          { status: 200 },
        );
      },
      () => fetchStatusWeatherByLocation(39.9042, 116.4074),
    );
    expect(requested).toHaveLength(2);
    const weatherUrl = new URL(requested[1]!);
    expect(weatherUrl.origin + weatherUrl.pathname).toBe('https://i.news.qq.com/weather/common');
    expect(weatherUrl.searchParams.get('weather_type')).toContain('air');
    expect(weatherUrl.searchParams.get('weather_type')).toContain('forecast_24h');
    expect(weatherUrl.searchParams.get('city')).toBe('北京市');
    expect(weatherUrl.searchParams.get('county')).toBe('东城区');
    expect(weather).toEqual({
      condition: '晴',
      conditionCode: '01',
      temperature: 18,
      tip: '昼夜温差较大',
      observedAt: Date.parse('2026-12-02T10:10:00+08:00') / 1000,
      humidity: 46,
      windDirection: '西北风',
      windPower: '3-4级',
      airQuality: '良',
      airLevel: 2,
      high: 8,
      low: -3,
      place: {
        province: '北京市',
        city: '北京市',
        district: '东城区',
        adcode: '110101',
      },
    });
  });
});
