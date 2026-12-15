/** 开发终端可以先于 Vite 和 Electron 退出。只处理标准输出管道断开，不接管全局异常。 */
export function guardDevelopmentPipe(stream: NodeJS.WritableStream, disconnected?: () => void) {
  const onError = (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') disconnected?.();
    else if (stream.listenerCount('error') === 1) throw error;
  };
  stream.on('error', onError);
  return () => stream.off('error', onError);
}

export function guardDevelopmentStdio() {
  guardDevelopmentPipe(process.stdout);
  guardDevelopmentPipe(process.stderr);
}
