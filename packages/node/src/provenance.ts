/**
 * Pre-`require()` Native Binary Provenance, Containment & `.nbp_sec` Seal Verifier.
 *
 * Ensures an untrusted or modified `nt_helper.node` is NEVER passed to `dlopen` /
 * `LoadLibrary` (which would execute `.init_array` / `DllMain` immediately).
 */

import {
  ECDH,
  createHash,
  createPublicKey,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { join } from 'node:path';
import hostKeys from './host-keys.json';

export const NATIVE_INIT_STATUS = {
  success: 0,
  expired: -1,
  damaged: -200,
  tampered: -201,
} as const;

/** Official NineBirdProtect P-256 compressed SEC1 root public key (hex). */
export const NINEBIRD_ROOT_PUBKEY_HEX = hostKeys.manifestRootPubkey;
export const HOST_PUBLIC_KEYS: string[] = hostKeys.hostPublicKeys;

const SEAL_LOCATOR_MAGIC = Buffer.from([
  0x9b, 0x4e, 0x17, 0xc3, 0x5a, 0xe2, 0x81, 0x3d, 0x6f, 0x09, 0xb4, 0x72, 0xd8, 0x2c, 0xf1, 0x65,
]);
const SEAL_SLOT_SIZE = 1024;
const SEAL_CHUNKS = 16;
const SEAL_FLAG_ACTIVE = 1;

/** Verify P-256 ECDSA signature using a 33-byte compressed SEC1 public key & 64-byte IEEE-P1363 `(r||s)` signature. */
export function verifyP256Signature(
  compressedSec1Pubkey: Buffer,
  message: Buffer,
  sig64: Buffer,
): boolean {
  try {
    if (compressedSec1Pubkey.length !== 33 || sig64.length !== 64) return false;
    const uncompressed = ECDH.convertKey(
      compressedSec1Pubkey,
      'prime256v1',
      undefined,
      undefined,
      'uncompressed',
    ) as Buffer;
    if (uncompressed.length !== 65 || uncompressed[0] !== 0x04) return false;
    const x = uncompressed.subarray(1, 33).toString('base64url');
    const y = uncompressed.subarray(33, 65).toString('base64url');
    const pubKey = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x, y },
      format: 'jwk',
    });
    return cryptoVerify('sha256', message, { key: pubKey, dsaEncoding: 'ieee-p1363' }, sig64);
  } catch {
    return false;
  }
}

/** Verify a `manifest.json.sig` detached P-256 signature (`nbp-manifest-sig-v1:<pub_hex>:<sig_hex>`). */
export function verifyManifestSignatureBuffer(
  manifestBytes: Buffer,
  sigText: string,
  expectedPubkeyHex: string = NINEBIRD_ROOT_PUBKEY_HEX,
): boolean {
  const trimmed = sigText.trim();
  const prefix = 'nbp-manifest-sig-v1:';
  if (!trimmed.startsWith(prefix)) return false;
  const parts = trimmed.slice(prefix.length).split(':');
  if (parts.length !== 2) return false;
  const [pubHex, sigHex] = parts;
  if (!pubHex || !sigHex || !/^[a-f0-9]{128}$/i.test(sigHex)) return false;
  if (
    !/^(02|03)[a-f0-9]{64}$/i.test(expectedPubkeyHex) ||
    pubHex.toLowerCase() !== expectedPubkeyHex.toLowerCase()
  ) {
    return false;
  }
  const pubBuf = Buffer.from(pubHex, 'hex');
  const sigBuf = Buffer.from(sigHex, 'hex');
  const payload = Buffer.concat([Buffer.from('NBP-MANIFEST-SIG-V1:', 'utf8'), manifestBytes]);
  return verifyP256Signature(pubBuf, payload, sigBuf);
}

