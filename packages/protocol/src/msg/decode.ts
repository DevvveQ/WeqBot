/**
 * 解码器：把一条消息的原始 protobuf 字节直接映射成业务需要的简化结构，
 * 不再保留 PUSH_MSG_BODY 的完整 proto 树，只保留：
 *   head      msgType / subType / c2cCmd / msgId / sequence / timestamp
 *   sender    发送者 uin / uid
 *   session   会话 uin / uid（群聊=群号，私聊=对方）
 *   elements  元素列表（按 ELEM schema 解码，装扮/发送者信息 elem 已剔除；
 *             text/at/face 元素提升为 codec 风格 { kind, ... }）
 *   dress     装扮：bubble / font / widget（font 来自 tag 15，tag 56 是铭牌）
 */

import { inflateSync } from 'node:zlib';
import { decode } from '../protobuf';
import { BUBBLE_VIDEO_PB } from '../highway/ntv2-schemas';
import { decodeGroupMemberCard } from '../oidb/contacts/group-member-card';
import {
  ELEM,
  FACE_COMMON_PB,
  FACE_ELEM,
  FILE_TRANS_TOP,
  INLINE_KEYBOARD_PB,
  MARKDOWN_COMMON_PB,
  MSG_CONTENT,
  PIC_COMMON_PB,
  PTT_COMMON_PB,
  PUSH_MSG_BODY,
  REPLY_PB_RESERVE,
  TEXT_PB_RESERVE,
  VIDEO_COMMON_PB,
} from './schemas';
import {
  BUBBLE_VIDEO_BUSINESS_TYPE,
  EMOJI_BOUNCE_EXTRA,
  FLASH_PHOTO_PB,
  FLASH_PHOTO_SERVICE_TYPE,
  POKE_EXTRA,
} from './send-schemas';
import { specialFallbackKind } from './special-fallback';

export interface DecodedDress {
  /** 气泡 itemId，无则为 0（elem tag 9.1）。 */
  bubble: number;
  /** 字体 itemId：取 generalFlags.19.15 的低 16 位交换字节。 */
  font: number;
  /** 铭牌 ID（19.56），保留原字段名供转发。 */
  fontId1Raw?: number;
  /** 个性字体原始字段，保留类型和字号特效标识。 */
  fontId2Raw?: number;
  /** 字号原始值（generalFlags tag 19.34）。 */
  fontSizeRaw?: number;
  /** 挂件 itemId，无则为 0（generalFlags tag 17）。 */
  widget: number;
}

/** 41531 字体：低 16 位字节序交换后才是真实 font_id。 */
function decodePackedFontId(stored: number): number {
  if (!stored) return 0;
  return ((stored & 0xff) << 8) | ((stored >>> 8) & 0xff);
}

/**
 * TEXT_ELEM.pbReserve（tag 12）里 @ 消息的类型（field 3）、目标 uin（field 4）/ uid（field 9）。
 * 群聊引用后紧跟的 `subType=2, fromUin=0` 是结构化回复占位，其余同 uid 无 uin 项按重复项去重。
 */
function atMarkerOf(
  pbReserve: unknown,
): { uin?: number; uid: string; subType?: number } | undefined {
  if (!(pbReserve instanceof Uint8Array) || pbReserve.length === 0) return undefined;
  try {
    const pb = decode(TEXT_PB_RESERVE, pbReserve) as {
      subType?: number;
      fromUin?: number;
      atTargetUid?: string;
    };
    if (!pb.atTargetUid) return undefined;
    return {
      ...(pb.fromUin ? { uin: pb.fromUin } : {}),
      uid: pb.atTargetUid,
      ...(pb.subType !== undefined ? { subType: pb.subType } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 把老 wire 的 TEXT_ELEM 提升成 codec 风格元素（str → textContent）：
 * pbReserve 里带 atTargetUid 的拆成 kind='at'；服务端重复的「无 fromUin」@
 * 由 {@link liftElemList} 在同消息存在同 uid 且带 fromUin 的 @ 时去重，避免误杀单条无 fromUin 的 @。
 */
function liftTextElem(text: Record<string, unknown>): Record<string, unknown> {
  const marker = atMarkerOf(text.pbReserve);
  const isAt = marker !== undefined;
  const out: Record<string, unknown> = { kind: isAt ? 'at' : 'text', textContent: text.str ?? '' };
  if (isAt) out.atTargetUid = marker.uid;
  return out;
}

/**
 * 把老 wire 的 Face 元素提升成 codec 风格元素：只保留 faceId / faceText /
 * AniStickerId / innerId / superEmojiFlag1（tag 4=1 视为超级表情），其余字段一律丢掉。
 */
/**
 * 把老 wire 的 MARKET_FACE 提升成 codec 风格 mface 元素：
 * 保留 marketEmoticonId / emojiPackId / encryptKey / previewWidth / previewHeight
 * 以及发送侧回填用的 faceName / subType。
 */
function liftMfaceElem(market: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'mface' };
  if (market.marketEmoticonId !== undefined) out.marketEmoticonId = market.marketEmoticonId;
  if (market.emojiPackId !== undefined) out.emojiPackId = market.emojiPackId;
  if (market.encryptKey !== undefined) out.encryptKey = market.encryptKey;
  if (market.previewWidth !== undefined) out.previewWidth = market.previewWidth;
  if (market.previewHeight !== undefined) out.previewHeight = market.previewHeight;
  // faceName / subType 是**发送**才需要回填的槽位（见 send-elements 的 mface 分支）：
  // 收侧带上它们，收到的商城表情才能原样再发出去（搬运/转发）。
  if (market.faceName !== undefined) out.faceName = market.faceName;
  if (market.subType !== undefined) out.subType = market.subType;
  return out;
}

function liftFaceElem(face: Record<string, unknown>, subType: 2 | 3): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'face', subType };
  if (face.faceId !== undefined) out.faceId = face.faceId;
  if (face.faceText !== undefined) out.faceText = face.faceText;
  if (face.AniStickerId !== undefined) out.AniStickerId = face.AniStickerId;
  if (face.innerId !== undefined) out.innerId = face.innerId;
  if (face.superEmojiFlag1 === 1) out.superEmojiFlag1 = face.superEmojiFlag1;
  return out;
}

/**
 * 把 commonElem(serviceType=48) 的 pbElem 提升成 codec 风格 pic 元素：
 * 保留 fileName / fileToken / originalUrl / imgWidth / imgHeight / imgType，
 * 另带媒体索引字段（fileSize / md5Bytes / contentHash / isOriginal / storeId /
 * uploadTime / fileTTL / subType，与 video / ptt 同构），供下载 URL 解析与导出用。
 */
function liftPicElem(pb: Record<string, unknown>): Record<string, unknown> {
  const file = pb.file as Record<string, unknown> | undefined;
  const body = file?.body as Record<string, unknown> | undefined;
  const info = body?.info as Record<string, unknown> | undefined;
  const typeWrap = info?.imgType as Record<string, unknown> | undefined;
  const url = file?.url as Record<string, unknown> | undefined;
  const ext = pb.extBizInfo as Record<string, unknown> | undefined;
  const pic = ext?.pic as Record<string, unknown> | undefined;
  const troop = pic?.bytesPbReserveTroop as Record<string, unknown> | undefined;
  const c2c = pic?.bytesPbReserveC2c as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'pic' };
  if (info?.fileName !== undefined) out.fileName = info.fileName;
  if (body?.fileToken !== undefined) out.fileToken = body.fileToken;
  if (info?.fileSize !== undefined) out.fileSize = info.fileSize;
  if (typeof info?.md5Bytes === 'string' && info.md5Bytes) out.md5Bytes = hexToBytes(info.md5Bytes);
  if (typeof info?.contentHash === 'string' && info.contentHash)
    out.contentHash = hexToBytes(info.contentHash);
  if (url?.originalUrl !== undefined) out.originalUrl = url.originalUrl;
  if (info?.imgWidth !== undefined) out.imgWidth = info.imgWidth;
  if (info?.imgHeight !== undefined) out.imgHeight = info.imgHeight;
  if (typeWrap?.imgType !== undefined) out.imgType = typeWrap.imgType;
  if (info?.original !== undefined) out.isOriginal = info.original === 1;
  if (body?.storeId !== undefined) out.storeId = body.storeId;
  if (body?.uploadTime !== undefined) out.uploadTime = body.uploadTime;
  if (body?.ttl !== undefined) out.fileTTL = body.ttl;
  // 媒体索引的 subType 常为 0；图片／表情的业务类型在独立扩展里。
  const subType = pic?.bizType ?? troop?.subType ?? c2c?.subType ?? body?.subType;
  if (subType !== undefined) out.subType = subType;
  if (typeof pic?.textSummary === 'string' && pic.textSummary) out.summary = [pic.textSummary];
  return out;
}

