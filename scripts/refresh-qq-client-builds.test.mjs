import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import {
  fetchOfficialAndroid,
  importNapcat,
  importOfficialAndroid,
  importQqDecoder,
  importWeqAnchors,
  parseJni,
  parseJniZip,
  readCatalog,
  serialize,
  serializeCatalog,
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
function apkFetch(apk) {
  const requests = [];
  const fetcher = async (url, options = {}) => {
    if (url.includes('mobileConfig.json'))
      return Response.json({
        android: {
          version: '9.5.0',
          x64Link: 'https://downv6.qq.com/qqweb/QQ_1/android_apk/9.5.0.44475_abc.apk',
        },
      });
    if (options.method === 'HEAD')
      return new Response(null, {
        headers: { 'content-length': String(apk.length), 'accept-ranges': 'bytes' },
      });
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

test('官方 Android 用 ZIP 范围读取真实 PID / PID_PAD，不下载 APK', async () => {
  const apk = fixture(),
    { fetcher, requests } = apkFetch(apk);
  assert.deepEqual(await fetchOfficialAndroid(fetcher), {
    version: '9.5.0.44475',
    ids: { phone: '537413087', pad: '537413126' },
  });
  assert.ok(requests.length >= 3);
  assert.equal(parseJniZip(apk, '9.5.0.44475').size, 40);
  assert.throws(() => parseJni(Buffer.from('PID=537413087'), '9.5.0'), /Phone.*Pad/);
  assert.deepEqual(await fetchOfficialAndroid(apkFetch(fixture(8)).fetcher), {
    version: '9.5.0.44475',
    ids: { phone: '537413087', pad: '537413126' },
  });
});

test('公开表合并复用 ID 的多构建，区分移动端、桌面架构及渠道', () => {
  raw['537401671'] = [row('iOS', '9.3.86.617', 'Phone', { channel: 'AppStore' })];
  raw['537407149'] = [row('Android', '9.3.90.43625', 'Phone', { channel: 'vivo' })];
  raw['537337416'] = [row('Windows', '9.9.26.44498', 'X64'), row('Windows', '9.9.26.44563', 'X64')];
  const entries = importQqDecoder(raw);
  assert.deepEqual(entries['537401671'].forms, ['phone']);
  assert.deepEqual(entries['537407149'].channels, ['vivo']);
  assert.deepEqual(entries['537337416'].versions, ['9.9.26-44498', '9.9.26-44563']);
  assert.throws(() => importQqDecoder({}), /有效记录过少/);
  assert.throws(
    () => importQqDecoder({ ...raw, 537401671: [row('Android', '9.3.86.617', 'Phone')] }, entries),
    /不同平台/,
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
  const weq = importWeqAnchors();
  assert.equal(weq['537404659'].platform, 'linux');
});

test('序列化与旧数据保留，来源可读且不存签名链接', () => {
  const first = serializeCatalog(importQqDecoder(raw));
  const text = serialize(first);
  assert.ok(text.includes('"537401671":'));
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
