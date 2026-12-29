// 宿主签名校验/签名工具；与 WeQ scripts/host-proof.mjs 保持同一签名域与摘要格式。
import { createHash, sign, verify } from 'node:crypto';
import { closeSync, lstatSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import hostKeys from '../packages/node/src/host-keys.json' with { type: 'json' };

export const botHostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
export const hostPublicKeys = hostKeys.hostPublicKeys;

function digest(file) {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const n = readSync(fd, buffer);
      if (!n) return hash.digest();
      hash.update(buffer.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}

function regularFile(path, label) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    throw new Error(`缺少${label}：${path}`);
  }
  if (!stat.isFile()) throw new Error(`${label}必须是普通文件：${path}`);
  return path;
}

// 与 ninebird-sensor 的 signed_host.rs 保持一致，不接受任意待签消息。
export function hostMessage(root, role, platform = process.platform) {
  if (role !== 'bot') throw new Error('未知宿主类型');
  const name = platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
  return Buffer.concat([
    Buffer.from('WEQ-BOT-HOST-V1:'),
    digest(regularFile(join(root, name), 'Bot 可执行文件')),
  ]);
}

export function signHost(
  root,
  role,
  privateKey,
  publicKeys = hostPublicKeys,
  platform = process.platform,
) {
  if (!privateKey) throw new Error('缺少宿主签名密钥');
  if (role !== 'bot') throw new Error('未知宿主类型');
  const message = hostMessage(root, role, platform);
  const proof = sign(null, message, privateKey);
  if (proof.length !== 64 || !publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名密钥与客户端公钥不匹配');
  writeFileSync(join(root, `weq-${role}.sig`), proof);
}

export function verifyHost(root, role, publicKeys = hostPublicKeys, platform = process.platform) {
  if (role !== 'bot') throw new Error('未知宿主类型');
  const proofPath = regularFile(join(root, `weq-${role}.sig`), '宿主证明文件');
  const proof = Buffer.alloc(64);
  const fd = openSync(proofPath, 'r');
  try {
    const size = lstatSync(proofPath).size;
    if (size !== 64) throw new Error('宿主证明文件长度无效');
    readSync(fd, proof, 0, 64, 0);
  } finally {
    closeSync(fd);
  }
  const message = hostMessage(root, role, platform);
  if (!publicKeys.some((key) => verify(null, message, key, proof)))
    throw new Error('宿主签名验证失败');
}
