// 独立步骤，只读取最终产物，不启动打包程序、业务代码或待签程序。
import { resolve } from 'node:path';
import { signHost, verifyHost } from './host-proof.mjs';

const root = resolve(process.argv[2] ?? '.');
const role = process.argv[3] ?? 'bot';
const privateKey = process.env.WEQBOT_RELEASE_SIGNING_KEY ?? process.env.WEQ_RELEASE_SIGNING_KEY;
if (!privateKey)
  throw new Error('缺少宿主签名密钥（WEQBOT_RELEASE_SIGNING_KEY / WEQ_RELEASE_SIGNING_KEY）');
signHost(root, role, privateKey);
verifyHost(root, role);
