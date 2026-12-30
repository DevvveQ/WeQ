/**
 * Electron 原生二进制附件分段暂存 IPC 通道。
 *
 * 为什么不走 tRPC + superjson：渲染层无本机路径（剪贴板贴图、录音 WAV、拖拽内存文件等）的
 * `Uint8Array` 经 `toIpcElements` + superjson 会展开成十进制数字数组（体积膨胀 3~4 倍、
 * 主线程序列化数十毫秒）。通过 `ipcRenderer.invoke` 直传 `Uint8Array` 走结构化克隆，
 * 直接落盘到既有 `pickedBrowserFiles` / `browserFiles` 暂存句柄，零 base64、零十进制数组展开。
 */

export const BINARY_UPLOAD_PICKED_CHUNK_CHANNEL = 'upload:picked-file-chunk';
export const BINARY_UPLOAD_BROWSER_CHUNK_CHANNEL = 'upload:browser-file-chunk';

export interface BinaryUploadChunkRequest {
  expectedAccountUin: string;
  expectedAccountConfigId: string;
  uploadId: string;
  offset: number;
  bytes: Uint8Array;
}

export interface BinaryUploadBridge {
  stagePickedChunk(request: BinaryUploadChunkRequest): Promise<{ offset: number }>;
  stageBrowserFileChunk(request: BinaryUploadChunkRequest): Promise<{ offset: number }>;
}