/** Locate executable `.text` file offset & size matching `ninebird_core::seal::locate_executable_text`. */
function locateExecutableTextFileSpan(data: Buffer): { fileOffset: number; size: number } | null {
  if (data.length < 64) return null;
  const magicLe = data.readUInt32LE(0);

  // 1. Mach-O 64-bit LE (0xFEEDFACF)
  if (magicLe === 0xfeedfacf) {
    const ncmds = data.readUInt32LE(16);
    const sizeofcmds = data.readUInt32LE(20);
    if (data.length < 32 + sizeofcmds) return null;
    let cursor = 32;
    for (let i = 0; i < ncmds; i++) {
      if (cursor + 8 > data.length) return null;
      const cmd = data.readUInt32LE(cursor);
      const cmdsize = data.readUInt32LE(cursor + 4);
      if (cmdsize < 8 || cursor + cmdsize > data.length) return null;
      if (cmd === 0x19 && cmdsize >= 72) {
        const segname = trimNulAscii(data.subarray(cursor + 8, cursor + 24));
        if (segname === '__TEXT') {
          const nsects = data.readUInt32LE(cursor + 64);
          let sectOff = cursor + 72;
          for (let s = 0; s < nsects; s++) {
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

  // 2. ELF 64-bit LE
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
    for (let i = 0; i < phnum; i++) {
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

  // 3. Windows PE32+ ("MZ")
  if (data[0] === 0x4d && data[1] === 0x5a) {
    const peOff = data.readUInt32LE(0x3c);
    if (
      peOff + 24 > data.length ||
      data.subarray(peOff, peOff + 4).toString('ascii') !== 'PE\0\0'
    ) {
      return null;
    }
    const numSections = data.readUInt16LE(peOff + 6);
    const optSize = data.readUInt16LE(peOff + 20);
    const sectTable = peOff + 24 + optSize;
    if (sectTable + numSections * 40 > data.length) return null;
    for (let i = 0; i < numSections; i++) {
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

function trimNulAscii(buf: Buffer): string {
  const zero = buf.indexOf(0);
  return (zero >= 0 ? buf.subarray(0, zero) : buf).toString('ascii');
}

/** Verify embedded `.nbp_sec` seal signature & `.text` Merkle root if active on the binary. */
export function verifyEmbeddedNbpSeal(
  binary: Buffer,
  expectedPubkeyHex: string = NINEBIRD_ROOT_PUBKEY_HEX,
): { active: boolean; valid: boolean; reason?: string } {
  let slotOff = -1;
  let searchFrom = 0;
  while (searchFrom < binary.length) {
    const idx = binary.indexOf(SEAL_LOCATOR_MAGIC, searchFrom);
    if (idx < 0) break;
    if (idx + SEAL_SLOT_SIZE <= binary.length && binary.readUInt32LE(idx + 16) === 1) {
      if (slotOff >= 0) {
        return { active: true, valid: false, reason: 'ambiguous .nbp_sec seal slots' };
      }
      slotOff = idx;
    }
    searchFrom = idx + 1;
  }
  if (slotOff < 0) {
    return { active: false, valid: true };
  }

  const slot = binary.subarray(slotOff, slotOff + SEAL_SLOT_SIZE);
  const flags = slot.readUInt32LE(20);
  if ((flags & SEAL_FLAG_ACTIVE) === 0) {
    return { active: false, valid: true };
  }

  const textSize = Number(slot.readBigUInt64LE(48));
  const merkleRoot = slot.subarray(56, 88);
  const chunkHashesBuf = slot.subarray(88, 600);
  const pubkey = slot.subarray(600, 633);
  const sig64 = slot.subarray(633, 697);

  if (!/^(02|03)[a-f0-9]{64}$/i.test(expectedPubkeyHex)) {
    return { active: true, valid: false, reason: 'missing trusted seal key' };
  }
  if (!timingSafeEqual(pubkey, Buffer.from(expectedPubkeyHex, 'hex'))) {
    return { active: true, valid: false, reason: '.nbp_sec public key mismatch' };
  }

  // Reconstruct 96-byte signing transcript matching `ParsedSealBlock::signing_transcript`
  const transcript = Buffer.alloc(96);
  Buffer.from('NBP-SEAL-SIG-V01', 'ascii').copy(transcript, 0);
  slot.subarray(20, 56).copy(transcript, 16); // flags(4) + build_ts(8) + validity(8) + rva(8) + size(8)
  merkleRoot.copy(transcript, 52);
  const chunkFold = createHash('sha256').update(chunkHashesBuf).digest();
  chunkFold.subarray(0, 12).copy(transcript, 84);

  if (!verifyP256Signature(pubkey, transcript, sig64)) {
    return { active: true, valid: false, reason: '.nbp_sec ECDSA signature invalid' };
  }

  // Verify live `.text` bytes on disk match the signed 16-chunk Merkle root!
  const span = locateExecutableTextFileSpan(binary);
  if (!span || span.size !== textSize || span.fileOffset + span.size > binary.length) {
    return { active: true, valid: false, reason: '.text section span mismatch' };
  }
  const textSlice = binary.subarray(span.fileOffset, span.fileOffset + span.size);
  const rootHasher = createHash('sha256');
  rootHasher.update(Buffer.from('NBP-TEXT-MERKLE-V1', 'ascii'));
  const lenBuf = Buffer.alloc(8);
  lenBuf.writeBigUInt64LE(BigInt(textSlice.length), 0);
  rootHasher.update(lenBuf);

  for (let idx = 0; idx < SEAL_CHUNKS; idx++) {
    const start = Math.floor((textSlice.length * idx) / SEAL_CHUNKS);
    const end = Math.max(start, Math.floor((textSlice.length * (idx + 1)) / SEAL_CHUNKS));
    const ch = createHash('sha256')
      .update(Buffer.from([0xa5, idx]))
      .update(textSlice.subarray(start, end))
      .digest();
    const recorded = chunkHashesBuf.subarray(idx * 32, (idx + 1) * 32);
    if (!timingSafeEqual(ch, recorded)) {
      return { active: true, valid: false, reason: `.text chunk ${idx} tampered` };
    }
    rootHasher.update(ch);
  }
  const computedRoot = rootHasher.digest();
  if (!timingSafeEqual(computedRoot, merkleRoot)) {
    return { active: true, valid: false, reason: '.text Merkle root tampered' };
  }

  return { active: true, valid: true };
}

function checkPlatformMagic(header: Buffer, platform: NodeJS.Platform): boolean {
  if (header.length < 16) return false;
  if (platform === 'win32') {
    return header[0] === 0x4d && header[1] === 0x5a; // "MZ"
  }
  if (platform === 'linux') {
    return header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46; // "\x7FELF"
  }
  if (platform === 'darwin') {
    const m = header.readUInt32LE(0);
    return m === 0xfeedfacf || m === 0xbebafeca || m === 0xcafebabe;
  }
  return false;
}

function readPinnedSha256(file: string, platform: string, arch: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let pin: unknown;
  try {
    pin = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('nt_helper initialization failed: [-201] Invalid native pin');
  }
  if (typeof pin !== 'object' || pin === null)
    throw new Error('nt_helper initialization failed: [-201] Invalid native pin');
  const record = pin as {
    platforms?: Record<string, { sha256?: unknown }>;
    manifestSha256?: unknown;
  };
  const sha = record.platforms?.[`${platform}-${arch}`]?.sha256;
  return typeof sha === 'string' && /^[a-f0-9]{64}$/i.test(sha) ? sha.toLowerCase() : undefined;
}

function readNativePinManifestSha(file: string): string | undefined {
  if (!existsSync(file)) return undefined;
  let pin: unknown;
  try {
    pin = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('nt_helper initialization failed: [-201] Invalid native pin');
  }
  if (typeof pin !== 'object' || pin === null)
    throw new Error('nt_helper initialization failed: [-201] Invalid native pin');
  const record = pin as { manifestSha256?: unknown };
  return typeof record.manifestSha256 === 'string' && /^[a-f0-9]{64}$/i.test(record.manifestSha256)
    ? record.manifestSha256.toLowerCase()
    : undefined;
}

function nativeProof(
  nativeRoot: string,
  platform: string,
  arch: string,
  pubkey: string,
  requireReleaseProof: boolean,
  allowLocalDev: boolean,
): { sha256: string; manifestSha?: string; localDev?: boolean } | undefined {
  const markerPath = join(nativeRoot, '.installed.json');
  if (!existsSync(markerPath)) {
    if (requireReleaseProof)
      throw new Error('nt_helper initialization failed: [-201] Missing install receipt');
    return undefined;
  }
  let marker: {
    tag?: string;
    commit?: string;
    files?: Array<{ path?: string; sha256?: string }>;
    releaseProof?: { manifest?: unknown; signature?: unknown };
    localBuild?: { isDev?: boolean; platform?: string };
  };
  try {
    marker = JSON.parse(readFileSync(markerPath, 'utf8'));
  } catch {
    throw new Error('nt_helper initialization failed: [-201] Invalid install receipt');
  }
  const expectedPath = `native/${platform}/${arch}/nt_helper.node`;
  const entries = Array.isArray(marker.files)
    ? marker.files.filter(
        (entry) => String(entry?.path ?? '').replaceAll('\\', '/') === expectedPath,
      )
    : [];
  if (entries.length !== 1)
    throw new Error(
      'nt_helper initialization failed: [-201] Install receipt does not cover native file',
    );
  // 非固定宿主、非打包开发态允许 WeQ 的本地 weq-dev 构建（即便 .installed.json 残留了旧 releaseProof）。
  if (
    allowLocalDev &&
    marker.localBuild?.isDev === true &&
    marker.localBuild.platform === `${platform}-${arch}`
  ) {
    const sha = entries[0]?.sha256;
    if (typeof sha === 'string' && /^[a-f0-9]{64}$/i.test(sha))
      return { sha256: sha.toLowerCase(), localDev: true };
    throw new Error('nt_helper initialization failed: [-201] Invalid install receipt');
  }
  if (marker.releaseProof !== undefined) {
    const proof = marker.releaseProof;
    if (typeof proof?.manifest !== 'string' || typeof proof?.signature !== 'string')
      throw new Error('nt_helper initialization failed: [-201] Invalid install receipt');
    const raw = Buffer.from(proof.manifest, 'base64');
    if (!verifyManifestSignatureBuffer(raw, proof.signature, pubkey))
      throw new Error('nt_helper initialization failed: [-201] Invalid release manifest signature');
    let manifest: {
      tag?: string;
      commit?: string;
      platforms?: Record<string, { sha256?: unknown }>;
    };
    try {
      manifest = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new Error('nt_helper initialization failed: [-201] Invalid release manifest bytes');
    }
    const signed = manifest.platforms?.[`${platform}-${arch}`]?.sha256;
    if (
      marker.tag !== manifest.tag ||
      marker.commit !== manifest.commit ||
      typeof signed !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(signed) ||
      entries[0]?.sha256?.toLowerCase() !== signed.toLowerCase()
    )
      throw new Error(
        'nt_helper initialization failed: [-201] Install receipt conflicts with release manifest',
      );
    return {
      sha256: signed.toLowerCase(),
      manifestSha: createHash('sha256').update(raw).digest('hex'),
    };
  }
  if (requireReleaseProof)
    throw new Error(
      'nt_helper initialization failed: [-201] Missing signed release manifest proof',
    );
  // 旧版开发布局（pnpm native:fetch 未写 releaseProof 时）仅在非固定宿主下允许。
  const sha = entries[0]?.sha256;
  if (typeof sha === 'string' && /^[a-f0-9]{64}$/i.test(sha)) return { sha256: sha.toLowerCase() };
  throw new Error('nt_helper initialization failed: [-201] Invalid install receipt');
}

export interface AddonVerificationOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  expectedPubkeyHex?: string;
  /** 固定宿主必须要求 release manifest 原始字节签名和 pinned.json 的平台摘要。 */
  requireReleaseProof?: boolean;
  /** 打包态 macOS 的 Mach-O 代码签名可能改写尾部字节，沿用 WeQ 的密封例外。 */
  packaged?: boolean;
}

/**
 * 在 require/dlopen 之前校验原生组件：普通文件、平台魔数、`.nbp_sec` 密封、
 * release manifest 原始字节与签名、平台文件摘要及 `pinned.json` 一致性。
 */
export function verifyAddonBeforeRequire(
  ntHelperPath: string,
  nativeRoot: string,
  opts: AddonVerificationOptions = {},
): { sealActive: boolean } {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const pubkeyHex = opts.expectedPubkeyHex ?? NINEBIRD_ROOT_PUBKEY_HEX;

  const st = lstatSync(ntHelperPath);
  if (!st.isFile()) {
    throw new Error(
      'nt_helper initialization failed: [-201] Addon must be a regular file, not a symlink',
    );
  }
  if (st.size < 256) {
    throw new Error('nt_helper initialization failed: [-200] Binary file damaged (truncated)');
  }

  const fd = openSync(ntHelperPath, 'r');
  let binary: Buffer;
  try {
    binary = Buffer.allocUnsafe(st.size);
    const bytesRead = readSync(fd, binary, 0, st.size, 0);
    if (bytesRead !== st.size)
      throw new Error(
        'nt_helper initialization failed: [-200] Short read while verifying native binary',
      );
  } finally {
    closeSync(fd);
  }

  if (!checkPlatformMagic(binary, platform)) {
    throw new Error(
      `nt_helper initialization failed: [-200] Invalid executable header magic for ${platform}`,
    );
  }

  const sealVerdict = verifyEmbeddedNbpSeal(binary, pubkeyHex);
  if (sealVerdict.active && !sealVerdict.valid) {
    throw new Error(
      `nt_helper initialization failed: [-201] Binary seal verification failed: ${sealVerdict.reason}`,
    );
  }

  const hasMarker = existsSync(join(nativeRoot, '.installed.json'));
  const allowLocalDev = !opts.requireReleaseProof && opts.packaged !== true;
  const proof = nativeProof(
    nativeRoot,
    platform,
    arch,
    pubkeyHex,
    opts.requireReleaseProof === true,
    allowLocalDev,
  );
  const pinManifestSha = proof?.localDev
    ? undefined
    : readNativePinManifestSha(join(nativeRoot, 'pinned.json'));
  // pinned.json 可能没有 platforms（旧开发锚），但一旦带了摘要就必须与发布清单一致。
  const pinSha = proof?.localDev
    ? undefined
    : readPinnedSha256(join(nativeRoot, 'pinned.json'), platform, arch);
  if (proof?.manifestSha && pinManifestSha && proof.manifestSha !== pinManifestSha) {
    throw new Error('nt_helper initialization failed: [-201] Native pin manifest digest mismatch');
  }
  if (pinSha && proof && pinSha !== proof.sha256) {
    throw new Error(
      'nt_helper initialization failed: [-201] Native pin conflicts with release manifest',
    );
  }
  if (opts.requireReleaseProof && !pinSha) {
    throw new Error('nt_helper initialization failed: [-201] Missing pinned platform digest');
  }
  // 源码开发用 `--from-file` 安装的本地构建不写 marker；非固定宿主允许其走 native 本地/租约授权。
  const devWithoutReceipt = !hasMarker && allowLocalDev;
  const expected = devWithoutReceipt ? undefined : (proof?.sha256 ?? pinSha);
  const skipWholeFileShaForSignedMacSeal =
    opts.packaged === true && platform === 'darwin' && sealVerdict.active && sealVerdict.valid;
  if (expected && !skipWholeFileShaForSignedMacSeal) {
    const actualSha = createHash('sha256').update(binary).digest('hex');
    if (actualSha !== expected) {
      throw new Error(
        'nt_helper initialization failed: [-201] Binary SHA-256 mismatch against native manifest',
      );
    }
  } else if (!expected && !sealVerdict.active && !devWithoutReceipt) {
    throw new Error('nt_helper initialization failed: [-201] Missing trusted native hash or seal');
  }
  return { sealActive: sealVerdict.active };
}
