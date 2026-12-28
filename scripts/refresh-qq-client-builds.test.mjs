import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { extractDesktopBuildFromBuffer } from './extract-qq-desktop-build.mjs';
import { mergeDesktopBuilds, mergeSupportedEntry } from './merge-version-reports.mjs';
import {
  fetchOfficialAndroid,
  fetchTelegramGrayAndroids,
  findUnmatchedIosReleases,
  importNapcat,
  importOfficialAndroid,
  importQqDecoder,
  importQqntPatcher,
  importShirobotPresets,
  importSupplementAndroidDir,
  importSupplementAndroidGray,
  importSupplementDesktop,
  importSupportedDesktop,
  importWeqAnchors,
  mergeIosAppStoreWatch,
  parseAppidIni,
  parseIosAppStoreLookup,
  parseJni,
  parseJniZip,
  parseTelegramUpdates,
  readCatalog,
  serialize,
  serializeCatalog,
  serializeIosAppStoreWatch,
} from './refresh-qq-client-builds.mjs';

const row = (platform, version, arch, extra = {}) => ({ platform, version, arch, ...extra });
const raw = Object.fromEntries(
  Array.from({ length: 110 }, (_, index) => [
    String(537100000 + index),
    [row('Windows', '9.9.38.55723', 'X64')],
  ]),
);

function fixture(method = 0) {
  const name = Buffer.from('assets/jni.ini'),
    content = Buffer.from('JNI=256\nPID=537413087\nPID_PAD=537413126\n');
  const compressed = method ? deflateRawSync(content) : content;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(name.length, 26);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(method, 10);
  cd.writeUInt32LE(compressed.length, 20);
  cd.writeUInt32LE(content.length, 24);
  cd.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(cd.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + compressed.length, 16);
  return Buffer.concat([local, name, compressed, cd, name, end]);
}

