/**
 * QQ 空间用不同协议上报「无权限访问」：旧 CGI 返回 code/subcode=-4009 或中文提示，
 * 主页动态 gotrpc 返回 retcode=10023。对访客来说这是正常的权限状态，不是故障。
 */
const QZONE_NO_ACCESS_ERROR =
  /\b(?:code|subcode|retcode)=(?:-?4009|-?99996|10023)\b|无权(?:限)?(?:查看|访问)|没有(?:访问)?权限|无访问权限|无权限访问|拒绝访问|访问受限/;

export function isQzoneNoAccessError(error: unknown): boolean {
  const message = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  return message.length > 0 && QZONE_NO_ACCESS_ERROR.test(message);
}
