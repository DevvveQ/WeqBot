import {
  decode,
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../protobuf';
import { invokeOidb } from './invoke';
import {
  decodeFriendMetrics,
  encodeFriendNumberBodyItem,
  FRIEND_LIST_RAW_ADDITIONAL,
  FRIEND_LIST_RAW_BODY_ITEM,
  friendMetricBodyItems,
  type FriendExtMetrics,
} from './contacts/friend-metrics';
import {
  decodePublicProfile,
  PUBLIC_PROFILE_KEYS,
  type PublicProfileFields,
} from './contacts/public-profile';
import { SNS_FRIEND_DISTURB, SNS_FRIEND_PIN } from './set-peer-preference';
import {
  SNS_SPECIAL_CARE,
  SNS_SPECIAL_CARE_ZONE,
  SNS_SPECIAL_CARE_RING,
} from './set-friend-special-care';
import { requireUid, requireUin, requireUint32, responseObject } from './write-validation';
import type { OidbNative } from '../transport';

export interface FriendSnsPage {
  selfUin?: string;
  cookie?: Uint8Array;
  isEnd?: boolean;
  timestamp?: number;
  smallSeq?: number;
  categories?: Array<{
    id: number | null;
    name: string;
    buddyCount: number | null;
    sortOrder: number | null;
    unmapped?: UnmappedFields;
  }>;
  friends: Array<{
    uid: string;
    uin: string;
    disturb: boolean | null;
    disturbPresent: boolean;
    pin?: boolean | null;
    pinTime?: number | null;
    pinPresent?: boolean;
    categoryId?: number;
    nickname?: string;
    qid?: string;
    remark?: string;
    profile?: PublicProfileFields;
    metrics?: FriendExtMetrics;
    specialCare: {
      enabled: boolean | null;
      zone: boolean | null;
      ring: boolean | null;
      enabledPresent: boolean;
      zonePresent: boolean;
      ringPresent: boolean;
    };
    unmapped?: UnmappedFields;
  }>;
  unmapped?: UnmappedFields;
}

/** 0xFD4_1 完整名册查询；游标来自上一页，不使用增量缓存。 */
export namespace GetFriendSnsPage {
  export const command = 0xfd4;
  export const subCommand = 1;
  /** Linux 不签，Windows 签（scripts/probe-sign.ts / issue #126）。 */
  export const reqSchema = message([
    { name: 'count', tag: 2, type: 'uint32' },
    { name: 'field4', tag: 4, type: 'uint32', force: true },
    { name: 'cookie', tag: 5, type: 'bytes' },
    { name: 'field6', tag: 6, type: 'uint32' },
    { name: 'field7', tag: 7, type: 'uint32' },
    {
      name: 'profiles',
      tag: 10001,
      repeated: true,
      type: message([
        { name: 'type', tag: 1, type: 'uint32' },
        {
          name: 'filter',
          tag: 2,
          type: message([{ name: 'numbers', tag: 1, type: 'uint32', repeated: true }]),
        },
      ]),
    },
    { name: 'snsKeys', tag: 10002, type: 'uint32', repeated: true },
    { name: 'field10003', tag: 10003, type: 'uint32' },
  ]);
  export const respSchema = message([
    { name: 'cookie', tag: 2, type: 'bytes' },
    { name: 'isEnd', tag: 3, type: 'bool', force: true },
    { name: 'selfUin', tag: 7, type: 'uint64' },
    {
      name: 'friends',
      tag: 101,
      repeated: true,
      type: message([
        { name: 'uid', tag: 1, type: 'string' },
        { name: 'categoryId', tag: 2, type: 'uint32', force: true },
        { name: 'uin', tag: 3, type: 'uint64' },
        {
          name: 'additional',
          tag: 10001,
          repeated: true,
          type: message([
            { name: 'type', tag: 1, type: 'uint32' },
            {
              name: 'layer',
              tag: 2,
              type: message([
                {
                  name: 'properties',
                  tag: 2,
                  repeated: true,
                  type: message([
                    { name: 'code', tag: 1, type: 'uint32' },
                    { name: 'value', tag: 2, type: 'bytes', force: true },
                  ]),
                },
              ]),
            },
          ]),
        },
        {
          name: 'sns',
          tag: 10002,
          repeated: true,
          type: message([
            { name: 'key', tag: 1, type: 'uint32' },
            { name: 'value', tag: 2, type: 'bytes', force: true },
          ]),
        },
      ]),
    },
    {
      name: 'categories',
      tag: 102,
      repeated: true,
      type: message([
        { name: 'id', tag: 1, type: 'uint32', force: true },
        { name: 'name', tag: 2, type: 'string' },
        { name: 'buddyCount', tag: 3, type: 'uint32', force: true },
        { name: 'sortOrder', tag: 4, type: 'uint32', force: true },
      ]),
    },
  ]);
  const layer1Schema = message([
    {
      name: 'numberProperties',
      tag: 1,
      repeated: true,
      type: message([
        { name: 'key', tag: 1, type: 'uint32' },
        { name: 'value', tag: 2, type: 'int32' },
      ]),
    },
    {
      name: 'properties',
      tag: 2,
      repeated: true,
      type: message([
        { name: 'code', tag: 1, type: 'uint32' },
        { name: 'value', tag: 2, type: 'bytes', force: true },
      ]),
    },
  ]);
  const snsSchema = message([
    { name: 'key', tag: 1, type: 'uint32' },
    { name: 'value', tag: 2, type: 'bytes', force: true },
  ]);
  const categorySchema = message([
    { name: 'id', tag: 1, type: 'uint32', force: true },
    { name: 'name', tag: 2, type: 'string' },
    { name: 'buddyCount', tag: 3, type: 'uint32', force: true },
    { name: 'sortOrder', tag: 4, type: 'uint32', force: true },
  ]);
  export const reqWithMetricsSchema = message([
    { name: 'count', tag: 2, type: 'uint32' },
    { name: 'field4', tag: 4, type: 'uint32', force: true },
    { name: 'cookie', tag: 5, type: 'bytes' },
    { name: 'field6', tag: 6, type: 'uint32' },
    { name: 'field7', tag: 7, type: 'uint32' },
    { name: 'profiles', tag: 10001, repeated: true, type: FRIEND_LIST_RAW_BODY_ITEM },
    { name: 'snsKeys', tag: 10002, type: 'uint32', repeated: true },
    { name: 'field10003', tag: 10003, type: 'uint32' },
  ]);
  export const respWithMetricsSchema = message([
    { name: 'cookie', tag: 2, type: 'bytes' },
    { name: 'isEnd', tag: 3, type: 'bool', force: true },
    { name: 'timestamp', tag: 6, type: 'uint64' },
    { name: 'selfUin', tag: 7, type: 'uint64' },
    { name: 'smallSeq', tag: 8, type: 'uint32' },
    {
      name: 'friends',
      tag: 101,
      repeated: true,
      type: message([
        { name: 'uid', tag: 1, type: 'string' },
        { name: 'categoryId', tag: 2, type: 'uint32', force: true },
        { name: 'uin', tag: 3, type: 'uint64' },
        { name: 'additional', tag: 10001, repeated: true, type: FRIEND_LIST_RAW_ADDITIONAL },
        { name: 'sns', tag: 10002, repeated: true, type: snsSchema },
      ]),
    },
    { name: 'categories', tag: 102, repeated: true, type: categorySchema },
  ]);
  const FULL_TYPE1_KEYS = [...new Set([103, 102, 20002, 27394, ...PUBLIC_PROFILE_KEYS])];
  const KNOWN_TYPE1_BYTE_KEYS = new Set([102, 103, 107, 20002, 20003, 20004, 20011, 20016, 20020, 20021, 20031, 27394]);
  const KNOWN_TYPE1_NUMBER_KEYS = new Set([105, 20009, 20037, 41756, 41757, 42241]);
  export function serialize(p: {
    cookie?: Uint8Array;
    includeMetrics?: boolean;
    includeProfile?: boolean;
  }): Record<string, unknown> {
    const type1Numbers = p.includeProfile ? FULL_TYPE1_KEYS : [103, 102, 20002, 27394];
    const useRawItems = Boolean(p.includeMetrics || p.includeProfile);
    return {
      count: 300,
      field4: 0,
      field6: 1,
      field7: 0x7fffffff,
      profiles: useRawItems
        ? [
            encodeFriendNumberBodyItem(1, type1Numbers),
            encodeFriendNumberBodyItem(4, [100, 101, 102]),
            ...(p.includeMetrics ? friendMetricBodyItems() : []),
          ]
        : [
            { type: 1, filter: { numbers: type1Numbers } },
            { type: 4, filter: { numbers: [100, 101, 102] } },
          ],
      snsKeys: [SNS_FRIEND_PIN, SNS_FRIEND_DISTURB, SNS_SPECIAL_CARE, SNS_SPECIAL_CARE_ZONE, SNS_SPECIAL_CARE_RING],
      field10003: 4051,
      ...(p.cookie?.length ? { cookie: p.cookie } : {}),
    };
  }
  export function deserialize(
    body: Record<string, unknown>,
    options: {
      includeDirectory?: boolean;
      includeRemark?: boolean;
      includeMetrics?: boolean;
      includeProfile?: boolean;
    } = {},
  ): FriendSnsPage {
    if (
      body.selfUin === undefined &&
      body.cookie === undefined &&
      body.friends === undefined &&
      body.isEnd === undefined
    )
      throw new Error('好友名册响应为空或无法识别');
    const seen = new Set<string>();
    const utf8 = new TextDecoder('utf-8', { fatal: true });
    const tolerantUtf8 = new TextDecoder('utf-8', { fatal: false });
    const friends = ((body.friends ?? []) as unknown[]).map((entry) => {
      const row = responseObject(entry, '好友');
      const uid = requireUid(String(row.uid));
      if (seen.has(uid)) throw new Error('好友名册返回重复目标');
      seen.add(uid);
      const keys = new Set<number>();
      let disturb: boolean | null = null;
      let pin: boolean | null = null;
      let pinTime: number | null = null;
      let pinPresent = false;
      const extraSns: UnmappedFields = {};
      const specialCare: FriendSnsPage['friends'][number]['specialCare'] = {
        enabled: null,
        zone: null,
        ring: null,
        enabledPresent: false,
        zonePresent: false,
        ringPresent: false,
      };
      for (const raw of (row.sns ?? []) as unknown[]) {
        const item = responseObject(raw, '好友 SNS');
        const key = requireUint32(Number(item.key), 'SNS 标识');
        if (keys.has(key)) throw new Error('好友名册返回重复 SNS 属性');
        keys.add(key);
        if (key === SNS_FRIEND_PIN) {
          if (!(item.value instanceof Uint8Array)) throw new Error('好友 SNS 属性缺少值');
          pinPresent = true;
          if (item.value.length === 0) {
            pin = false;
            pinTime = null;
          } else if (item.value.length === 4) {
            const view = new DataView(
              item.value.buffer,
              item.value.byteOffset,
              item.value.byteLength,
            );
            const ts = view.getUint32(0, false);
            pin = ts > 0;
            pinTime = ts > 0 ? ts : null;
          } else {
            pin = true;
            extraSns[`sns_${key}`] = item.value;
          }
          continue;
        }
        if (
          ![
            SNS_FRIEND_DISTURB,
            SNS_SPECIAL_CARE,
            SNS_SPECIAL_CARE_ZONE,
            SNS_SPECIAL_CARE_RING,
          ].includes(key)
        ) {
          if (item.value instanceof Uint8Array) extraSns[`sns_${key}`] = item.value;
          continue;
        }
        if (!(item.value instanceof Uint8Array)) throw new Error('好友 SNS 属性缺少值');
        const bytes = item.value;
        if (key !== SNS_FRIEND_DISTURB) {
          const field =
            key === SNS_SPECIAL_CARE ? 'enabled' : key === SNS_SPECIAL_CARE_ZONE ? 'zone' : 'ring';
          specialCare[`${field}Present`] = true;
          specialCare[field] =
            bytes.length === 0
              ? false
              : field !== 'ring'
                ? true
                : bytes.length === 1 && bytes[0] === 49
                  ? true
                  : null;
          continue;
        }
        if (bytes.length === 0) disturb = false;
        else if (bytes.length === 8 && bytes.subarray(4).every((byte) => byte === 0xff))
          disturb = true;
      }
      const rawAdditional = (row.additional ?? []) as unknown[];
      let remark: string | undefined;
      let nickname: string | undefined;
      let qid: string | undefined;
      let profile: PublicProfileFields | undefined;
      let extraAdditional: UnmappedFields | undefined;
      const readType1 =
        options.includeDirectory !== false || options.includeRemark || options.includeProfile;
      for (const raw of rawAdditional) {
        const additional = responseObject(raw, '好友资料');
        const type = typeof additional.type === 'bigint' ? Number(additional.type) : additional.type;
        if (type === 1 && readType1 && additional.layer) {
          const layer =
            additional.layer instanceof Uint8Array
              ? decode(layer1Schema, additional.layer, { captureUnknown: true })
              : responseObject(additional.layer, '好友资料层');
          const byteMap = new Map<number, Uint8Array>();
          const numMap = new Map<number, number>();
          const type1Extra: UnmappedFields = {};
          for (const rawNum of (layer.numberProperties ?? []) as unknown[]) {
            const prop = responseObject(rawNum, '好友数字属性');
            if (typeof prop.key === 'number' && typeof prop.value === 'number') {
              numMap.set(prop.key, prop.value);
              if (!KNOWN_TYPE1_NUMBER_KEYS.has(prop.key))
                type1Extra[`type1_num_${prop.key}`] = prop.value;
            }
          }
          for (const rawProperty of (layer.properties ?? []) as unknown[]) {
            const property = responseObject(rawProperty, '好友属性');
            const code = typeof property.code === 'number' ? property.code : -1;
            const value = property.value;
            if (code === 103) {
              if (remark !== undefined) throw new Error('好友备注属性重复');
              if (value !== undefined && !(value instanceof Uint8Array))
                throw new Error('好友备注缺少值');
              remark = utf8.decode(value ?? new Uint8Array());
            }
            if (code >= 0 && value instanceof Uint8Array) {
              byteMap.set(code, value);
              if (options.includeProfile) {
                if (code === 20002) nickname = tolerantUtf8.decode(value);
                else if (code === 27394) qid = tolerantUtf8.decode(value);
                else if (!KNOWN_TYPE1_BYTE_KEYS.has(code))
                  type1Extra[`type1_bytes_${code}`] = value;
              }
            }
          }
          if (options.includeProfile) {
            let decodedProfile: PublicProfileFields = {};
            try {
              decodedProfile = decodePublicProfile(byteMap, numMap);
            } catch {
              // 单条脏编码或损坏 107 权限图标不阻断整页 300 位好友同步，逐项退回未具名原字节。
              const safeBytes = new Map<number, Uint8Array>();
              for (const [k, v] of byteMap) {
                if (k === 107) {
                  type1Extra.type1_bytes_107 = v;
                  continue;
                }
                safeBytes.set(k, v);
              }
              try {
                decodedProfile = decodePublicProfile(safeBytes, numMap);
              } catch {
                for (const [k, v] of byteMap) {
                  if (k !== 103 && k !== 20002 && k !== 27394) type1Extra[`type1_bytes_${k}`] = v;
                }
              }
            }
            if (Object.keys(decodedProfile).length > 0) profile = decodedProfile;
            extraAdditional = mergeUnmapped(
              extraAdditional,
              type1Extra,
              extractUnknownFields(layer, 'type1_'),
            );
          }
          continue;
        }
        if (options.includeProfile && type !== 1 && type !== 6 && type !== 8 && additional.layer instanceof Uint8Array && additional.layer.length > 0) {
          const prefix = `type${String(type)}_`;
          try {
            const layer = decode(layer1Schema, additional.layer, { captureUnknown: true });
            const parsed: UnmappedFields = {};
            for (const rawNum of (layer.numberProperties ?? []) as unknown[]) {
              const prop = responseObject(rawNum, '好友扩展数字属性');
              if (typeof prop.key === 'number' && typeof prop.value === 'number')
                parsed[`${prefix}num_${prop.key}`] = prop.value;
            }
            for (const rawProp of (layer.properties ?? []) as unknown[]) {
              const prop = responseObject(rawProp, '好友扩展字节属性');
              if (typeof prop.code === 'number' && prop.value instanceof Uint8Array)
                parsed[`${prefix}bytes_${prop.code}`] = prop.value;
            }
            const unknown = extractUnknownFields(layer, prefix);
            extraAdditional = mergeUnmapped(
              extraAdditional,
              Object.keys(parsed).length || unknown ? parsed : { [`${prefix}raw`]: additional.layer },
              unknown,
            );
          } catch {
            extraAdditional = mergeUnmapped(extraAdditional, { [`${prefix}raw`]: additional.layer });
          }
        }
      }
      const metrics = options.includeMetrics ? decodeFriendMetrics(rawAdditional) : undefined;
      const friendUnmapped = mergeUnmapped(
        Object.keys(extraSns).length ? extraSns : undefined,
        extraAdditional,
        extractUnknownFields(row, 'friend_'),
      );
      return {
        uid,
        uin: requireUin(String(row.uin)).toString(),
        disturb,
        disturbPresent: keys.has(SNS_FRIEND_DISTURB),
        ...(pinPresent ? { pin, pinTime, pinPresent } : {}),
        specialCare,
        ...(options.includeDirectory === false || row.categoryId === undefined
          ? {}
          : { categoryId: requireUint32(Number(row.categoryId), '好友分组', true) }),
        ...(nickname === undefined ? {} : { nickname }),
        ...(qid === undefined ? {} : { qid }),
        ...(remark === undefined ? {} : { remark }),
        ...(profile ? { profile } : {}),
        ...(metrics ? { metrics } : {}),
        ...(friendUnmapped ? { unmapped: friendUnmapped } : {}),
      };
    });
    const topUnmapped = extractUnknownFields(body);
    return {
      ...(body.selfUin === undefined
        ? {}
        : { selfUin: requireUin(String(body.selfUin)).toString() }),
      ...(body.cookie instanceof Uint8Array ? { cookie: body.cookie } : {}),
      ...(typeof body.isEnd === 'boolean' ? { isEnd: body.isEnd } : {}),
      ...(typeof body.timestamp === 'bigint' || typeof body.timestamp === 'number'
        ? { timestamp: Number(body.timestamp) }
        : {}),
      ...(typeof body.smallSeq === 'number' ? { smallSeq: body.smallSeq } : {}),
      friends,
      ...(options.includeDirectory === false || body.categories === undefined
        ? {}
        : {
            categories: (body.categories as unknown[]).map((raw) => {
              const row = responseObject(raw, '好友分组');
              if (row.name !== undefined && typeof row.name !== 'string')
                throw new Error('好友分组名称类型无效');
              const catUnmapped = extractUnknownFields(row);
              return {
                id: row.id === undefined ? null : requireUint32(Number(row.id), '好友分组', true),
                name: row.name ?? '',
                buddyCount:
                  row.buddyCount === undefined
                    ? null
                    : requireUint32(Number(row.buddyCount), '分组人数', true),
                sortOrder:
                  row.sortOrder === undefined
                    ? null
                    : requireUint32(Number(row.sortOrder), '分组排序', true),
                ...(catUnmapped ? { unmapped: catUnmapped } : {}),
              };
            }),
          }),
      ...(topUnmapped ? { unmapped: topUnmapped } : {}),
    };
  }
  export const invoke = (
    nt: OidbNative,
    pid: number,
    p: {
      cookie?: Uint8Array;
      includeDirectory?: boolean;
      includeRemark?: boolean;
      includeMetrics?: boolean;
      includeProfile?: boolean;
    },
  ): Promise<FriendSnsPage> =>
    invokeOidb(
      nt,
      pid,
      {
        ...GetFriendSnsPage,
        captureUnknown: Boolean(p.includeProfile || p.includeMetrics),
        ...(p.includeMetrics || p.includeProfile
          ? { reqSchema: reqWithMetricsSchema, respSchema: respWithMetricsSchema }
          : {}),
        deserialize: (body) =>
          deserialize(body, {
            includeDirectory: p.includeDirectory,
            includeRemark: p.includeRemark,
            includeMetrics: p.includeMetrics,
            includeProfile: p.includeProfile,
          }),
      },
      p,
    );
}