function apkFetch(apk, { omitAcceptRanges = false } = {}) {
  const requests = [];
  const fetcher = async (url, options = {}) => {
    if (url.includes('mobileConfig.json'))
      return Response.json({
        android: {
          version: '9.5.0',
          x64Link: 'https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.0.44475_abc.apk',
        },
      });
    if (options.method === 'HEAD') {
      const headers = { 'content-length': String(apk.length) };
      if (!omitAcceptRanges) headers['accept-ranges'] = 'bytes';
      return new Response(null, { headers });
    }
    const match = options.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const start = Number(match[1]),
      end = Number(match[2]);
    requests.push([start, end]);
    return new Response(apk.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${apk.length}` },
    });
  };
  return { fetcher, requests };
}

test('官方 Android 用 ZIP 范围读取真实 PID / PID_PAD，缺 accept-ranges 头仍可尝试 206', async () => {
  const apk = fixture(),
    { fetcher, requests } = apkFetch(apk);
  assert.deepEqual(await fetchOfficialAndroid(fetcher), {
    version: '9.5.0.44475',
    ids: { phone: '537413087', pad: '537413126' },
  });
  assert.ok(requests.length >= 3);
  assert.equal(parseJniZip(apk, '9.5.0.44475').size, 40);
  assert.throws(() => parseJni(Buffer.from('PID=537413087'), '9.5.0'), /Phone.*Pad/);
  assert.deepEqual(
    await fetchOfficialAndroid(apkFetch(fixture(8), { omitAcceptRanges: true }).fetcher),
    {
      version: '9.5.0.44475',
      ids: { phone: '537413087', pad: '537413126' },
    },
  );
});

test('Telegram 公开更新页解析官方 Android、灰度候选与桌面直链', () => {
  const html = `
    <div data-post="qq_updatelog/740">
      <span>#Beta 9.5.1.44500 灰度测试</span>
      <a href="https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.1.44500_ccc.apk">gray</a>
    </div>
    <div data-post="qq_updatelog/741">
      <a href="https://downv6.qq.com/qqweb/QQ_1/android_apk/9.3.95.44050_aaa.apk">old</a>
      <a href="https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.0.44475_bbb.apk?foo=1&amp;bar=2">new</a>
      <a href="https://qqdl.gtimg.cn/qqfile/QQNT/9.9.38/beta/4bf75e37/QQ9.9.38.55723_x64.exe">win</a>
    </div>
  `;
  const parsed = parseTelegramUpdates(html);
  assert.equal(parsed.android[0].version, '9.5.1.44500');
  assert.equal(parsed.android[1].version, '9.5.0.44475');
  assert.equal(parsed.android[1].url.includes('&bar=2'), true);
  assert.deepEqual(parsed.androidGray, [
    {
      url: 'https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.1.44500_ccc.apk',
      version: '9.5.1.44500',
    },
  ]);
  assert.equal(parsed.desktop[0].ext, 'exe');
});

function fixtureWithAppid(channel = 'GrayOne') {
  const jniName = Buffer.from('assets/jni.ini');
  const jniContent = Buffer.from('JNI=258\nPID=537500000\nPID_PAD=537500011\n');
  const appidName = Buffer.from('assets/appid.ini');
  const appidContent = Buffer.from(
    `{"appId":"537500000","channel":"${channel}"}{"appId":"537500011","channel":"${channel}"}`,
  );
  const files = [
    { name: jniName, content: jniContent },
    { name: appidName, content: appidContent },
  ];
  const locals = [];
  const cds = [];
  let offset = 0;
  for (const file of files) {
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(file.name.length, 26);
    locals.push(local, file.name, file.content);
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt32LE(file.content.length, 20);
    cd.writeUInt32LE(file.content.length, 24);
    cd.writeUInt16LE(file.name.length, 28);
    cd.writeUInt32LE(offset, 42);
    cds.push(cd, file.name);
    offset += local.length + file.name.length + file.content.length;
  }
  const cdBuf = Buffer.concat(cds);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, end]);
}

test('Android 灰度包须由包内 assets/appid.ini 确认为 Gray* 才入表', async () => {
  assert.deepEqual(
    parseAppidIni(
      Buffer.from('{"appId":"1","channel":"GuanWang"}{"appId":"2","channel":"GuanWang"}'),
    ),
    ['GuanWang'],
  );
  const html = `
    <div data-post="qq_updatelog/800">
      <span>灰度测试 9.5.1.44500</span>
      <a href="https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.1.44500_gray.apk">gray</a>
    </div>
    <div data-post="qq_updatelog/801">
      <span>更新说明提及灰度 9.5.2.44600</span>
      <a href="https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.2.44600_rel.apk">rel</a>
    </div>
  `;
  const grayApk = fixtureWithAppid('GrayOne');
  const relApk = fixtureWithAppid('GuanWang');
  const fetcher = async (url, options = {}) => {
    if (url.includes('t.me/s/qq_updatelog')) return new Response(html);
    const apk = url.includes('9.5.1.44500') ? grayApk : relApk;
    if (options.method === 'HEAD')
      return new Response(null, { headers: { 'content-length': String(apk.length) } });
    const match = options.headers.Range.match(/bytes=(\d+)-(\d+)/);
    const start = Number(match[1]);
    const end = Number(match[2]);
    return new Response(apk.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${apk.length}` },
    });
  };
  const results = await fetchTelegramGrayAndroids(fetcher, {});
  assert.deepEqual(results, [
    {
      version: '9.5.1.44500',
      ids: { phone: '537500000', pad: '537500011' },
      channel: 'GrayOne',
      beta: true,
      source: 'telegram-qq-updatelog',
    },
  ]);
  const imported = importOfficialAndroid(results[0], {}, results[0].source);
  assert.equal(imported['537500000'].beta, true);
  assert.deepEqual(imported['537500000'].channels, ['GrayOne']);
});

test('GuZhi223 android_phone/pad 导入不从 QUA 后缀猜渠道，Mips64 与版本折叠正常', () => {
  let entries = importSupplementAndroidDir(
    [
      {
        sub_app_id: 537393101,
        sort_version_name: '9.3.65.41500',
        qua: 'V1_AND_SQ_9.3.65_16240_YYB_D',
      },
      {
        sub_app_id: 537413087,
        sort_version_name: '9.5.0.44475',
        manifest_channel: 'GuanWang',
      },
      {
        sub_app_id: 537412625,
        sort_version_name: '9.5.0.44370',
        channel: 'gray',
        manifest_channel: 'GrayOne',
      },
    ],
    'phone',
  );
  entries = importSupplementAndroidDir(
    [{ sub_app_id: 537393140, sort_version_name: '9.3.65.41500' }],
    'pad',
    entries,
  );
  assert.deepEqual(entries['537393101'].forms, ['phone']);
  assert.deepEqual(entries['537393101'].channels, []);
  assert.deepEqual(entries['537393140'].forms, ['pad']);
  assert.deepEqual(entries['537413087'].channels, ['official']);
  assert.equal(entries['537412625'].beta, true);
  assert.deepEqual(entries['537412625'].channels, ['GrayOne']);

  const sample = structuredClone(raw);
  sample['537376500'] = [row('Linux', '3.2.31-51102', 'Mips64')];
  sample['537999999'] = [
    row('iOS', '9.5.0.123', 'Pad', { channel: 'AppStore' }),
    row('iOS', '9.5.0', 'Pad'),
  ];
  const qqdEntries = importQqDecoder(sample);
  assert.deepEqual(qqdEntries['537376500'].architectures, ['mips64el']);
  assert.deepEqual(qqdEntries['537999999'].versions, ['9.5.0.123']);
});

