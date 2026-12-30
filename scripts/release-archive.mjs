/**
 * 确定性归档：保留 hidden 文件与可执行位，拒绝符号链接/越界路径。
 * tar.gz 用于候选与 POSIX/通用归档；zip 用于 Windows 最终包（写入 Unix 权限位）。
 * 纯 Node 实现，不依赖 runner 上的 tar/zip 外部命令。
 */
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip, deflateRawSync, gunzipSync, inflateRawSync } from 'node:zlib';

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha256File(file) {
  return sha256(readFileSync(file));
}

/** 遍历普通文件，按 POSIX 相对路径字节序排序；拒绝符号链接/特殊文件。 */
export function walkRegularFiles(root) {
  const rootResolved = resolve(root);
  const out = [];
  function visit(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`归档拒绝符号链接：${path}`);
      if (stat.isDirectory()) visit(path);
      else if (stat.isFile()) {
        const rel = relative(rootResolved, path).split(sep).join('/');
        out.push({ path, rel, size: stat.size, mode: stat.mode & 0o777 });
      } else throw new Error(`归档包含非常规文件：${path}`);
    }
  }
  visit(rootResolved);
  return out.sort((a, b) => Buffer.compare(Buffer.from(a.rel), Buffer.from(b.rel)));
}

function splitTarName(name) {
  if (Buffer.byteLength(name) <= 100) return { name, prefix: '' };
  const parts = name.split('/');
  for (let i = parts.length - 1; i > 0; i -= 1) {
    const prefix = parts.slice(0, i).join('/');
    const base = parts.slice(i).join('/');
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(base) <= 100)
      return { name: base, prefix };
  }
  throw new Error(`tar 路径过长：${name}`);
}

function tarHeader({ name, mode, size }) {
  const { name: base, prefix } = splitTarName(name);
  const header = Buffer.alloc(512, 0);
  header.write(base, 0, 100, 'utf8');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function pad512(size) {
  const remainder = size % 512;
  return remainder === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - remainder, 0);
}

/** entries: [{ name, sourcePath?, data?, mode }]，name 使用 POSIX 相对路径。 */
export async function writeTarGz(outfile, entries) {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
  );
  const names = new Set();
  async function* chunks() {
    for (const entry of sorted) {
      if (
        !entry.name ||
        isAbsolute(entry.name) ||
        entry.name.split('/').some((part) => part === '..' || part === '.' || part === '')
      )
        throw new Error(`归档条目路径非法：${entry.name}`);
      if (names.has(entry.name)) throw new Error(`归档条目重复：${entry.name}`);
      names.add(entry.name);
      const bytes =
        entry.data !== undefined ? Buffer.from(entry.data) : readFileSync(entry.sourcePath);
      const mode = entry.mode ?? 0o644;
      yield tarHeader({ name: entry.name, mode, size: bytes.length });
      yield bytes;
      const pad = pad512(bytes.length);
      if (pad.length) yield pad;
    }
    yield Buffer.alloc(1024, 0);
  }
  await mkdir(dirname(resolve(outfile)), { recursive: true });
  await pipeline(Readable.from(chunks()), createGzip({ level: 9 }), createWriteStream(outfile));
}

export async function packDirectoryTarGz(root, outfile, { top = '' } = {}) {
  const files = walkRegularFiles(root);
  const entries = files.map((file) => ({
    name: `${top ? `${top}/` : ''}${file.rel}`,
    sourcePath: file.path,
    mode: file.mode & 0o111 ? 0o755 : 0o644,
  }));
  await writeTarGz(outfile, entries);
  return entries;
}

