/**
 * 在独立进程中构造合成异构内置表，验证协议包仍可导入、旧视图按需报错、
 * 精确 target 查询与 transport 保留切片差异。
 */
import assert from 'node:assert/strict';
import { BUILTIN_SIGN_TABLE_SOURCES } from '../../src/sign-builtin-tables';

type MutableTable = { mode2: string[]; mode3: string[] };
const tables = BUILTIN_SIGN_TABLE_SOURCES as unknown as Record<string, MutableTable>;

function insertSorted(rows: string[], value: string): string[] {
  return [...rows, value].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

const scenario = process.argv[2];
const command = scenario === 'mode' ? 'OidbSvcTrpcTcp.0x102a_0' : 'MessageSvc.PbSendMsg';
if (scenario === 'slice') {
  // darwin-x64 仍签 mode2，darwin-arm64 删掉 → 同端切片差异。
  const arm = tables['darwin-arm64']!;
  arm.mode2 = arm.mode2.filter((item) => item !== command);
} else if (scenario === 'mode') {
  // win32 签 mode3，darwin 两切片都改为 mode2 → 跨平台 mode 差异。
  for (const target of ['darwin-x64', 'darwin-arm64']) {
    const table = tables[target]!;
    table.mode3 = table.mode3.filter((item) => item !== command);
    table.mode2 = insertSorted(table.mode2, command);
  }
} else {
  throw new Error(`未知场景 ${scenario}`);
}

const api = await import('../../src/index.ts');
const transport = await import('../../src/transport.ts');

// 导入成功；目录存在性与旧值读取分离。
assert.equal(Object.hasOwn(api.SIGN_RULES, command), true);
assert.equal(command in api.SIGN_RULES, true);
assert.equal(Object.hasOwn(api.SIGN_RULES, 'unknown.example'), false);
assert.equal(Object.keys(api.SIGN_RULES).length, Object.keys(api.SIGN_REGISTRATIONS).length);
assert.throws(
  () => api.SIGN_RULES[command as keyof typeof api.SIGN_RULES],
  (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, scenario === 'slice' ? /同端切片差异/ : /跨平台 mode 差异/);
    assert.match(error.message, /resolveSignForTarget/);
    assert.match(error.message, /getBuiltinSignSnapshot/);
    return true;
  },
);
// 未受影响的旧值仍可读取。
assert.deepEqual(api.SIGN_RULES['OidbSvcTrpcTcp.0x5cf_11'], { sign: 'non-linux' });

const registry = new api.SignPolicyRegistry();
const nt = {
  sendPacket(...args: unknown[]) {
    result = args.slice(-2);
    return [];
  },
  sendOidbPacket(...args: unknown[]) {
    result = args.slice(-2);
    return [];
  },
};
let result: unknown[] | undefined;
api.setDefaultSignPolicy(registry);

if (scenario === 'slice') {
  assert.deepEqual(api.resolveSignForTarget(command, 'darwin-x64'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(api.resolveSignForTarget(command, 'darwin-arm64'), {
    needSign: false,
    mode: 3,
  });
  assert.deepEqual(api.getBuiltinSignSnapshot('darwin-x64').resolve(command), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(api.getBuiltinSignSnapshot('darwin-arm64').resolve(command), {
    needSign: false,
    mode: 3,
  });

  registry.bindSession(1, { target: 'darwin-x64', wrapperSha256: 'aa'.repeat(32) });
  registry.bindSession(2, { target: 'darwin-arm64', wrapperSha256: 'aa'.repeat(32) });
  await transport.sendPacket(nt, 1, command, new Uint8Array());
  assert.deepEqual(result, [true, 2]);
  await transport.sendPacket(nt, 2, command, new Uint8Array());
  assert.deepEqual(result, [false, 3]);
} else {
  assert.deepEqual(api.resolveSignForTarget(command, 'win32-x64'), {
    needSign: true,
    mode: 3,
  });
  assert.deepEqual(api.resolveSignForTarget(command, 'darwin-x64'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(api.resolveSignForTarget(command, 'darwin-arm64'), {
    needSign: true,
    mode: 2,
  });
  assert.deepEqual(api.resolveSignForTarget(command, 'linux-x64'), {
    needSign: true,
    mode: 3,
  });

  registry.bindSession(1, { target: 'win32-x64', wrapperSha256: 'aa'.repeat(32) });
  registry.bindSession(2, { target: 'darwin-arm64', wrapperSha256: 'aa'.repeat(32) });
  await transport.sendOidb(nt, 1, { command: 0x102a, subCommand: 0, body: new Uint8Array() });
  assert.deepEqual(result, [true, 3]);
  await transport.sendOidb(nt, 2, { command: 0x102a, subCommand: 0, body: new Uint8Array() });
  assert.deepEqual(result, [true, 2]);
}

api.setDefaultSignPolicy(null);
console.log(`divergent ${scenario} ok`);