test('公开表合并复用 ID 的多构建，区分 TIM/架构纠偏及渠道', () => {
  const sample = structuredClone(raw);
  sample['537401671'] = [row('iOS', '9.3.86.617', 'Phone', { channel: 'AppStore' })];
  sample['537407149'] = [row('Android', '9.3.90.43625', 'Phone', { channel: 'vivo' })];
  sample['537337416'] = [
    row('Windows', '9.9.26.44498', 'X64'),
    row('Windows', '9.9.26.44563', 'X64'),
  ];
  sample['537282136'] = [row('Android', '4.0.99', 'Phone')];
  sample['537403760'] = [
    row('Linux', '3.2.35.54395', 'LoongArch', {
      source_url: 'https://t.me/linqiqi_backup/2965?single',
    }),
    row('Linux', '3.2.35.54395', 'Arm', {
      source_url:
        'https://qqdl.gtimg.cn/qqfile/QQNT/9.9.37/beta/abc/linuxqq_3.2.35-54395_arm64.deb',
    }),
  ];
  const entries = importQqDecoder(sample);
  assert.deepEqual(entries['537401671'].forms, ['phone']);
  assert.deepEqual(entries['537407149'].channels, ['vivo']);
  assert.deepEqual(entries['537337416'].versions, ['9.9.26-44498', '9.9.26-44563']);
  assert.equal(entries['537282136'].product, 'tim');
  assert.deepEqual(entries['537403760'].architectures, ['arm64']);
  assert.throws(() => importQqDecoder({}), /有效记录过少/);
  assert.throws(
    () =>
      importQqDecoder({ ...sample, 537401671: [row('Android', '9.3.86.617', 'Phone')] }, entries),
    /不同平台/,
  );
});

test('补充源：GuZhi223、QQNT-Patcher、ShiroBot 与 desktop supported.json 合并规则', () => {
  let entries = importSupplementDesktop({
    entries: [
      {
        platform: 'macos',
        version: '7.0.6-55723',
        subid: 537410832,
        architecture: 'universal',
        source_url: 'https://qqdl.gtimg.cn/qqfile/QQNT/9.9.38/beta/abc/QQ_v7.0.6.55723.dmg',
      },
      {
        platform: 'linux',
        version: '3.2.31-51102',
        subid: 537376500,
        architecture: 'mips64el',
        source_url:
          'https://github.com/Rodert/qq-versions/releases/download/tag/QQ_3.2.31_mips64el_01.deb',
      },
    ],
  });
  entries = importSupplementAndroidGray(
    {
      entries: [
        {
          version: '9.3.75.42245',
          manifest_channel: 'GrayOne',
          phone_subid: 537397314,
          pad_subid: 537397325,
        },
      ],
    },
    entries,
  );
  entries = importQqntPatcher(
    {
      537282233: { platform: 'Watch', version: 'QQ 9.0.7.2561' },
      537246140: { summary: 'QQ(HD) 3.2.12-28060', version: 'QQ(HD) 3.2.12-28060' },
      537264175: { platform: 'TIM', version: '4.0.98.4012' },
      537413088: {
        platform: 'Android',
        version: '9.5.0.44475',
        arch: 'Phone',
        channel: '应用宝 / 三星 / 应用汇',
      },
    },
    entries,
  );
  entries = importShirobotPresets(
    [
      {
        Os: 'Harmony',
        VendorOs: 'HarmonyOS',
        CurrentVersion: '9.2.71',
        SubAppId: 537390531,
        _file: 'harmony-9.2.71.json',
      },
      {
        Os: 'ANDROID',
        CurrentVersion: '9.3.80.555ca0cf',
        Qua: 'V1_AND_SQ_9.3.80_16750_YYB_D',
        SubAppId: 537400153,
        _file: 'android-pad-9.3.80-16750.json',
      },
    ],
    entries,
  );
  entries = importSupportedDesktop(
    {
      platforms: {
        'windows-x64': [
          {
            version: '9.9.38',
            desktopBuild: {
              platform: 'windows',
              version: '9.9.38-55723',
              subAppId: '537410808',
              architecture: 'x64',
            },
          },
        ],
      },
    },
    entries,
  );
  assert.equal(entries['537410832'].platform, 'macos');
  assert.deepEqual(entries['537376500'].architectures, ['mips64el']);
  assert.equal(entries['537397314'].beta, true);
  assert.equal(entries['537282233'].product, 'watch');
  assert.equal(entries['537246140'], undefined);
  assert.equal(entries['537264175'].product, 'tim');
  assert.deepEqual(entries['537413088'].channels, ['应用宝', '三星', '应用汇']);
  assert.equal(entries['537390531'].platform, 'harmonyos');
  assert.deepEqual(entries['537400153'].channels, []);
  assert.equal(entries['537410808'].platform, 'windows');
  const anchors = importWeqAnchors();
  assert.deepEqual(anchors['537404806']?.versions, ['9.9.38-55173']);
  assert.deepEqual(anchors['537404923']?.versions, ['9.9.38-55398']);
  assert.deepEqual(anchors['537404830']?.versions, ['7.0.5-55173']);
  assert.deepEqual(anchors['537404842']?.architectures, ['x64']);
});

