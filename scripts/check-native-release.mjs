#!/usr/bin/env node
/**
 * 检查 DevvveQ/nt_helper_release 的最新正式 tag，生成可审阅的精确 pin 候选与差异。
 *
 * - 只读公开 Release 元数据与资产，不改 `native/pinned.json`，不申请签名密钥或写仓权限。
 * - 排除草稿与预发布；当前 tag 不变时核对签名、清单摘要、平台摘要与资产元数据，
 *   拒绝同 tag 清单/资产漂移与降级。
 * - 发现较新正式 tag 时校验清单签名、五端平台齐全、资产大小/摘要、密封、平台格式/ABI、
 *   有效期与宿主真实探测；通过或仅缺新角色/扫描接口时都生成 tag 级候选文件，
 *   但缺接口/自检失败明确标记阻塞，不能当作正式通过。
 * - 同一候选重复执行保持幂等；同 tag 已有不同候选时拒绝覆盖。
 *
 * 用法：
 *   node scripts/check-native-release.mjs [--out .native-candidates]
 *   node scripts/check-native-release.mjs --metadata-only
 *   node scripts/check-native-release.mjs --repo DevvveQ/nt_helper_release \
 *     --pin native/pinned.json --out /tmp/opencode/native-candidates
 */
import { createHash, createPublicKey, ECDH, verify as cryptoVerify } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { manifestValidity } from './native-validity.mjs';
import { withRetry } from './retry.mjs';
import { verifyManifestSig } from './verify-release-manifest.mjs';

export const DEFAULT_REPO = 'DevvveQ/nt_helper_release';
export const REQUIRED_TARGETS = [
  'win32-x64',
  'linux-x64',
  'linux-arm64',
  'darwin-x64',
  'darwin-arm64',
];
export const PLATFORM_ASSETS = {
  'win32-x64': 'nt_helper-win32-x64.node',
  'linux-x64': 'nt_helper-linux-x64.node',
  'linux-arm64': 'nt_helper-linux-arm64.node',
  'darwin-x64': 'nt_helper-darwin-x64.node',
  'darwin-arm64': 'nt_helper-darwin-arm64.node',
};
export const E_HOST_INTERFACES = ['getHostCapabilities', 'beginHostAuth', 'authenticateHost'];
export const B_SCAN_INTERFACES = ['scanSignList', 'signListScannerVersion'];
export const DEFAULT_EXPIRY_WARN_DAYS = 14;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TAG_PATTERN = /^nt-helper-(\d{8})-([0-9a-f]{7})(?:-[A-Za-z0-9._-]+)?$/;
const DAY_MS = 86_400_000;

class WatchError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'WatchError';
    this.code = code;
  }
}

const watchError = (code, message) => new WatchError(code, message);

function optionValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function assetDigest(asset) {
  if (typeof asset?.digest !== 'string' || !asset.digest.startsWith('sha256:')) return undefined;
  const digest = asset.digest.slice('sha256:'.length).toLowerCase();
  return /^[a-f0-9]{64}$/.test(digest) ? digest : undefined;
}

function releaseTimestamp(release) {
  const value = Date.parse(release.published_at ?? release.created_at ?? '');
  return Number.isFinite(value) ? value : 0;
}

export function selectLatestStableRelease(releases) {
  const stable = (Array.isArray(releases) ? releases : []).filter(
    (release) =>
      release &&
      release.draft !== true &&
      release.prerelease !== true &&
      typeof release.tag_name === 'string' &&
      !release.tag_name.endsWith('-pre') &&
      TAG_PATTERN.test(release.tag_name),
  );
  stable.sort((left, right) => {
    const byTime = releaseTimestamp(right) - releaseTimestamp(left);
    if (byTime !== 0) return byTime;
    return String(right.tag_name).localeCompare(String(left.tag_name));
  });
  return stable[0];
}

export function parseTag(tag) {
  const match = TAG_PATTERN.exec(String(tag ?? ''));
  if (!match) return undefined;
  return { date: match[1], shortCommit: match[2] };
}

function expiryStatus(expiresAt, nowMs, warnDays) {
  const expiryMs = Date.parse(expiresAt ?? '');
  if (!Number.isFinite(expiryMs)) {
    return { known: false, expiresAt: expiresAt ?? null, expired: false, warning: false };
  }
  const remainingMs = expiryMs - nowMs;
  const remainingDays = remainingMs / DAY_MS;
  const expired = remainingMs <= 0;
  const warning = expired || remainingDays <= warnDays;
  return {
    known: true,
    expiresAt: new Date(expiryMs).toISOString(),
    remainingDays: Number(remainingDays.toFixed(2)),
    expired,
    warning,
    message: expired
      ? `native 构建已过期（过期时间 ${new Date(expiryMs).toISOString()}）`
      : warning
        ? `native 构建即将到期：还剩 ${remainingDays.toFixed(1)} 天（${new Date(expiryMs).toISOString()}）`
        : `native 构建有效期剩余 ${remainingDays.toFixed(1)} 天（${new Date(expiryMs).toISOString()}）`,
  };
}

function readPinFile(pinPath) {
  if (!existsSync(pinPath)) throw watchError('PIN_MISSING', `找不到版本锚：${pinPath}`);
  let pin;
  try {
    pin = JSON.parse(readFileSync(pinPath, 'utf8'));
  } catch {
    throw watchError('PIN_INVALID', `版本锚 JSON 无效：${pinPath}`);
  }
  if (!pin || typeof pin !== 'object' || typeof pin.tag !== 'string' || !pin.tag)
    throw watchError('PIN_INVALID', `版本锚缺少 tag：${pinPath}`);
  return pin;
}

