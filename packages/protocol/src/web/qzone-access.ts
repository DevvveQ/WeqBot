/**
 * QQ 空间用不同协议上报「无权限访问」：旧 CGI 返回 code/subcode=-4009 或中文权限提示，
 * 主页动态 gotrpc 返回 retcode=10023。对访客来说这是正常的权限状态，不是故障。
 */
const QZONE_NO_ACCESS_MESSAGE =
  /无权(?:限)?(?:查看|访问)|没有(?:访问)?权限|无访问权限|无权限访问|拒绝访问|访问受限/;

export function isQzoneNoAccess(code?: unknown, subcode?: unknown, message?: string): boolean {
  if (code === -4009 || subcode === -4009 || code === 10023) return true;
  return typeof message === 'string' && QZONE_NO_ACCESS_MESSAGE.test(message);
}