test('merge-version-reports 与 importSupportedDesktop 保留同营销版热修换包的历史 desktopBuilds', () => {
  const list = [];
  mergeSupportedEntry(list, {
    version: '9.9.38',
    url: 'https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.38/release/8742bdc3/QQ_9.9.38_261202_x64_01.exe',
    desktopBuild: {
      platform: 'windows',
      version: '9.9.38-55173',
      subAppId: '537404806',
      architecture: 'x64',
    },
  });
  mergeSupportedEntry(list, {
    version: '9.9.38',
    url: 'https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.38/release/35c0ae46/QQ_9.9.38_261207_x64_01.exe',
    desktopBuild: {
      platform: 'windows',
      version: '9.9.38-55398',
      subAppId: '537404806',
      architecture: 'x64',
    },
  });
  mergeSupportedEntry(list, {
    version: '9.9.38',
    url: 'https://qqdl.gtimg.cn/qqfile/QQNTV2/9.9.38/release/4bf75e37/QQ_9.9.38_261216_x64_01.exe',
    desktopBuild: {
      platform: 'windows',
      version: '9.9.38-55723',
      subAppId: '537410808',
      architecture: 'x64',
    },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].desktopBuild.version, '9.9.38-55723');
  assert.equal(list[0].desktopBuilds.length, 3);
  assert.equal(
    mergeDesktopBuilds(list[0], {
      platform: 'windows',
      version: '9.9.38-55398',
      subAppId: '537404806',
      architecture: 'x64',
    }).length,
    3,
  );

  const imported = serializeCatalog(
    importSupportedDesktop({ platforms: { 'windows-x64': list } }),
  ).entries;
  assert.deepEqual(imported['537404806']?.versions, ['9.9.38-55173', '9.9.38-55398']);
  assert.deepEqual(imported['537404806']?.architectures, ['x64']);
  assert.deepEqual(imported['537404806']?.channels, ['official']);
  assert.deepEqual(imported['537410808']?.versions, ['9.9.38-55723']);
});

test('裸 QQ 和 Pad 不生成系统，旧目录不能把猜测重新导入', () => {
  const known = importWeqAnchors();
  const imported = importQqntPatcher(
    {
      537260041: { version: 'QQ 9.1.25.21821' },
      537383527: { version: 'QQ 9.3.50.604' },
      537260069: { version: 'QQ(Pad) 9.1.25.21820' },
      537385876: { version: 'QQ 9.3.55' },
    },
    known,
  );
  assert.deepEqual(imported, known);
  const legacy = {
    schemaVersion: 1,
    entries: {
      537383527: { platform: 'android', versions: ['9.3.50.604'], sources: ['qqnt-patcher'] },
    },
  };
  assert.deepEqual(readCatalog(legacy), {});
  const confirmed = importQqntPatcher({
    537900123: { platform: 'Android', arch: 'Phone', version: '9.3.50.40225' },
  });
  assert.equal(readCatalog(serializeCatalog(confirmed))['537900123'].platform, 'android');
});

