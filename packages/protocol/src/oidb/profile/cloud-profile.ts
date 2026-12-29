import {
  encode,
  decode,
  extractUnknownFields,
  mergeUnmapped,
  message,
  type UnmappedFields,
} from '../../protobuf';
import { GetUserQqLevel } from './get-user-qq-level';
import {
  decodePublicProfile,
  PUBLIC_PROFILE_KEYS,
  type PublicProfileFields,
} from '../contacts/public-profile';
import { decodeQqRegion, formatQqRegion, QQ_REGIONS } from './editable-profile';
import { sendOidb, type PacketNative, type OidbNative, type TrpcNative } from '../../transport';
import { requireUin, responseObject } from '../write-validation';
import { invokeLegacyOidb } from '../legacy';

export const cloudProfileResponse = message([
  {
    name: 'body',
    tag: 1,
    type: message([
      { name: 'uid', tag: 1, type: 'string' },
      {
        name: 'properties',
        tag: 2,
        type: message([
          {
            name: 'numbers',
            tag: 1,
            repeated: true,
            type: message([
              { name: 'key', tag: 1, type: 'uint32' },
              { name: 'value', tag: 2, type: 'uint32', force: true },
            ]),
          },
          {
            name: 'bytes',
            tag: 2,
            repeated: true,
            type: message([
              { name: 'key', tag: 1, type: 'uint32' },
              { name: 'value', tag: 2, type: 'bytes', force: true },
            ]),
          },
        ]),
      },
      { name: 'uin', tag: 3, type: 'uint32' },
    ]),
  },
]);
export async function getCloudProfile(nt: OidbNative, pid: number, uin: string, keys: number[]) {
  const uidForm = /^u_[A-Za-z0-9_-]+$/.test(uin);
  const number = uidForm ? null : requireUin(uin);
  if (number !== null && number > 0xffffffffn) throw new Error('QQ 号超出支持范围');
  const body = responseObject(
    decode(
      cloudProfileResponse,
      await sendOidb(nt, pid, {
        command: 0xfe1,
        subCommand: 2,
        isUid: !uidForm,
        body: encode(uidForm ? cloudProfileUidRequest : GetUserQqLevel.reqSchema, {
          ...(uidForm ? { uid: uin } : { uin: Number(number) }),
          keys: keys.map((key) => ({ key })),
        }),
      }),
      { captureUnknown: true },
    ).body,
    '云端资料',
  );
  if (!uidForm && body.uin !== undefined && String(body.uin) !== uin)
    throw new Error('云端资料号码不匹配');
  if (uidForm && body.uid !== undefined && body.uid !== uin) throw new Error('云端资料 UID 不匹配');
  const props =
    body.properties === undefined ? {} : responseObject(body.properties, '云端资料属性');
  const numbers = new Map<number, number>();
  const bytes = new Map<number, Uint8Array>();
  for (const raw of (props.numbers ?? []) as unknown[]) {
    const row = responseObject(raw, '数字属性');
    const value = row.value === undefined ? 0 : row.value;
    if (typeof row.key !== 'number' || typeof value !== 'number' || numbers.has(row.key))
      throw new Error('云端数字属性异常');
    numbers.set(row.key, value);
  }
  for (const raw of (props.bytes ?? []) as unknown[]) {
    const row = responseObject(raw, '字节属性');
    const value = row.value === undefined ? new Uint8Array() : row.value;
    if (typeof row.key !== 'number' || !(value instanceof Uint8Array) || bytes.has(row.key))
      throw new Error('云端字节属性异常');
    bytes.set(row.key, value);
  }
  const unmapped = mergeUnmapped(
    extractUnknownFields(body, 'body_'),
    extractUnknownFields(props, 'props_'),
  );
  return {
    uid: typeof body.uid === 'string' ? body.uid : null,
    uin: typeof body.uin === 'number' && body.uin > 0 ? String(body.uin) : null,
    numbers,
    bytes,
    ...(unmapped ? { unmapped } : {}),
  };
}

/** `0xFE1_2` 完整云端公开资料查询 key 集（含等级、签名、备注、所在地 20032、会员、权限图标等）。 */
export const FULL_CLOUD_PROFILE_KEYS = [
  ...new Set([101, 102, 103, 105, 20002, 20032, 27394, ...PUBLIC_PROFILE_KEYS]),
] as const;

