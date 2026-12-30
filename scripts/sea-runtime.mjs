/**
 * Node SEA（--build-sea）构建环境约束。
 *
 * 仓库通用开发运行时由 package.json / .node-version 固定为支持日常开发的版本；
 * 固定宿主必须在支持 `--build-sea` 的 Node 26 上构建。这里固定基线 26.13.1，
 * 同时允许同主版本更新的 26.x（避免 runner 小版本更新直接失效），并拒绝旧版本。
 */
import { execFileSync } from 'node:child_process';

export const SEA_NODE_VERSION = '26.13.1';

export function parseNodeVersion(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version).trim());
  if (!match) throw new Error(`无法解析 Node 版本：${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSupportedSeaNodeVersion(version) {
  const current = parseNodeVersion(version);
  const minimum = parseNodeVersion(SEA_NODE_VERSION);
  return (
    current[0] === minimum[0] &&
    (current[1] > minimum[1] || (current[1] === minimum[1] && current[2] >= minimum[2]))
  );
}

export function assertSeaNodeVersion(version, label = 'Node') {
  if (!isSupportedSeaNodeVersion(version)) {
    throw new Error(
      `构建固定 Bot 宿主需要 Node ${SEA_NODE_VERSION} 或同主版本 26.x（--build-sea）；` +
        `${label} 为 ${version}。请用 Node 26 运行，或通过 WEQ_SEA_NODE / WEQBOT_SEA_NODE 指定兼容 Node 可执行文件。`,
    );
  }
}

export function resolveSeaNode({
  seaNode = process.env.WEQBOT_SEA_NODE ?? process.env.WEQ_SEA_NODE,
  fallback = process.execPath,
} = {}) {
  const executable = seaNode ? seaNode : fallback;
  const version =
    executable === process.execPath
      ? process.versions.node
      : execFileSync(executable, ['-p', 'process.versions.node'], {
          encoding: 'utf8',
          windowsHide: true,
        }).trim();
  assertSeaNodeVersion(version, executable);
  return { executable, version };
}