test('ShiroBot 桌面预设与已有同构建号锚点跨批次冲突时跳过，读旧表同步清理', () => {
  const known = importWeqAnchors();
  const imported = importShirobotPresets(
    [
      {
        Os: 'Linux',
        CurrentVersion: '3.2.36-55173',
        Qua: 'V1_LNX_NQ_3.2.36_55173_GW_B',
        SubAppId: 537404088,
        _file: 'linux-3.2.36-55173.json',
      },
      {
        Os: 'Mac',
        CurrentVersion: '7.0.5-55173',
        Qua: 'V1_MAC_NQ_7.0.5_55173_GW_B',
        SubAppId: 537404830,
        _file: 'mac-7.0.5-55173.json',
      },
    ],
    known,
  );
  assert.equal(imported['537404088'], undefined);
  assert.equal(imported['537404830']?.platform, 'macos');
  assert.deepEqual(serializeCatalog(imported).entries['537404830']?.versions, ['7.0.5-55173']);

  const dirtyCatalog = {
    schemaVersion: 1,
    entries: {
      537404088: {
        platform: 'linux',
        versions: ['3.2.36-55173'],
        sources: ['shirobot-presets'],
      },
      537404830: {
        platform: 'macos',
        versions: ['7.0.5-55173'],
        architectures: ['universal'],
        sources: ['shirobot-presets'],
      },
      537404842: {
        platform: 'linux',
        versions: ['3.2.36-55173'],
        sources: ['weq'],
      },
    },
  };
  const cleaned = readCatalog(dirtyCatalog);
  assert.equal(cleaned['537404088'], undefined);
  assert.equal(cleaned['537404830']?.platform, 'macos');
  assert.equal(cleaned['537404842']?.platform, 'linux');
});

test('QQNT-Patcher 保留历史 Android、桌面、TIM、日期与安装包，跳过 iOS 标准槽与 HD 冲突', () => {
  const entries = importQqntPatcher({
    537164840: { version: 'QQ 8.9.63.11390' },
    537164888: { version: 'QQ(Pad) 8.9.63.11390' },
    537319829: { version: 'QQ(Mac) 6.9.82-40824' },
    537340717: { version: 'QQ 9.2.70' },
    537341685: { platform: 'Android', arch: 'Phone', version: '9.2.70.34275' },
    537341724: { platform: 'Android', arch: 'Pad', version: '9.2.70.34275' },
    537264175: { platform: 'TIM', version: '4.0.98.4012' },
    537261188: { version: 'QQ(Pad) 4.0.96.4010' },
    537115945: { version: 'TIM 3.4.6' },
    537246140: { version: 'QQ(HD) 3.2.12-28060' },
    537266450: {
      platform: 'Windows',
      arch: 'X64 / Arm',
      versions: ['9.9.17.31245', '9.9.17.31219'],
      dates: ['2025-01-07', '2025-01-06'],
    },
    537266485: {
      platform: 'Linux',
      version: '3.2.15.31245',
      packages: ['DEB', 'RPM', 'APPIMAGE'],
      date: '2025-01-07',
    },
  });
  assert.equal(entries['537164840'], undefined);
  assert.equal(entries['537164888'], undefined);
  assert.equal(entries['537319829'].platform, 'macos');
  assert.equal(entries['537340717'], undefined);
  assert.equal(entries['537264175'].product, 'tim');
  assert.equal(entries['537261188'].product, 'tim');
  assert.deepEqual(entries['537261188'].forms, ['pad']);
  assert.equal(entries['537115945'], undefined);
  assert.equal(entries['537246140'], undefined);
  assert.deepEqual(entries['537266450'].architectures, ['arm64', 'x64']);
  assert.deepEqual(entries['537266450'].releaseDates, ['2025-01-06', '2025-01-07']);
  assert.deepEqual(entries['537266485'].packages, ['APPIMAGE', 'DEB', 'RPM']);
});

