/** 离线 Node 分发包夹具：包含官方归档的顶层目录条目（尾斜线）、链接/额外文件等结构。 */
import { createHash } from 'node:crypto';
import { deflateRawSync, gzipSync } from 'node:zlib';

const TARGETS = {
  'win32-x64': { nodeDist: 'win-x64', archive: 'zip' },
  'linux-x64': { nodeDist: 'linux-x64', archive: 'tar.gz' },
  'linux-arm64': { nodeDist: 'linux-arm64', archive: 'tar.gz' },
  'darwin-x64': { nodeDist: 'darwin-x64', archive: 'tar.gz' },
  'darwin-arm64': { nodeDist: 'darwin-arm64', archive: 'tar.gz' },
};

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function tarField(bytes, offset, length, text) {
  const size = Math.min(Buffer.byteLength(text), length);
  bytes.write(text, offset, size, 'utf8');
}

function tarHeader(name, { mode, size = 0, type = '0', linkname = '' }) {
  const header = Buffer.alloc(512, 0);
  tarField(header, 0, 100, name);
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write('00000000000\0', 136, 12, 'ascii');
  header.write('        ', 148, 8, 'ascii');
  header.write(type, 156, 1, 'ascii');
  if (linkname) tarField(header, 157, 100, linkname);
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return header;
}

function buildTar(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = entry.data ?? Buffer.alloc(0);
    chunks.push(
      tarHeader(entry.name, {
        mode: entry.mode,
        size: data.length,
        type: entry.type,
        linkname: entry.linkname,
      }),
    );
    if (data.length) {
      chunks.push(data);
      const remainder = data.length % 512;
      if (remainder) chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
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

function buildZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = entry.data ?? Buffer.alloc(0);
    const compressed = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30, 0);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(33, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);
    const dir = Buffer.alloc(46, 0);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE((3 << 8) | 20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(33, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(compressed.length, 20);
    dir.writeUInt32LE(data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    const type = entry.directory ? 0o040000 : 0o100000;
    dir.writeUInt32LE(((type | (entry.mode & 0o777)) << 16) >>> 0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(central);
  const end = Buffer.alloc(22, 0);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuffer, end]);
}

export function createNodeDistFixture({
  target,
  version = '22.23.5',
  binaryBytes = Buffer.from(`offline-node-binary-${target}`),
  binaryMode,
  includeBinary = true,
  includeSymlink = true,
  includeDirectory = true,
}) {
  const spec = TARGETS[target];
  if (!spec) throw new Error(`未知 Node 分发包目标：${target}`);
  const dirName = `node-v${version}-${spec.nodeDist}`;
  const archiveName = `${dirName}.${spec.archive}`;
  const platform = target.split('-')[0];
  let archiveBytes;
  if (platform === 'win32') {
    const entries = [];
    if (includeDirectory) entries.push({ name: `${dirName}/`, mode: 0o755, directory: true });
    if (includeBinary)
      entries.push({
        name: `${dirName}/node.exe`,
        mode: binaryMode ?? 0o755,
        data: Buffer.from(binaryBytes),
      });
    entries.push({
      name: `${dirName}/README.md`,
      mode: 0o644,
      data: Buffer.from('offline node zip fixture\n'),
    });
    archiveBytes = buildZip(entries);
  } else {
    const entries = [];
    if (includeDirectory) entries.push({ name: `${dirName}/`, mode: 0o755, type: '5' });
    if (includeBinary)
      entries.push({
        name: `${dirName}/bin/node`,
        mode: binaryMode ?? 0o755,
        type: '0',
        data: Buffer.from(binaryBytes),
      });
    if (includeSymlink)
      entries.push({
        name: `${dirName}/bin/npm`,
        mode: 0o777,
        type: '2',
        linkname: '../lib/node_modules/npm/bin/npm-cli.js',
      });
    entries.push({
      name: `${dirName}/README.md`,
      mode: 0o644,
      type: '0',
      data: Buffer.from('offline node tar fixture\n'),
    });
    archiveBytes = gzipSync(buildTar(entries));
  }
  return {
    target,
    version,
    platform,
    dirName,
    archiveName,
    entryPath: platform === 'win32' ? `${dirName}/node.exe` : `${dirName}/bin/node`,
    binaryBytes: Buffer.from(binaryBytes),
    archiveBytes,
    archiveSha256: sha256(archiveBytes),
    archiveUrl: `https://nodejs.org/dist/v${version}/${archiveName}`,
    shasumsUrl: `https://nodejs.org/dist/v${version}/SHASUMS256.txt`,
  };
}

export function createNodeDistFetchRouter(fixtures, calls = []) {
  const byVersion = new Map();
  for (const fixture of fixtures) {
    if (!byVersion.has(fixture.version)) byVersion.set(fixture.version, []);
    byVersion.get(fixture.version).push(fixture);
  }
  return async function fetchFixture(url) {
    const textUrl = String(url);
    calls.push(textUrl);
    const match = /\/dist\/v([^/]+)\/(SHASUMS256\.txt|.+)$/.exec(textUrl);
    if (!match)
      return {
        ok: false,
        status: 404,
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    const [, version, file] = match;
    const fixturesForVersion = byVersion.get(version) ?? [];
    if (file === 'SHASUMS256.txt') {
      const text = fixturesForVersion
        .map((fixture) => `${fixture.archiveSha256}  ${fixture.archiveName}`)
        .join('\n');
      return {
        ok: true,
        status: 200,
        text: async () => `${text}\n`,
        arrayBuffer: async () => new TextEncoder().encode(text).buffer,
      };
    }
    const fixture = fixturesForVersion.find((item) => item.archiveName === file);
    if (!fixture)
      return {
        ok: false,
        status: 404,
        text: async () => '',
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    const bytes = Buffer.from(fixture.archiveBytes);
    return {
      ok: true,
      status: 200,
      text: async () => '',
      arrayBuffer: async () =>
        bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    };
  };
}
