import { withNetworkTransport } from '@weq/network';
import { describe, expect, it } from 'vitest';
import { reverseStatusWeatherLocation } from '../src/account/status_weather';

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
});
