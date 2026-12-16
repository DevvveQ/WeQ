/** 只在首帧可用时调用。限制像素数，避免把原视频分辨率的图片带进 IPC。 */
export function captureVideoCover(video: HTMLVideoElement) {
  const { videoWidth, videoHeight } = video;
  if (!videoWidth || !videoHeight) throw new Error('视频尺寸无法读取');
  const scale = Math.min(1, 640 / Math.max(videoWidth, videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(videoWidth * scale));
  canvas.height = Math.max(1, Math.round(videoHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法生成视频封面');
  context.drawImage(video, 0, 0, canvas.width, canvas.height);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.8);
  if (!dataUrl.startsWith('data:image/jpeg;base64,') || !dataUrl.split(',')[1])
    throw new Error('视频封面生成失败');
  return { dataUrl, width: canvas.width, height: canvas.height };
}

export function videoCoverBytes(dataUrl: string): Uint8Array {
  return Uint8Array.from(atob(dataUrl.split(',')[1]!), (char) => char.charCodeAt(0));
}