/**
 * 把 commonElem(serviceType=48, businessType=21) 的 pbElem 提升成 codec 风格 video 元素：
 * 第 0 项取视频本体（fileName/fileToken/fileSize/md5/contentHash/尺寸/时长/原图标记/
 * storeId/uploadTime/ttl/subType），第 1 项是封面缩略图：fileToken 作为 videoToken，
 * 它的 md5/contentHash 正好是 OIDB videoExt 需要的 channelParams / videoFlag45421。
 */
function liftVideoElem(pb: Record<string, unknown>): Record<string, unknown> {
  const files = (pb.files as Record<string, unknown>[] | undefined) ?? [];
  const video = files[0] as Record<string, unknown> | undefined;
  const thumb = files[1] as Record<string, unknown> | undefined;
  const videoBody = video?.body as Record<string, unknown> | undefined;
  const info = videoBody?.info as Record<string, unknown> | undefined;
  const thumbBody = thumb?.body as Record<string, unknown> | undefined;
  const thumbInfo = thumbBody?.info as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'video' };
  if (info?.fileName !== undefined) out.fileName = info.fileName;
  if (videoBody?.fileToken !== undefined) out.fileToken = videoBody.fileToken;
  if (info?.fileSize !== undefined) out.fileSize = info.fileSize;
  if (typeof info?.md5Bytes === 'string' && info.md5Bytes) out.md5Bytes = hexToBytes(info.md5Bytes);
  if (typeof info?.contentHash === 'string' && info.contentHash)
    out.contentHash = hexToBytes(info.contentHash);
  if (info?.videoWidth !== undefined) out.videoWidth = info.videoWidth;
  if (info?.videoHeight !== undefined) out.videoHeight = info.videoHeight;
  if (info?.videoDuration !== undefined) out.videoDuration = info.videoDuration;
  if (info?.original !== undefined) out.isOriginal = info.original === 1;
  if (videoBody?.storeId !== undefined) out.storeId = videoBody.storeId;
  if (videoBody?.uploadTime !== undefined) out.uploadTime = videoBody.uploadTime;
  if (videoBody?.ttl !== undefined) out.fileTTL = videoBody.ttl;
  if (videoBody?.subType !== undefined) out.subType = videoBody.subType;
  if (thumbBody?.fileToken !== undefined) out.videoToken = thumbBody.fileToken;
  // 手机转发时缩略图可能有独立文件名，不能从原片文件名推算。
  if (typeof thumbInfo?.fileName === 'string' && thumbInfo.fileName)
    out.coverFileName = thumbInfo.fileName;
  if (typeof thumbInfo?.md5Bytes === 'string' && thumbInfo.md5Bytes)
    out.channelParams = hexToBytes(thumbInfo.md5Bytes);
  if (typeof thumbInfo?.contentHash === 'string' && thumbInfo.contentHash)
    out.videoFlag45421 = hexToBytes(thumbInfo.contentHash);
  // 封面的宽高与时长相册与视频本体分开（videoWidth/videoHeight 是视频本身），
  // 封面节点下载 NTV2 时要按封面自己的尺寸描述；不覆盖视频本体字段。
  if (thumbInfo?.videoWidth !== undefined) out.imgWidth = thumbInfo.videoWidth;
  if (thumbInfo?.videoHeight !== undefined) out.imgHeight = thumbInfo.videoHeight;
  return out;
}

/**
 * 泡泡消息：把 {@link liftVideoElem} 的结果改成 `kind:'bubbleVideo'`，并补上模板名。
 *
 * 与普通视频的字节结构完全一致，只有两处不同（真机抓包 2026-10-28）：
 *   - `commonElem.businessType = 14`（普通视频 21）；
 *   - `pbElem.extBizInfo.field4 = {1: "<模板名>"}`，样本是 `video_penguin_dance`。
 *
 * 模板名决定收端播哪套圆形动画，本地库对应 elementType=49 的 `templateName`(45428)。
 * 拿不到就留空 —— 前端照样按圆形循环渲染，只是没有模板语义。
 */
function liftBubbleVideoElem(
  video: Record<string, unknown>,
  pbElem: Uint8Array,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...video, kind: 'bubbleVideo' };
  const templateName = bubbleTemplateNameOf(pbElem);
  if (templateName) out.templateName = templateName;
  return out;
}

function liftEmojiBounceElem(pb: {
  count?: number;
  name?: string;
  detail?: { faceId?: number; name?: string; name2?: string };
}): Record<string, unknown> | undefined {
  if (!pb.detail) return undefined;
  const name = pb.name || pb.detail.name || pb.detail.name2 || '';
  // QQ 按有符号 32 位读取数量。把数字放在名字前面，兼容已有摘要读者。
  const count = (pb.count ?? 0) | 0;
  const label = name ? `[${name}]` : '[表情]';
  const textSummary = count > 0 ? `弹射了${count}个${label}` : '[表情弹射]';
  return {
    kind: 'emojiBounce',
    emojiBounceId: pb.detail.faceId ?? 0,
    emojiBounceName: name,
    emojiBounceDetail: { name, textSummary },
    emojiBounceTextSummary: textSummary,
    emojiBouncePcText: textSummary,
  };
}

// serviceType=37 表情（含省略 tag 4 的旧样本）后可能附带同名兼容文本；
// 对方客户端会直接按 faceText.slice(1) 拼升级提示，因此 "[名称]" 会生成 "]]"。
function isSuperFaceFallback(
  text: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): boolean {
  if (
    previous?.kind !== 'face' ||
    previous.subType !== 3 ||
    typeof text.str !== 'string' ||
    !(
      text.str.startsWith('/') ||
      (text.str.length > 2 && text.str.startsWith('[') && text.str.endsWith(']'))
    ) ||
    text.str !== previous.faceText ||
    !(text.pbReserve instanceof Uint8Array)
  )
    return false;
  try {
    const reserve = decode(TEXT_PB_RESERVE, text.pbReserve);
    return reserve.fallbackText === `[${text.str.slice(1)}]请使用最新版手机QQ体验新功能`;
  } catch {
    return false;
  }
}

/** 只隐藏紧跟在对应结构化元素之后的兼容文案。 */
function isTrailingFallback(
  element: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): boolean {
  if (!previous || element.kind !== 'text' || typeof element.textContent !== 'string') return false;
  switch (specialFallbackKind(element.textContent)) {
    case 'flashPhoto':
      return previous.kind === 'pic' && previous.isFlash === true;
    case 'emojiBounce':
      return previous.kind === 'emojiBounce';
    case 'pokeEmoji':
      return previous.kind === 'face' && previous.subType === 5;
    default:
      return false;
  }
}

/**
 * 从泡泡消息的 pbElem 里取 `extBizInfo.bubble.templateName`。
 *
 * 用 `BUBBLE_VIDEO_PB`（上传侧字段名）解析：`extBizInfo` 的 tag 布局两边一致，
 * 这里只关心 tag 4.1，所以第一层叫什么名字无所谓；用同一份 schema 是为了避免
 * 再维护一套同 tag 不同名的声明。
 */
function bubbleTemplateNameOf(pbElem: Uint8Array): string {
  try {
    const pb = decode(BUBBLE_VIDEO_PB, pbElem) as {
      extBizInfo?: { bubble?: { templateName?: string } };
    };
    const name = pb.extBizInfo?.bubble?.templateName;
    return typeof name === 'string' ? name : '';
  } catch {
    return '';
  }
}