export function extractTarGzSync(archive, destination) {
  const bytes = gunzipSync(readFileSync(archive));
  const dest = resolve(destination);
  mkdirSync(dest, { recursive: true });
  let offset = 0;
  let sawEnd = false;
  const seen = new Set();
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      sawEnd = true;
      break;
    }
    offset += 512;
    const recorded = parseInt(header.toString('ascii', 148, 156).replace(/\0.*$/, '').trim(), 8);
    const verify = Buffer.from(header);
    verify.fill(0x20, 148, 156);
    let sum = 0;
    for (const byte of verify) sum += byte;
    if (!Number.isFinite(recorded) || recorded !== sum) throw new Error('tar 头校验和错误');
    const nameBase = header.toString('utf8', 0, 100).replace(/\0.*$/, '');
    const prefix = header.toString('utf8', 345, 500).replace(/\0.*$/, '');
    const name = prefix ? `${prefix}/${nameBase}` : nameBase;
    const mode =
      parseInt(header.toString('ascii', 100, 108).replace(/\0.*$/, '').trim(), 8) || 0o644;
    const size = parseInt(header.toString('ascii', 124, 136).replace(/\0.*$/, '').trim(), 8);
    const type = header.toString('ascii', 156, 157);
    if (!Number.isFinite(size) || size < 0) throw new Error('tar 条目长度非法');
    if (offset + size > bytes.length) throw new Error('tar 内容截断');
    if (
      !name ||
      isAbsolute(name) ||
      name.startsWith('/') ||
      name.split('/').some((part) => part === '..' || part === '')
    )
      throw new Error(`tar 条目路径非法：${name}`);
    if (type !== '0' && type !== '\0' && type !== '5')
      throw new Error(`tar 包含不支持的类型 ${type}`);
    if (seen.has(name)) throw new Error(`tar 条目重复：${name}`);
    seen.add(name);
    const target = resolve(dest, name);
    if (target !== dest && !target.startsWith(`${dest}${sep}`))
      throw new Error(`tar 条目越界：${name}`);
    if (type === '5') {
      mkdirSync(target, { recursive: true });
    } else {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes.subarray(offset, offset + size));
      if (process.platform !== 'win32') chmodSync(target, mode & 0o777);
    }
    offset += size + (size % 512 === 0 ? 0 : 512 - (size % 512));
  }
  if (!sawEnd) throw new Error('tar 归档缺少结束块');
  return [...seen];
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0;
const DOS_DATE = 33; // 1980-01-01

