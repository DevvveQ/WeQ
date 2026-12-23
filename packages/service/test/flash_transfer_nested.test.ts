import { beforeEach, describe, expect, it, vi } from 'vitest';

const network = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('@weq/network', () => ({ networkFetch: network.fetch }));

beforeEach(() => network.fetch.mockReset());

const { FlashTransferClient } = await import('../src/account/flashtransfer/client');
const { FlashTransferResolver } = await import('../src/account/flashtransfer/resolver');

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

describe('闪传嵌套文件夹与压缩包浏览', () => {
  it('GetFileList 请求参数与抓包一致，目录与文件大小优先取 file_size', async () => {
    network.fetch.mockResolvedValueOnce(
      jsonResponse({
        retcode: 0,
        data: {
          file_lists: [
            {
              is_end: true,
              pagination_info: 'eyJ2IjoyLCJoIjoiOGY3NGUxMDVmNjNiODc5NCIsImUiOnRydWV9',
              file_list: [
                {
                  name: '666_caidan',
                  is_dir: true,
                  file_size: '6976',
                  file_physical_size: '0',
                  srv_fileid: '6c2149b0-c1f0-45fe-a3fa-74374a361f3e',
                  cli_fileid: '6c2149b0-c1f0-45fe-a3fa-74374a361f3e',
                  parent_id: '',
                  srv_parent_fileid: '',
                  uploader_id: '1',
                  upload_batch_id: '0',
                  create_timestamp: '1798041114000',
                  physical: { status: 2 },
                },
                {
                  name: 'bgls.json',
                  is_dir: false,
                  file_size: '3016',
                  file_physical_size: '0',
                  srv_fileid: '6fc3c0e8-109f-9561-b983-b646bfa0fa17',
                  cli_fileid: '6fc3c0e8-109f-9561-b983-b646bfa0fa17',
                  parent_id: '6fc3c0e8-109f-9561-b983-b646bfa0fa17',
                  physical: { id: 'phys-json', status: 2 },
                },
              ],
            },
          ],
        },
      }),
    );

    const result = await new FlashTransferClient().listDirectory('fileset-1', '');

    const [url, init] = network.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      'https://qfile.qq.com/http2rpc/gotrpc/noauth/trpc.file.FileFlashTrans/GetFileList',
    );
    expect(init.headers).toMatchObject({
      'X-Oidb': '{"uint32_command":"0x93d4", "uint32_service_type":"1"}',
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      fileset_id: 'fileset-1',
      support_folder_status: true,
      scene_type: 103,
      req_infos: [
        {
          parent_id: '',
          req_depth: 1,
          count: 70,
          pagination_info: null,
          filter_condition: { file_category: 0, exclude_deleted: true },
          sort_conditions: [
            { sort_field: 4, sort_order: 2 },
            { sort_field: 0, sort_order: 1 },
          ],
        },
      ],
    });
    expect(result.files).toEqual([
      expect.objectContaining({
        name: '666_caidan',
        isDir: true,
        fileSize: 6976,
        fileId: '6c2149b0-c1f0-45fe-a3fa-74374a361f3e',
        cliFileId: '6c2149b0-c1f0-45fe-a3fa-74374a361f3e',
        physicalId: '',
        status: 2,
      }),
      expect.objectContaining({
        name: 'bgls.json',
        isDir: false,
        fileSize: 3016,
        fileId: '6fc3c0e8-109f-9561-b983-b646bfa0fa17',
        physicalId: 'phys-json',
        status: 2,
      }),
    ]);
  });

  it('GetFileList 按目录 srv_fileid 递归进入嵌套子目录', async () => {
    network.fetch.mockResolvedValueOnce(
      jsonResponse({
        retcode: 0,
        data: {
          file_lists: [
            {
              is_end: true,
              file_list: [
                {
                  name: 'test3',
                  path: '2_6_',
                  is_dir: true,
                  file_size: '4550962',
                  srv_fileid: 'fc8b9769-70a2-0c62-d71e-57b42a75dc85',
                  cli_fileid: 'fc8b9769-70a2-0c62-d71e-57b42a75dc85',
                  parent_id: 'de196e9a-9564-6339-66bb-ede028cca933',
                  physical: { status: 2 },
                },
              ],
            },
          ],
        },
      }),
    );

    const result = await new FlashTransferClient().listDirectory(
      'fileset-1',
      'de196e9a-9564-6339-66bb-ede028cca933',
    );

    const [, init] = network.fetch.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).req_infos[0]).toMatchObject({
      parent_id: 'de196e9a-9564-6339-66bb-ede028cca933',
      req_depth: 1,
    });
    expect(result.files[0]).toMatchObject({
      name: 'test3',
      isDir: true,
      fileSize: 4550962,
      fileId: 'fc8b9769-70a2-0c62-d71e-57b42a75dc85',
      parentId: 'de196e9a-9564-6339-66bb-ede028cca933',
    });
  });

  it('GetCompressedFileFolder 按 cli_fileid 拉根节点和内部子目录', async () => {
    network.fetch
      .mockResolvedValueOnce(
        jsonResponse({
          retcode: 0,
          data: {
            file_lists: [
              {
                is_end: true,
                pagination_info: null,
                parent_id: '',
                file_list: [
                  {
                    name: '516',
                    path: '516',
                    is_dir: true,
                    file_size: '139821',
                    file_physical_size: '0',
                    srv_fileid: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
                    cli_fileid: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
                    parent_id: 'zipped_node_root_b88870f5eddf783b9d0dae7e58ca1cfae6758241',
                    physical: { status: 2 },
                  },
                ],
              },
            ],
          },
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse({
          retcode: 0,
          data: {
            file_lists: [
              {
                is_end: true,
                pagination_info: null,
                parent_id: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
                file_list: [
                  {
                    name: 'apng',
                    path: '516/apng',
                    is_dir: true,
                    file_size: '135975',
                    srv_fileid: 'zipped_node_f0e2502b-e58a-4a25-8a21-88a0391f5061',
                    cli_fileid: 'zipped_node_f0e2502b-e58a-4a25-8a21-88a0391f5061',
                    parent_id: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
                    physical: { status: 2 },
                  },
                  {
                    path: '516/apng/516.png',
                    is_dir: false,
                    file_size: '3846',
                    file_physical_size: '0',
                    srv_fileid: 'zipped_node_59b13a4e-749e-453f-badb-584b2f0059b7',
                    cli_fileid: 'zipped_node_59b13a4e-749e-453f-badb-584b2f0059b7',
                    parent_id: 'zipped_node_f0e2502b-e58a-4a25-8a21-88a0391f5061',
                    physical: { id: 'phys-png', status: 2 },
                  },
                ],
              },
            ],
          },
        }),
      );

    const client = new FlashTransferClient();
    const root = await client.listCompressedDirectory('fileset-1', 'zip-cli', '');
    const sub = await client.listCompressedDirectory(
      'fileset-1',
      'zip-cli',
      'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
    );

    const [firstUrl, firstInit] = network.fetch.mock.calls[0] as [string, RequestInit];
    expect(firstUrl).toBe(
      'https://qfile.qq.com/http2rpc/gotrpc/noauth/trpc.file.flashtransfer.FlashTransferService/GetCompressedFileFolder',
    );
    expect(firstInit.headers).toMatchObject({
      'X-Oidb': '{"uint32_command":"0x9402", "uint32_service_type":"1"}',
    });
    expect(JSON.parse(String(firstInit.body))).toEqual({
      fileset_id: 'fileset-1',
      cli_fileid: 'zip-cli',
      req_infos: [{ parent_id: '', req_depth: 1, count: 70 }],
      scene_type: 103,
    });
    const [, secondInit] = network.fetch.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(String(secondInit.body))).toEqual({
      fileset_id: 'fileset-1',
      cli_fileid: 'zip-cli',
      req_infos: [
        {
          parent_id: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
          req_depth: 1,
          count: 70,
        },
      ],
      scene_type: 103,
    });
    expect(root.files).toEqual([
      expect.objectContaining({
        name: '516',
        isDir: true,
        fileSize: 139821,
        fileId: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
        cliFileId: 'zipped_node_bd13cea6-748e-478e-a6c9-f625e6969746',
        status: 2,
      }),
    ]);
    // 压缩包内部节点 name 可能缺省，回退到 path 末段。
    expect(sub.files).toEqual([
      expect.objectContaining({
        name: 'apng',
        isDir: true,
        fileSize: 135975,
        fileId: 'zipped_node_f0e2502b-e58a-4a25-8a21-88a0391f5061',
      }),
      expect.objectContaining({
        name: '516.png',
        isDir: false,
        fileSize: 3846,
        fileId: 'zipped_node_59b13a4e-749e-453f-badb-584b2f0059b7',
        physicalId: 'phys-png',
      }),
    ]);
  });
});

