// 只在单文件 Bot 宿主内部执行；固定入口、文件清单和公钥随可执行文件一起签名。
import { createHash, verify } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getAsset } from 'node:sea';

const root = dirname(process.execPath);
const manifest = JSON.parse(getAsset('manifest', 'utf8'));
const base = resolve(root, manifest.base);
const hostName = process.platform === 'win32' ? 'weq-bot.exe' : 'weq-bot';
const proofPath = join(root, 'weq-bot.sig');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest();
}

function verifySelfProof() {
  let proofStat;
  let proof;
  try {
    proofStat = lstatSync(proofPath);
    proof = readFileSync(proofPath);
  } catch {
    throw new Error('Bot 宿主签名缺失，请重新解压完整安装包');
  }
  if (!proofStat.isFile() || proof.length !== 64)
    throw new Error('Bot 宿主签名无效，请重新解压完整安装包');
  if (process.platform !== 'win32' && lstatSync(process.execPath).isSymbolicLink())
    throw new Error('Bot 宿主不能通过符号链接启动');
  if (requireHostName() !== hostName) throw new Error('Bot 宿主文件名不匹配');
  const message = Buffer.concat([
    Buffer.from('WEQ-BOT-HOST-V1:'),
    sha256(readFileSync(process.execPath)),
  ]);
  const keys = Array.isArray(manifest.hostPublicKeys) ? manifest.hostPublicKeys : [];
  if (!keys.length || !keys.some((key) => verify(null, message, key, proof)))
    throw new Error('Bot 宿主签名验证失败，请重新解压完整安装包');
}

function requireHostName() {
  return process.execPath.slice(
    Math.max(process.execPath.lastIndexOf('/'), process.execPath.lastIndexOf('\\')) + 1,
  );
}

function checkFiles() {
  if (!manifest.files || typeof manifest.files !== 'object') throw new Error('Bot 宿主清单损坏');
  const expected = new Map(Object.entries(manifest.files));
  const expectedRoots = Array.isArray(manifest.roots) ? manifest.roots : [];
  for (const rootEntry of expectedRoots) {
    const path = resolve(base, rootEntry);
    const rel = relative(base, path);
    if (!rel || rel.startsWith('..') || isAbsolute(rel))
      throw new Error(`Bot 宿主清单路径越界：${rootEntry}`);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Bot 宿主拒绝符号链接：${rootEntry}`);
    if (stat.isDirectory()) {
      walk(path);
    } else if (stat.isFile()) {
      checkFile(rel);
    } else {
      throw new Error(`Bot 宿主包含非常规文件：${rootEntry}`);
    }
  }
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`Bot 宿主拒绝符号链接：${relative(base, path)}`);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) checkFile(relative(base, path));
      else throw new Error(`Bot 宿主包含非常规文件：${relative(base, path)}`);
    }
  }
  function checkFile(rel) {
    const key = rel.split(sep).join('/');
    const expectedHash = expected.get(key);
    if (!expectedHash) throw new Error(`Bot 宿主缺少清单条目或出现未验证文件：${key}`);
    const actual = createHash('sha256')
      .update(readFileSync(join(base, key)))
      .digest('hex');
    if (actual !== expectedHash)
      throw new Error(`Bot 宿主组件校验失败，请重新解压完整安装包（${key}）`);
    expected.delete(key);
  }
  if (expected.size) {
    const first = expected.keys().next().value;
    throw new Error(`Bot 宿主组件缺失，请重新解压完整安装包（${first}）`);
  }
}

checkFiles();
verifySelfProof();

for (const name of [
  'NODE_OPTIONS',
  'NODE_PATH',
  'ELECTRON_RUN_AS_NODE',
  'NINEBIRD_ROOT_PUBKEY_HEX',
  'NINEBIRD_DEV_LEASE',
  'WEQ_NATIVE_DIR',
  'WEQBOT_NATIVE_DIR',
]) {
  delete process.env[name];
}
process.env.WEQBOT_FIXED_HOST = '1';
process.env.WEQBOT_NATIVE_DIR = join(base, manifest.nativeDir);
process.env.WEQBOT_HOST_ROOT = root;

const args = process.argv.slice(2);
if (args.some((arg) => arg === '--native-dir' || arg.startsWith('--native-dir='))) {
  throw new Error('固定 Bot 宿主不接受 --native-dir 覆盖');
}
const nativePath = join(base, manifest.nativeDir, 'nt_helper.node');
const workerIndex = args.indexOf('--attach-worker');
if (workerIndex !== -1) {
  if (args[workerIndex + 1] !== nativePath) {
    throw new Error('固定 Bot 宿主只允许加载清单内的原生组件');
  }
}

const isDaemon = args.includes('--serve');
const target = join(root, 'packages', 'node', 'src', isDaemon ? 'daemon.mjs' : 'cli.mjs');
process.execArgv = [];
process.argv = [process.execPath, target, ...args];
// SEA 入口的 import() 仅解析内置模块，交由已校验的磁盘入口加载 ESM。
await createRequire(process.execPath)(join(root, 'bot-entry.cjs'))(pathToFileURL(target).href);
