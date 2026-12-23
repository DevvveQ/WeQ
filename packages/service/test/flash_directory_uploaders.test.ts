import { describe, expect, it, vi } from 'vitest';

const network = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@weq/network', () => ({ networkFetch: network.fetch }));

const { FlashTransferClient } = await import('../src/account/flashtransfer/client');

describe('FlashTransferClient 目录列表', () => {
  it('映射文件与上传人资料', async () => {
    network.fetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          retcode: 0,
          data: {
            file_lists: [
              {
                is_end: true,
                pagination_info: '',
                uploader_info: {
                  uploaders: [
                    {
                      uploader_id: 'uploader-1',
                      nickname: '蔗蓝',
                      avatar_url: 'https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=10001',
                    },
                    { uploader_id: '', nickname: '无效', avatar_url: '' },
                  ],
                },
                file_list: [
                  {
                    name: '示例.ipa',
                    file_size: '42',
                    srv_fileid: 'file-1',
                    uploader_id: 'uploader-1',
                    upload_batch_id: 'batch-1',
                    create_timestamp: '1798025884307',
                    physical: { id: 'physical-1', status: 2 },
                  },
                ],
              },
            ],
          },
        }),
        { status: 200 },
      ),
    );

    const result = await new FlashTransferClient().listDirectory('fileset-1', '');

    expect(result.files).toEqual([
      expect.objectContaining({
        name: '示例.ipa',
        fileSize: 42,
        fileId: 'file-1',
        physicalId: 'physical-1',
        uploaderId: 'uploader-1',
        uploadBatchId: 'batch-1',
        createTimestamp: 1798025884307,
        status: 2,
      }),
    ]);
    expect(result.uploaders).toEqual([
      {
        id: 'uploader-1',
        nickname: '蔗蓝',
        avatarUrl: 'https://thirdqq.qlogo.cn/g?b=sdk&s=100&nk=10001',
      },
    ]);
  });
});
