import { describe, expect, it } from 'vitest';
import { messageMediaKey, messageMediaTarget } from '../src/renderer/src/lib/messageMediaTarget';

const file = { type: 'file', data: { fileName: 'copy.png', fileToken: 'synthetic-file' } };
const message = {
  id: 'm1',
  msgId: '101',
  conversationId: 'u_peer',
  senderId: 'u_peer',
  senderName: '合成',
  text: '[文件]',
  createdAt: '2026-12-19T00:00:00.000Z',
  qqElements: [file],
};

function fixture() {
  const row = document.createElement('div');
  row.dataset.messageId = 'm1';
  const wrapper = document.createElement('span');
  wrapper.dataset.messageMediaKey = messageMediaKey(file);
  const ready = document.createElement('span');
  const image = document.createElement('img');
  image.className = 'qq-media-image';
  image.src = 'weq-media://filethumb?msgId=101&token=synthetic-file&name=copy.png';
  ready.append(image);
  wrapper.append(ready);
  row.append(wrapper);
  return { row, wrapper, ready, image };
}

describe('文件图片复制', () => {
  it('只复制实际加载的缩略图，右键图片或消息行均可定位', () => {
    const { row, ready, image } = fixture();
    expect(messageMediaTarget(message, row)?.copyImageUrl).toBeUndefined();
    ready.dataset.fileImageReady = 'true';
    expect(messageMediaTarget(message, image)?.copyImageUrl).toBe(image.currentSrc || image.src);
    expect(messageMediaTarget(message, row)?.copyImageUrl).toBe(image.currentSrc || image.src);
    expect(
      messageMediaTarget(message, row.querySelector<HTMLElement>('[data-message-media-key]'))
        ?.copyImageUrl,
    ).toBe(image.currentSrc || image.src);
  });

  it('QQ 声明的本机缩略图不等于已加载，且不复制其他媒体', () => {
    const declared = {
      ...message,
      qqElements: [
        { ...file, data: { ...file.data, fileThumbLocalPath: '::NTOSFull::/synthetic/thumb.jpg' } },
      ],
    };
    expect(messageMediaTarget(declared)?.url).toBeDefined();
    expect(messageMediaTarget(declared)?.copyImageUrl).toBeUndefined();
    const { row, wrapper, ready } = fixture();
    wrapper.dataset.messageMediaKey = 'other';
    ready.dataset.fileImageReady = 'true';
    expect(messageMediaTarget(message, row)?.copyImageUrl).toBeUndefined();
    expect(
      messageMediaTarget(
        { ...message, qqElements: [{ type: 'file', data: { fileName: 'plain.txt' } }] },
        row,
      )?.copyImageUrl,
    ).toBeUndefined();
  });

  it('已声明本机缩略图失效并回退加载后，识别二维码 URL 取实际已加载地址', () => {
    const { ready, image } = fixture();
    ready.dataset.fileImageReady = 'true';
    const declared = {
      ...message,
      qqElements: [
        { ...file, data: { ...file.data, fileThumbLocalPath: '::NTOSFull::/synthetic/stale.jpg' } },
      ],
    };
    expect(messageMediaTarget(declared, image)?.url).toBe(image.currentSrc || image.src);
  });
});