function validateManifest(manifest, tag) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw watchError('MANIFEST_INVALID', 'manifest.json 不是对象');
  if (manifest.tag !== tag)
    throw watchError(
      'MANIFEST_TAG_MISMATCH',
      `签名清单 tag=${String(manifest.tag)} 与请求 tag=${tag} 不符`,
    );
  if (!/^[a-f0-9]{40}$/.test(String(manifest.commit ?? '')))
    throw watchError('MANIFEST_INVALID', '签名清单 commit 不是 40 位小写 SHA');
  const builtAtMs = Date.parse(manifest.builtAt ?? manifest.buildTime ?? '');
  const expiresAtMs = Date.parse(manifest.expiresAt ?? '');
  if (!Number.isFinite(builtAtMs) || !Number.isFinite(expiresAtMs))
    throw watchError('MANIFEST_INVALID', '签名清单缺少有效 builtAt/expiresAt');
  if (expiresAtMs <= builtAtMs)
    throw watchError('MANIFEST_INVALID', '签名清单 expiresAt 不晚于 builtAt');
  for (const target of REQUIRED_TARGETS) {
    const meta = manifest.platforms?.[target];
    if (!meta || typeof meta !== 'object')
      throw watchError('MISSING_PLATFORM', `签名清单缺少平台：${target}`);
    const asset = meta.asset ?? PLATFORM_ASSETS[target];
    if (typeof asset !== 'string' || asset !== basename(asset) || !asset)
      throw watchError('MANIFEST_INVALID', `平台 ${target} 的资产名无效`);
    if (!/^[a-f0-9]{64}$/i.test(String(meta.sha256 ?? '')))
      throw watchError('MANIFEST_INVALID', `平台 ${target} 缺少有效 sha256`);
    if (!Number.isInteger(meta.size) || meta.size <= 0)
      throw watchError('MANIFEST_INVALID', `平台 ${target} 缺少有效 size`);
  }
  return manifest;
}

function verifyReleaseAssetsAgainstManifest(release, manifest, tag, { driftCode }) {
  const byName = new Map(
    (Array.isArray(release?.assets) ? release.assets : []).map((asset) => [asset?.name, asset]),
  );
  for (const target of REQUIRED_TARGETS) {
    const meta = manifest.platforms[target];
    const assetName = meta.asset ?? PLATFORM_ASSETS[target];
    const remote = byName.get(assetName);
    if (!remote) throw watchError('MISSING_ASSET', `Release ${tag} 缺少资产：${assetName}`);
    if (remote.size !== meta.size)
      throw watchError(
        driftCode,
        `Release ${tag} 的 ${assetName} 大小不符（release=${remote.size} manifest=${meta.size}）`,
      );
    const digest = assetDigest(remote);
    if (digest && digest !== meta.sha256.toLowerCase())
      throw watchError(
        driftCode,
        `Release ${tag} 的 ${assetName} 摘要与签名清单不符（release=${digest} manifest=${meta.sha256}）`,
      );
  }
}

export function inspectNativeBinary(buffer, target) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 64)
    throw watchError('BINARY_INVALID', `${target} native 文件过小或不是二进制`);
  const format = target.startsWith('win32') ? 'pe' : target.startsWith('linux') ? 'elf' : 'macho';
  let actualArch;
  if (format === 'elf') {
    if (!(buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46))
      throw watchError('BINARY_INVALID', `${target} 不是 ELF 文件`);
    if (buffer[4] !== 2 || buffer[5] !== 1)
      throw watchError('BINARY_INVALID', `${target} 不是 ELF64 小端文件`);
    const machine = buffer.readUInt16LE(18);
    actualArch = machine === 0x3e ? 'x64' : machine === 0xb7 ? 'arm64' : `machine-${machine}`;
  } else if (format === 'macho') {
    const magic = buffer.readUInt32LE(0);
    if (magic !== 0xfeedfacf) throw watchError('BINARY_INVALID', `${target} 不是 Mach-O 64 文件`);
    const cpu = buffer.readUInt32LE(4);
    actualArch = cpu === 0x01000007 ? 'x64' : cpu === 0x0100000c ? 'arm64' : `cpu-${cpu}`;
  } else {
    if (!(buffer[0] === 0x4d && buffer[1] === 0x5a))
      throw watchError('BINARY_INVALID', `${target} 不是 PE 文件`);
    const peOffset = buffer.readUInt32LE(0x3c);
    if (
      peOffset + 24 > buffer.length ||
      buffer.subarray(peOffset, peOffset + 4).toString('ascii') !== 'PE\0\0'
    )
      throw watchError('BINARY_INVALID', `${target} 缺少 PE 头`);
    const machine = buffer.readUInt16LE(peOffset + 4);
    actualArch = machine === 0x8664 ? 'x64' : `machine-${machine}`;
  }
  const expectedArch = target.endsWith('-arm64') ? 'arm64' : 'x64';
  if (actualArch !== expectedArch)
    throw watchError(
      'BINARY_ARCH_MISMATCH',
      `${target} 架构不符（实际 ${actualArch}，期望 ${expectedArch}）`,
    );
  const text = buffer.toString('latin1');
  return {
    format,
    arch: actualArch,
    napiRegister: text.includes('napi_register_module_v1'),
    markers: {
      getHostCapabilities: text.includes('getHostCapabilities'),
      beginHostAuth: text.includes('beginHostAuth'),
      authenticateHost: text.includes('authenticateHost'),
      scanSignList: text.includes('scanSignList'),
      signListScannerVersion: text.includes('signListScannerVersion'),
    },
  };
}