/**
 * 闪照：`commonElem(serviceType=3).pbElem` 里的老式 `NotOnlineImage` 记录。
 *
 * 提升成 `kind:'pic'` + `isFlash: true` —— 闪照在下载 / 尺寸 / 灯箱 / 导出上跟普通图
 * 完全同构，唯一区别是 `fileToken` 是**老式 offpic 路径**（`/uin-id-MD5`），没有
 * contentHash / 三档 URL / cdnHost（见 `docs/database/nt_msg/elements/pic.md`）。
 * 前端 `flashPicUrl()` 正是按这个形状拼 `weq-media://flashpic`。
 *
 * 老记录里 tag 8 是**高**、tag 9 是**宽**（两次抓包都核对过真实像素），这里照抄，
 * 不做换算。
 */
function liftFlashPhotoElem(pb: Record<string, unknown>): Record<string, unknown> {
  const pic = pb.pic as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'pic', isFlash: true };
  if (pic?.filePath !== undefined) out.fileName = pic.filePath;
  if (pic?.fileLen !== undefined) out.fileSize = pic.fileLen;
  // 闪照的可下载路径就是这个服务端签发的老式路径，与 resId(10) 同值。
  const token = (pic?.downloadPath || pic?.resId) as string | undefined;
  if (token !== undefined) out.fileToken = token;
  if (pic?.imgType !== undefined) out.imgType = pic.imgType;
  if (pic?.picMd5 instanceof Uint8Array) out.md5Bytes = pic.picMd5;
  if (pic?.picWidth !== undefined) out.imgWidth = pic.picWidth;
  if (pic?.picHeight !== undefined) out.imgHeight = pic.picHeight;
  const reserve = pic?.pbRes as Record<string, unknown> | undefined;
  if (typeof reserve?.md5Str === 'string' && reserve.md5Str) out.md5 = reserve.md5Str.toLowerCase();
  out.originalUrl = '';
  out.summary = ['[闪照]'];
  return out;
}

/** 旧 wire 视频的 md5 / contentHash 是 hex 字符串，转成二进制 bytes 与 codec 风格对齐。 */
function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function md5KeyOf(value: unknown): string | undefined {
  if (value instanceof Uint8Array && value.length > 0) return bytesToHex(value);
  if (typeof value === 'string' && value.length > 0) return value.toLowerCase();
  return undefined;
}

/**
 * 老式群图片（Elem.customFace，tag 8）：部分老客户端或机器人只发此元素，不带 NT commonElem(48)。
 * 保留纯数字 fileId 作为 fileToken 与 /gchatpic_new/... 相对 originalUrl，供现有老图下载链路消费。
 */
function liftCustomFaceElem(cf: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'pic' };
  if (cf.filePath !== undefined) out.fileName = cf.filePath;
  if (cf.size !== undefined) out.fileSize = cf.size;
  if (cf.width !== undefined) out.imgWidth = cf.width;
  if (cf.height !== undefined) out.imgHeight = cf.height;
  if (cf.imageType !== undefined) out.imgType = cf.imageType;
  if (cf.origin !== undefined) out.isOriginal = cf.origin === 1;
  if (cf.md5 instanceof Uint8Array && cf.md5.length > 0) out.md5Bytes = cf.md5;
  if (typeof cf.fileId === 'number' && cf.fileId > 0) out.fileToken = String(cf.fileId);
  const originalUrl =
    (typeof cf.origUrl === 'string' && cf.origUrl) ||
    (typeof cf.bigUrl === 'string' && cf.bigUrl) ||
    (typeof cf.thumbUrl === 'string' && cf.thumbUrl) ||
    '';
  if (originalUrl) out.originalUrl = originalUrl;
  if (typeof cf.thumbUrl === 'string' && cf.thumbUrl && cf.thumbUrl !== originalUrl) {
    out.thumbnailUrl = cf.thumbUrl;
  }
  const pbRes = cf.pbRes as { subType?: number; summary?: string } | undefined;
  const subType = pbRes?.subType ?? cf.bizType;
  if (subType !== undefined) out.subType = subType;
  if (typeof pbRes?.summary === 'string' && pbRes.summary) out.summary = [pbRes.summary];
  return out;
}

/** 老式私聊图片（Elem.notOnlineImage，tag 4）。 */
function liftNotOnlineImageElem(img: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'pic' };
  if (img.filePath !== undefined) out.fileName = img.filePath;
  if (img.fileLen !== undefined) out.fileSize = img.fileLen;
  if (img.picWidth !== undefined) out.imgWidth = img.picWidth;
  if (img.picHeight !== undefined) out.imgHeight = img.picHeight;
  if (img.imgType !== undefined) out.imgType = img.imgType;
  if (img.original !== undefined) out.isOriginal = img.original === 1;
  if (img.picMd5 instanceof Uint8Array && img.picMd5.length > 0) out.md5Bytes = img.picMd5;
  const pbRes = img.pbRes as
    | { subType?: number; summary?: string; url?: string; md5Str?: string }
    | undefined;
  if (typeof pbRes?.md5Str === 'string' && pbRes.md5Str) out.md5 = pbRes.md5Str.toLowerCase();
  const token =
    (typeof img.downloadPath === 'string' && img.downloadPath) ||
    (typeof img.resId === 'string' && img.resId) ||
    (typeof img.fileId === 'number' && img.fileId > 0 ? String(img.fileId) : '');
  if (token) out.fileToken = token;
  const originalUrl =
    (typeof img.origUrl === 'string' && img.origUrl) ||
    (typeof img.bigUrl === 'string' && img.bigUrl) ||
    (typeof img.thumbUrl === 'string' && img.thumbUrl) ||
    (typeof pbRes?.url === 'string' && pbRes.url) ||
    '';
  if (originalUrl) out.originalUrl = originalUrl;
  if (typeof img.thumbUrl === 'string' && img.thumbUrl && img.thumbUrl !== originalUrl) {
    out.thumbnailUrl = img.thumbUrl;
  }
  const subType = pbRes?.subType ?? img.bizType;
  if (subType !== undefined) out.subType = subType;
  if (typeof pbRes?.summary === 'string' && pbRes.summary) out.summary = [pbRes.summary];
  return out;
}

/** 老式视频（Elem.videoFile，tag 19）。 */
function liftVideoFileElem(vf: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'video' };
  if (vf.fileName !== undefined) out.fileName = vf.fileName;
  if (vf.fileSize !== undefined) out.fileSize = vf.fileSize;
  if (typeof vf.fileUuid === 'string' && vf.fileUuid) out.fileToken = vf.fileUuid;
  if (vf.fileMd5 instanceof Uint8Array && vf.fileMd5.length > 0) out.md5Bytes = vf.fileMd5;
  if (vf.fileTime !== undefined) out.videoDuration = vf.fileTime;
  const width = typeof vf.fileWidth === 'number' && vf.fileWidth > 0 ? vf.fileWidth : vf.thumbWidth;
  const height =
    typeof vf.fileHeight === 'number' && vf.fileHeight > 0 ? vf.fileHeight : vf.thumbHeight;
  if (width !== undefined) out.videoWidth = width;
  if (height !== undefined) out.videoHeight = height;
  if (vf.thumbFileMd5 instanceof Uint8Array && vf.thumbFileMd5.length > 0) {
    out.channelParams = vf.thumbFileMd5;
  }
  return out;
}
/**
 * 把 commonElem(serviceType=48, businessType=22) 的 pbElem 提升成 codec 风格 ptt 元素：
 * 保留 fileName / fileToken / pttDuration / waveform，另带媒体索引字段
 * （fileSize / md5Bytes / contentHash / isOriginal / storeId / uploadTime /
 * fileTTL / subType，与 video 同构），供语音下载 URL 解析用。
 */
function liftPttElem(pb: Record<string, unknown>): Record<string, unknown> {
  const file = pb.file as Record<string, unknown> | undefined;
  const body = file?.body as Record<string, unknown> | undefined;
  const info = body?.info as Record<string, unknown> | undefined;
  const extra = pb.extra as Record<string, unknown> | undefined;
  const meta = extra?.meta as Record<string, unknown> | undefined;
  const wave = meta?.wave as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'ptt' };
  if (info?.fileName !== undefined) out.fileName = info.fileName;
  if (body?.fileToken !== undefined) out.fileToken = body.fileToken;
  if (info?.fileSize !== undefined) out.fileSize = info.fileSize;
  if (typeof info?.md5Bytes === 'string' && info.md5Bytes) out.md5Bytes = hexToBytes(info.md5Bytes);
  if (typeof info?.contentHash === 'string' && info.contentHash)
    out.contentHash = hexToBytes(info.contentHash);
  if (info?.pttDuration !== undefined) out.pttDuration = info.pttDuration;
  if (info?.original !== undefined) out.isOriginal = info.original === 1;
  if (body?.storeId !== undefined) out.storeId = body.storeId;
  if (body?.uploadTime !== undefined) out.uploadTime = body.uploadTime;
  if (body?.ttl !== undefined) out.fileTTL = body.ttl;
  if (body?.subType !== undefined) out.subType = body.subType;
  if (wave?.waveform !== undefined) out.waveform = wave.waveform;
  return out;
}

