import { afterEach, describe, expect, it, vi } from 'vitest';
import { getGroupAlbumFeed, parseGroupAlbumFeed } from '../src/account/web/group_album_feed';
import { computeBkn, WebAuthError, WebCredentialProvider } from '../src/account/web/credential';
import { WebQueryService } from '../src/account/web';
import {
  createGroupAlbum,
  deleteGroupAlbum,
  getGroupAlbumDetails,
  getGroupAlbumUploadPermission,
  modifyGroupAlbum,
} from '../src/account/web/group_album_management';
import { getGroupAlbumList, getGroupAlbumListing } from '../src/account/web/group_album';
import type { AccountSession } from '@weq/account';
import { GetAlbumMediaList } from '@weqbot/protocol';
import { GroupAlbumMediaService } from '../src/account/group_album_media';
import { albumCapabilities, albumMediaDeleteAllowed } from '../src/common/qq_permissions';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type GroupAlbumVideoUpload,
  parseAlbumVideoAck,
  uploadGroupAlbumVideo,
} from '../src/account/web/group_album_video';

describe('group_album_feed', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  const request = { groupCode: '123456', albumId: 'synthetic_album', batchId: '1700000000' };
  function response() {
    return {
      ret: 0,
      data: {
        hasmore: 0,
        attach_info: '',
        detail_data: {
          singledetail: {
            '0': { time: 1700000000 },
            '1': { user: { uin: '10001', nickname: '合成作者' } },
            '2': { subid: '1700000000' },
            '5': {
              qunid: '123456',
              albumid: 'synthetic_album',
              albumname: '合成相册',
              uploadnum: 2,
              picdata: [
                {
                  lloc: 'synthetic_image',
                  photourl: {
                    '1': {
                      url: 'https://qungz.photo.store.qq.com/synthetic/image',
                      width: 800,
                      height: 600,
                    },
                  },
                },
                {
                  lloc: 'synthetic_video',
                  videoflag: 1,
                  photourl: { '11': { url: 'https://qungz.photo.store.qq.com/synthetic/cover' } },
                  videodata: { videourl: 'https://video.qq.com/synthetic.mp4' },
                },
              ],
            },
            '10': {
              num: 1,
              commments: [
                {
                  commentid: 'synthetic_comment',
                  content: '合成评论',
                  date: 1700000001,
                  user: { uin: '10002', nickname: '合成评论者' },
                  replynum: 1,
                  replys: [
                    {
                      replyid: 'synthetic_reply',
                      content: '合成回复',
                      date: 1700000002,
                      user: { uin: '10003', nickname: '合成回复者' },
                    },
                  ],
                },
              ],
            },
          },
        },
      },
    };
  }
  it('按官方 cell 槽位读取真实身份、图片／视频、评论及回复，不依赖标题猜目标', () => {
    const page = parseGroupAlbumFeed(response(), request);
    expect(page).toMatchObject({
      ...request,
      albumName: '合成相册',
      author: { uin: '10001', name: '合成作者' },
      totalComments: 1,
      totalMedia: 2,
      hasMore: false,
      nextCursor: null,
    });
    expect(page.media.map((row) => [row.id, row.kind, row.url])).toEqual([
      ['synthetic_image', 'image', 'https://qungz.photo.store.qq.com/synthetic/image'],
      ['synthetic_video', 'video', 'https://video.qq.com/synthetic.mp4'],
    ]);
    expect(page.comments[0]).toMatchObject({
      id: 'synthetic_comment',
      content: '合成评论',
      replies: [{ id: 'synthetic_reply', content: '合成回复' }],
    });
  });
  it.each(['qunid', 'albumid'] as const)('错%s不能把别的群或相册显示在目标中', (field) => {
    const raw = response();
    raw.data.detail_data.singledetail['5'][field] = 'wrong';
    expect(() => parseGroupAlbumFeed(raw, request)).toThrow('不一致');
  });
  it('错批次、缺详情、缺业务码、认证拒绝分别报告，不误报空内容', () => {
    const raw = response();
    raw.data.detail_data.singledetail['2'].subid = '1700000001';
    expect(() => parseGroupAlbumFeed(raw, request)).toThrow('不一致');
    expect(() => parseGroupAlbumFeed({ ret: 0, data: {} }, request)).toThrow('未返回详情');
    expect(() => parseGroupAlbumFeed({ data: {} }, request)).toThrow('业务回执');
    expect(() => parseGroupAlbumFeed({ ret: -3000 }, request)).toThrow(WebAuthError);
    expect(() => parseGroupAlbumFeed({ ret: -1 }, request)).toThrow('code=-1');
  });

  it('旧定位视图使用服务端明确的父批次21，且拒绝与请求冲突的父批次', () => {
    const raw = response();
    raw.data.detail_data.singledetail['2'].subid = 'synthetic_view_subid';
    const detail = {
      ...raw,
      data: {
        ...raw.data,
        detail_data: {
          singledetail: {
            ...raw.data.detail_data.singledetail,
            '18': { busi_param: { '21': request.batchId } },
          },
        },
      },
    };
    expect(
      parseGroupAlbumFeed(detail, { ...request, legacyFocus: 'synthetic_focus!' }),
    ).toMatchObject({ batchId: request.batchId });
    detail.data.detail_data.singledetail['18'].busi_param['21'] = '1700000001';
    expect(() => parseGroupAlbumFeed(detail, request)).toThrow('不一致');
  });
  it('分页必须有前进的游标；缺失数量不伪造零', () => {
    const raw = response();
    raw.data.hasmore = 1;
    expect(() => parseGroupAlbumFeed(raw, request)).toThrow('分页');
    raw.data.attach_info = 'next';
    expect(parseGroupAlbumFeed(raw, request)).toMatchObject({ hasMore: true, nextCursor: 'next' });
    expect(() => parseGroupAlbumFeed(raw, { ...request, cursor: 'next' })).toThrow('分页');
    const empty = response();
    Object.assign(empty.data.detail_data.singledetail['10'], {
      num: undefined,
      commments: undefined,
    });
    expect(parseGroupAlbumFeed(empty, request)).toMatchObject({
      totalComments: null,
      comments: [],
    });
  });

  it('单独返回的主评论不丢失或重复，空占位不冒充真实评论', () => {
    const raw = response(),
      discussion = raw.data.detail_data.singledetail['10'];
    const main = { ...discussion.commments[0]!, commentid: 'synthetic_main', content: '主评论' };
    Object.assign(discussion, { main_comment: main });
    expect(parseGroupAlbumFeed(raw, request).comments.map((row) => row.id)).toEqual([
      'synthetic_main',
      'synthetic_comment',
    ]);
    Object.assign(discussion, { main_comment: discussion.commments[0] });
    expect(parseGroupAlbumFeed(raw, request).comments).toHaveLength(1);
    Object.assign(discussion, { main_comment: { commentid: 0 } });
    expect(parseGroupAlbumFeed(raw, request).comments).toHaveLength(1);
  });
  it('重复媒体、未知视频类型与损坏评论明确失败，不悄悄显示错误类型或空内容', () => {
    const duplicate = response();
    duplicate.data.detail_data.singledetail['5'].picdata[1]!.lloc = 'synthetic_image';
    expect(() => parseGroupAlbumFeed(duplicate, request)).toThrow('媒体身份无效');
    const unknown = response();
    Object.assign(unknown.data.detail_data.singledetail['5'].picdata[0]!, { videoflag: 2 });
    expect(() => parseGroupAlbumFeed(unknown, request)).toThrow('媒体类型未知');
    const broken = response();
    Object.assign(broken.data.detail_data.singledetail['10'].commments[0]!, { content: undefined });
    expect(() => parseGroupAlbumFeed(broken, request)).toThrow('评论记录无效');
  });
  it('GET 使用官方扁平字段及受控旧 URL，保留定位串，不把它猜成评论ID', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify(response()), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetcher);
    await getGroupAlbumFeed(
      { uin: '10001', skey: 'synthetic-skey', pskey: 'synthetic-pskey' },
      { ...request, legacyFocus: 'synthetic_focus!', cursor: 'previous' },
    );
    const [value, init] = fetcher.mock.calls[0]!;
    const url = new URL(String(value));
    expect(url.origin + url.pathname).toBe('https://h5.qzone.qq.com/groupphoto/inqq');
    expect(url.searchParams.get('cmd')).toBe('qunGetDetail');
    expect(url.searchParams.get('uin')).toBe('10001');
    expect(url.searchParams.get('g_tk')).toBe(String(computeBkn('synthetic-pskey')));
    expect(url.searchParams.get('refresh_type')).toBe('2');
    expect(url.searchParams.get('attach_info')).toBe('previous');
    const legacy = new URL(url.searchParams.get('mqqinfo.cell_operation.qq_url')!);
    expect(Object.fromEntries(legacy.searchParams)).toEqual({
      i: request.albumId,
      u: request.groupCode,
      p: request.batchId,
      a: '422',
      v: '2',
      cmd: '2',
      f: 'synthetic_focus!',
    });
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' },
    });
  });

  it('异步取票期间切换来源，业务读取不发出；取消也不会先取票', async () => {
    let current = true;
    const credential = vi
      .spyOn(WebCredentialProvider.prototype, 'forDomain')
      .mockImplementation(async () => {
        current = false;
        return { uin: '10001', skey: 'synthetic', pskey: 'synthetic' };
      });
    const fetcher = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetcher);
    const service = new WebQueryService(
      {} as never,
      { context: { uin: '10001' } } as never,
      () => 1,
    );
    const check = () => {
      if (!current) throw Error('synthetic-source-changed');
    };
    await expect(service.getGroupAlbumFeed(request, check)).rejects.toThrow('source-changed');
    expect(fetcher).not.toHaveBeenCalled();
    credential.mockClear();
    current = true;
    const controller = new AbortController();
    controller.abort();
    await expect(service.getGroupAlbumFeed(request, check, controller.signal)).rejects.toThrow();
    expect(credential).not.toHaveBeenCalled();
  });
  it('认证拒绝后的补取票之前也复核来源，不为旧请求再次取票或读取', async () => {
    let current = true;
    const credential = vi
      .spyOn(WebCredentialProvider.prototype, 'forDomain')
      .mockResolvedValue({ uin: '10001', skey: 'synthetic', pskey: 'synthetic' });
    vi.spyOn(WebCredentialProvider.prototype, 'invalidate').mockImplementation(() => {});
    const fetcher = vi.fn<typeof fetch>(async () => {
      current = false;
      return new Response('{"ret":-3000}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetcher);
    const service = new WebQueryService(
      {} as never,
      { context: { uin: '10001' } } as never,
      () => 1,
    );
    await expect(
      service.getGroupAlbumFeed(request, () => {
        if (!current) throw Error('synthetic-source-changed');
      }),
    ).rejects.toThrow('source-changed');
    expect(credential).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('group_album_management', () => {
  const credential = { uin: '10001', skey: 'synthetic-sk', pskey: 'synthetic-psk' };
  function respond(body: unknown) {
    const fetcher = vi.fn(async () => new Response(JSON.stringify(body)));
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('群相册管理 Web 请求', () => {
    it('翻页使用服务器 offset，而不是以记录数代替下一页起点', async () => {
      const fetcher = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ code: 0, data: { album: [{ id: 'a' }], total: 2, offset: 40 } }),
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({ code: 0, data: { album: [{ id: 'b' }], total: 2, offset: 80 } }),
          ),
        );
      vi.stubGlobal('fetch', fetcher);
      expect((await getGroupAlbumList(credential, '123')).map((row) => row.id)).toEqual(['a', 'b']);
      expect(new URL(String(fetcher.mock.calls[1]![0])).searchParams.get('start')).toBe('40');
    });
    it('相册字段缺失不能当成空表，明确 total=0 才允许缺省列表', async () => {
      respond({ code: 0, data: {} });
      await expect(getGroupAlbumList(credential, '123')).rejects.toThrow('列表缺失');
      respond({ code: 0, data: { total: 0, offset: 1000 } });
      expect(await getGroupAlbumList(credential, '123')).toEqual([]);
    });
    it('游标前进时保留去重后的相册，写前核对不能把相同结果当完整列表', async () => {
      const fetcher = vi.fn();
      vi.stubGlobal('fetch', fetcher);
      const pages = () => {
        fetcher
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({ code: 0, data: { album: [{ id: 'a' }], total: 3, offset: 1 } }),
            ),
          )
          .mockResolvedValueOnce(
            new Response(
              JSON.stringify({
                code: 0,
                data: { album: [{ id: 'a' }, { id: 'b' }], total: 2, offset: 3 },
              }),
            ),
          );
      };
      pages();
      const listing = await getGroupAlbumListing(credential, '123');
      expect(listing.complete).toBe(false);
      expect(listing.albums.map((row) => row.id)).toEqual(['a', 'b']);
      pages();
      await expect(getGroupAlbumList(credential, '123')).rejects.toThrow('不完整');
    });
    it('详情的 album 是单对象，保留原权限和已有封面，编辑只带回已存在字段', async () => {
      respond({ code: 0, data: { album: { id: 'a', privacy: 0, lloc: 'original-cover' } } });
      expect(await getGroupAlbumDetails(credential, '123', 'a', '10001')).toEqual({
        privacy: 0,
        lloc: 'original-cover',
      });
      const fetcher = respond({ code: 0 });
      await modifyGroupAlbum(credential, {
        groupId: '123',
        albumId: 'a',
        title: 'A',
        description: '',
        privacy: 0,
        lloc: 'original-cover',
      });
      expect(
        new URLSearchParams(
          String((fetcher.mock.calls[0] as unknown as [string, RequestInit])[1].body),
        ).get('lloc'),
      ).toBe('original-cover');
      respond({ code: 0, data: { album: { id: 'other', privacy: 0 } } });
      await expect(getGroupAlbumDetails(credential, '123', 'a', '10001')).rejects.toThrow(
        '目标不一致',
      );
    });
    it('新建复现官方字段，返回服务端相册 ID，不重放请求', async () => {
      const fetcher = respond({ code: 0, data: { albumid: 'synthetic-album' } });
      const beforeSend = vi.fn();
      await expect(
        createGroupAlbum(credential, {
          groupId: '123',
          title: ' 合成相册 ',
          description: '合成描述',
          beforeSend,
        }),
      ).resolves.toEqual({ albumId: 'synthetic-album' });
      expect(beforeSend).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledOnce();
      const [url, init] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
      expect(new URL(url).pathname).toBe(
        '/proxy/domain/u.photo.qzone.qq.com/cgi-bin/upp/qun_add_album_v2',
      );
      expect(new URL(url).searchParams.get('g_tk')).toBe(String(computeBkn(credential.pskey)));
      expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
      const body = new URLSearchParams(String(init.body));
      expect(Object.fromEntries(body)).toMatchObject({
        qunId: '123',
        uin: credential.uin,
        title: '合成相册',
        desc: '合成描述',
        priv: '1',
        platform: 'qzone',
        source: 'qzone',
      });
    });

    it('编辑显式保留原 priv=0，不套用默认权限、不附带封面或密码', async () => {
      const fetcher = respond({ code: 0, data: {} });
      await modifyGroupAlbum(credential, {
        groupId: '123',
        albumId: 'synthetic-album',
        title: '新名称',
        description: '',
        privacy: 0,
      });
      const [url, init] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
      expect(url).toContain('/qun_mod_album_v2?');
      const body = new URLSearchParams(String(init.body));
      expect(body.get('albumId')).toBe('synthetic-album');
      expect(body.get('priv')).toBe('0');
      expect(body.get('desc')).toBe('');
      expect(body.has('passwd')).toBe(false);
      expect(body.has('coverId')).toBe(false);
    });

    it('删除只携带目标群与相册，不混用删除媒体接口', async () => {
      const fetcher = respond({ code: 0 });
      await deleteGroupAlbum(credential, { groupId: '123', albumId: 'synthetic-album' });
      const [url, init] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
      expect(url).toContain('/qun_del_album_v2?');
      expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toMatchObject({
        qunId: '123',
        albumId: 'synthetic-album',
      });
    });

    it('formSender 包裹仅作为 JSON 数据解析，不执行脚本', async () => {
      const fetcher = vi.fn(
        async () =>
          new Response(
            '<script>frameElement.callback({"code":0,"data":{"albumid":"new"}});</script>',
          ),
      );
      vi.stubGlobal('fetch', fetcher);
      await expect(
        createGroupAlbum(credential, { groupId: '123', title: '新相册', description: '' }),
      ).resolves.toEqual({ albumId: 'new' });
    });

    it.each([{}, { code: '0' }, { code: 0, data: {} }, { code: 1, message: '无权限' }])(
      '不把缺少业务码、未知回执或缺 ID 当作新建成功：%j',
      async (body) => {
        const fetcher = respond(body);
        await expect(
          createGroupAlbum(credential, { groupId: '123', title: '新相册', description: '' }),
        ).rejects.toThrow();
        expect(fetcher).toHaveBeenCalledOnce();
      },
    );

    it('认证拒绝不自动换票重放写入', async () => {
      const fetcher = respond({ code: -3000, message: '登录失效' });
      await expect(
        deleteGroupAlbum(credential, { groupId: '123', albumId: 'synthetic-album' }),
      ).rejects.toBeInstanceOf(WebAuthError);
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it('网络结果不明不重试新建', async () => {
      const fetcher = vi.fn(async () => {
        throw new Error('synthetic disconnect');
      });
      vi.stubGlobal('fetch', fetcher);
      await expect(
        createGroupAlbum(credential, { groupId: '123', title: '新相册', description: '' }),
      ).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledOnce();
    });

    it('无效群号、名称和描述在网络前拒绝', async () => {
      const fetcher = respond({ code: 0 });
      for (const patch of [
        { groupId: '0' },
        { groupId: '123&qunId=456' },
        { groupId: '4294967296' },
        { title: '' },
        { title: 'x'.repeat(31) },
        { description: 'x'.repeat(2001) },
      ]) {
        await expect(
          createGroupAlbum(credential, {
            groupId: '123',
            title: '新相册',
            description: '',
            ...patch,
          }),
        ).rejects.toThrow();
      }
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('晚到的账号检查失败，不发送下一笔写入', async () => {
      const fetcher = respond({ code: 0 });
      await expect(
        deleteGroupAlbum(credential, {
          groupId: '123',
          albumId: 'synthetic-album',
          beforeSend: () => {
            throw new Error('来源已改变');
          },
        }),
      ).rejects.toThrow('来源已改变');
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('上传权限严格依赖权威数字字段，不把缺失或字符串 0 当作允许', async () => {
      const fetcher = respond({ code: 0, data: { uploadRight: 0 } });
      await expect(getGroupAlbumUploadPermission(credential, '123')).resolves.toMatchObject({
        allowed: true,
        status: 0,
      });
      const [url] = fetcher.mock.calls[0]! as unknown as [string, RequestInit];
      expect(new URL(url).searchParams.get('uin')).toBe(credential.uin);
      respond({ code: 0, data: { uploadRight: 1, msg: '仅管理员可上传' } });
      await expect(getGroupAlbumUploadPermission(credential, '123')).resolves.toMatchObject({
        allowed: false,
        status: 1,
      });
      for (const uploadRight of [undefined, '0', -1, 0.5]) {
        respond({ code: 0, data: { uploadRight } });
        await expect(getGroupAlbumUploadPermission(credential, '123')).rejects.toThrow();
      }
    });

    it('列表保留实际权限 0，缺字段不补默认权限', async () => {
      respond({ code: 0, data: { album: [{ id: 'a', privacy: 0 }, { id: 'b' }] } });
      expect((await getGroupAlbumList(credential, '123')).map((album) => album.privacy)).toEqual([
        0,
        null,
      ]);
    });

    it('列表缺少明确业务码时不能作为空相册或删除后不存在的证据', async () => {
      for (const body of [{}, { code: '0' }, { code: null }]) {
        respond(body);
        await expect(getGroupAlbumList(credential, '123')).rejects.toThrow();
      }
    });

    it('账号服务异步取票后再复核来源，阻止切源后的写请求', async () => {
      let current = true;
      vi.spyOn(WebCredentialProvider.prototype, 'forDomain').mockImplementation(async () => {
        current = false;
        return credential;
      });
      const fetcher = respond({ code: 0 });
      const service = new WebQueryService(
        { ptFetchOidbPskey: vi.fn() },
        { context: { uin: credential.uin } } as unknown as AccountSession,
        () => 101,
      );
      await expect(
        service.deleteGroupAlbum({
          groupId: '123',
          albumId: 'synthetic-album',
          beforeSend: () => {
            if (!current) throw new Error('来源已改变');
          },
        }),
      ).rejects.toThrow('来源已改变');
      expect(fetcher).not.toHaveBeenCalled();
    });

    it('账号服务遇到认证拒绝也不隐式重新取票重放新建', async () => {
      const credentials = vi
        .spyOn(WebCredentialProvider.prototype, 'forDomain')
        .mockResolvedValue(credential);
      const fetcher = respond({ code: -3000 });
      const service = new WebQueryService(
        { ptFetchOidbPskey: vi.fn() },
        { context: { uin: credential.uin } } as unknown as AccountSession,
        () => 101,
      );
      await expect(
        service.createGroupAlbum({ groupId: '123', title: '新相册', description: '' }),
      ).rejects.toBeInstanceOf(WebAuthError);
      expect(credentials).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledOnce();
    });
  });
});

describe('group_album_permissions', () => {
  afterEach(() => vi.restoreAllMocks());
  describe('群相册逐项能力', () => {
    it('编号是列表不是位掩码，未知返回与明确空列表分开', () => {
      expect(albumCapabilities(null)).toBeNull();
      expect(albumCapabilities([])?.upload).toBe(false);
      expect(albumCapabilities([3])).toMatchObject({
        create: false,
        modify: false,
        upload: true,
        deleteAlbum: false,
      });
      expect(albumCapabilities([1, 2, 4, 5, 6])).toMatchObject({
        create: true,
        modify: true,
        upload: false,
        deleteMedia: true,
        top: true,
        deleteAlbum: true,
      });
    });
    it('媒体删除遵循 Android 入口的 DELETEALBUM 或可信上传者，不误套同名编号', () => {
      expect(albumMediaDeleteAllowed(albumCapabilities([4]), false)).toBe(false);
      expect(albumMediaDeleteAllowed(albumCapabilities([6]), false)).toBe(true);
      expect(albumMediaDeleteAllowed(null, true)).toBe(true);
    });
    it('媒体列表序号不是错误码，服务端逐相册权限不被身份替换', async () => {
      const invoke = vi.spyOn(GetAlbumMediaList, 'invoke').mockResolvedValue({
        field1: 42,
        result: 0,
        data: {
          right: { operations: [2, 3] },
          mediaList: [],
        },
      });
      const service = new GroupAlbumMediaService(
        { sendPacket: vi.fn() },
        {} as AccountSession,
        () => 1,
      );
      expect((await service.getMediaList('123', 'album')).capabilities).toMatchObject({
        modify: true,
        upload: true,
        deleteAlbum: false,
      });
      invoke.mockResolvedValue({ result: 5 });
      await expect(service.getMediaList('123', 'album')).rejects.toThrow('retCode 5');
      invoke.mockResolvedValue({ data: {} });
      expect((await service.getMediaList('123', 'album')).capabilities).toBeNull();
      invoke.mockResolvedValue({
        data: { albumInfo: { albumId: 'other' }, right: { operations: [6] } },
      });
      await expect(service.getMediaList('123', 'album')).rejects.toThrow('目标相册不一致');
    });
  });
});

describe('group_album_video_upload', () => {
  afterEach(() => vi.unstubAllGlobals());
  function video(size: number) {
    const bytes = Buffer.alloc(size);
    bytes.write('ftyp', 4);
    return bytes;
  }
  const cred = { uin: '10001', skey: 'synthetic', pskey: 'synthetic' };
  const ack = (data: object) => new Response(JSON.stringify({ ret: 0, data: { ret: 0, ...data } }));
  function params(bytes: Uint8Array | string): GroupAlbumVideoUpload {
    return {
      groupId: '10003',
      albumId: 'synthetic-album',
      albumName: '合成相册',
      fileName: 'video.mp4',
      video: bytes,
      cover: Uint8Array.of(255, 216, 255, 217),
      durationMs: 9000000,
      width: 160,
      height: 90,
      beforeSend: () => {},
    };
  }
  describe('群相册视频分片与封面关联', () => {
    it('双层业务码和完成标志独立检查，封面不要求 photoInfo', () => {
      expect(() => parseAlbumVideoAck({ ret: 0, data: { ret: 1 } })).toThrow();
      expect(() => parseAlbumVideoAck({ ret: 0, data: {} })).toThrow();
      expect(parseAlbumVideoAck({ ret: 0, data: { ret: 0, flag: 1 } })).toEqual({
        ret: 0,
        flag: 1,
      });
    });
    it('不限制文件大小与时长，按服务器分片并用真实视频 ID 绑定封面', async () => {
      const size = 2 * 1024 * 1024 + 16;
      const bodies: Array<Record<string, unknown>> = [];
      const urls: string[] = [];
      let uploadOffset = 0;
      const fetch = vi.fn(async (url: string, init: RequestInit) => {
        urls.push(url);
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        bodies.push(body);
        if (url.includes('FileBatchControl')) {
          const control = (body.control_req as Array<Record<string, unknown>>)[0]!;
          return control.appid === 'video_qun'
            ? ack({ flag: 0, offset: 0, slice_size: 1024 * 1024, session: 'synthetic-session' })
            : ack({ flag: 1 });
        }
        expect(body.offset).toBe(uploadOffset);
        expect(Buffer.from(String(body.data), 'base64').length).toBeLessThanOrEqual(1024 * 1024);
        expect(body).not.toHaveProperty('token');
        uploadOffset = Number(body.end);
        return ack({
          flag: uploadOffset === size ? 1 : 0,
          ...(uploadOffset === size ? { biz: { sVid: 'synthetic-video-id' } } : {}),
        });
      });
      vi.stubGlobal('fetch', fetch);
      const dir = await mkdtemp(join(tmpdir(), 'weq-video-test-'));
      try {
        const path = join(dir, 'video.mp4');
        await writeFile(path, video(size));
        const onVideoProgress = vi.fn();
        expect(await uploadGroupAlbumVideo(cred, { ...params(path), onVideoProgress })).toEqual({
          videoId: 'synthetic-video-id',
        });
        expect(uploadOffset).toBe(size);
        expect(onVideoProgress.mock.calls).toEqual([
          [0, size],
          [1024 * 1024, size],
          [2 * 1024 * 1024, size],
          [size, size],
        ]);
        const last = (bodies.at(-1)!.control_req as Array<Record<string, unknown>>)[0]!;
        expect(last.biz_req).toMatchObject({
          sAlbumID: 'synthetic-album',
          stExtendInfo: { mapParams: { vid: 'synthetic-video-id' } },
        });
        expect(urls.filter((url) => url.includes('FileUploadVideo?'))).toHaveLength(3);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    it('写请求超时或中间片失败不重放，也不把视频传输成功当成相册发布成功', async () => {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(ack({ flag: 1, biz: { sVid: 'synthetic-id' } }))
        .mockRejectedValueOnce(new Error('网络断开'));
      vi.stubGlobal('fetch', fetch);
      await expect(uploadGroupAlbumVideo(cred, params(video(16)))).rejects.toThrow(
        '封面关联尚未确认',
      );
      expect(fetch).toHaveBeenCalledTimes(2);
    });
    it('每个网络请求前重核账号，切换后不继续封面写入', async () => {
      const p = params(video(16));
      let switched = false;
      p.beforeSend = () => {
        if (switched) throw new Error('切换');
      };
      const fetch = vi.fn(async () => {
        switched = true;
        return ack({ flag: 1, biz: { sVid: 'synthetic-id' } });
      });
      vi.stubGlobal('fetch', fetch);
      await expect(uploadGroupAlbumVideo(cred, p)).rejects.toThrow('封面关联尚未确认');
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});
