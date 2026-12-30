import type { WebContents } from 'electron';
import {
  BINARY_UPLOAD_BROWSER_CHUNK_CHANNEL,
  BINARY_UPLOAD_PICKED_CHUNK_CHANNEL,
} from '../shared/binary_upload_ipc';
import { handleBinaryUploadChunk } from './binary_upload_chunk';
import { pickedBrowserFiles } from './browser_files';
import { browserFiles } from './ipc/routers/account_shared';
import { assertResourceSource, requireResourceSource } from './ipc/routers/resource_source';
import { runtimeMaintenance } from './runtime_maintenance';
import { accountIpc } from './window_account_runtime';

export { handleBinaryUploadChunk };

const runtimeDeps = {
  requireOwner: requireResourceSource,
  assertOwner: assertResourceSource,
  runOperation: <T>(fn: () => Promise<T>, name: string) => runtimeMaintenance.operation(fn, name),
};

export function registerBinaryUploadIpc(mainContents: () => WebContents | undefined): void {
  const assertMainFrame = (event: Electron.IpcMainInvokeEvent) => {
    if (event.sender !== mainContents() || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('附件分段通道仅允许主窗口调用。');
    }
  };
  accountIpc.handle(BINARY_UPLOAD_PICKED_CHUNK_CHANNEL, (event, raw: unknown) => {
    assertMainFrame(event);
    return handleBinaryUploadChunk(pickedBrowserFiles, raw, 'account.pickedFileChunk', runtimeDeps);
  });
  accountIpc.handle(BINARY_UPLOAD_BROWSER_CHUNK_CHANNEL, (event, raw: unknown) => {
    assertMainFrame(event);
    return handleBinaryUploadChunk(browserFiles, raw, 'account.browserFileChunk', runtimeDeps);
  });
}