/**
 * 把 transElem(elemType=24) 的 elemValue 提升成 codec 风格 file 元素（群文件）：
 * 保留 fileName / fileSize / fileToken，field1 作为 busId（0x6D6_2 群文件下载需要）。
 * 私聊文件不在 transElem 里，走 MsgBody.msgContent 的 notOnlineFile（见 liftNotOnlineFileElem）。
 */
/**
 * transElem(elemType=24) 的 elemValue 实测带 3 字节多余头（01 00 93）。
 * 正常 protobuf 首字节是合法 tag（field>=1、wire 为 0/1/2/5），据此判断是否需要跳过前缀，
 * 避免误伤干净数据。
 */
function fileElemValueOffset(elemValue: Uint8Array): number {
  if (elemValue.length === 0) return 0;
  const tag = elemValue[0]!;
  const wire = tag & 0x07;
  const field = tag >>> 3;
  const valid = field !== 0 && (wire === 0 || wire === 1 || wire === 2 || wire === 5);
  return valid ? 0 : 3;
}

/**
 * 把 commonElem(serviceType=45) 的 pbElem 提升成 codec 风格 markdown 元素：
 * 保留正文、摘要以及闪传文件集与缩略图。
 */
function liftMarkdownElem(pb: Record<string, unknown>): Record<string, unknown> {
  const flash = pb.flashTransferInfo as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'markdown' };
  if (pb.markdownContent !== undefined) out.markdownContent = pb.markdownContent;
  if (pb.markdownTextSummary !== undefined) out.markdownTextSummary = pb.markdownTextSummary;
  // 与 codec 命名对齐：闪传信息挂在 flashTransferInfo 下（前端 QqMessageContent 靠
  // data.flashTransferInfo 识别闪传卡片并传给 QqFlashTransfer），而不是平铺 fileSetId。
  if (flash?.fileSetId !== undefined) out.flashTransferInfo = flash;
  return out;
}

/** 解压老 wire 常见载荷：首个字节是标志位，之后是 zlib 流（multiMsg 的 xml / ark 的 json）。 */
function inflatePayload(raw: Uint8Array): string | undefined {
  if (raw.length <= 2) return undefined;
  for (const start of [1, 0]) {
    try {
      return inflateSync(raw.subarray(start)).toString('utf8');
    } catch {
      // try next offset
    }
  }
  return undefined;
}

/** 合并转发 xml 里的 resId 属性（`m_resid="..."`，与 SnowLuma 同款提取）。 */
const MULTI_MSG_RESID_RE = /\bm_resid="([^"]+)"/;

/**
 * 把 richMsg(serviceId=35) 的合并转发提升成 codec 风格 multiMsg 元素：
 * xmlContent 由 template1 解压得到；xml 里带 m_resid 时同时给出 resId
 * （SsoRecvLongMsg 重新拉取合并转发内容需要，导出/补全受益）。
 */
function liftMultiMsgElem(rich: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'multiMsg' };
  const raw = rich.template1 as Uint8Array | undefined;
  if (raw) {
    const xml = inflatePayload(raw);
    if (xml !== undefined) {
      out.xmlContent = xml;
      const match = MULTI_MSG_RESID_RE.exec(xml);
      if (match?.[1]) out.resId = match[1];
    }
  }
  return out;
}

/**
 * 把 lightApp 的 ark 卡片提升成 codec 风格 ark 元素：
 * 只保留 arkData（由 data 解压得到的 JSON 字符串）。
 */
/**
 * 把 elem(tag=24) 的钱包/红包提升成 codec 风格 wallet 元素：
 * 只保留 redbagTitle / openPrompt / subTitle / skinId / walletDesignatedUin。
 */
/** 单个键盘按钮：只保留 buttonId / label / visitedLabel / style / action / actionType。 */
function liftKeyboardButton(btn: Record<string, unknown>): Record<string, unknown> {
  const label = btn.labelInfo as Record<string, unknown> | undefined;
  const action = btn.actionInfo as Record<string, unknown> | undefined;
  const actionType = action?.actionType as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = {};
  if (btn.buttonId !== undefined) out.buttonId = btn.buttonId;
  if (label?.label !== undefined) out.label = label.label;
  if (label?.visitedLabel !== undefined) out.visitedLabel = label.visitedLabel;
  if (label?.style !== undefined) out.style = label.style;
  if (action?.action !== undefined) out.action = action.action;
  if (actionType?.actionType !== undefined) out.actionType = actionType.actionType;
  return out;
}

/**
 * 把 commonElem(serviceType=46) 的 pbElem 提升成 codec 风格 inlineKeyboard 元素：
 * 只保留 keyboardRows（单行 buttons）和 keyboardBotAppId。
 */
function liftInlineKeyboardElem(pb: Record<string, unknown>): Record<string, unknown> {
  const group = pb.group as Record<string, unknown> | undefined;
  const buttonsWrap = group?.buttons as Record<string, unknown> | undefined;
  const buttons = (buttonsWrap?.buttons as Record<string, unknown>[] | undefined) ?? [];
  const out: Record<string, unknown> = { kind: 'inlineKeyboard' };
  if (buttons.length > 0) {
    out.keyboardRows = [{ buttons: buttons.map(liftKeyboardButton) }];
  }
  if (group?.keyboardBotAppId !== undefined) out.keyboardBotAppId = Number(group.keyboardBotAppId);
  return out;
}

function liftWalletElem(wallet: Record<string, unknown>): Record<string, unknown> {
  const body = wallet.body as Record<string, unknown> | undefined;
  const detail = body?.detail as Record<string, unknown> | undefined;
  const skin = detail?.skin as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'wallet' };
  // 老 wire 不下发 walletRedbagType(48412)，涉及钱的字段卡得严、拿不到，
  // 前端只能按普通红包回退渲染（QqWallet 在 redbagType 缺失时走 normal_bag）。
  // 字段名对齐 codec：详情挂在 walletDetail 下，skinId 放 receiptList.skinId
  // （与 QqMessageContent 的读取位置一致）。
  const walletDetail: Record<string, unknown> = {};
  if (detail?.redbagTitle !== undefined) walletDetail.redbagTitle = detail.redbagTitle;
  if (detail?.openPrompt !== undefined) walletDetail.openPrompt = detail.openPrompt;
  if (detail?.subTitle !== undefined) walletDetail.subTitle = detail.subTitle;
  if (skin?.skinId !== undefined) walletDetail.receiptList = { skinId: skin.skinId };
  if (Object.keys(walletDetail).length > 0) out.walletDetail = walletDetail;
  if (body?.walletDesignatedUin !== undefined)
    out.walletDesignatedUin = Number(body.walletDesignatedUin);
  return out;
}

function liftArkElem(light: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: 'ark' };
  const raw = light.data as Uint8Array | undefined;
  if (raw) {
    const json = inflatePayload(raw);
    if (json !== undefined) out.arkData = json;
  }
  return out;
}

function liftFileElem(pb: Record<string, unknown>): Record<string, unknown> {
  const item = pb.file as Record<string, unknown> | undefined;
  const info = item?.info as Record<string, unknown> | undefined;
  const out: Record<string, unknown> = { kind: 'file' };
  if (info?.fileName !== undefined) out.fileName = info.fileName;
  if (info?.fileSize !== undefined) out.fileSize = info.fileSize;
  if (info?.fileToken !== undefined) out.fileToken = info.fileToken;
  if (info?.field1 !== undefined) out.busId = info.field1;
  return out;
}

/**
 * 把 MsgBody.msgContent / richText.notOnlineFile 提升成 codec 风格 file 元素（私聊文件）：
 * fileUuid→fileToken、fileMd5→md5Bytes2、fileHash→transferFlag45504（OIDB 0xE37_1200 下载
 * 必需）、expireTime→uploadTime。普通文件的 subType 沿用 fileType。
 */