describe('闪传下载解析压缩包内部结构', () => {
  it('选中压缩包内部目录时递归使用 GetCompressedFileFolder 并保留相对路径', async () => {
    const listCompressedFiles = vi.fn(
      async (_filesetId: string, _zipId: string, parentId: string) => {
        if (parentId === 'zipped_node_516') {
          return [
            {
              name: 'apng',
              isDir: true,
              fileSize: 135975,
              fileId: 'zipped_node_apng',
              parentId: 'zipped_node_516',
              filesetId: 'fileset-1',
              physicalId: '',
              cliFileId: 'zipped_node_apng',
              uploaderId: '',
              uploadBatchId: '',
              createTimestamp: 0,
              status: 2,
            },
          ];
        }
        if (parentId === 'zipped_node_apng') {
          return [
            {
              name: '516.png',
              isDir: false,
              fileSize: 135975,
              fileId: 'zipped_node_leaf',
              parentId: 'zipped_node_apng',
              filesetId: 'fileset-1',
              physicalId: 'phys-leaf',
              cliFileId: 'zipped_node_leaf',
              uploaderId: '',
              uploadBatchId: '',
              createTimestamp: 0,
              status: 2,
            },
          ];
        }
        return [];
      },
    );
    const listFiles = vi.fn(async () => []);
    const resolver = new FlashTransferResolver(
      { listFiles, listCompressedFiles } as unknown as InstanceType<typeof FlashTransferClient>,
      1,
    );

    const result = await resolver.resolveDownloads([
      {
        filesetId: 'fileset-1',
        fileId: 'zipped_node_516',
        physicalId: '',
        name: '516',
        fileSize: 0,
        path: '516.zip/516',
        isDir: true,
        isZipContent: true,
        zipFileId: 'zip-cli',
      },
    ]);

    expect(listFiles).not.toHaveBeenCalled();
    expect(listCompressedFiles.mock.calls).toEqual([
      ['fileset-1', 'zip-cli', 'zipped_node_516'],
      ['fileset-1', 'zip-cli', 'zipped_node_apng'],
    ]);
    expect(result).toEqual({
      errors: [],
      files: [
        {
          name: '516.png',
          physicalId: 'phys-leaf',
          relativePath: '516/apng/516.png',
          fileSize: 135975,
          filesetId: 'fileset-1',
        },
      ],
    });
  });

  it('选中压缩包内部叶子文件时直接用 physicalId 生成下载项', async () => {
    const resolver = new FlashTransferResolver(
      {
        listFiles: vi.fn(async () => []),
        listCompressedFiles: vi.fn(async () => []),
      } as unknown as InstanceType<typeof FlashTransferClient>,
      1,
    );

    const result = await resolver.resolveDownloads([
      {
        filesetId: 'fileset-1',
        fileId: 'zipped_node_leaf',
        physicalId: 'phys-leaf',
        name: '516.png',
        fileSize: 135975,
        path: '516.zip/516/apng/516.png',
        isDir: false,
        isZipContent: true,
        zipFileId: 'zip-cli',
      },
    ]);

    expect(result).toEqual({
      errors: [],
      files: [
        {
          name: '516.png',
          physicalId: 'phys-leaf',
          relativePath: '516.png',
          fileSize: 135975,
          filesetId: 'fileset-1',
        },
      ],
    });
  });
});