// ───────── 密封校验（与 packages/node/src/provenance.ts 保持同一算法；纯 JS 便于无依赖运行） ─────────

const SEAL_LOCATOR_MAGIC = Buffer.from([
  0x9b, 0x4e, 0x17, 0xc3, 0x5a, 0xe2, 0x81, 0x3d, 0x6f, 0x09, 0xb4, 0x72, 0xd8, 0x2c, 0xf1, 0x65,
]);
const SEAL_SLOT_SIZE = 1024;
const SEAL_CHUNKS = 16;
const SEAL_FLAG_ACTIVE = 1;

function trimNulAscii(buf) {
  const zero = buf.indexOf(0);
  return (zero >= 0 ? buf.subarray(0, zero) : buf).toString('ascii');
}

function locateExecutableTextFileSpan(data) {
  if (data.length < 64) return null;
  const magicLe = data.readUInt32LE(0);
  if (magicLe === 0xfeedfacf) {
    const ncmds = data.readUInt32LE(16);
    const sizeofcmds = data.readUInt32LE(20);
    if (data.length < 32 + sizeofcmds) return null;
    let cursor = 32;
    for (let i = 0; i < ncmds; i += 1) {
      if (cursor + 8 > data.length) return null;
      const cmd = data.readUInt32LE(cursor);
      const cmdsize = data.readUInt32LE(cursor + 4);
      if (cmdsize < 8 || cursor + cmdsize > data.length) return null;
      if (cmd === 0x19 && cmdsize >= 72) {
        const segname = trimNulAscii(data.subarray(cursor + 8, cursor + 24));
        if (segname === '__TEXT') {
          const nsects = data.readUInt32LE(cursor + 64);
          let sectOff = cursor + 72;
          for (let s = 0; s < nsects; s += 1) {
            if (sectOff + 80 > cursor + cmdsize) break;
            const sectname = trimNulAscii(data.subarray(sectOff, sectOff + 16));
            if (sectname === '__text') {
              const size = Number(data.readBigUInt64LE(sectOff + 40));
              const offset = data.readUInt32LE(sectOff + 48);
              return { fileOffset: offset, size };
            }
            sectOff += 80;
          }
        }
      }
      cursor += cmdsize;
    }
    return null;
  }
  if (
    data[0] === 0x7f &&
    data[1] === 0x45 &&
    data[2] === 0x4c &&
    data[3] === 0x46 &&
    data[4] === 2 &&
    data[5] === 1
  ) {
    const phoff = Number(data.readBigUInt64LE(32));
    const phentsize = data.readUInt16LE(54);
    const phnum = data.readUInt16LE(56);
    const tableEnd = phoff + phentsize * phnum;
    if (phentsize < 56 || phnum === 0 || tableEnd > data.length) return null;
    for (let i = 0; i < phnum; i += 1) {
      const p = phoff + i * phentsize;
      const pType = data.readUInt32LE(p);
      const pFlags = data.readUInt32LE(p + 4);
      if (pType === 1 && (pFlags & 1) !== 0 && (pFlags & 2) === 0) {
        let fileOff = Number(data.readBigUInt64LE(p + 8));
        let size = Number(data.readBigUInt64LE(p + 32));
        if (fileOff === 0 && tableEnd < size) {
          fileOff += tableEnd;
          size -= tableEnd;
        }
        return size > 0 ? { fileOffset: fileOff, size } : null;
      }
    }
    return null;
  }
  if (data[0] === 0x4d && data[1] === 0x5a) {
    const peOff = data.readUInt32LE(0x3c);
    if (peOff + 24 > data.length || data.subarray(peOff, peOff + 4).toString('ascii') !== 'PE\0\0')
      return null;
    const numSections = data.readUInt16LE(peOff + 6);
    const optSize = data.readUInt16LE(peOff + 20);
    const sectTable = peOff + 24 + optSize;
    if (sectTable + numSections * 40 > data.length) return null;
    for (let i = 0; i < numSections; i += 1) {
      const s = sectTable + i * 40;
      const name = trimNulAscii(data.subarray(s, s + 8));
      const chars = data.readUInt32LE(s + 36);
      if (name === '.text' || ((chars & 0x20000000) !== 0 && (chars & 0x80000000) === 0)) {
        const vsize = data.readUInt32LE(s + 8);
        const rsize = data.readUInt32LE(s + 16);
        const rptr = data.readUInt32LE(s + 20);
        const eff = vsize > 0 ? Math.min(vsize, rsize) : rsize;
        if (eff > 0) return { fileOffset: rptr, size: eff };
      }
    }
  }
  return null;
}

function verifyP256Signature(compressedSec1Pubkey, message, sig64) {
  try {
    if (compressedSec1Pubkey.length !== 33 || sig64.length !== 64) return false;
    const uncompressed = ECDH.convertKey(
      compressedSec1Pubkey,
      'prime256v1',
      undefined,
      undefined,
      'uncompressed',
    );
    if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) return false;
    const pubKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: uncompressed.subarray(1, 33).toString('base64url'),
        y: uncompressed.subarray(33, 65).toString('base64url'),
      },
      format: 'jwk',
    });
    return cryptoVerify('sha256', message, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig64);
  } catch {
    return false;
  }
}