export function writeZip(outfile, entries) {
  const sorted = [...entries].sort((a, b) =>
    Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)),
  );
  const seen = new Set();
  const files = sorted.map((entry) => {
    if (
      !entry.name ||
      isAbsolute(entry.name) ||
      entry.name.split('/').some((part) => part === '..' || part === '.' || part === '')
    )
      throw new Error(`zip 条目路径非法：${entry.name}`);
    if (seen.has(entry.name)) throw new Error(`zip 条目重复：${entry.name}`);
    seen.add(entry.name);
    const data =
      entry.data !== undefined ? Buffer.from(entry.data) : readFileSync(entry.sourcePath);
    const compressed = deflateRawSync(data, { level: 9 });
    return {
      name: Buffer.from(entry.name, 'utf8'),
      mode: entry.mode ?? 0o644,
      data,
      compressed,
      crc: crc32(data),
    };
  });
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const local = Buffer.alloc(30, 0);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(file.crc, 14);
    local.writeUInt32LE(file.compressed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(file.name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, file.name, file.compressed);
    const dir = Buffer.alloc(46, 0);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE((3 << 8) | 20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(DOS_TIME, 12);
    dir.writeUInt16LE(DOS_DATE, 14);
    dir.writeUInt32LE(file.crc, 16);
    dir.writeUInt32LE(file.compressed.length, 20);
    dir.writeUInt32LE(file.data.length, 24);
    dir.writeUInt16LE(file.name.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(((0o100000 | (file.mode & 0o777)) << 16) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, file.name);
    offset += local.length + file.name.length + file.compressed.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22, 0);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  const archive = Buffer.concat([...chunks, centralBuffer, end]);
  mkdirSync(dirname(resolve(outfile)), { recursive: true });
  writeFileSync(outfile, archive);
  return files.map((file) => file.name.toString('utf8'));
}

export function packDirectoryZip(root, outfile, { top = '' } = {}) {
  const files = walkRegularFiles(root);
  return writeZip(
    outfile,
    files.map((file) => ({
      name: `${top ? `${top}/` : ''}${file.rel}`,
      sourcePath: file.path,
      mode: file.mode & 0o111 ? 0o755 : 0o644,
    })),
  );
}

export function extractZip(archive, destination) {
  const bytes = readFileSync(archive);
  const dest = resolve(destination);
  mkdirSync(dest, { recursive: true });
  // 查找 EOCD
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip 缺少 EOCD');
  const total = bytes.readUInt16LE(eocd + 10);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const names = [];
  let cursor = centralOffset;
  const seen = new Set();
  for (let i = 0; i < total; i += 1) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const external = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (flags & 1) throw new Error('zip 不支持加密条目');
    if (
      !name ||
      isAbsolute(name) ||
      name.startsWith('/') ||
      name.split('/').some((part) => part === '..' || part === '')
    )
      throw new Error(`zip 条目路径非法：${name}`);
    if (seen.has(name)) throw new Error(`zip 条目重复：${name}`);
    seen.add(name);
    const localNameLen = bytes.readUInt16LE(localOffset + 26);
    const localExtraLen = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(compressed);
    else if (method === 8) data = inflateRawSync(compressed);
    else throw new Error(`zip 不支持压缩方式 ${method}`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`zip 校验失败：${name}`);
    if (name.endsWith('/')) {
      mkdirSync(resolve(dest, name), { recursive: true });
    } else {
      const target = resolve(dest, name);
      if (target !== dest && !target.startsWith(`${dest}${sep}`))
        throw new Error(`zip 条目越界：${name}`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      const unixMode = (external >>> 16) & 0o777;
      if (process.platform !== 'win32' && unixMode) chmodSync(target, unixMode);
    }
    names.push(name);
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

function tarField(bytes, start, length) {
  return bytes
    .subarray(start, start + length)
    .toString('utf8')
    .replace(/\0.*$/s, '');
}

function parsePaxPayload(data) {
  const out = {};
  let cursor = 0;
  while (cursor < data.length) {
    const space = data.indexOf(0x20, cursor);
    if (space < 0) throw new Error('tar PAX 条目缺少长度分隔符');
    const length = Number.parseInt(data.subarray(cursor, space).toString('ascii'), 10);
    if (!Number.isFinite(length) || length <= 0 || cursor + length > data.length)
      throw new Error('tar PAX 条目长度非法');
    const record = data
      .subarray(space + 1, cursor + length)
      .toString('utf8')
      .replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    cursor += length;
  }
  return out;
}

function verifyTarChecksum(header) {
  const recorded = Number.parseInt(
    header.toString('ascii', 148, 156).replace(/\0.*$/, '').trim(),
    8,
  );
  const verify = Buffer.from(header);
  verify.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of verify) sum += byte;
  if (!Number.isFinite(recorded) || recorded !== sum) throw new Error('tar 头校验和错误');
}

/**
 * 从官方 Node 分发 tar.gz 中只提取一个普通文件（忽略目录/链接等条目）。
 * 与候选归档的严格解析器分开，避免放宽候选归档校验；支持 PAX/GNU 长路径。
 */
export function extractTarGzFile(
  archive,
  entryName,
  destination,
  { requireExecutable = false } = {},
) {
  const bytes = gunzipSync(readFileSync(archive));
  let offset = 0;
  let sawEnd = false;
  let found;
  let pendingPath;
  let pendingLongName;
  let pendingGlobal = {};
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      sawEnd = true;
      break;
    }
    verifyTarChecksum(header);
    const nameBase = tarField(header, 0, 100);
    const prefix = tarField(header, 345, 155);
    const mode = Number.parseInt(tarField(header, 100, 8).trim(), 8) || 0o644;
    const size = Number.parseInt(tarField(header, 124, 12).trim(), 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('tar 条目长度非法');
    const dataStart = offset + 512;
    if (dataStart + size > bytes.length) throw new Error('tar 内容截断');
    const typeByte = header[156];
    const type = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const payload = bytes.subarray(dataStart, dataStart + size);
    const effectiveName =
      pendingPath ??
      pendingLongName ??
      pendingGlobal.path ??
      (prefix ? `${prefix}/${nameBase}` : nameBase);
    if (type === 'x' || type === 'g') {
      const pax = parsePaxPayload(payload);
      if (type === 'g') pendingGlobal = { ...pendingGlobal, ...pax };
      else if (pax.path !== undefined) pendingPath = pax.path;
    } else if (type === 'L') {
      pendingLongName = payload.toString('utf8').replace(/\0.*$/s, '').replace(/\n$/, '');
    } else if (type !== 'K') {
      if (effectiveName === entryName) {
        if (found) throw new Error(`tar 条目重复：${entryName}`);
        if (type !== '0') throw new Error(`Node 运行时条目不是普通文件：${entryName}`);
        if (requireExecutable && (mode & 0o111) === 0)
          throw new Error(`Node 运行时缺少可执行权限：${entryName}`);
        const target = resolve(destination);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, payload);
        if (process.platform !== 'win32') chmodSync(target, mode & 0o777);
        found = { size: payload.length, mode: mode & 0o777 };
      }
      pendingPath = undefined;
      pendingLongName = undefined;
    }
    offset = dataStart + Math.ceil(size / 512) * 512;
  }
  if (!sawEnd) throw new Error('tar 归档缺少结束块');
  if (!found) throw new Error(`归档缺少目标文件：${entryName}`);
  return found;
}

