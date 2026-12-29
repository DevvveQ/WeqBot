#!/usr/bin/env node
/**
 * 构建受控发布的固定 Bot 宿主（Node SEA）：`weq-bot[.exe]`。
 *
 * 只负责构建，不读取私钥也不生成 `weq-bot.sig`；签名由独立步骤完成。
 * 正式包按目标平台在各自 runner 上构建，WebUI 静态资源随入口一起进入清单。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createHostStage } from './host-stage.mjs';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function option(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function bundleOptions(version, defines) {
  return {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    legalComments: 'none',
    logLevel: 'warning',
    define: {
      'process.env.WEQBOT_VERSION': JSON.stringify(version),
      ...defines,
    },
    banner: {
      js: "import { createRequire as __weqbotCreateRequire } from 'node:module'; const require = __weqbotCreateRequire(import.meta.url);",
    },
  };
}

export async function bundleBotEntries({
  version = '0.0.0',
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  allowUnsealedHost = false,
} = {}) {
  const defines = {
    __WEQBOT_MANIFEST_ROOT_PUBKEY__: JSON.stringify(manifestRootPubkey),
    __WEQBOT_ALLOW_UNSEALED_HOST__: String(Boolean(allowUnsealedHost)),
  };
  const shared = bundleOptions(version, defines);
  const cli = await build({
    ...shared,
    absWorkingDir: root,
    entryPoints: [join(root, 'packages', 'node', 'src', 'cli.ts')],
    outfile: join(root, '.release', 'bundle-cli.mjs'),
    write: false,
  });
  const daemon = await build({
    ...shared,
    absWorkingDir: root,
    entryPoints: [join(root, 'packages', 'node', 'src', 'daemon-entry.ts')],
    outfile: join(root, '.release', 'bundle-daemon.mjs'),
    write: false,
  });
  const cliContents = Buffer.from(cli.outputFiles[0].contents);
  const daemonRaw = Buffer.from(daemon.outputFiles[0].contents);
  const bundleId = createHash('sha256').update(daemonRaw).digest('hex');
  const daemonContents = Buffer.concat([
    Buffer.from(`globalThis.__WEQBOT_BUNDLE_ID__ = "${bundleId}";\n`),
    daemonRaw,
  ]);
  return { cli: cliContents, daemon: daemonContents };
}

export async function buildBotHost({
  stageDir = resolve(root, 'dist', 'host'),
  version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version,
  platform = process.platform,
  arch = process.arch,
  webuiDist = join(root, 'packages', 'webui', 'dist'),
  nativeDir = join(root, 'native', platform, arch),
  markerFile = join(root, 'native', '.installed.json'),
  pinFile = join(root, 'native', 'pinned.json'),
  layout = { base: '.', hostPrefix: '.', copyNative: true },
  hostPublicKeys = hostKeys.hostPublicKeys,
  manifestRootPubkey = hostKeys.manifestRootPubkey,
  allowUnsealedHost = false,
  seaNode,
} = {}) {
  if (!existsSync(join(webuiDist, 'index.html'))) {
    throw new Error(`缺少 WebUI 构建产物：${webuiDist}（先跑 pnpm build:webui）`);
  }
  const nativeFile = join(nativeDir, 'nt_helper.node');
  for (const [label, file] of [
    ['原生组件', nativeFile],
    ['native 安装记录', markerFile],
    ['native 版本锚', pinFile],
  ]) {
    if (!existsSync(file)) throw new Error(`缺少${label}：${file}`);
  }
  const bundles = await bundleBotEntries({
    version,
    manifestRootPubkey,
    allowUnsealedHost,
  });
  return createHostStage({
    stageDir,
    platform,
    arch,
    version,
    cliBundle: bundles.cli,
    daemonBundle: bundles.daemon,
    webuiDist,
    nativeFile,
    markerFile,
    pinFile,
    layout,
    hostPublicKeys,
    manifestRootPubkey,
    allowUnsealedHost,
    ...(seaNode ? { seaNode } : {}),
  });
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const out = option('--out');
  const version = option('--version');
  const result = await buildBotHost({
    ...(out ? { stageDir: resolve(out) } : {}),
    ...(version ? { version } : {}),
  });
  process.stdout.write(
    `[weqbot-host] built ${result.hostPath} (${Object.keys(result.files).length} verified files)\n`,
  );
}