function liftNotOnlineFileElem(
  pb: Record<string, unknown>,
  privateFileTransfer: boolean,
): Record<string, unknown> {
  // 私聊文件接收回执复用文件载荷，QQ 将这类 529/4/4 消息存为 subType=10 的灰条。
  const receipt = privateFileTransfer && pb.fileType === 1 && pb.subcmd === 2;
  const out: Record<string, unknown> = { kind: receipt ? 'grayTipFileRecv' : 'file' };
  if (pb.fileName !== undefined) out.fileName = pb.fileName;
  if (pb.fileSize !== undefined) {
    out.fileSize = typeof pb.fileSize === 'bigint' ? Number(pb.fileSize) : pb.fileSize;
  }
  if (pb.fileUuid !== undefined) out.fileToken = pb.fileUuid;
  if (pb.fileMd5 !== undefined) out.md5Bytes2 = pb.fileMd5;
  if (pb.fileHash !== undefined) out.transferFlag45504 = pb.fileHash;
  if (pb.expireTime !== undefined) out.uploadTime = pb.expireTime;
  if (receipt) out.subType = 10;
  else if (pb.fileType !== undefined) out.subType = pb.fileType;
  return out;
}

/**
 * 把老 wire 的 srcMsg（REPLY_ELEMENT）提升成 codec 风格 reply 元素：
 * origMsgSeq / origClientSeq 取 tag 1（私聊不能当会话序号），origSenderUid 取 pbReserve(8).6，
 * origElements 来自 tag 5（逐条解码并提升成 codec 风格）。
 */
function liftReplyElem(src: Record<string, unknown>): Record<string, unknown> {
  const seqs = (src.origMsgSeq as number[] | undefined) ?? [];
  const seq = seqs[0];
  const pb = src.pbReserve as Uint8Array | undefined;
  let pbReserve:
    | {
        origMsgId?: bigint;
        origSenderUid?: string;
        origReceiverUid?: string;
        origMsgIndex?: number;
      }
    | undefined;
  if (pb && pb.length > 0) {
    try {
      pbReserve = decode(REPLY_PB_RESERVE, pb) as typeof pbReserve;
    } catch {
      pbReserve = undefined;
    }
  }
  const rawElems = (src.origElementsRaw as Uint8Array[] | undefined) ?? [];
  const decodedOrigElems = rawElems
    .map((raw) => {
      try {
        return decode(ELEM, raw) as Record<string, unknown>;
      } catch {
        return undefined;
      }
    })
    .filter((el): el is Record<string, unknown> => el !== undefined);
  const origElements = liftElemList(decodedOrigElems, null, false);
  const out: Record<string, unknown> = { kind: 'reply' };
  if (seq !== undefined) {
    out.origMsgSeq = seq;
    // 私聊 tag 1 是发送方 client sequence，不能冒充 NT 会话序号。
    out.origClientSeq = seq;
  }
  if (src.origSenderUin !== undefined) out.origSenderUin = Number(src.origSenderUin);
  if (src.origMsgTime !== undefined) out.origMsgTime = src.origMsgTime;
  if (pbReserve?.origMsgId !== undefined && pbReserve.origMsgId > 0n) {
    out.origMsgId = pbReserve.origMsgId;
  }
  if (pbReserve?.origSenderUid) out.origSenderUid = pbReserve.origSenderUid;
  if (pbReserve?.origReceiverUid) out.origReceiverUid = pbReserve.origReceiverUid;
  if (pbReserve?.origMsgIndex !== undefined && pbReserve.origMsgIndex > 0) {
    out.origMsgIndex = pbReserve.origMsgIndex;
  }
  if (origElements.length > 0) out.origElements = origElements;
  return out;
}

/**
 * 把单个 ELEM 提升成 codec 风格元素；装扮（generalFlags/bubble）和
 * extraInfo 只在本层消费/丢弃，返回 undefined 表示不进入 elements。
 */
function liftElem(
  elem: Record<string, unknown>,
  dress: DecodedDress | null,
): Record<string, unknown> | undefined {
  const gf = elem.generalFlags as
    | { widgetId?: number; font?: { fontId1?: number; fontId2?: number; flag34?: number } }
    | undefined;
  if (gf) {
    if (dress) {
      dress.widget = gf.widgetId ?? dress.widget;
      const font1 = gf.font?.fontId1 ?? 0;
      const font2 = gf.font?.fontId2 ?? 0;
      const fontSize = gf.font?.flag34 ?? 0;
      dress.font = decodePackedFontId(font2);
      if (font1) dress.fontId1Raw = font1;
      else delete dress.fontId1Raw;
      if (font2) dress.fontId2Raw = font2;
      else delete dress.fontId2Raw;
      if (fontSize) dress.fontSizeRaw = fontSize;
      else delete dress.fontSizeRaw;
    }
    return undefined;
  }
  const bubble = elem.bubble as { id?: number } | undefined;
  if (bubble) {
    if (dress) dress.bubble = bubble.id ?? dress.bubble;
    return undefined;
  }
  if (elem.extraInfo) return undefined;
  const text = elem.text as Record<string, unknown> | undefined;
  if (text) return liftTextElem(text);
  const face = elem.face as { index?: number } | undefined;
  // 旧发送记录可能按 proto3 省略 index=0；Elem.face 已经明确了元素类型。
  if (face) return { kind: 'face', faceId: face.index ?? 0, subType: 1 };
  const market = elem.marketFace as Record<string, unknown> | undefined;
  if (market) return liftMfaceElem(market);
  const common = elem.commonElem as
    | { serviceType?: number; businessType?: number; pbElem?: Uint8Array }
    | undefined;
  if (common?.serviceType === 2) {
    // type、combo 都为 0 时，proto3 可以省略整个 pbElem。
    const pb = common.pbElem
      ? (decode(POKE_EXTRA, common.pbElem) as { type?: number; combo?: number })
      : undefined;
    return {
      kind: 'face',
      faceId: pb?.type ?? common.businessType ?? 0,
      subType: 5,
      interactiveFaceCombo: pb?.combo ?? 0,
    };
  }
  if (common?.serviceType === 23 && common.pbElem) {
    return liftEmojiBounceElem(decode(EMOJI_BOUNCE_EXTRA, common.pbElem));
  }
  if (common?.serviceType === 33 && common.pbElem) {
    return liftFaceElem(decode(FACE_COMMON_PB, common.pbElem), 2);
  }
  if (common?.serviceType === 37 && common.pbElem) {
    return liftFaceElem(decode(FACE_ELEM, common.pbElem), 3);
  }
  // 普通聊天图片 businessType=20；合并转发（SsoRecvLongMsg）里的图片实测是 10，两者都收。
  if (
    common?.serviceType === 48 &&
    (common.businessType === 20 || common.businessType === 10) &&
    common.pbElem
  ) {
    return liftPicElem(decode(PIC_COMMON_PB, common.pbElem) as Record<string, unknown>);
  }
  // 视频：群聊 21；私聊 11，两者结构与 VIDEO_COMMON_PB 一致。
  if (
    common?.serviceType === 48 &&
    (common.businessType === 21 || common.businessType === 11) &&
    common.pbElem
  ) {
    return liftVideoElem(decode(VIDEO_COMMON_PB, common.pbElem) as Record<string, unknown>);
  }
  // 语音：群聊 22；私聊实测（安卓真机抓包）是 12，两者都收。
  if (
    common?.serviceType === 48 &&
    (common.businessType === 22 || common.businessType === 12) &&
    common.pbElem
  ) {
    return liftPttElem(decode(PTT_COMMON_PB, common.pbElem) as Record<string, unknown>);
  }
  // 闪照（commonElem serviceType=3）：老式 NotOnlineImage 形态，与普通图（48/20）完全不同。
  // 详见 `send-schemas` 的 FLASH_PHOTO_* 与 `docs/database/nt_msg/elements/pic.md`。
  if (common?.serviceType === FLASH_PHOTO_SERVICE_TYPE && common.pbElem) {
    return liftFlashPhotoElem(decode(FLASH_PHOTO_PB, common.pbElem) as Record<string, unknown>);
  }
  // 泡泡消息：结构与普通视频相同（两个子文件），靠 businessType=14 与
  // extBizInfo 里的模板名区分。收侧统一提升成 `bubbleVideo`（前端已有圆形循环渲染）。
  if (common?.serviceType === 48 && common.businessType === BUBBLE_VIDEO_BUSINESS_TYPE) {
    if (!common.pbElem) return undefined;
    const lifted = liftVideoElem(decode(VIDEO_COMMON_PB, common.pbElem) as Record<string, unknown>);
    return liftBubbleVideoElem(lifted, common.pbElem);
  }
  if (common?.serviceType === 45 && common.pbElem) {
    return liftMarkdownElem(decode(MARKDOWN_COMMON_PB, common.pbElem) as Record<string, unknown>);
  }
  if (common?.serviceType === 46 && common.pbElem) {
    return liftInlineKeyboardElem(
      decode(INLINE_KEYBOARD_PB, common.pbElem) as Record<string, unknown>,
    );
  }
  const trans = elem.transElem as { elemType?: number; elemValue?: Uint8Array } | undefined;
  if (trans?.elemType === 24 && trans.elemValue) {
    return liftFileElem(
      decode(
        FILE_TRANS_TOP,
        trans.elemValue.subarray(fileElemValueOffset(trans.elemValue)),
      ) as Record<string, unknown>,
    );
  }
  const reply = elem.replyElement as Record<string, unknown> | undefined;
  if (reply) return liftReplyElem(reply);
  const rich = elem.richMsg as { serviceId?: number; template1?: Uint8Array } | undefined;
  if (rich?.serviceId === 35 && rich.template1) return liftMultiMsgElem(rich);
  const light = elem.lightApp as { data?: Uint8Array } | undefined;
  if (light?.data) return liftArkElem(light);
  const customFace = elem.customFace as Record<string, unknown> | undefined;
  if (customFace) return liftCustomFaceElem(customFace);
  const notOnlineImage = elem.notOnlineImage as Record<string, unknown> | undefined;
  if (notOnlineImage) return liftNotOnlineImageElem(notOnlineImage);
  const videoFile = elem.videoFile as Record<string, unknown> | undefined;
  if (videoFile) return liftVideoFileElem(videoFile);
  const wallet = elem.wallet as Record<string, unknown> | undefined;
  if (wallet) return liftWalletElem(wallet);
  // 附在图片/消息上的扩展标记（serviceType=38）无独立正文，静默忽略。
  if (common?.serviceType === 38) return undefined;
  const keys = Object.keys(elem);
  if (keys.length === 0) return undefined;
  const protocolTag = common
    ? `common:${common.serviceType ?? '?'}/${common.businessType ?? '?'}`
    : trans
      ? `trans:${trans.elemType ?? '?'}`
      : rich
        ? `rich:${rich.serviceId ?? '?'}`
        : `elem:${keys[0]}`;
  return { kind: 'unknown', elementType: 0, protocolTag };
}