/** 从官方 Node 分发 zip 中只提取目标普通文件；跳过目录/链接，校验长度、CRC 与执行位。 */
export function extractZipFile(
  archive,
  entryName,
  destination,
  { requireExecutable = false } = {},
) {
  const bytes = readFileSync(archive);
  if (bytes.length < 22) throw new Error('zip 文件过短');
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65558); i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('zip 缺少 EOCD');
  const total = bytes.readUInt16LE(eocd + 10);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  let cursor = centralOffset;
  let found;
  for (let i = 0; i < total; i += 1) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const external = bytes.readUInt32LE(cursor + 38);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    if (name === entryName) {
      if (found) throw new Error(`zip 条目重复：${entryName}`);
      if (flags & 1) throw new Error('zip 不支持加密条目');
      const unixMode = (external >>> 16) & 0o777;
      const unixType = (external >>> 16) & 0o170000;
      if (unixType && unixType !== 0o100000)
        throw new Error(`Node 运行时条目不是普通文件：${entryName}`);
      if (requireExecutable && (unixMode & 0o111) === 0)
        throw new Error(`Node 运行时缺少可执行权限：${entryName}`);
      const localNameLen = bytes.readUInt16LE(localOffset + 26);
      const localExtraLen = bytes.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const compressed = bytes.subarray(dataStart, dataStart + compressedSize);
      let data;
      if (method === 0) data = Buffer.from(compressed);
      else if (method === 8) data = inflateRawSync(compressed);
      else throw new Error(`zip 不支持压缩方式 ${method}`);
      if (data.length !== size || crc32(data) !== crc)
        throw new Error(`zip 校验失败：${entryName}`);
      const target = resolve(destination);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, data);
      if (process.platform !== 'win32' && unixMode) chmodSync(target, unixMode);
      found = { size: data.length, mode: unixMode || 0o644 };
    }
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  if (!found) throw new Error(`归档缺少目标文件：${entryName}`);
  return found;
}

export function extractReleaseArchive(archive, destination) {
  return archive.endsWith('.zip')
    ? extractZip(archive, destination)
    : extractTarGzSync(archive, destination);
}