const KNOWN_CLOUD_BYTE_KEYS = new Set([
  101, 102, 103, 107, 20002, 20003, 20004, 20011, 20016, 20020, 20021, 20031, 20032, 27394,
]);
const KNOWN_CLOUD_NUMBER_KEYS = new Set([105, 20009, 20037, 41756, 41757, 42241]);

export interface FullCloudProfile extends PublicProfileFields {
  uid: string | null;
  uin: string | null;
  nickname?: string;
  remark?: string;
  qid?: string;
  avatarProto?: Uint8Array;
  region?: string[] | null;
  regionText?: string | null;
  unmapped?: UnmappedFields;
}

/** 一次 `0xFE1_2` 请求拉取全部已知公开属性并无损留存任何未具名数字/字节属性。 */
export async function fetchFullCloudProfile(
  nt: OidbNative,
  pid: number,
  target: string,
  keys: readonly number[] = FULL_CLOUD_PROFILE_KEYS,
): Promise<FullCloudProfile> {
  const data = await getCloudProfile(nt, pid, target, [...keys]);
  const utf8 = new TextDecoder('utf-8', { fatal: false });
  const extra: UnmappedFields = {};
  let base: PublicProfileFields = {};
  try {
    base = decodePublicProfile(data.bytes, data.numbers);
  } catch {
    // 单个扩展字段（如 107 权限图标或非 UTF-8 文本）异常时不拖垮整条资料与 QQ 等级。
    const safeBytes = new Map<number, Uint8Array>();
    for (const [k, v] of data.bytes) {
      if (k === 107) {
        extra.bytes_107 = v;
        continue;
      }
      safeBytes.set(k, v);
    }
    try {
      base = decodePublicProfile(safeBytes, data.numbers);
    } catch {
      const level = data.numbers.get(105);
      if (level !== undefined && Number.isInteger(level) && level >= 0) base = { level };
      for (const [k, v] of data.bytes) {
        if (k !== 101 && k !== 103 && k !== 20002 && k !== 20032 && k !== 27394)
          extra[`bytes_${k}`] = v;
      }
    }
  }
  for (const [k, v] of data.numbers) {
    if (!KNOWN_CLOUD_NUMBER_KEYS.has(k)) extra[`num_${k}`] = v;
  }
  for (const [k, v] of data.bytes) {
    if (!KNOWN_CLOUD_BYTE_KEYS.has(k)) extra[`bytes_${k}`] = v;
  }
  const regionRaw = data.bytes.get(20032);
  let region: string[] | null | undefined;
  if (regionRaw !== undefined) {
    region = decodeQqRegion(regionRaw);
    if (region === null && regionRaw.length > 0) extra.bytes_20032 = regionRaw;
  }
  const unmapped = mergeUnmapped(data.unmapped, Object.keys(extra).length ? extra : undefined);
  return {
    uid: data.uid,
    uin: data.uin,
    ...base,
    ...(data.bytes.has(20002) ? { nickname: utf8.decode(data.bytes.get(20002)!) } : {}),
    ...(data.bytes.has(103) ? { remark: utf8.decode(data.bytes.get(103)!) } : {}),
    ...(data.bytes.has(27394) ? { qid: utf8.decode(data.bytes.get(27394)!) } : {}),
    ...(data.bytes.has(101) ? { avatarProto: data.bytes.get(101)! } : {}),
    ...(region !== undefined
      ? { region, regionText: region ? formatQqRegion(region, QQ_REGIONS) : null }
      : {}),
    ...(unmapped ? { unmapped } : {}),
  };
}

// UID 形式的 field 1 是 string，不能沿用 UIN 形式的 uint32 或信封标记。
const cloudProfileUidRequest = message([
  { name: 'uid', tag: 1, type: 'string' },
  {
    name: 'keys',
    tag: 3,
    repeated: true,
    type: message([{ name: 'key', tag: 1, type: 'uint32' }]),
  },
]);