function isElemMeta(elem: Record<string, unknown> | undefined): boolean {
  return Boolean(elem && (elem.generalFlags || elem.bubble || elem.extraInfo));
}

/** 紧随当前占位 @ 之后存在独立单空格分隔符且后面仍有正文内容（用于缺少 reply.origSenderUid 时的保守判定）。 */
function hasReplyPlaceholderSeparatorAndBody(
  elems: readonly Record<string, unknown>[],
  index: number,
): boolean {
  let next = index + 1;
  while (next < elems.length && isElemMeta(elems[next])) next += 1;
  const sep = elems[next]?.text as Record<string, unknown> | undefined;
  if (!sep || atMarkerOf(sep.pbReserve) || sep.str !== ' ') return false;
  let after = next + 1;
  while (after < elems.length && isElemMeta(elems[after])) after += 1;
  return after < elems.length;
}

/** 批量提升 ELEM：处理老新双带图片/视频去重、紧邻重复 @ 去重与特殊消息兼容文案隐藏。 */
function liftElemList(
  elems: Record<string, unknown>[],
  dress: DecodedDress | null,
  allowReplyPlaceholder = true,
): Record<string, unknown>[] {
  const modernPicMd5s = new Set<string>();
  const modernPicIndices = new Set<number>();
  const modernVideoMd5s = new Set<string>();
  const modernVideoIndices = new Set<number>();
  const atUidsWithUin = new Set<string>();
  for (let i = 0; i < elems.length; i++) {
    const text = elems[i]?.text as Record<string, unknown> | undefined;
    if (text) {
      const marker = atMarkerOf(text.pbReserve);
      if (marker?.uin !== undefined) atUidsWithUin.add(marker.uid);
    }
    const common = elems[i]?.commonElem as
      | { serviceType?: number; businessType?: number; pbElem?: Uint8Array }
      | undefined;
    if (common?.serviceType !== 48 || !common.pbElem) continue;
    if (common.businessType === 20 || common.businessType === 10) {
      modernPicIndices.add(i);
      try {
        const pb = decode(PIC_COMMON_PB, common.pbElem) as {
          file?: { body?: { info?: { md5Bytes?: string } } };
        };
        const key = md5KeyOf(pb.file?.body?.info?.md5Bytes);
        if (key) modernPicMd5s.add(key);
      } catch {
        // 解析失败时后续正常进入 liftElem 处理。
      }
    } else if (common.businessType === 21 || common.businessType === 11) {
      modernVideoIndices.add(i);
      try {
        const pb = decode(VIDEO_COMMON_PB, common.pbElem) as {
          files?: Array<{ body?: { info?: { md5Bytes?: string } } }>;
        };
        const key = md5KeyOf(pb.files?.[0]?.body?.info?.md5Bytes);
        if (key) modernVideoMd5s.add(key);
      } catch {
        // 解析失败时后续正常进入 liftElem 处理。
      }
    }
  }

  const lifted: Record<string, unknown>[] = [];
  // 单次状态机：仅对紧跟 reply 后的第一个非装扮 elem 做结构化占位 @ 判定，避免连续吞掉后续无 fromUin 的真实 @。
  let expectReplyPlaceholder = false;
  let replyOrigSenderUid = '';
  let dropReplyMentionSpace = false;
  for (let i = 0; i < elems.length; i++) {
    const elem = elems[i]!;
    if (isElemMeta(elem)) {
      liftElem(elem, dress);
      continue;
    }
    const text = elem.text as Record<string, unknown> | undefined;
    const marker = text ? atMarkerOf(text.pbReserve) : undefined;
    if (dropReplyMentionSpace) {
      dropReplyMentionSpace = false;
      if (text && !marker && text.str === ' ') continue;
    }
    const checkReplyPlaceholder = expectReplyPlaceholder;
    if (expectReplyPlaceholder) expectReplyPlaceholder = false;
    if (text) {
      if (!marker && elems[i - 1]?.commonElem && isSuperFaceFallback(text, lifted.at(-1))) continue;
      if (marker && marker.uin === undefined) {
        // 官方 QQ 群聊引用会在 replyElement 后紧跟一条 subType=2, fromUin=0 的结构化占位 @ + 单空格；
        // 与 NTKernel 行为一致将其剥离，保留紧随其后的用户真实 @（含无 fromUin 的真实 @ 与 @全体成员）。
        if (
          allowReplyPlaceholder &&
          checkReplyPlaceholder &&
          marker.subType === 2 &&
          marker.uid !== 'all' &&
          (replyOrigSenderUid
            ? replyOrigSenderUid === marker.uid
            : atUidsWithUin.has(marker.uid) || hasReplyPlaceholderSeparatorAndBody(elems, i))
        ) {
          dropReplyMentionSpace = true;
          continue;
        }
        if (atUidsWithUin.has(marker.uid)) continue;
      }
    }
    const customFace = elem.customFace as Record<string, unknown> | undefined;
    if (customFace) {
      const md5 = md5KeyOf(customFace.md5);
      if (md5 ? modernPicMd5s.has(md5) : modernPicIndices.has(i + 1)) continue;
    }
    const notOnlineImage = elem.notOnlineImage as Record<string, unknown> | undefined;
    if (notOnlineImage) {
      const pbRes = notOnlineImage.pbRes as { md5Str?: string } | undefined;
      const md5 = md5KeyOf(notOnlineImage.picMd5) ?? md5KeyOf(pbRes?.md5Str);
      if (md5 ? modernPicMd5s.has(md5) : modernPicIndices.has(i + 1)) continue;
    }
    const videoFile = elem.videoFile as Record<string, unknown> | undefined;
    if (videoFile) {
      const md5 = md5KeyOf(videoFile.fileMd5);
      if (md5 ? modernVideoMd5s.has(md5) : modernVideoIndices.has(i + 1)) continue;
    }
    const item = liftElem(elem, dress);
    if (item !== undefined) {
      lifted.push(item);
      if (allowReplyPlaceholder && item.kind === 'reply') {
        expectReplyPlaceholder = true;
        replyOrigSenderUid =
          typeof item.origSenderUid === 'string' ? item.origSenderUid.trim() : '';
      }
    }
  }
  const kept = lifted.filter((el, i, arr) => !isTrailingFallback(el, arr[i - 1]));
  return stripMfaceFallbackText(kept) ?? kept;
}

