/**
 * WeqBot 宿主动态签名策略接入测试：sessionId 绑定、默认策略生效、并发单飞、
 * 解绑失效、不同账号隔离与旧 native 回退内置表。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Logger } from '@weqbot/common';
import { sendPacket } from '@weqbot/protocol';
import type { NativePort, SignListScanResult } from '@weqbot/wire';
import { getBotSignRuntime, resetBotSignRuntimeForTests } from '../src/sign-runtime';

const silentLogger: Logger = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  isEnabled: () => false,
  child: () => silentLogger,
};

async function sha256(path: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
}

function sorted(values: string[]): string[] {
  return [...new Set(values)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

async function resultFor(
  wrapperPath: string,
  target: string,
  mode3: string[],
): Promise<SignListScanResult> {
  return {
    schemaVersion: 1,
    target,
    wrapperSha256: await sha256(wrapperPath),
    mode2: [],
    mode3: sorted(mode3),
    scannerVersion: 'bot-test-1',
    selfCheck: true,
    elapsedMs: 1,
  };
}

function fakeNative() {
  const calls: Array<{ needSign?: boolean | null; mode?: number | null; cmd: string }> = [];
  const native: NativePort = {
    sendPacket: async (sessionId, cmd, _body, needSign, mode) => {
      void sessionId;
      calls.push({ cmd, needSign, mode });
      return new Uint8Array(0);
    },
    sendOidbPacket: async () => new Uint8Array(0),
  };
  return { native, calls };
}

async function tempRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'weqbot-sign-runtime-'));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('WeqBot 会话绑定：首包内置、扫描后立即生效、解绑后未绑定抛错', async () => {
  const root = await tempRoot();
  try {
    const wrapper = join(root, 'wrapper.node');
    await writeFile(wrapper, 'bot wrapper content');
    const calls: Array<{ wrapperPath: string; target: string; resolve: (value: unknown) => void }> =
      [];
    const scanSignList = (wrapperPath: string, target: string) =>
      new Promise<SignListScanResult>((resolve) => {
        calls.push({
          wrapperPath,
          target,
          resolve: resolve as (value: unknown) => void,
        });
      });
    const native = { ...fakeNative().native, scanSignList };
    const runtime = getBotSignRuntime(
      { account: { uin: '10001' }, signPolicy: { cacheDir: root } },
      silentLogger,
    );
    const fake = fakeNative();
    runtime.bindSession(1, wrapper, native);

    await sendPacket(fake.native, 1, 'MessageSvc.PbSendMsg', new Uint8Array());
    await sendPacket(fake.native, 1, 'Synthetic.BotSigned', new Uint8Array());
    assert.equal(fake.calls[0]?.needSign, true);
    assert.equal(fake.calls[1]?.needSign, false);
    await waitFor(() => calls.length === 1);

    // 100 个并发请求共享一次扫描；扫描完成前都按内置表立即返回。
    await Promise.all(
      Array.from({ length: 100 }, () =>
        sendPacket(fake.native, 1, 'Synthetic.BotSigned', new Uint8Array()),
      ),
    );
    assert.equal(calls.length, 1);
    calls[0]!.resolve(await resultFor(wrapper, calls[0]!.target, ['Synthetic.BotSigned']));
    await runtime.whenIdle();

    fake.calls.length = 0;
    await sendPacket(fake.native, 1, 'Synthetic.BotSigned', new Uint8Array());
    await sendPacket(fake.native, 1, 'MessageSvc.PbSendMsg', new Uint8Array());
    assert.equal(fake.calls[0]?.needSign, true);
    assert.equal(fake.calls[0]?.mode, 3);
    assert.equal(fake.calls[1]?.needSign, false);

    runtime.unbindSession(1);
    await assert.rejects(
      () => sendPacket(fake.native, 1, 'Synthetic.BotSigned', new Uint8Array()),
      /尚未绑定签名策略/,
    );
  } finally {
    resetBotSignRuntimeForTests();
    await rm(root, { recursive: true, force: true });
  }
});

test('WeqBot 多会话隔离与旧 native 回退内置表', async () => {
  const root = await tempRoot();
  try {
    const wrapperA = join(root, 'a.node');
    const wrapperB = join(root, 'b.node');
    await writeFile(wrapperA, 'wrapper A');
    await writeFile(wrapperB, 'wrapper B');
    const scanned: Array<{
      wrapperPath: string;
      target: string;
      resolve: (value: unknown) => void;
    }> = [];
    const scanSignList = (wrapperPath: string, target: string) =>
      new Promise<SignListScanResult>((resolve) => {
        scanned.push({
          wrapperPath,
          target,
          resolve: resolve as (value: unknown) => void,
        });
      });
    const native = { ...fakeNative().native, scanSignList };
    const runtime = getBotSignRuntime(
      { account: { uin: '10001' }, signPolicy: { cacheDir: root } },
      silentLogger,
    );
    runtime.bindSession(11, wrapperA, native);
    runtime.bindSession(12, wrapperB, native);
    const deadline = Date.now() + 2_000;
    while (scanned.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(scanned.length, 2);
    for (const call of scanned) {
      const mode3 = call.wrapperPath === wrapperA ? ['Synthetic.OnlyA'] : ['Synthetic.OnlyB'];
      call.resolve(await resultFor(call.wrapperPath, call.target, mode3));
    }
    await runtime.whenIdle();
    const fake = fakeNative();
    await sendPacket(fake.native, 11, 'Synthetic.OnlyA', new Uint8Array());
    await sendPacket(fake.native, 11, 'Synthetic.OnlyB', new Uint8Array());
    assert.equal(fake.calls[0]?.needSign, true);
    assert.equal(fake.calls[1]?.needSign, false);

    // 旧 native 没有 scanSignList：只同步绑定内置表，不崩溃也不扫描。
    const oldNative = fakeNative().native;
    runtime.bindSession(13, wrapperA, oldNative);
    const oldFake = fakeNative();
    await sendPacket(oldFake.native, 13, 'MessageSvc.PbSendMsg', new Uint8Array());
    assert.equal(oldFake.calls[0]?.needSign, true);
  } finally {
    resetBotSignRuntimeForTests();
    await rm(root, { recursive: true, force: true });
  }
});
