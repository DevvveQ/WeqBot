#!/usr/bin/env node
/**
 * 解压最终发布包并校验 hidden 文件、平台/版本/native pin/摘要/启动权限，再在目标平台
 * 执行固定宿主无账号自检。不读取任何签名私钥。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { verifyHost } from './host-proof.mjs';
import {
  platformMagic,
  requiredCandidateFiles,
  targetSpec,
  validateNativeIdentity,
} from './release-candidate.mjs';
import { extractReleaseArchive, sha256, sha256File, walkRegularFiles } from './release-archive.mjs';

export function smokeReleaseArchive({
  archive,
  target,
  variant,
  version,
  tag,
  sourceCommit,
  expectedArchiveSha256,
  publicKeys = hostKeys.hostPublicKeys,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  runHost = true,
  workParent = tmpdir(),
}) {
  const archivePath = resolve(archive);
  if (!existsSync(archivePath)) throw new Error(`发布包不存在：${archivePath}`);
  const archiveSha256 = sha256File(archivePath);
  if (expectedArchiveSha256 && expectedArchiveSha256.toLowerCase() !== archiveSha256)
    throw new Error(`发布包摘要不匹配：期望 ${expectedArchiveSha256}，实际 ${archiveSha256}`);
  const spec = targetSpec(target);
  const work = mkdtempSync(join(workParent, 'weqbot-smoke-'));
  try {
    const entries = extractReleaseArchive(archivePath, work);
    for (const entry of entries) {
      if (entry !== 'weqbot' && !entry.startsWith('weqbot/'))
        throw new Error(`发布包包含未允许条目：${entry}`);
    }
    const root = join(work, 'weqbot');
    if (!existsSync(root)) throw new Error('发布包缺少 weqbot/ 目录');
    const releasePath = join(root, 'release.json');
    if (!existsSync(releasePath)) throw new Error('发布包缺少 release.json');
    const release = JSON.parse(readFileSync(releasePath, 'utf8'));
    if (
      release.schemaVersion !== 1 ||
      release.role !== 'bot' ||
      release.target !== target ||
      release.platform !== spec.platform ||
      release.arch !== spec.arch ||
      String(release.version) !== String(version) ||
      release.tag !== tag ||
      release.sourceCommit !== sourceCommit ||
      release.variant !== variant
    )
      throw new Error('release.json 身份字段与预期不符');
    const files = walkRegularFiles(root);
    const recorded = new Map((release.files ?? []).map((entry) => [entry.path, entry]));
    if (!recorded.has('weq-bot.sig')) throw new Error('release.json 未登记 weq-bot.sig');
    for (const file of files) {
      if (file.rel === 'release.json') continue;
      const entry = recorded.get(file.rel);
      if (!entry) throw new Error(`发布包出现未登记文件：${file.rel}`);
      const bytes = readFileSync(file.path);
      if (entry.sha256 !== sha256(bytes) || entry.size !== bytes.length)
        throw new Error(`发布包文件摘要/长度不符：${file.rel}`);
      if (process.platform !== 'win32' && (file.mode & 0o777) !== (entry.mode & 0o777))
        throw new Error(`发布包文件权限不符：${file.rel}`);
      recorded.delete(file.rel);
    }
    if (recorded.size > 0) throw new Error(`发布包缺件：${[...recorded.keys()].sort().join(', ')}`);
    for (const required of requiredCandidateFiles(spec.platform)) {
      if (!files.some((file) => file.rel === required))
        throw new Error(`发布包缺少必要文件：${required}`);
    }
    if (!files.some((file) => file.rel === 'native/.installed.json'))
      throw new Error('发布包缺少隐藏安装记录 native/.installed.json');
    const launcherName = spec.platform === 'win32' ? 'weqbot.cmd' : 'weqbot';
    if (!files.some((file) => file.rel === launcherName))
      throw new Error(`发布包缺少启动器：${launcherName}`);
    if (spec.platform !== 'win32') {
      if (!(statSync(join(root, spec.hostName)).mode & 0o111))
        throw new Error('weq-bot 缺少可执行权限');
      if (!(statSync(join(root, launcherName)).mode & 0o111))
        throw new Error('启动器缺少可执行权限');
    }
    const launcherRecord = (release.files ?? []).find((item) => item.path === launcherName);
    if (!launcherRecord || (launcherRecord.mode & 0o111) === 0)
      throw new Error('release.json 启动器权限记录不可执行');
    const hostRecord = (release.files ?? []).find((item) => item.path === spec.hostName);
    if (!hostRecord || (hostRecord.mode & 0o111) === 0)
      throw new Error('release.json 宿主权限记录不可执行');
    const nodeName = spec.platform === 'win32' ? 'node.exe' : 'node';
    if (variant === 'with-node') {
      if (!files.some((file) => file.rel === nodeName))
        throw new Error('with-node 发布包缺少附带 Node 运行时');
      if (spec.platform !== 'win32' && !(statSync(join(root, nodeName)).mode & 0o111))
        throw new Error('附带 Node 运行时缺少可执行权限');
    } else if (variant === 'self-node' && files.some((file) => file.rel === nodeName)) {
      throw new Error('self-node 发布包不应携带 Node 运行时');
    }
    const hostPath = join(root, spec.hostName);
    const hostBytes = readFileSync(hostPath);
    const magic = platformMagic(spec.platform);
    if (!hostBytes.subarray(0, magic.length).equals(magic))
      throw new Error('发布包宿主平台魔数不符');
    if (release.host?.path !== spec.hostName || release.host?.sha256 !== sha256(hostBytes))
      throw new Error('release.json host 摘要不符');
    const sigPath = join(root, 'weq-bot.sig');
    if (statSync(sigPath).size !== 64) throw new Error('weq-bot.sig 长度错误');
    if (release.signature?.sha256 !== sha256File(sigPath))
      throw new Error('release.json 签名摘要不符');
    verifyHost(root, 'bot', publicKeys, spec.platform);
    const native = validateNativeIdentity(root, target, manifestRootPubkey);
    if (
      release.native?.addonSha256 !== native.addonSha256 ||
      release.native?.pin?.manifestSha256 !== native.pin.manifestSha256 ||
      release.native?.pin?.tag !== native.pin.tag
    )
      throw new Error('release.json native 身份与内容不符');
    if (runHost) {
      if (spec.platform !== process.platform || spec.arch !== process.arch)
        throw new Error('执行启动 smoke 必须在目标平台/架构 runner 上进行');
      const home = join(work, 'home');
      const env = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        APPDATA: home,
        LOCALAPPDATA: home,
        XDG_CONFIG_HOME: home,
        XDG_RUNTIME_DIR: join(home, 'run'),
        WEQBOT_LOG_DIR: join(home, 'logs'),
        WEQBOT_VAULT_DIR: join(home, 'vault'),
      };
      for (const key of [
        'ELECTRON_RUN_AS_NODE',
        'NODE_OPTIONS',
        'NODE_PATH',
        'WEQ_NATIVE_DIR',
        'WEQBOT_NATIVE_DIR',
        'WEQBOT_FIXED_HOST',
        'WEQBOT_CACHE_DIR',
        'NINEBIRD_ROOT_PUBKEY_HEX',
        'NINEBIRD_DEV_LEASE',
      ])
        delete env[key];
      const result = spawnSync(hostPath, ['--self-check', join(work, 'missing-wrapper.node')], {
        cwd: work,
        env,
        encoding: 'utf8',
        timeout: 60000,
        windowsHide: true,
      });
      if (result.error) throw result.error;
      if (result.status !== 0)
        throw new Error(
          `发布包固定宿主启动失败（${result.status}）：${result.stderr.slice(-1000)}`,
        );
      const line = result.stdout
        .trim()
        .split(/\r?\n/)
        .findLast((entry) => entry.startsWith('{'));
      if (!line) throw new Error('发布包固定宿主未输出自检 JSON');
      const report = JSON.parse(line);
      if (typeof report.succeeded !== 'number') throw new Error('固定宿主自检报告缺少 succeeded');
      if ((report.sampleSign ?? null) !== null) throw new Error('Bot 固定自检不应返回 sampleSign');
      if (String(report.lastError ?? '').includes('HOST_AUTH_REQUIRED'))
        throw new Error('固定宿主未完成认证');
    }
    return {
      archiveSha256,
      target,
      variant,
      version: String(version),
      tag,
      sourceCommit,
      files: files.map((file) => file.rel),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  try {
    const result = smokeReleaseArchive({
      archive: option('--archive'),
      target: option('--target'),
      variant: option('--variant'),
      version: option('--version'),
      tag: option('--tag'),
      sourceCommit: option('--source-commit'),
      expectedArchiveSha256: option('--expected-sha256'),
      runHost: !process.argv.includes('--structure-only'),
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