test('desktop major.node 提取 QQAppId 与 QUA', () => {
  const buf = Buffer.from(
    'prefix\0QQAppId/537382843\0mid\0V1_MAC_NQ_7.0.1_52892_GW_B\0suffix',
    'latin1',
  );
  assert.deepEqual(
    extractDesktopBuildFromBuffer(buf, {
      platform: 'macos-arm64',
      version: '7.0.1',
      url: 'https://qqdl.gtimg.cn/qqfile/QQNT/9.9.35/beta/abc/QQ_v7.0.1.52892.dmg',
    }),
    {
      platform: 'macos',
      version: '7.0.1-52892',
      subAppId: '537382843',
      qua: 'V1_MAC_NQ_7.0.1_52892_GW_B',
      architecture: 'universal',
    },
  );
});

test('NapCat 只取 QUA 可核实的值，同一 ID 多版本保留而不推断平台', () => {
  const entries = importNapcat({
    '9.9.21-38711': { appid: 537307655, qua: 'V1_WIN_NQ_9.9.21_38626_GW_B' },
    '3.2.31-51102-arm64': { appid: 537376498, qua: 'V1_LNX_NQ_3.2.31_51102_GW_B' },
  });
  assert.deepEqual(entries['537307655'].versions, ['9.9.21-38626', '9.9.21-38711']);
  assert.deepEqual(entries['537376498'].architectures, ['arm64']);
  const android = importOfficialAndroid({
    version: '9.5.0.44475',
    ids: { phone: '537413087', pad: '537413126' },
  });
  assert.deepEqual(android['537413126'].forms, ['pad']);
  const weq = serializeCatalog(importWeqAnchors()).entries;
  assert.equal(weq['537404659'].platform, 'linux');
  assert.deepEqual(weq['537410832'].channels, ['official']);
  assert.deepEqual(weq['537410833'], {
    platform: 'macos',
    versions: ['7.0.6-55723'],
    architectures: ['universal'],
    channels: ['AppStore'],
    sources: ['weq'],
  });
  assert.deepEqual(weq['537298352'].channels, ['应用宝', '应用汇']);
  assert.deepEqual(weq['537298354'], {
    platform: 'android',
    product: 'tim',
    versions: ['4.1.0'],
    forms: ['phone'],
    channels: ['小米'],
    sources: ['weq'],
  });
  assert.deepEqual(weq['537298312'], {
    platform: 'ios',
    product: 'tim',
    versions: ['4.1.0.81'],
    forms: ['phone'],
    sources: ['weq'],
  });
  assert.equal(weq['537298410'].product, 'tim');
  assert.deepEqual(weq['537298410'].forms, ['pad']);
  assert.deepEqual(weq['537298415'].channels, ['vivo']);
  assert.deepEqual(weq['537063883'].versions, ['2.5.4']);
  assert.deepEqual(weq['537412119'], {
    platform: 'ios',
    versions: ['9.5.0.610'],
    forms: ['phone'],
    sources: ['weq'],
  });
  assert.deepEqual(weq['537408679'], {
    platform: 'ios',
    versions: ['9.3.95.616'],
    forms: ['pad'],
    sources: ['weq'],
  });
  assert.deepEqual(weq['537403760'].architectures, ['arm64']);
  const mergedPatcher = importQqntPatcher(
    {
      537403760: { platform: 'Linux', arch: 'LoongArch / Arm', version: '3.2.35-54395' },
    },
    importWeqAnchors(),
  );
  assert.deepEqual(mergedPatcher['537403760'].architectures, ['arm64']);
  const decoderSample = structuredClone(raw);
  decoderSample['537403760'] = [row('Linux', '3.2.35-54395', 'LoongArch')];
  const mergedDecoder = importQqDecoder(decoderSample, importWeqAnchors());
  assert.deepEqual(mergedDecoder['537403760'].architectures, ['arm64']);
});

test('刷新旧表时按实测字段纠偏，保留补充来源的版本及未核定的架构', () => {
  const previous = serializeCatalog(importWeqAnchors());
  previous.entries['537403760'].architectures.push('loongarch');
  previous.entries['537408679'].forms.push('phone');
  const entries = importSupplementDesktop(
    {
      entries: [
        { subid: 537403760, platform: 'linux', version: '3.2.35-54396', architecture: 'loongarch' },
        { subid: 537404659, platform: 'linux', version: '3.2.36-55123', architecture: 'x64' },
      ],
    },
    importWeqAnchors(readCatalog(previous)),
  );
  const corrected = serializeCatalog(entries, previous);
  assert.deepEqual(corrected.entries['537403760'].architectures, ['arm64']);
  assert.deepEqual(corrected.entries['537403760'].versions, ['3.2.35-54395', '3.2.35-54396']);
  assert.deepEqual(corrected.entries['537408679'].forms, ['pad']);
  assert.deepEqual(corrected.entries['537404659'].architectures, ['x64']);
  assert.deepEqual(serializeCatalog(readCatalog(corrected), corrected), corrected);
});