export function verifyNativeSeal(binary, expectedPubkeyHex = hostKeys.manifestRootPubkey) {
  let slotOff = -1;
  let searchFrom = 0;
  while (searchFrom < binary.length) {
    const idx = binary.indexOf(SEAL_LOCATOR_MAGIC, searchFrom);
    if (idx < 0) break;
    if (idx + SEAL_SLOT_SIZE <= binary.length && binary.readUInt32LE(idx + 16) === 1) {
      if (slotOff >= 0)
        return { active: true, valid: false, reason: 'ambiguous .nbp_sec seal slots' };
      slotOff = idx;
    }
    searchFrom = idx + 1;
  }
  if (slotOff < 0) return { active: false, valid: true };
  const slot = binary.subarray(slotOff, slotOff + SEAL_SLOT_SIZE);
  const flags = slot.readUInt32LE(20);
  if ((flags & SEAL_FLAG_ACTIVE) === 0) return { active: false, valid: true };
  const textSize = Number(slot.readBigUInt64LE(48));
  const merkleRoot = slot.subarray(56, 88);
  const chunkHashesBuf = slot.subarray(88, 600);
  const pubkey = slot.subarray(600, 633);
  const sig64 = slot.subarray(633, 697);
  if (!/^(02|03)[a-f0-9]{64}$/i.test(expectedPubkeyHex))
    return { active: true, valid: false, reason: 'missing trusted seal key' };
  if (!timingSafeEqualBytes(pubkey, Buffer.from(expectedPubkeyHex, 'hex')))
    return { active: true, valid: false, reason: '.nbp_sec public key mismatch' };
  const transcript = Buffer.alloc(96);
  Buffer.from('NBP-SEAL-SIG-V01', 'ascii').copy(transcript, 0);
  slot.subarray(20, 56).copy(transcript, 16);
  merkleRoot.copy(transcript, 52);
  const chunkFold = createHash('sha256').update(chunkHashesBuf).digest();
  chunkFold.subarray(0, 12).copy(transcript, 84);
  if (!verifyP256Signature(pubkey, transcript, sig64))
    return { active: true, valid: false, reason: '.nbp_sec ECDSA signature invalid' };
  const span = locateExecutableTextFileSpan(binary);
  if (!span || span.size !== textSize || span.fileOffset + span.size > binary.length)
    return { active: true, valid: false, reason: '.text section span mismatch' };
  const textSlice = binary.subarray(span.fileOffset, span.fileOffset + span.size);
  const rootHasher = createHash('sha256');
  rootHasher.update(Buffer.from('NBP-TEXT-MERKLE-V1', 'ascii'));
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(textSlice.length), 0);
  rootHasher.update(lenBuf);
  for (let idx = 0; idx < SEAL_CHUNKS; idx += 1) {
    const start = Math.floor((textSlice.length * idx) / SEAL_CHUNKS);
    const end = Math.max(start, Math.floor((textSlice.length * (idx + 1)) / SEAL_CHUNKS));
    const ch = createHash('sha256')
      .update(Buffer.from([0xa5, idx]))
      .update(textSlice.subarray(start, end))
      .digest();
    const recorded = chunkHashesBuf.subarray(idx * 32, (idx + 1) * 32);
    if (!timingSafeEqualBytes(ch, recorded))
      return { active: true, valid: false, reason: `.text chunk ${idx} tampered` };
    rootHasher.update(ch);
  }
  const computedRoot = rootHasher.digest();
  if (!timingSafeEqualBytes(computedRoot, merkleRoot))
    return { active: true, valid: false, reason: '.text Merkle root tampered' };
  return { active: true, valid: true };
}

function timingSafeEqualBytes(left, right) {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}

// ───────── 网络读取（公开只读；支持 HTTP(S)_PROXY） ─────────

function proxyFor(hostname) {
  const raw =
    process.env.HTTPS_PROXY ??
    process.env.https_proxy ??
    process.env.HTTP_PROXY ??
    process.env.http_proxy;
  if (!raw) return undefined;
  const noProxy = process.env.NO_PROXY ?? process.env.no_proxy;
  if (noProxy) {
    const zones = noProxy
      .split(',')
      .map((zone) => zone.trim().toLowerCase())
      .filter(Boolean);
    const host = hostname.toLowerCase();
    if (
      zones.some(
        (zone) => zone === '*' || host === zone || host.endsWith(`.${zone.replace(/^\./, '')}`),
      )
    )
      return undefined;
  }
  return new URL(raw);
}

function openTunnel(proxy, host, port) {
  return new Promise((resolveTunnel, rejectTunnel) => {
    const headers = {};
    if (proxy.username || proxy.password) {
      const auth = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['proxy-authorization'] = `Basic ${Buffer.from(auth).toString('base64')}`;
    }
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port ? Number(proxy.port) : 80,
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers,
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        rejectTunnel(new Error(`代理 CONNECT 失败（${res.statusCode}）`));
        return;
      }
      resolveTunnel(socket);
    });
    req.once('error', rejectTunnel);
    req.end();
  });
}