/**
 * 商城表情（mface）会紧跟一个内容等于外显名（`faceName`）或通用占位名的文字元素，
 * 是给旧客户端的兼容副本；QQ 客户端/渲染层只展示 mface。协议解析后归一为单个 mface，
 * 避免协议拉取的消息比本地库多出一条重复文字。
 */
function stripMfaceFallbackText(
  elements: Record<string, unknown>[],
): Record<string, unknown>[] | null {
  const mfaces = elements.filter((el) => el.kind === 'mface');
  if (mfaces.length !== 1 || elements.length <= 1) return null;
  if (
    !elements.every(
      (el) => el.kind === 'mface' || (el.kind === 'text' && typeof el.textContent === 'string'),
    )
  ) {
    return null;
  }
  const face = mfaces[0]!;
  const rawName = typeof face.faceName === 'string' ? face.faceName.trim() : '';
  const bareName = rawName.replace(/^\[|\]$/g, '').trim();
  const labels = new Set(['[动画表情]', '[商城表情]']);
  if (rawName) labels.add(rawName);
  if (bareName) {
    labels.add(bareName);
    labels.add(`[${bareName}]`);
  }
  if (!elements.every((el) => el.kind !== 'text' || labels.has(String(el.textContent).trim()))) {
    return null;
  }
  return mfaces;
}
export type LiveDecodeIncompleteReason =
  | 'unsupported-wire-element'
  | 'ambiguous-video-element'
  | 'incomplete-video-file'
  | 'unsupported-common-elem'
  | 'unsupported-trans-elem'
  | 'unsupported-rich-msg'
  | 'mixed-element-payload'
  | 'unhandled-msg-content';

export interface DecodedMessageLiveCompleteness {
  /** 所有原始 wire 元素均可由协议解码器完整无歧义地提升，适合实时投影（无需退回等待落库）。 */
  complete: boolean;
  /** 不完整时的结构化原因列表；`complete === true` 时为空数组。 */
  reasons: LiveDecodeIncompleteReason[];
}

const LIVE_WIRE_ELEMENT_FIELDS = new Set([
  'text',
  'bubble',
  'generalFlags',
  'replyElement',
  'extraInfo',
  'face',
  'marketFace',
  'videoFile',
  'commonElem',
  'transElem',
  'richMsg',
  'lightApp',
  'wallet',
]);
const VIDEO_COMMON_ALLOWED_COMPANION_KEYS = new Set([
  'commonElem',
  'generalFlags',
  'extraInfo',
  'bubble',
]);
const LIVE_COMMON_48_BUSINESS_TYPES = new Set([10, 11, 12, 14, 20, 21, 22]);
const LIVE_COMMON_NON48_PB_SERVICE_TYPES = new Set([3, 23, 33, 37, 45, 46]);

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * 评估一条原始 `PUSH_MSG_BODY` 是否具备完整的实时解码信息。
 *
 * 将老/新视频去重歧义、`commonElem(48/11|21)` 混合正文、未支持扩展元素与非文件 `msgContent`
 * 统一收敛在协议层判定，避免下游重复硬编码 `serviceType`/`businessType`。
 */
export function assessLiveMessageCompleteness(
  raw: RawMessageBody,
  elements?: readonly Record<string, unknown>[],
): DecodedMessageLiveCompleteness {
  const reasons = new Set<LiveDecodeIncompleteReason>();
  const wireElems = raw.body?.richText?.elems;
  if (Array.isArray(wireElems)) {
    const hasModernVideoSibling = wireElems.some((sibling) => {
      const other = sibling?.commonElem as
        | { serviceType?: number; businessType?: number }
        | undefined;
      return other?.serviceType === 48 && (other.businessType === 11 || other.businessType === 21);
    });

    for (const element of wireElems) {
      const keys = Object.keys(element);
      if (!keys.length || keys.some((key) => !LIVE_WIRE_ELEMENT_FIELDS.has(key))) {
        reasons.add('unsupported-wire-element');
        continue;
      }
      if ('videoFile' in element) {
        const video = element.videoFile as Record<string, unknown> | undefined;
        if (
          keys.length !== 1 ||
          !video ||
          !hasNonEmptyText(video.fileName) ||
          !hasNonEmptyText(video.fileUuid) ||
          !(Number(video.fileTime) > 0)
        ) {
          reasons.add('incomplete-video-file');
        } else if (video.fileMd5 !== undefined) {
          if (!(video.fileMd5 instanceof Uint8Array) || video.fileMd5.length !== 16) {
            reasons.add('incomplete-video-file');
          }
        } else if (hasModernVideoSibling) {
          // 老视频与新版 commonElem(48/11|21) 同时出现且老视频缺摘要，无法按 MD5 安全去重。
          reasons.add('ambiguous-video-element');
        }
      }
      const common = element.commonElem as
        | {
            serviceType?: number;
            businessType?: number;
            pbElem?: Uint8Array;
          }
        | undefined;
      if (common) {
        if (common.serviceType === 48) {
          if (
            (common.businessType === 11 || common.businessType === 21) &&
            keys.some((key) => !VIDEO_COMMON_ALLOWED_COMPANION_KEYS.has(key))
          ) {
            reasons.add('mixed-element-payload');
          }
          if (
            !LIVE_COMMON_48_BUSINESS_TYPES.has(common.businessType ?? 0) ||
            !common.pbElem?.length
          ) {
            reasons.add('unsupported-common-elem');
          }
        } else if (
          common.serviceType !== 2 &&
          !(
            LIVE_COMMON_NON48_PB_SERVICE_TYPES.has(common.serviceType ?? 0) &&
            Boolean(common.pbElem?.length)
          )
        ) {
          reasons.add('unsupported-common-elem');
        }
      }
      const transfer = element.transElem as
        | { elemType?: number; elemValue?: Uint8Array }
        | undefined;
      if (transfer && (transfer.elemType !== 24 || !transfer.elemValue?.length)) {
        reasons.add('unsupported-trans-elem');
      }
      const rich = element.richMsg as { serviceId?: number; template1?: Uint8Array } | undefined;
      if (rich && (rich.serviceId !== 35 || !rich.template1?.length)) {
        reasons.add('unsupported-rich-msg');
      }
    }
  }

  const msgContent = raw.body?.msgContent;
  if (msgContent && msgContent.length > 0) {
    let hasFile = false;
    if (elements) {
      hasFile = elements.some((element) => element.kind === 'file');
    } else {
      try {
        const content = decode(MSG_CONTENT, msgContent) as {
          notOnlineFile?: Record<string, unknown>;
        };
        hasFile = Boolean(content.notOnlineFile);
      } catch {
        hasFile = false;
      }
    }
    if (!hasFile) reasons.add('unhandled-msg-content');
  }

  const list = [...reasons];
  return { complete: list.length === 0, reasons: list };
}

