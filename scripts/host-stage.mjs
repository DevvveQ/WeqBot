/**
 * 组装固定 Bot 宿主 stage（纯 JS，可被 WeQ 复用，不依赖 esbuild）。
 *
 * 目的一：standalone 发行版与 WeQ 桌面 daemon 使用同一份固定宿主结构。
 * 目之二：把外部文件的摘要和公钥嵌入 SEA 可执行文件；签名步骤只签最终成品。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };
import { resolveSeaNode } from './sea-runtime.mjs';

const scriptsDir = dirname(fileURLToPath(import.meta.url));
export const hostEntryPath = join(scriptsDir, 'host-verified-entry.mjs');
export const botHostExecutable = (platform = process.platform) =>
  platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';

function listFiles(root, base = root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`宿主 stage 不接受符号链接：${path}`);
    if (stat.isDirectory()) out.push(...listFiles(path, base));
    else if (stat.isFile()) out.push(relative(base, path).split(sep).join('/'));
    else throw new Error(`宿主 stage 包含非常规文件：${path}`);
  }
  return out;
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * 生成宿主目录并构建 SEA 可执行文件（不签名）。返回文件清单与 manifest 供测试核对。
 */
export function createHostStage(options) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== process.platform || arch !== process.arch) {
    throw new Error(`固定 Bot 宿主必须在目标平台构建（需要 ${platform}-${arch}）`);
  }
  const stageDir = resolve(options.stageDir);
  const seaNode =
    options.skipExecutable === true
      ? { executable: process.execPath, version: process.versions.node }
      : resolveSeaNode({ seaNode: options.seaNode });
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  const layout = options.layout ?? { base: '.', hostPrefix: '.', copyNative: true };
  const hostPrefix = layout.hostPrefix === '.' ? '' : layout.hostPrefix.replaceAll('\\', '/');
  const nativeDirRel = `native/${platform}/${arch}`;
  mkdirSync(join(stageDir, 'packages', 'node', 'src'), { recursive: true });
  mkdirSync(join(stageDir, 'packages', 'node'), { recursive: true });
  writeFileSync(join(stageDir, 'packages', 'node', 'src', 'cli.mjs'), options.cliBundle);
  writeFileSync(join(stageDir, 'packages', 'node', 'src', 'daemon.mjs'), options.daemonBundle);
  writeFileSync(join(stageDir, 'bot-entry.cjs'), 'module.exports = (target) => import(target);\n');
  const config =
    options.configExample ??
    readFileSync(join(scriptsDir, '..', 'packages', 'node', 'config.example.json'));
  writeFileSync(join(stageDir, 'packages', 'node', 'config.example.json'), config);

  const prefix = hostPrefix ? `${hostPrefix}/` : '';
  const roots = [`${prefix}packages`, `${prefix}bot-entry.cjs`];
  if (options.webuiDist) {
    cpSync(options.webuiDist, join(stageDir, 'webui', 'dist'), {
      recursive: true,
      filter: (source) => !source.includes('node_modules'),
    });
    roots.push(`${hostPrefix ? `${hostPrefix}/` : ''}webui`);
  }

  const files = {};
  for (const rel of listFiles(stageDir)) {
    const key = `${hostPrefix ? `${hostPrefix}/` : ''}${rel}`;
    files[key] = hashFile(join(stageDir, rel));
  }

  let markerSource;
  let pinSource;
  if (layout.copyNative) {
    mkdirSync(join(stageDir, 'native', platform, arch), { recursive: true });
    copyFileSync(options.nativeFile, join(stageDir, nativeDirRel, 'nt_helper.node'));
    copyFileSync(options.markerFile, join(stageDir, 'native', '.installed.json'));
    copyFileSync(options.pinFile, join(stageDir, 'native', 'pinned.json'));
    markerSource = join(stageDir, 'native', '.installed.json');
    pinSource = join(stageDir, 'native', 'pinned.json');
    files[`${nativeDirRel}/nt_helper.node`] = hashFile(
      join(stageDir, nativeDirRel, 'nt_helper.node'),
    );
    files['native/.installed.json'] = hashFile(markerSource);
    files['native/pinned.json'] = hashFile(pinSource);
    roots.push(nativeDirRel, 'native/.installed.json', 'native/pinned.json');
  } else {
    markerSource = options.markerFile;
    pinSource = options.pinFile;
    files[`${nativeDirRel}/nt_helper.node`] = hashFile(options.nativeFile);
    files['native/.installed.json'] = hashFile(markerSource);
    files['native/pinned.json'] = hashFile(pinSource);
    roots.push(`${nativeDirRel}/nt_helper.node`, 'native/.installed.json', 'native/pinned.json');
  }
  const manifest = {
    schemaVersion: 1,
    role: 'bot',
    version: options.version,
    platform,
    arch,
    base: layout.base,
    hostPrefix: hostPrefix || '.',
    nativeDir: nativeDirRel,
    hostPublicKeys: options.hostPublicKeys ?? hostKeys.hostPublicKeys,
    buildNodeVersion: seaNode.version,
    manifestRootPubkey: options.manifestRootPubkey ?? hostKeys.manifestRootPubkey,
    files,
    roots,
  };

  const outfile = join(stageDir, botHostExecutable(platform));
  if (options.skipExecutable === true) {
    return { hostPath: outfile, stageDir, manifest, files };
  }
  const temp = mkdtempSync(join(tmpdir(), 'weqbot-host-'));
  try {
    const manifestPath = join(temp, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const configPath = join(temp, 'sea.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        main: hostEntryPath,
        mainFormat: 'module',
        output: outfile,
        execArgvExtension: 'none',
        execArgv: ['--no-global-search-paths'],
        disableExperimentalSEAWarning: true,
        assets: { manifest: manifestPath },
      }),
    );
    execFileSync(seaNode.executable, ['--build-sea', configPath], { stdio: 'inherit' });
    if (platform !== 'win32') chmodSync(outfile, 0o755);
    if (platform === 'darwin') {
      execFileSync('codesign', ['--force', '--sign', '-', outfile], { stdio: 'inherit' });
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return { hostPath: outfile, stageDir, manifest, files };
}
