// 闪传上传使用 prepare 返回的索引。以下常量也用于区分主文件、文件集封面和详情预览。

import { randomBytes } from 'node:crypto';
import { encode } from '../../protobuf';
import { FLASH_FILE_ID } from './schemas';

export const FLASH_FILE_ID_TTL_SECONDS = 1209600;
/** 封面图 fileId TTL(真实抓包 8985600 = 104 天,主文件是 14 天)。 */
export const FLASH_FILE_ID_TTL_THUMB_SECONDS = 8985600;
export const FLASH_APPID_MAIN = 14901;
export const FLASH_APPID_PNG_THUMB = 14903;
export const FLASH_APPID_JPG_THUMB = 14902;

/** @deprecated 仅兼容旧版调用方构造样本。上传登记须使用 PrepareUpload 返回的 fileId。 */
export function buildFileId(sha1: Uint8Array, fileSize: number, appid = FLASH_APPID_MAIN): string {
  const isThumb = appid !== FLASH_APPID_MAIN;
  const fileId = {
    sha1: new Uint8Array(sha1),
    fileSize,
    appid,
    timestamp: BigInt(Date.now()) * 1000n, // 微秒时间戳
    env: 'prod',
    ttl: isThumb ? FLASH_FILE_ID_TTL_THUMB_SECONDS : FLASH_FILE_ID_TTL_SECONDS,
    sessionId: randomBytes(16),
    field15: randomBytes(3),
    region: 'gz',
  };
  return Buffer.from(encode(FLASH_FILE_ID, fileId)).toString('base64url');
}