export async function getCommonFriendCount(
  nt: PacketNative,
  pid: number,
  self: string,
  target: string,
) {
  const from = requireUin(self),
    to = requireUin(target);
  if (from > 0xffffffffn || to > 0xffffffffn || from === to)
    throw new Error('共同好友查询目标无效');
  const body = Buffer.alloc(10);
  body.writeUInt32BE(Number(from));
  body.writeUInt16BE(1, 4);
  body.writeUInt32BE(Number(to), 6);
  const reply = Buffer.from(await invokeLegacyOidb(nt, pid, 0x42d, 4, 'OidbSvc.0x42d_4', body, {}));
  if (reply.length < 8 || reply.readUInt32BE() !== Number(from))
    throw new Error('共同好友响应身份异常');
  const successes = reply.readUInt16BE(4);
  if (successes === 0 && reply.readUInt16BE(6) === 1) return null;
  if (
    successes !== 1 ||
    reply.length !== 14 ||
    reply.readUInt32BE(6) !== Number(to) ||
    reply.readUInt16BE(12) !== 0
  )
    throw new Error('共同好友响应目标或记录异常');
  const count = reply.readInt16BE(10);
  return count >= 0 ? count : null;
}
const commonGroup = message([
  { name: 'groupUin', tag: 1, type: 'uint64' },
  { name: 'groupCode', tag: 2, type: 'uint64' },
  { name: 'name', tag: 3, type: 'string' },
]);
const commonGroupsRequest = message([
  { name: 'from', tag: 1, type: 'uint64' },
  { name: 'to', tag: 2, type: 'uint64' },
  { name: 'qzoneDna', tag: 4, type: 'bool', force: true },
  { name: 'newDna', tag: 6, type: 'bool', force: true },
]);
export const commonGroupsResponse = message([
  { name: 'from', tag: 1, type: 'uint64' },
  { name: 'to', tag: 2, type: 'uint64' },
  {
    name: 'info',
    tag: 12,
    type: message([
      { name: 'groups', tag: 1, repeated: true, type: commonGroup },
      { name: 'recent', tag: 2, type: commonGroup },
    ]),
  },
]);
export interface CommonDnaItem {
  type?: number;
  icon?: string;
  wording?: string;
  viceTitle?: string;
  link?: string;
  linkWording?: string;
  linkColour?: string;
  unmapped?: UnmappedFields;
}

const commonAttributesResponse = message([
  ...commonGroupsResponse.fields,
  {
    name: 'attributes',
    tag: 14,
    repeated: true,
    type: message([
      { name: 'type', tag: 1, type: 'uint32' },
      { name: 'icon', tag: 2, type: 'string' },
      { name: 'wording', tag: 3, type: 'string' },
      { name: 'viceTitle', tag: 4, type: 'string' },
      { name: 'link', tag: 5, type: 'string' },
      { name: 'linkWording', tag: 6, type: 'string' },
      { name: 'linkColour', tag: 7, type: 'string' },
    ]),
  },
]);

async function readCommonProfile(
  nt: TrpcNative,
  pid: number,
  self: string,
  target: string,
  clientVersion: string,
  schema: typeof commonGroupsResponse,
) {
  if (!clientVersion) throw new Error('未取得当前 QQ 版本，无法查询共同群');
  const from = requireUin(self),
    to = requireUin(target);
  if (from === to) throw new Error('不能查询与自己的共同群');
  const response = decode(
    schema,
    await invokeLegacyOidb(
      nt,
      pid,
      0xcf4,
      0,
      'OidbSvc.0xcf4',
      encode(commonGroupsRequest, { from, to, qzoneDna: true, newDna: false }),
      { clientVersion },
    ),
    { captureUnknown: true },
  );
  if (
    (response.from !== undefined && response.from !== from) ||
    (response.to !== undefined && response.to !== to)
  )
    throw new Error('共同群响应目标不匹配');
  return response;
}

function readCommonGroupList(value: unknown) {
  const info = responseObject(value, '共同群');
  const seen = new Set<string>();
  return ((info.groups ?? []) as unknown[]).map((raw) => {
    const row = responseObject(raw, '共同群记录');
    const groupCode = requireUin(String(row.groupCode)).toString();
    if (seen.has(groupCode)) throw new Error('共同群返回重复记录');
    seen.add(groupCode);
    return {
      groupCode,
      groupUin: row.groupUin === undefined ? null : requireUin(String(row.groupUin)).toString(),
      name: typeof row.name === 'string' ? row.name : '',
    };
  });
}

