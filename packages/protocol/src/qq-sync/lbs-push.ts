import { decode, message } from '../protobuf';

export interface LocationShareEvent {
  scene: 'group' | 'c2c';
  peer: number;
  /** 1=发起 2=加入 3=成员退出 4=房间正常关闭（群 732/16 `uint32_msg_type`） */
  operation: 1 | 2 | 3 | 4;
  operatorUin: number;
  timestampMs: number;
  memberCount?: number;
}

const PRIVATE = message([
  { name: 'operation', tag: 1, type: 'uint32' },
  { name: 'operatorUin', tag: 4, type: 'uint64' },
  { name: 'timestampMs', tag: 6, type: 'uint64' },
  { name: 'target', tag: 100, type: message([{ name: 'peer', tag: 1, type: 'uint64' }]) },
]);
const GROUP = message([
  { name: 'type', tag: 1, type: 'uint32' },
  { name: 'group', tag: 4, type: 'uint64' },
  { name: 'kind', tag: 13, type: 'uint32' },
  {
    name: 'event',
    tag: 28,
    type: message([
      { name: 'operation', tag: 1, type: 'uint32' },
      { name: 'peer', tag: 4, type: 'uint64' },
      { name: 'operatorUin', tag: 5, type: 'uint64' },
      { name: 'timestampMs', tag: 7, type: 'uint64' },
      { name: 'memberCount', tag: 8, type: 'uint32' },
    ]),
  },
]);

/** 传统和 NT 通知的业务体相同。732/16 还承载表情回应等，必须校验内层类型。 */
export function decodeLocationShareEvent(
  type: number,
  subtype: number,
  content: Uint8Array,
): LocationShareEvent | undefined {
  try {
    let data: Record<string, unknown>;
    let peer: number;
    if (type === 732 && subtype === 16) {
      const view = new DataView(content.buffer, content.byteOffset, content.byteLength);
      if (content.length < 7 || content[4] !== 16 || view.getUint16(5) !== content.length - 7)
        return;
      const group = decode(GROUP, content.subarray(7));
      if (group.type !== 22 || group.kind !== 21 || !group.event) return;
      data = group.event as Record<string, unknown>;
      peer = Number(data.peer);
      if (peer !== Number(group.group) || peer !== view.getUint32(0)) return;
    } else if (type === 528 && subtype === 0x125) {
      data = decode(PRIVATE, content);
      peer = Number((data.target as { peer?: bigint })?.peer);
    } else return;
    const operatorUin = Number(data.operatorUin ?? 0);
    const timestampMs = Number(data.timestampMs);
    const operation = data.operation;
    if (operation !== 1 && operation !== 2 && operation !== 3 && operation !== 4) return;
    const validOperator =
      Number.isSafeInteger(operatorUin) && (operation === 4 ? operatorUin >= 0 : operatorUin > 0);
    if (!validOperator || ![peer, timestampMs].every((n) => Number.isSafeInteger(n) && n > 0))
      return;
    return {
      scene: type === 732 ? 'group' : 'c2c',
      peer,
      operatorUin,
      timestampMs,
      operation,
      ...(typeof data.memberCount === 'number' ? { memberCount: data.memberCount } : {}),
    };
  } catch {
    return;
  }
}

// ReqPush 的 JCE 外壳。限制集合长度和嵌套深度，不在任意二进制内容中搜索特征字节。
type Fields = Map<number, unknown>;
function jce(bytes: Buffer): Fields {
  let pos = 0;
  function take(size: number) {
    if (size < 0 || pos + size > bytes.length) throw Error('JCE 长度无效');
    const start = pos;
    pos += size;
    return bytes.subarray(start, pos);
  }
  function byte() {
    return take(1).readUInt8();
  }
  function fields(depth: number): Fields {
    const result: Fields = new Map();
    while (pos < bytes.length) {
      const h = byte();
      if ((h & 15) === 11) return result;
      const tag = h >> 4 === 15 ? byte() : h >> 4;
      result.set(tag, value(h & 15, depth));
    }
    if (depth) throw Error('JCE 结构不完整');
    return result;
  }
  function item(depth: number) {
    const h = byte();
    if (h >= 240) byte();
    return value(h & 15, depth + 1);
  }
  function size(depth: number, limit: number) {
    const n = item(depth);
    if (typeof n !== 'number' || n < 0 || n > limit) throw Error('JCE 数量无效');
    return n;
  }
  function value(type: number, depth: number): unknown {
    if (depth > 16) throw Error('JCE 嵌套过深');
    switch (type) {
      case 0:
        return take(1).readInt8();
      case 1:
        return take(2).readInt16BE();
      case 2:
        return take(4).readInt32BE();
      case 3:
        return take(8).readBigInt64BE();
      case 4:
        return take(4);
      case 5:
        return take(8);
      case 6:
        return take(byte()).toString();
      case 7:
        return take(take(4).readUInt32BE()).toString();
      case 8: {
        const entries = new Map<unknown, unknown>();
        for (let n = size(depth, 1024); n > 0; n--) entries.set(item(depth), item(depth));
        return entries;
      }
      case 9:
        return Array.from({ length: size(depth, 4096) }, () => item(depth));
      case 10:
        return fields(depth + 1);
      case 12:
        return 0;
      case 13:
        if (byte() === 0) return take(size(depth, bytes.length));
    }
    throw Error('JCE 类型无效');
  }
  return fields(0);
}

/** OnlinePush.ReqPush，兼容 WUP 的两种 req 包装。 */
export function decodeLocationReqPush(body: Buffer): LocationShareEvent[] {
  const events: LocationShareEvent[] = [];
  try {
    if (body.length > 256 * 1024) return events;
    const packet = jce(
      body.length >= 4 && body.readUInt32BE() === body.length ? body.subarray(4) : body,
    );
    const buffer = packet.get(7);
    if (!Buffer.isBuffer(buffer)) return events;
    const map = jce(buffer).get(0);
    if (!(map instanceof Map)) return events;
    const req = map.get('req');
    const payload = req instanceof Map ? req.get('OnlinePushPack.SvcReqPushMsg') : req;
    if (!Buffer.isBuffer(payload)) return events;
    const root = jce(payload).get(0);
    const list = root instanceof Map ? root.get(2) : undefined;
    if (!Array.isArray(list)) return events;
    for (const msg of list) {
      if (!(msg instanceof Map)) continue;
      const type = msg.get(2);
      const data = msg.get(6);
      if (!Buffer.isBuffer(data)) continue;
      try {
        const envelope = type === 528 ? jce(data) : undefined;
        const content = envelope ? envelope.get(10) : data;
        if (!Buffer.isBuffer(content)) continue;
        const event = decodeLocationShareEvent(
          type,
          Number(envelope ? envelope.get(0) : data[4]),
          content,
        );
        if (event) events.push(event);
      } catch {
        /* 同批的其他通知仍可解析。 */
      }
    }
  } catch {
    /* 忽略不完整的推送。 */
  }
  return events;
}