test('序列化与旧数据保留，来源可读且不存签名链接', () => {
  const first = serializeCatalog(importQqDecoder(raw));
  const text = serialize(first);
  assert.ok(text.includes('"537401671":') || text.includes('"537100000":'));
  assert.ok(!text.includes('token='));
  assert.equal(JSON.parse(text).schemaVersion, 1);
  assert.equal(
    Object.keys(readCatalog(JSON.parse(text))).length,
    Object.keys(first.entries).length,
  );
  const same = serializeCatalog(
    readCatalog(JSON.parse(text)),
    first,
    new Date('2030-01-01T00:00:00Z'),
  );
  assert.equal(same.updatedAt, first.updatedAt);
  assert.deepEqual(
    serializeCatalog(importQqDecoder(raw, readCatalog(first)), first).entries,
    first.entries,
  );
});

test('iOS App Store Lookup 哨兵解析、去重合并与未匹配版本检测（不写入 L1 构建表）', () => {
  const observed = parseIosAppStoreLookup({
    resultCount: 1,
    results: [
      {
        trackId: 444934666,
        version: '9.5.0',
        currentVersionReleaseDate: '2026-12-18T03:11:13Z',
        minimumOsVersion: '15.0',
        fileSizeBytes: '970831872',
      },
    ],
  });
  assert.deepEqual(observed, {
    version: '9.5.0',
    releaseDate: '2026-12-18',
    releaseTimestamp: '2026-12-18T03:11:13Z',
    minimumOsVersion: '15.0',
    fileSizeBytes: 970831872,
  });
  assert.throws(
    () =>
      parseIosAppStoreLookup({
        results: [
          {
            trackId: 999999,
            version: '9.5.0',
            currentVersionReleaseDate: '2026-12-18T03:11:13Z',
          },
        ],
      }),
    /trackId/,
  );
  const first = mergeIosAppStoreWatch(null, {
    version: '9.3.95',
    releaseDate: '2026-12-08',
    releaseTimestamp: '2026-12-08T02:00:00Z',
  });
  const second = mergeIosAppStoreWatch(first, observed);
  assert.equal(second.latest.version, '9.5.0');
  assert.equal(second.releases.length, 2);
  const idempotent = mergeIosAppStoreWatch(second, observed);
  assert.equal(serializeIosAppStoreWatch(idempotent), serializeIosAppStoreWatch(second));
  const unmatched = findUnmatchedIosReleases(second, {
    537408668: { platform: 'ios', versions: ['9.3.95.616'] },
  });
  assert.deepEqual(
    unmatched.map((item) => item.version),
    ['9.5.0'],
  );
  assert.deepEqual(
    findUnmatchedIosReleases(second, {
      537408668: { platform: 'ios', versions: ['9.3.95.616'] },
      537412119: { platform: 'ios', versions: ['9.5.0.610'] },
    }),
    [],
  );
});

test('刷新保留鸿蒙公开配置和核实版本，不补齐候选或缺版本的编号', () => {
  const catalog = serializeCatalog(importWeqAnchors());
  for (const [id, form] of [
    ['537390531', 'phone'],
    ['537390542', 'pad'],
  ]) {
    assert.deepEqual(catalog.entries[id], {
      platform: 'harmonyos',
      versions: ['9.2.71'],
      forms: [form],
      sources: ['harmony-profiles'],
    });
  }
  assert.match(catalog.sources['harmony-profiles'], /harmony\.ts/);
  assert.equal(catalog.sources['napcat-reference'], undefined);
  for (const [id, form, version] of [
    ['537405211', 'phone', '9.2.90.7735'],
    ['537405222', 'pad', '9.2.90'],
  ]) {
    assert.deepEqual(catalog.entries[id], {
      platform: 'harmonyos',
      versions: [version],
      forms: [form],
      sources: ['weq'],
    });
  }
  assert.deepEqual(catalog.entries['537410833'], {
    platform: 'macos',
    versions: ['7.0.6-55723'],
    architectures: ['universal'],
    channels: ['AppStore'],
    sources: ['weq'],
  });
  for (const id of [537404831, 537405563, 537405574]) assert.equal(catalog.entries[id], undefined);
});