export async function getCommonGroups(
  nt: TrpcNative,
  pid: number,
  self: string,
  target: string,
  clientVersion: string,
) {
  const response = await readCommonProfile(
    nt,
    pid,
    self,
    target,
    clientVersion,
    commonGroupsResponse,
  );
  return readCommonGroupList(response.info);
}

export async function getCommonAttributes(
  nt: TrpcNative,
  pid: number,
  self: string,
  target: string,
  clientVersion: string,
) {
  const response = await readCommonProfile(
    nt,
    pid,
    self,
    target,
    clientVersion,
    commonAttributesResponse,
  );
  const attributes = response.attributes as Array<Record<string, unknown>> | undefined;
  let friendCount: number | null = null;
  const dnaItems: CommonDnaItem[] = [];
  if (response.from === BigInt(self) && response.to === BigInt(target)) {
    let present = false;
    const counts = new Set<number>();
    for (const rawAttr of attributes ?? []) {
      const type = typeof rawAttr.type === 'number' ? rawAttr.type : undefined;
      const wording = typeof rawAttr.wording === 'string' ? rawAttr.wording : undefined;
      const itemUnmapped = extractUnknownFields(rawAttr);
      const item: CommonDnaItem = {
        ...(type !== undefined ? { type } : {}),
        ...(typeof rawAttr.icon === 'string' && rawAttr.icon ? { icon: rawAttr.icon } : {}),
        ...(wording !== undefined ? { wording } : {}),
        ...(typeof rawAttr.viceTitle === 'string' && rawAttr.viceTitle
          ? { viceTitle: rawAttr.viceTitle }
          : {}),
        ...(typeof rawAttr.link === 'string' && rawAttr.link ? { link: rawAttr.link } : {}),
        ...(typeof rawAttr.linkWording === 'string' && rawAttr.linkWording
          ? { linkWording: rawAttr.linkWording }
          : {}),
        ...(typeof rawAttr.linkColour === 'string' && rawAttr.linkColour
          ? { linkColour: rawAttr.linkColour }
          : {}),
        ...(itemUnmapped ? { unmapped: itemUnmapped } : {}),
      };
      if (Object.keys(item).length > 0) dnaItems.push(item);
      if (type !== 7) continue;
      present = true;
      if (wording === undefined) continue;
      const count = /^我们有\s*(\d{1,10})\s*个共同好友[。！!]?$/.exec(wording.trim())?.[1];
      if (count !== undefined) counts.add(Number(count));
    }
    // QQ 对没有共同好友的联系人省略 type 7；有条目但无法识别时仍是未知。
    if (!present) friendCount = 0;
    else if (counts.size === 1) friendCount = counts.values().next().value ?? null;
  }
  const info =
    response.info && typeof response.info === 'object'
      ? (response.info as Record<string, unknown>)
      : undefined;
  let recentGroup: { groupCode: string; groupUin: string | null; name: string } | undefined;
  if (info?.recent && typeof info.recent === 'object') {
    const rawRecent = info.recent as Record<string, unknown>;
    try {
      recentGroup = {
        groupCode: requireUin(String(rawRecent.groupCode)).toString(),
        groupUin:
          rawRecent.groupUin === undefined
            ? null
            : requireUin(String(rawRecent.groupUin)).toString(),
        name: typeof rawRecent.name === 'string' ? rawRecent.name : '',
      };
    } catch {
      /* 忽略格式异常的 recent 条目，不影响共同群列表 */
    }
  }
  const unmapped = mergeUnmapped(
    extractUnknownFields(response),
    extractUnknownFields(info, 'info_'),
  );
  const extras = {
    ...(recentGroup ? { recentGroup } : {}),
    ...(dnaItems.length ? { dnaItems } : {}),
    ...(unmapped ? { unmapped } : {}),
  };
  try {
    return { friendCount, groups: readCommonGroupList(response.info), ...extras };
  } catch {
    return { friendCount, groups: null, ...extras };
  }
}
