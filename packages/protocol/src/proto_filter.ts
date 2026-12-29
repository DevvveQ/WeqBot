/**
 * 轻量原始 protobuf 字段过滤器 —— 仅按 wire format 逐字段遍历并按 tag 过滤，
 * 不依赖 schema 或其他协议模块，供 `qq-sync` 代理运行期与 `msg/dump` 共用。
 */

function readVarint(data: Uint8Array, pos: { value: number }): bigint {
  let result = 0n;
  let shift = 0n;
  let byte: number;
  do {
    if (pos.value >= data.length) throw new Error('varint 越界');
    if (shift >= 70n) throw new Error('varint 过长');
    byte = data[pos.value++]!;
    result |= BigInt(byte & 0x7f) << shift;
    shift += 7n;
  } while (byte & 0x80);
  return result;
}

function readLenDelim(data: Uint8Array, pos: { value: number }): Uint8Array {
  const len = Number(readVarint(data, pos));
  if (pos.value + len > data.length) throw new Error('len-delimited 越界');
  const out = data.subarray(pos.value, pos.value + len);
  pos.value += len;
  return out;
}

function skipFixed(data: Uint8Array, pos: { value: number }, n: number): void {
  if (pos.value + n > data.length) throw new Error('定长字段越界');
  pos.value += n;
}

export function filterProtoBytes(
  bytes: Uint8Array,
  tag: number,
  keep: (value: Uint8Array) => boolean,
): Uint8Array {
  const pos = { value: 0 };
  const parts: Uint8Array[] = [];
  while (pos.value < bytes.length) {
    const start = pos.value;
    const rawTag = readVarint(bytes, pos);
    const field = Number(rawTag >> 3n);
    const wire = Number(rawTag & 7n);
    let retain = true;
    switch (wire) {
      case 0:
        readVarint(bytes, pos);
        break;
      case 1:
        skipFixed(bytes, pos, 8);
        break;
      case 2: {
        const value = readLenDelim(bytes, pos);
        if (field === tag) retain = keep(value);
        break;
      }
      case 5:
        skipFixed(bytes, pos, 4);
        break;
      default:
        throw new Error('Unsupported protobuf wire type');
    }
    if (retain) parts.push(bytes.subarray(start, pos.value));
  }
  return Buffer.concat(parts);
}