function tunnelAgent(proxy, secure) {
  const agent = new (secure ? https.Agent : http.Agent)({ keepAlive: false });
  agent.createConnection = (options, callback) => {
    openTunnel(proxy, options.host, options.port ?? (secure ? 443 : 80))
      .then((socket) => {
        if (!secure) {
          callback(null, socket);
          return;
        }
        const tls = tlsConnect({ socket, servername: options.servername ?? options.host });
        tls.once('secureConnect', () => callback(null, tls));
        tls.once('error', (error) => callback(error));
      })
      .catch((error) => callback(error));
  };
  return agent;
}

async function httpGetBuffer(url, redirects = 8) {
  const target = new URL(url);
  if (target.protocol !== 'http:' && target.protocol !== 'https:')
    throw new Error(`不支持的 URL 协议：${url}`);
  const proxy = proxyFor(target.hostname);
  const secure = target.protocol === 'https:';
  const response = await new Promise((resolveResponse, rejectResponse) => {
    const req = (secure ? https : http).request(
      target,
      {
        method: 'GET',
        headers: { 'user-agent': 'weqbot-native-release-watch', accept: '*/*' },
        agent: proxy ? tunnelAgent(proxy, secure) : undefined,
      },
      resolveResponse,
    );
    req.once('error', rejectResponse);
    req.setTimeout(60_000, () => req.destroy(new Error(`请求超时：${url}`)));
    req.end();
  });
  const location = response.headers.location;
  if ([301, 302, 303, 307, 308].includes(response.statusCode) && location && redirects > 0) {
    response.resume();
    return httpGetBuffer(new URL(location, target).toString(), redirects - 1);
  }
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return {
    status: response.statusCode,
    statusText: response.statusMessage ?? '',
    body: Buffer.concat(chunks),
  };
}

async function httpGetOk(url) {
  return withRetry(
    async () => {
      const response = await httpGetBuffer(url);
      if (response.status >= 500 || response.status === 429 || response.status === 408) {
        const error = new Error(`HTTP ${response.status} ${response.statusText}：${url}`);
        error.retryable = true;
        throw error;
      }
      if (response.status < 200 || response.status >= 300)
        throw new Error(`HTTP ${response.status} ${response.statusText}：${url}`);
      return response.body;
    },
    { attempts: 3, baseDelayMs: 500, maxDelayMs: 2000 },
  );
}

async function defaultFetchReleases(repo) {
  const raw = await httpGetOk(`https://api.github.com/repos/${repo}/releases?per_page=100`);
  let releases;
  try {
    releases = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('GitHub Releases 响应不是 JSON');
  }
  if (!Array.isArray(releases)) throw new Error('GitHub Releases 响应不是数组');
  return releases;
}

async function defaultFetchManifest(repo, tag) {
  const encoded = encodeURIComponent(tag);
  const base = `https://github.com/${repo}/releases/download/${encoded}`;
  const [raw, sig] = await Promise.all([
    httpGetOk(`${base}/manifest.json`),
    httpGetOk(`${base}/manifest.json.sig`),
  ]);
  return { raw, sigText: sig.toString('utf8') };
}

async function defaultReadAsset(repo, tag, asset) {
  return httpGetOk(
    `https://github.com/${repo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`,
  );
}

function defaultVerifySeal(buffer, expectedPubkeyHex) {
  return verifyNativeSeal(buffer, expectedPubkeyHex);
}