export interface DecodedMessage {
  head: {
    msgType: number;
    subType: number;
    c2cCmd: number;
    msgId: number;
    sequence: number;
    /** NT conversation sequence, distinct from the sender client sequence. */
    ntMsgSeq?: number;
    clientSequence?: number;
    timestamp: number;
  };
  sender: {
    uin: number;
    uid: string;
    /** 显示名（群聊：群名片优先、否则昵称）。 */
    name?: string;
    /**
     * 群名片（**不是**昵称）。仅在确定这名片是名片本身时才有值：
     * `memberCardType === 2` 是字面昵称，结构化名片解出来的也是名片。
     * OneBot 的 `sender.card` 用它；日志只消费 `name`。
     */
    card?: string;
    /** 合并转发子消息的头像与脱敏元数据（来自 `contentHead.forward` tag 15）。 */
    avatar?: {
      avatarType?: number;
      encryptedUin?: string;
      avatarUrl?: string;
    };
  };
  session: {
    uin: number;
    uid: string;
    name?: string;
    /** 临时会话来源群号（来自 `responseHead.forward.tempGroupUin`，仅正整数时存在）。 */
    tempGroupUin?: number;
  };
  elements: Record<string, unknown>[];
  dress: DecodedDress;
  /** 结构化的实时消息完整度判定（供实时投影替代下游 wire 细节硬编码）。 */
  liveCompleteness: DecodedMessageLiveCompleteness;
}

/** 已解码的 `PUSH_MSG_BODY` 原样结构（push 解码器直接复用，避免二次编码）。 */
export interface RawMessageBody {
  responseHead?: {
    fromUin?: number;
    fromUid?: string;
    fromAppId?: number;
    fromInstId?: number;
    toUin?: number;
    toUid?: string;
    forward?: { tempGroupUin?: number; friendName?: string };
    grp?: {
      groupUin?: number;
      memberName?: string;
      /** 原始名片字节：字面昵称（type 2）或结构化 `RichGroupCard`。 */
      memberCard?: Uint8Array;
      memberCardType?: number;
      groupName?: string;
    };
  };
  contentHead?: {
    msgType?: number;
    subType?: number;
    c2cCmd?: number;
    msgId?: number;
    sequence?: number;
    ntMsgSeq?: number;
    timestamp?: number;
    forward?: {
      field1?: number;
      field2?: number;
      avatarType?: number;
      encryptedUin?: string;
      avatarUrl?: string;
      field6?: string;
    };
  };
  body?: {
    richText?: { elems?: Record<string, unknown>[]; notOnlineFile?: Record<string, unknown> };
    msgContent?: Uint8Array;
  };
}

/**
 * 从 `ResponseGrp` 里取发送者的显示名与群名片。
 *
 * 口径照 SnowLuma `msg-push/decoders/group-message.ts`：`memberName` 只在群历史
 * 拉取里出现，实时推送用 `memberCard`；`memberCardType === 2` 表示那串字节就是
 * 字面昵称，其余值是结构化 `RichGroupCard`，必须走 `decodeGroupMemberCard` 解，
 * 直接按 UTF-8 读会得到二进制乱码（线上日志里那条 `[%ĀĀÓ\b022…]` 就是）。
 *
 * 名片解不出来只丢名字，绝不影响消息本身 —— 名片是可选的展示字段。
 */
function senderDisplayName(
  grp: NonNullable<RawMessageBody['responseHead']>['grp'],
  friendName: string | undefined,
): { name?: string; card?: string } {
  const card = decodeCardQuietly(grp);
  // 群历史带 memberName；实时推送只有名片。私聊只有 forward.friendName。
  const name = grp?.memberName?.trim() || card || friendName?.trim();
  return {
    ...(name ? { name } : {}),
    ...(card ? { card } : {}),
  };
}

/** 解名片字节；类型 2 是字面昵称，其余按结构化名片解。失败返回 `undefined`。 */
function decodeCardQuietly(
  grp: NonNullable<RawMessageBody['responseHead']>['grp'],
): string | undefined {
  const bytes = grp?.memberCard;
  if (!bytes || bytes.length === 0) return undefined;
  try {
    const text =
      grp?.memberCardType === 2
        ? new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        : decodeGroupMemberCard(bytes);
    return text.trim() || undefined;
  } catch {
    // 名片格式不认识 / 不是合法 UTF-8：只丢名字，不动消息。
    return undefined;
  }
}

/** 从 `contentHead.forward`（tag 15）提取合并转发子消息头像与脱敏元数据。 */
function forwardSenderAvatar(
  forward: NonNullable<RawMessageBody['contentHead']>['forward'],
): DecodedMessage['sender']['avatar'] {
  if (!forward) return undefined;
  const encryptedUin = forward.encryptedUin?.trim();
  const avatarUrl = forward.avatarUrl?.trim();
  const avatarType =
    typeof forward.avatarType === 'number' && forward.avatarType > 0
      ? forward.avatarType
      : undefined;
  if (!encryptedUin && !avatarUrl && avatarType === undefined) return undefined;
  return {
    ...(avatarType !== undefined ? { avatarType } : {}),
    ...(encryptedUin ? { encryptedUin } : {}),
    ...(avatarUrl ? { avatarUrl } : {}),
  };
}

/** 把原始消息字节解码成简化 Message。 */
export function decodeMessage(bytes: Uint8Array): DecodedMessage {
  return decodeMessageBody(decode(PUSH_MSG_BODY, bytes) as RawMessageBody);
}

/**
 * 已解码的 `PUSH_MSG_BODY` → 简化 Message。
 *
 * 推送通道直接用它：`PUSH_MSG` 的 tag 1 可以出现多次，先按 repeated 解出
 * 全部 body，再逐条走这里，比「切片后重新 encode」少一次往返。
 */
export function decodeMessageBody(raw: RawMessageBody): DecodedMessage {
  const head = raw.contentHead ?? {};
  const sender = raw.responseHead ?? {};
  const grp = raw.responseHead?.grp ?? {};
  const elems = raw.body?.richText?.elems ?? [];

  // 装扮和元素无关：散落在 elems 里的装扮 elem 只用于聚合 dress，不进 elements。
  const dress: DecodedDress = { bubble: 0, font: 0, widget: 0 };
  const isExplicitNonGroup =
    !grp.groupUin &&
    (Boolean(sender.toUid || sender.toUin) ||
      (head.msgType !== undefined && head.msgType !== 0 && head.msgType !== 82));
  const elements = liftElemList(elems, dress, !isExplicitNonGroup);

  // 私聊文件不在 richText.elems 里：老 wire 走 MsgBody.msgContent 的 notOnlineFile
  //（部分消息也会放在 richText.notOnlineFile，两种都收）。
  const privateFileTransfer =
    !grp.groupUin && head.msgType === 529 && head.subType === 4 && head.c2cCmd === 4;
  const notOnlineFile = raw.body?.richText?.notOnlineFile;
  if (notOnlineFile) elements.push(liftNotOnlineFileElem(notOnlineFile, privateFileTransfer));
  const msgContent = raw.body?.msgContent;
  if (msgContent && msgContent.length > 0) {
    try {
      const content = decode(MSG_CONTENT, msgContent) as {
        notOnlineFile?: Record<string, unknown>;
      };
      if (content.notOnlineFile)
        elements.push(liftNotOnlineFileElem(content.notOnlineFile, privateFileTransfer));
    } catch {
      // msgContent 不是 MsgContent 结构时忽略，不影响 richText 元素。
    }
  }

  const tempGroupUin = sender.forward?.tempGroupUin;
  const avatar = forwardSenderAvatar(head.forward);
  const liveCompleteness = assessLiveMessageCompleteness(raw, elements);

  return {
    head: {
      msgType: head.msgType ?? 0,
      subType: head.subType ?? 0,
      c2cCmd: head.c2cCmd ?? 0,
      msgId: head.msgId ?? 0,
      sequence: !grp.groupUin && (head.ntMsgSeq ?? 0) > 0 ? head.ntMsgSeq! : (head.sequence ?? 0),
      ...(head.ntMsgSeq ? { ntMsgSeq: head.ntMsgSeq } : {}),
      ...(!grp.groupUin && head.sequence ? { clientSequence: head.sequence } : {}),
      timestamp: head.timestamp ?? 0,
    },
    sender: {
      uin: sender.fromUin ?? 0,
      uid: sender.fromUid ?? '',
      ...senderDisplayName(grp, sender.forward?.friendName),
      ...(avatar ? { avatar } : {}),
    },
    session: {
      uin: grp.groupUin ?? sender.toUin ?? 0,
      uid: sender.toUid ?? '',
      ...(grp.groupName ? { name: grp.groupName } : {}),
      ...(typeof tempGroupUin === 'number' && Number.isSafeInteger(tempGroupUin) && tempGroupUin > 0
        ? { tempGroupUin }
        : {}),
    },
    elements,
    dress,
    liveCompleteness,
  };
}
