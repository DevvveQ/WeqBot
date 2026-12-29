// 0xFE1_3 — fetch a user's QQ 秀 (QQ Show) URL.
//
// 同 GetUserQqLevel (0xFE1_2) 的属性结构。
// 47233 返回形象 URL，47237 返回总展示状态（SCENE_TOTAL），47257 返回聊天场景展示状态（SCENE_CHAT）。
//
// `uinForm` is set (envelope reserved=1) so the server takes the UIN-form
// validation path, same as 0xFE1_2.

import {
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../../protobuf';
import { toInt } from '../shared';
import { invokeOidb, type OidbSpec } from '../invoke';
import type { OidbNative } from '../../transport';

const QQ_SHOW_KEY = 47233;
const QQ_SHOW_DISPLAY_KEY = 47237;
const QQ_SHOW_CHAT_DISPLAY_KEY = 47257;

const QQ_SHOW_KEY_FIELD = message([{ name: 'key', tag: 1, type: 'uint32' }]);

const QQ_SHOW_REQ = message([
  { name: 'uin', tag: 1, type: 'uint32' },
  { name: 'keys', tag: 3, type: QQ_SHOW_KEY_FIELD, repeated: true },
  { name: 'version', tag: 5, type: 'string', force: true },
]);

const QQ_SHOW_DISPLAY_ENTRY = message([
  { name: 'key', tag: 1, type: 'uint32' },
  { name: 'value', tag: 2, type: 'uint32', force: true },
]);

const QQ_SHOW_ENTRY = message([
  { name: 'key', tag: 1, type: 'uint32' },
  { name: 'url', tag: 2, type: 'string' },
]);

const QQ_SHOW_DATA = message([
  { name: 'displays', tag: 1, type: QQ_SHOW_DISPLAY_ENTRY, repeated: true },
  { name: 'entry', tag: 2, type: QQ_SHOW_ENTRY },
]);

const QQ_SHOW_PROFILE = message([
  { name: 'uin', tag: 1, type: 'uint32' },
  { name: 'show', tag: 2, type: QQ_SHOW_DATA },
]);

const QQ_SHOW_RESP = message([{ name: 'profile', tag: 1, type: QQ_SHOW_PROFILE }]);

export interface QqShowInfo {
  uin: number;
  /** 是否有 QQ 秀;未命中时 false。 */
  hasShow: boolean;
  /** QQ 秀图片 URL,未命中时为空字符串。 */
  url: string;
  /** 47237（SCENE_TOTAL）的原始数值，未返回时为 null。 */
  displayStatus: number | null;
  /** 47257（SCENE_CHAT）的原始数值，未返回时为 null；2 表示在聊天中显式关闭。 */
  chatDisplayStatus: number | null;
  unmapped?: UnmappedFields;
}

export namespace GetQqShowUrl {
  export const command = 0xfe1;
  export const subCommand = 3;
  // 0xfe1_3 不在 LagrangeV2 签名白名单里（白名单只有 0xfe1_2 / 0xfe1_8），needSign = false。
  export const uinForm = true;
  export const captureUnknown = true;
  export const reqSchema = QQ_SHOW_REQ;
  export const respSchema = QQ_SHOW_RESP;

  export interface Params {
    uin: number;
  }

  export const serialize = (p: Params): Record<string, unknown> => ({
    uin: p.uin,
    keys: [{ key: QQ_SHOW_KEY }, { key: QQ_SHOW_DISPLAY_KEY }, { key: QQ_SHOW_CHAT_DISPLAY_KEY }],
    version: '',
  });

  export const deserialize = (body: Record<string, unknown>): QqShowInfo => {
    const profile = body.profile as Record<string, unknown> | undefined;
    if (!profile) throw new Error('qq show response body missing');

    const show = profile.show as Record<string, unknown> | undefined;
    const entry = show?.entry as Record<string, unknown> | undefined;
    const displays = (show?.displays as Record<string, unknown>[] | undefined) ?? [];
    const url = toInt(entry?.key) === QQ_SHOW_KEY ? ((entry?.url as string | undefined) ?? '') : '';
    let displayStatus: number | null = null;
    let chatDisplayStatus: number | null = null;
    const extraDisplays: UnmappedFields = {};
    for (const item of displays) {
      if (typeof item.value !== 'number') continue;
      if (item.key === QQ_SHOW_DISPLAY_KEY) displayStatus = item.value;
      else if (item.key === QQ_SHOW_CHAT_DISPLAY_KEY) chatDisplayStatus = item.value;
      else if (typeof item.key === 'number') extraDisplays[`display_${item.key}`] = item.value;
    }
    if (entry && toInt(entry.key) !== QQ_SHOW_KEY && entry.key !== undefined) {
      extraDisplays[`entry_${toInt(entry.key)}`] = entry.url ?? '';
    }
    const unmapped = mergeUnmapped(
      extractUnknownFields(body),
      extractUnknownFields(profile, 'profile_'),
      extractUnknownFields(show, 'show_'),
      extractUnknownFields(entry, 'entry_'),
      Object.keys(extraDisplays).length ? extraDisplays : undefined,
    );
    return {
      uin: toInt(profile.uin),
      hasShow: url !== '',
      url,
      displayStatus,
      chatDisplayStatus,
      ...(unmapped ? { unmapped } : {}),
    };
  };

  export const invoke = (nt: OidbNative, pid: number, params: Params): Promise<QqShowInfo> =>
    invokeOidb(nt, pid, GetQqShowUrl as OidbSpec<Params, QqShowInfo>, params);
}