function defaultProbeHost(buffer, tag) {
  const dir = mkdtempSync(join(tmpdir(), 'weqbot-native-probe-'));
  const file = join(dir, `${tag}.node`);
  try {
    writeFileSync(file, buffer);
    const output = execFileSync(
      process.execPath,
      [
        '-e',
        `
        const addon = require(process.argv[1]);
        const result = {
          exports: Object.keys(addon).filter((key) => typeof addon[key] === 'function').sort(),
          initStatus: typeof addon.getInitStatus === 'function' ? addon.getInitStatus() : null,
          buildInfo: typeof addon.getBuildInfo === 'function' ? addon.getBuildInfo() : null,
        };
        process.stdout.write(JSON.stringify(result));
      `,
        file,
      ],
      {
        encoding: 'utf8',
        timeout: 20_000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    return JSON.parse(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ───────── 候选生成 ─────────

function unifiedDiff(oldText, newText, oldLabel, newLabel) {
  const oldLines = oldText.replace(/\n$/, '').split('\n');
  const newLines = newText.replace(/\n$/, '').split('\n');
  const lines = [
    `--- ${oldLabel}`,
    `+++ ${newLabel}`,
    `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return `${lines.join('\n')}\n`;
}

export function createCandidatePin({ manifest, manifestSha256, previousPin, binaryInfo, nowMs }) {
  const validity = manifestValidity(manifest, binaryInfo, nowMs);
  const platforms = {};
  for (const target of REQUIRED_TARGETS) {
    platforms[target] = { sha256: String(manifest.platforms[target].sha256).toLowerCase() };
  }
  return {
    manifestSha256,
    tag: manifest.tag,
    ...(manifest.commit ? { commit: manifest.commit } : {}),
    ...(validity.buildAt ? { builtAt: validity.buildAt } : {}),
    ...(validity.expireAt ? { expiresAt: validity.expireAt } : {}),
    platforms,
    pinnedAt: new Date(nowMs).toISOString().slice(0, 10),
    note:
      typeof previousPin?.note === 'string' && previousPin.note.length > 0
        ? previousPin.note
        : 'WeqBot 的代码锚定在这份 native 构建上。升级：对同一明确 tag 使用 --version 验证并 --write-pin。',
  };
}

function writeCandidateFiles({ outDir, tag, pinPath, pinnedText, diffText }) {
  const dir = join(outDir, 'candidates', tag);
  const pinFile = join(dir, 'pinned.json');
  const diffFile = join(dir, 'pinned.diff');
  if (existsSync(pinFile)) {
    const previousPinned = readFileSync(pinFile, 'utf8');
    if (previousPinned !== pinnedText)
      throw watchError('CANDIDATE_CONFLICT', `已有候选 ${tag} 内容不同，拒绝覆盖：${pinFile}`);
    if (existsSync(diffFile) && readFileSync(diffFile, 'utf8') !== diffText)
      throw watchError('CANDIDATE_CONFLICT', `已有候选 ${tag} 差异不同，拒绝覆盖：${diffFile}`);
    return { created: false, dir, pinFile, diffFile };
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(pinFile, pinnedText);
  writeFileSync(
    diffFile,
    diffText ||
      unifiedDiff(
        readFileSync(pinPath, 'utf8'),
        pinnedText,
        'native/pinned.json',
        `candidates/${tag}/pinned.json`,
      ),
  );
  return { created: true, dir, pinFile, diffFile };
}

function summarizeRelease(release) {
  if (!release) return null;
  return {
    tag: release.tag_name,
    draft: release.draft === true,
    prerelease: release.prerelease === true,
    createdAt: release.created_at ?? null,
    publishedAt: release.published_at ?? null,
    htmlUrl: release.html_url ?? null,
    assets: (release.assets ?? []).map((asset) => ({
      name: asset.name,
      size: asset.size,
      digest: asset.digest ?? null,
    })),
  };
}

/**
 * 主入口：返回可序列化 report；网络/校验/阻塞错误都体现在 report.status/errorCode，不修改 pin。
 */
export async function checkNativeRelease({
  repo = DEFAULT_REPO,
  pinPath = join(root, 'native', 'pinned.json'),
  outDir = join(root, '.native-candidates'),
  now = Date.now(),
  verifyAssets = true,
  probe = true,
  expiryWarnDays = DEFAULT_EXPIRY_WARN_DAYS,
  expectedPubkeyHex = hostKeys.manifestRootPubkey,
  fetchReleases = defaultFetchReleases,
  fetchManifest = defaultFetchManifest,
  readAsset = defaultReadAsset,
  probeAddon = defaultProbeHost,
  verifySeal = defaultVerifySeal,
  inspectBinary = inspectNativeBinary,
} = {}) {
  const resolvedPinPath = resolve(pinPath);
  const resolvedOutDir = resolve(outDir);
  const nowMs = typeof now === 'number' ? now : Date.parse(String(now));
  if (!Number.isFinite(nowMs)) throw new Error(`无效时间：${now}`);
  const report = {
    schemaVersion: 1,
    checkedAt: new Date(nowMs).toISOString(),
    repo,
    pinPath: resolvedPinPath,
    status: 'error',
    errorCode: null,
    error: null,
    pinRetained: true,
    pin: null,
    latestStable: null,
    candidate: null,
    checks: {},
    interfaces: null,
    warnings: [],
    blockers: [],
  };

  try {
    const pin = readPinFile(resolvedPinPath);
    const pinExpiry = expiryStatus(pin.expiresAt, nowMs, expiryWarnDays);
    report.pin = {
      tag: pin.tag,
      commit: pin.commit ?? null,
      manifestSha256: pin.manifestSha256 ?? null,
      expiresAt: pin.expiresAt ?? null,
      platforms: pin.platforms ?? null,
    };
    report.checks.pinExpiry = pinExpiry;
    if (pinExpiry.warning) report.warnings.push(pinExpiry.message);
    if (!pin.manifestSha256 || !pin.platforms)
      report.warnings.push('当前 pin 缺少 manifestSha256/platforms，无法完整核对同 tag 历史漂移');

    let releases;
    try {
      releases = await fetchReleases(repo);
    } catch (error) {
      throw watchError('NETWORK_ERROR', `查询 Release 列表失败：${errorMessage(error)}`);
    }
    const latest = selectLatestStableRelease(releases);
    if (!latest) throw watchError('NO_STABLE_RELEASE', `仓库 ${repo} 没有符合条件的正式 Release`);
    report.latestStable = summarizeRelease(latest);
    const latestTag = latest.tag_name;

    let manifestPayload;
    try {
      manifestPayload = await fetchManifest(repo, latestTag);
    } catch (error) {
      throw watchError('NETWORK_ERROR', `下载 ${latestTag} 清单失败：${errorMessage(error)}`);
    }
    const raw = Buffer.isBuffer(manifestPayload?.raw)
      ? manifestPayload.raw
      : Buffer.from(String(manifestPayload?.raw ?? ''));
    const sigText = String(manifestPayload?.sigText ?? '');
    const manifestSha256 = sha256(raw);
    report.checks.manifest = {
      tag: latestTag,
      sha256: manifestSha256,
      signatureValid: verifyManifestSig(raw, sigText, expectedPubkeyHex),
    };
    if (!report.checks.manifest.signatureValid)
      throw watchError('BAD_MANIFEST_SIGNATURE', `${latestTag} 的 manifest.json.sig 签名校验失败`);
    let manifest;
    try {
      manifest = JSON.parse(raw.toString('utf8'));
    } catch {
      throw watchError('MANIFEST_INVALID', 'manifest.json 不是有效 JSON');
    }
    validateManifest(manifest, latestTag);
    report.checks.manifest.commit = manifest.commit;
    report.checks.manifest.builtAt = manifest.builtAt ?? manifest.buildTime ?? null;
    report.checks.manifest.expiresAt = manifest.expiresAt;

    if (latestTag === pin.tag) {
      const drift = 'SAME_TAG_DRIFT';
      if (pin.manifestSha256 && String(pin.manifestSha256).toLowerCase() !== manifestSha256)
        throw watchError(
          drift,
          `同 tag ${pin.tag} 的 manifest 摘要漂移：pin=${pin.manifestSha256} release=${manifestSha256}`,
        );
      if (pin.commit && pin.commit !== manifest.commit)
        throw watchError(
          drift,
          `同 tag ${pin.tag} 的 commit 漂移：pin=${pin.commit} release=${manifest.commit}`,
        );
      if (pin.platforms) {
        for (const target of REQUIRED_TARGETS) {
          const pinSha = pin.platforms?.[target]?.sha256?.toLowerCase();
          const releaseSha = String(manifest.platforms[target].sha256).toLowerCase();
          if (!pinSha) throw watchError(drift, `pin 平台表缺少 ${target}，无法确认与同 tag 一致`);
          if (pinSha !== releaseSha)
            throw watchError(
              drift,
              `同 tag ${pin.tag} 的 ${target} 摘要漂移：pin=${pinSha} release=${releaseSha}`,
            );
        }
      }
      verifyReleaseAssetsAgainstManifest(latest, manifest, latestTag, { driftCode: drift });
      report.checks.assets = { metadataVerified: true, downloaded: false };
      const manifestExpiry = expiryStatus(manifest.expiresAt, nowMs, expiryWarnDays);
      report.checks.manifestExpiry = manifestExpiry;
      if (manifestExpiry.warning && !report.warnings.includes(manifestExpiry.message))
        report.warnings.push(manifestExpiry.message);
      report.status = 'current';
      report.checks.sameTagDrift = false;
      return report;
    }

    const pinTag = parseTag(pin.tag);
    const latestParsed = parseTag(latestTag);
    if (pinTag && latestParsed && latestParsed.date < pinTag.date)
      throw watchError(
        'DOWNGRADE_REFUSED',
        `拒绝降级：最新正式 tag ${latestTag} 早于当前 pin ${pin.tag}`,
      );

    const candidateExpiry = expiryStatus(manifest.expiresAt, nowMs, expiryWarnDays);
    report.checks.candidateExpiry = candidateExpiry;
    if (candidateExpiry.warning) report.warnings.push(candidateExpiry.message);
    verifyReleaseAssetsAgainstManifest(latest, manifest, latestTag, {
      driftCode: 'ASSET_MISMATCH',
    });
    report.checks.assets = { metadataVerified: true, downloaded: false, platforms: {} };

    let hostProbe = null;
    let hostTarget = `${process.platform}-${process.arch}`;
    if (!REQUIRED_TARGETS.includes(hostTarget)) hostTarget = null;
    if (verifyAssets) {
      for (const target of REQUIRED_TARGETS) {
        const meta = manifest.platforms[target];
        const assetName = meta.asset ?? PLATFORM_ASSETS[target];
        let buffer;
        try {
          buffer = await readAsset(repo, latestTag, assetName);
        } catch (error) {
          if (error instanceof WatchError) throw error;
          throw watchError('NETWORK_ERROR', `下载 ${assetName} 失败：${errorMessage(error)}`);
        }
        if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(buffer ?? '');
        const digest = sha256(buffer);
        if (buffer.length !== meta.size)
          throw watchError(
            'ASSET_MISMATCH',
            `${assetName} 大小不符（下载=${buffer.length} manifest=${meta.size}）`,
          );
        if (digest !== String(meta.sha256).toLowerCase())
          throw watchError(
            'ASSET_MISMATCH',
            `${assetName} 摘要不符（下载=${digest} manifest=${meta.sha256}）`,
          );
        const binary = inspectBinary(buffer, target);
        if (!binary.napiRegister)
          throw watchError(
            'ABI_INVALID',
            `${assetName} 缺少 N-API 注册符号 napi_register_module_v1`,
          );
        const seal = verifySeal(buffer, expectedPubkeyHex);
        if (!seal?.active || !seal.valid)
          throw watchError(
            'SEAL_INVALID',
            `${assetName} 密封校验失败：${seal?.reason ?? '未启用或无效'}`,
          );
        report.checks.assets.platforms[target] = {
          asset: assetName,
          size: buffer.length,
          sha256: digest,
          format: binary.format,
          arch: binary.arch,
          napiRegister: binary.napiRegister,
          markers: binary.markers,
          seal,
        };
        if (probe && target === hostTarget) {
          try {
            hostProbe = probeAddon(buffer, latestTag);
          } catch (error) {
            throw watchError(
              'HOST_PROBE_FAILED',
              `宿主平台 native 真实探测失败：${errorMessage(error)}`,
            );
          }
          report.checks.assets.platforms[target].hostProbe = hostProbe;
        }
      }
      report.checks.assets.downloaded = true;
    }

    const blockers = [];
    const markerMissingByTarget = {};
    if (report.checks.assets.downloaded) {
      for (const target of REQUIRED_TARGETS) {
        const markers = report.checks.assets.platforms[target]?.markers ?? {};
        const missing = [...E_HOST_INTERFACES, ...B_SCAN_INTERFACES].filter(
          (name) => !markers[name],
        );
        if (missing.length > 0) markerMissingByTarget[target] = missing;
      }
    }
    const hostExports = Array.isArray(hostProbe?.exports) ? hostProbe.exports : null;
    const missingE = hostExports
      ? E_HOST_INTERFACES.filter((name) => !hostExports.includes(name))
      : [
          ...new Set(
            Object.values(markerMissingByTarget)
              .flat()
              .filter((name) => E_HOST_INTERFACES.includes(name)),
          ),
        ];
    const missingB = hostExports
      ? B_SCAN_INTERFACES.filter((name) => !hostExports.includes(name))
      : [
          ...new Set(
            Object.values(markerMissingByTarget)
              .flat()
              .filter((name) => B_SCAN_INTERFACES.includes(name)),
          ),
        ];
    report.interfaces = {
      requiredE: E_HOST_INTERFACES,
      requiredB: B_SCAN_INTERFACES,
      hostProbe: hostProbe
        ? {
            initStatus: hostProbe.initStatus ?? null,
            exports: hostProbe.exports ?? [],
            buildInfo: hostProbe.buildInfo ?? null,
          }
        : null,
      markerMissingByTarget,
      missingE,
      missingB,
    };
    if (hostProbe && hostProbe.initStatus !== 0)
      blockers.push(`宿主真实自检失败：getInitStatus() = ${String(hostProbe.initStatus)}`);
    if (missingE.length > 0)
      blockers.push(`E 宿主角色接口不可用（HOST_CONTRACT_MISMATCH）：缺少 ${missingE.join(', ')}`);
    if (missingB.length > 0) blockers.push(`B 扫描接口不可用：缺少 ${missingB.join(', ')}`);
    if (!verifyAssets)
      report.warnings.push('本次只核对元数据，未下载资产；候选不能据此视为完整验证通过');

    const candidatePin = createCandidatePin({
      manifest,
      manifestSha256,
      previousPin: pin,
      binaryInfo: hostProbe?.buildInfo,
      nowMs,
    });
    const pinnedText = `${JSON.stringify(candidatePin, null, 2)}\n`;
    const oldText = readFileSync(resolvedPinPath, 'utf8');
    const diffText = unifiedDiff(
      oldText,
      pinnedText,
      'native/pinned.json',
      `candidates/${latestTag}/pinned.json`,
    );
    const written = writeCandidateFiles({
      outDir: resolvedOutDir,
      tag: latestTag,
      pinPath: resolvedPinPath,
      pinnedText,
      diffText,
    });
    report.candidate = {
      tag: latestTag,
      commit: candidatePin.commit ?? null,
      manifestSha256,
      pin: candidatePin,
      directory: written.dir,
      pinFile: written.pinFile,
      diffFile: written.diffFile,
      created: written.created,
      ready: blockers.length === 0 && verifyAssets,
      reviewable: true,
    };
    report.blockers = blockers;
    report.status = blockers.length === 0 && verifyAssets ? 'candidate' : 'blocked';
    if (report.status === 'blocked')
      report.errorCode = !verifyAssets ? 'ASSETS_NOT_VERIFIED' : 'INTERFACE_OR_SELFCHECK_BLOCKED';
    report.checks.sameTagDrift = false;
    return report;
  } catch (error) {
    const code = error instanceof WatchError ? error.code : 'ERROR';
    report.status = 'error';
    report.errorCode = code;
    report.error = errorMessage(error);
    if (code !== 'NETWORK_ERROR' && code !== 'DOWNGRADE_REFUSED')
      report.blockers.push(errorMessage(error));
    return report;
  } finally {
    try {
      mkdirSync(resolvedOutDir, { recursive: true });
      writeFileSync(join(resolvedOutDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      // 报告写入失败不能掩盖主检查结果（CLI 仍会输出错误）。
    }
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function printSummary(report) {
  const lines = [
    `native release watch: status=${report.status} latest=${report.latestStable?.tag ?? '-'} pin=${report.pin?.tag ?? '-'}`,
  ];
  if (report.errorCode) lines.push(`errorCode=${report.errorCode} ${report.error ?? ''}`.trim());
  for (const blocker of report.blockers) lines.push(`BLOCKED ${blocker}`);
  for (const warning of report.warnings) lines.push(`WARN ${warning}`);
  if (report.candidate) {
    lines.push(
      `candidate tag=${report.candidate.tag} ready=${report.candidate.ready} created=${report.candidate.created}`,
    );
    lines.push(`candidate pin: ${report.candidate.pinFile}`);
    lines.push(`candidate diff: ${report.candidate.diffFile}`);
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    process.stdout.write(`${self.slice(self.indexOf('/**') + 3, self.indexOf('*/')).trim()}\n`);
    process.exit(0);
  }
  const nowArg = optionValue(args, '--now');
  const warnArg = optionValue(args, '--warn-days');
  const report = await checkNativeRelease({
    repo: optionValue(args, '--repo') ?? DEFAULT_REPO,
    ...(optionValue(args, '--pin') ? { pinPath: resolve(optionValue(args, '--pin')) } : {}),
    ...(optionValue(args, '--out') ? { outDir: resolve(optionValue(args, '--out')) } : {}),
    ...(nowArg ? { now: nowArg } : {}),
    ...(warnArg ? { expiryWarnDays: Number(warnArg) } : {}),
    verifyAssets: !args.includes('--metadata-only'),
    probe: !args.includes('--no-probe'),
  });
  printSummary(report);
  process.exitCode = report.status === 'current' || report.status === 'candidate' ? 0 : 1;
}
