/**
 * 候选归档（未签名）：固定宿主 stage + 身份元数据，确定性 tar.gz，保留 hidden 文件/权限。
 * 签名与最终组包都只通过摘要和显式身份字段核对，不执行候选内容。
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { verifyManifestSig } from './verify-release-manifest.mjs';
import {
  extractTarGzSync,
  sha256,
  sha256File,
  walkRegularFiles,
  writeTarGz,
} from './release-archive.mjs';

export const RELEASE_TARGETS = {
  'win32-x64': { platform: 'win32', arch: 'x64', hostName: 'weq-bot.exe' },
  'linux-x64': { platform: 'linux', arch: 'x64', hostName: 'weq-bot' },
  'linux-arm64': { platform: 'linux', arch: 'arm64', hostName: 'weq-bot' },
  'darwin-x64': { platform: 'darwin', arch: 'x64', hostName: 'weq-bot' },
  'darwin-arm64': { platform: 'darwin', arch: 'arm64', hostName: 'weq-bot' },
};

export function targetSpec(target) {
  const spec = RELEASE_TARGETS[target];
  if (!spec) throw new Error(`未知发布目标：${target}`);
  return spec;
}

export function platformMagic(platform) {
  if (platform === 'win32') return Buffer.from('MZ', 'ascii');
  if (platform === 'linux') return Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
  if (platform === 'darwin') return Buffer.from([0xcf, 0xfa, 0xed, 0xfe]); // little-endian MH_MAGIC_64
  throw new Error(`不支持平台：${platform}`);
}

function safeJson(file, label) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${label} JSON 无效：${file}`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${label} 不是对象：${file}`);
  return value;
}

export function validateNativeIdentity(
  stageRoot,
  target,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
) {
  const spec = targetSpec(target);
  const addonRel = `native/${spec.platform}/${spec.arch}/nt_helper.node`;
  const addon = join(stageRoot, addonRel);
  const markerPath = join(stageRoot, 'native', '.installed.json');
  const pinPath = join(stageRoot, 'native', 'pinned.json');
  for (const [label, file] of [
    ['native 组件', addon],
    ['native 安装记录', markerPath],
    ['native 版本锚', pinPath],
  ]) {
    if (!existsSync(file)) throw new Error(`候选缺少${label}：${file}`);
  }
  const addonSha = sha256File(addon);
  const pin = safeJson(pinPath, 'pinned.json');
  const marker = safeJson(markerPath, 'install receipt');
  if (typeof pin.tag !== 'string' || !pin.tag) throw new Error('pinned.json 缺少 tag');
  if (!/^[a-f0-9]{64}$/i.test(String(pin.manifestSha256 ?? '')))
    throw new Error('pinned.json 缺少 manifestSha256');
  const pinSha = pin.platforms?.[target]?.sha256;
  if (typeof pinSha !== 'string' || pinSha.toLowerCase() !== addonSha)
    throw new Error(`pinned.json 目标摘要与 native 文件不符：${target}`);
  if (marker.tag !== pin.tag) throw new Error('install receipt 与 pinned.json tag 不符');
  if (pin.commit && marker.commit !== pin.commit)
    throw new Error('install receipt 与 pinned.json commit 不符');
  const proof = marker.releaseProof;
  if (typeof proof?.manifest !== 'string' || typeof proof?.signature !== 'string')
    throw new Error('install receipt 缺少 release manifest 原始字节签名');
  const raw = Buffer.from(proof.manifest, 'base64');
  if (!verifyManifestSig(raw, proof.signature, manifestRootPubkey))
    throw new Error('install receipt release manifest 签名无效');
  let manifest;
  try {
    manifest = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new Error('install receipt release manifest JSON 无效');
  }
  if (manifest.tag !== pin.tag || (pin.commit && manifest.commit !== pin.commit))
    throw new Error('release manifest 与 pinned.json 身份不符');
  if (manifest.platforms?.[target]?.sha256?.toLowerCase() !== addonSha)
    throw new Error('release manifest 目标摘要与 native 文件不符');
  if (
    createHash('sha256').update(raw).digest('hex').toLowerCase() !==
    String(pin.manifestSha256).toLowerCase()
  )
    throw new Error('pinned.json manifestSha256 与 release manifest 原始字节不符');
  const entries = Array.isArray(marker.files)
    ? marker.files.filter(
        (entry) =>
          String(entry?.path ?? '').replaceAll('\\', '/') ===
          `native/${spec.platform}/${spec.arch}/nt_helper.node`,
      )
    : [];
  if (entries.length !== 1 || entries[0].sha256 !== addonSha)
    throw new Error('install receipt 未唯一覆盖当前 native 文件');
  return {
    addonPath: addonRel,
    addonSha256: addonSha,
    pin: {
      tag: pin.tag,
      commit: pin.commit ?? null,
      manifestSha256: String(pin.manifestSha256).toLowerCase(),
      platformSha256: addonSha,
    },
    marker: {
      tag: marker.tag,
      commit: marker.commit ?? null,
      releaseProofSha256: sha256(Buffer.from(proof.signature, 'utf8')),
    },
  };
}

export function requiredCandidateFiles(platform) {
  const hostName = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  return [
    hostName,
    'bot-entry.cjs',
    'packages/node/config.example.json',
    'packages/node/src/cli.mjs',
    'packages/node/src/daemon.mjs',
    'webui/dist/index.html',
  ];
}

export async function packCandidateArchive({
  stageDir,
  target,
  tag,
  version,
  sourceCommit,
  outfile,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  buildNodeVersion,
}) {
  const spec = targetSpec(target);
  if (!/^v?[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/.test(String(tag)))
    throw new Error(`tag 无效：${tag}`);
  if (!String(version) || String(version).startsWith('v'))
    throw new Error(`version 应不带 v 前缀：${version}`);
  if (!/^[a-f0-9]{40}$/.test(String(sourceCommit)))
    throw new Error(`sourceCommit 必须是 40 位小写 commit SHA：${sourceCommit}`);
  const stage = resolve(stageDir);
  const files = walkRegularFiles(stage);
  const byRel = new Map(files.map((file) => [file.rel, file]));
  for (const required of requiredCandidateFiles(spec.platform)) {
    if (!byRel.has(required)) throw new Error(`候选缺少必要文件：${required}`);
  }
  if (byRel.has('weq-bot.sig')) throw new Error('候选 stage 不应包含 weq-bot.sig');
  const hostPath = join(stage, spec.hostName);
  const hostStat = lstatSync(hostPath);
  if (!hostStat.isFile()) throw new Error('固定宿主不是普通文件');
  if (spec.platform !== 'win32' && !(hostStat.mode & 0o111))
    throw new Error('固定宿主缺少可执行权限');
  const hostBytes = readFileSync(hostPath);
  const magic = platformMagic(spec.platform);
  if (!hostBytes.subarray(0, magic.length).equals(magic))
    throw new Error(`固定宿主平台魔数与目标 ${target} 不符`);
  const native = validateNativeIdentity(stage, target, manifestRootPubkey);
  const entries = [];
  const metadataFiles = [];
  for (const file of files) {
    const bytes = readFileSync(file.path);
    const mode = file.rel === spec.hostName ? 0o755 : 0o644;
    if (file.rel === spec.hostName && spec.platform !== 'win32') {
      // 归档模式固定为 0755，确保解压后仍可直接执行。
    }
    entries.push({ name: `weqbot/${file.rel}`, data: bytes, mode });
    metadataFiles.push({
      path: file.rel,
      sha256: sha256(bytes),
      size: bytes.length,
      mode,
    });
  }
  const metadata = {
    schemaVersion: 1,
    role: 'bot',
    target,
    platform: spec.platform,
    arch: spec.arch,
    tag,
    version: String(version),
    sourceCommit,
    buildNodeVersion: buildNodeVersion ?? process.versions.node,
    host: {
      path: spec.hostName,
      sha256: sha256(hostBytes),
      size: hostBytes.length,
      mode: 0o755,
    },
    native,
    files: metadataFiles,
  };
  const metadataBytes = Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`);
  const archiveEntries = [{ name: 'candidate.json', data: metadataBytes, mode: 0o644 }, ...entries];
  const resolvedOut = resolve(outfile);
  await writeTarGz(resolvedOut, archiveEntries);
  return { outfile: resolvedOut, sha256: sha256File(resolvedOut), metadata };
}

function defaultFilesToCheck(metadata) {
  return metadata.files;
}

/**
 * 解压并校验候选归档。返回临时目录（调用方负责删除）与元数据。
 */
