import { encode, UPLOAD_MSG_INFO } from '@weqbot/protocol';

/** 合成上传结构，使用与接收解码不同的 schema，避免只测到接收结构自洽。 */
export function liveVideoUpload(businessType: 11 | 21, fileSize = 12345, fileUuid = 'movie-token') {
  const pbElem = encode(UPLOAD_MSG_INFO, {
    msgInfoBody: [
      {
        index: {
          fileUuid,
          info: {
            fileName: 'movie.mp4',
            fileSize,
            fileHash: 'ab'.repeat(16),
            width: 320,
            height: 180,
            time: 2,
          },
        },
      },
      {
        index: {
          fileUuid: 'cover-token',
          info: { fileName: 'cover.jpg', width: 160, height: 90, fileHash: 'cd'.repeat(16) },
        },
      },
    ],
  });
  return { commonElem: { serviceType: 48, businessType, pbElem } };
}

export const legacyVideo = {
  videoFile: {
    fileUuid: 'legacy-token',
    fileName: 'movie.mp4',
    fileMd5: new Uint8Array(16).fill(0xab),
    fileTime: 2,
    thumbWidth: 160,
    thumbHeight: 90,
  },
};