export function extractVerifiedCandidate(
  archive,
  { expected = {}, manifestRootPubkey = hostKeys.manifestRootPubkey, workParent = tmpdir() } = {},
) {
  const archivePath = resolve(archive);
  const actualSha = sha256File(archivePath);
  if (expected.archiveSha256 && expected.archiveSha256 !== actualSha)
    throw new Error(`候选归档摘要不匹配：期望 ${expected.archiveSha256}，实际 ${actualSha}`);
  const work = mkdtempSync(join(workParent, 'weqbot-candidate-'));
  try {
    const entries = extractTarGzSync(archivePath, work);
    const _expectedTop = ['candidate.json'];
    for (const entry of entries) {
      if (entry !== 'candidate.json' && !entry.startsWith('weqbot/'))
        throw new Error(`候选归档包含未允许条目：${entry}`);
    }
    if (!entries.includes('candidate.json')) throw new Error('候选归档缺少 candidate.json');
    const metadataPath = join(work, 'candidate.json');
    const rawMetadata = readFileSync(metadataPath);
    let metadata;
    try {
      metadata = JSON.parse(rawMetadata.toString('utf8'));
    } catch {
      throw new Error('candidate.json 不是合法 JSON');
    }
    if (metadata.schemaVersion !== 1 || metadata.role !== 'bot')
      throw new Error('candidate.json schema/role 不符');
    const spec = targetSpec(metadata.target);
    if (metadata.platform !== spec.platform || metadata.arch !== spec.arch)
      throw new Error('candidate.json 平台/架构字段不符');
    for (const key of ['tag', 'version', 'sourceCommit']) {
      if (expected[key] !== undefined && String(expected[key]) !== String(metadata[key]))
        throw new Error(
          `candidate.json ${key} 不匹配：期望 ${expected[key]}，实际 ${metadata[key]}`,
        );
    }
    if (!/^[a-f0-9]{40}$/.test(String(metadata.sourceCommit)))
      throw new Error('candidate.json sourceCommit 无效');
    const root = join(work, 'weqbot');
    const actualFiles = walkRegularFiles(root);
    const listed = Array.isArray(metadata.files) ? metadata.files : [];
    const listMap = new Map();
    for (const entry of listed) {
      if (!entry || typeof entry.path !== 'string') throw new Error('candidate.json 文件条目无效');
      if (listMap.has(entry.path)) throw new Error(`candidate.json 文件重复：${entry.path}`);
      listMap.set(entry.path, entry);
    }
    if (actualFiles.length !== listMap.size)
      throw new Error('候选归档实际文件数与 candidate.json 不符');
    for (const file of actualFiles) {
      const recorded = listMap.get(file.rel);
      if (!recorded) throw new Error(`候选归档出现清单外文件：${file.rel}`);
      const bytes = readFileSync(file.path);
      if (recorded.size !== bytes.length || recorded.sha256 !== sha256(bytes))
        throw new Error(`候选文件摘要/长度不符：${file.rel}`);
      if (process.platform !== 'win32' && (recorded.mode & 0o777) !== (file.mode & 0o777))
        throw new Error(`候选文件权限不符：${file.rel}`);
    }
    for (const required of requiredCandidateFiles(spec.platform)) {
      if (!listMap.has(required)) throw new Error(`候选缺少必要文件：${required}`);
    }
    if (!listMap.has('native/.installed.json')) throw new Error('候选缺少隐藏安装记录');
    for (const item of listed) {
      if (![0o644, 0o755].includes(item.mode & 0o777))
        throw new Error(`候选清单文件权限记录非法：${item.path}`);
      if (
        (item.path === spec.hostName ||
          item.path === 'bot-entry.cjs' ||
          item.path === 'packages/node/src/cli.mjs' ||
          item.path === 'packages/node/src/daemon.mjs') &&
        item.path === spec.hostName &&
        (item.mode & 0o111) === 0
      )
        throw new Error('候选宿主清单缺少可执行权限记录');
    }
    const hostPath = join(root, spec.hostName);
    const hostBytes = readFileSync(hostPath);
    const magic = platformMagic(spec.platform);
    if (!hostBytes.subarray(0, magic.length).equals(magic)) throw new Error('候选宿主平台魔数不符');
    if (metadata.host?.path !== spec.hostName || metadata.host?.sha256 !== sha256(hostBytes))
      throw new Error('candidate.json host 摘要不符');
    if (spec.platform !== 'win32' && !(statSync(hostPath).mode & 0o111))
      throw new Error('候选解压后宿主缺少执行权限');
    const native = validateNativeIdentity(root, metadata.target, manifestRootPubkey);
    if (
      native.addonSha256 !== metadata.native?.addonSha256 ||
      native.pin.manifestSha256 !== metadata.native?.pin?.manifestSha256 ||
      native.pin.tag !== metadata.native?.pin?.tag
    )
      throw new Error('candidate.json native 身份与归档内容不符');
    return {
      workDir: work,
      rootDir: root,
      metadata,
      metadataBytes: rawMetadata,
      archiveSha256: actualSha,
      entries,
    };
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

export function candidateTempInfo(result) {
  return { workDir: result.workDir, rootDir: result.rootDir, metadata: result.metadata };
}

export function assertCandidateFilesUnchanged(
  result,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
) {
  const files = walkRegularFiles(result.rootDir);
  const metadata = result.metadata;
  if (files.length !== (metadata.files ?? []).length)
    throw new Error('候选文件集合在摘要校验后发生变化');
  const recorded = new Map(defaultFilesToCheck(metadata).map((entry) => [entry.path, entry]));
  for (const file of files) {
    const entry = recorded.get(file.rel);
    if (!entry) throw new Error(`候选出现未登记文件：${file.rel}`);
    const bytes = readFileSync(file.path);
    if (sha256(bytes) !== entry.sha256) throw new Error(`候选文件在签名前被改动：${file.rel}`);
  }
  validateNativeIdentity(result.rootDir, metadata.target, manifestRootPubkey);
}

export function relativeInside(root, file) {
  const rel = resolve(file).slice(resolve(root).length);
  if (!rel || rel.startsWith(sep)) throw new Error('路径越界');
  return rel;
}
