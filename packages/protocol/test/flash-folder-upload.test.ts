import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decode, encode } from '../src/protobuf';
import { ApplyFileset } from '../src/oidb/flashtransfer/apply-fileset';
import { ApplyUpload } from '../src/oidb/flashtransfer/apply-upload';
import { CommitFile } from '../src/oidb/flashtransfer/commit-file';
import { PrepareUpload } from '../src/oidb/flashtransfer/prepare-upload';
import { uploadFlashThumbnail } from '../src/oidb/flashtransfer/upload';
import {
  commitFlashFileset,
  createFlashFileset,
  uploadFlashMainFiles,
} from '../src/oidb/flashtransfer/upload';

const FILESET = '82b28f9e-80a6-44e0-b36f-a596b7722856';
const FILESET_REF = new Uint8Array([0x0a, 0x02, 0x01, 0x02]);
const PID = 4321;

function tinyPng(): Buffer {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from([0x00, 0x00, 0x00, 0x0d]),
    Buffer.from('IHDR', 'ascii'),
    Buffer.from([0x00, 0x00, 0x01, 0x00]),
    Buffer.from([0x00, 0x00, 0x01, 0x00]),
    Buffer.from([0x08, 0x06, 0x00, 0x00, 0x00]),
    Buffer.from([0, 0, 0, 0]),
  ]);
}

function fakeNative() {
  const calls: Array<{ command: number; subCommand: number; body: Uint8Array }> = [];
  return {
    calls,
    sendOidbPacket: async (
      _pid: number,
      command: number,
      subCommand: number,
      body: Buffer,
    ): Promise<Buffer> => {
      calls.push({ command, subCommand, body: new Uint8Array(body) });
      if (command === 0x93cf) {
        return Buffer.from(
          encode(ApplyFileset.respSchema, {
            filesetUuid: FILESET,
            uploadKey: FILESET,
            uploadUrl: 'https://qfile.qq.com/q/WzsaK4hI6y',
            expire: 1805815369,
            ttl: 7776000,
          }),
        );
      }
      if (command === 0x12a9 && subCommand === 100) {
        return Buffer.from(
          encode(PrepareUpload.respSchema, {
            upload: {
              msgInfo: {
                msgInfoBody: [
                  {
                    index: {
                      fileUuid: `file-id-${calls.length}`,
                      storeId: 1,
                      uploadTime: 1800000000,
                      ttl: 8985599,
                    },
                    fileExist: true,
                  },
                ],
              },
            },
          }),
        );
      }
      if (command === 0x12a9 && subCommand === 103) {
        return Buffer.from(
          encode(ApplyUpload.respSchema, { payload: { filesetWrap: FILESET_REF } }),
        );
      }
      return Buffer.alloc(0);
    },
  };
}

test('闪传嵌套文件夹：目录只进 commit，文件序号沿用全局序号，90 天有效期写 wire', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-flash-folder-'));
  try {
    const png = join(dir, '666send_caidan_hand.png');
    const png2 = join(dir, '666send_caidan_hand6.png');
    const json = join(dir, 'bgls.json');
    const xls = join(dir, '教学任务列表.xls');
    const cover = join(dir, 'cover.png');
    await writeFile(png, Buffer.alloc(3678, 1));
    await writeFile(png2, Buffer.alloc(3298, 2));
    await writeFile(json, Buffer.alloc(3016, 3));
    await writeFile(xls, Buffer.alloc(4412416, 4));
    await writeFile(cover, tinyPng());

    const nt = fakeNative();
    const pending = await createFlashFileset(
      nt,
      PID,
      [
        { path: png, relativePath: '666_caidan/666send_caidan_hand.png' },
        { path: png2, relativePath: '666_caidan/666send_caidan_hand6.png' },
        { path: json, relativePath: 'test2/bgls.json' },
        { path: xls, relativePath: 'test2/test3/教学任务列表.xls' },
      ],
      {
        name: 'test1',
        thumbPath: cover,
        validitySeconds: 90 * 86400,
        uploader: { uin: '10001', nickname: 'H3CoF6', uid: 'u_test' },
      },
    );

    assert.equal(pending.items.length, 7);

    const applyReq = decode(
      ApplyFileset.reqSchema,
      nt.calls.find((call) => call.command === 0x93cf)!.body,
    ) as {
      fileInfo: { fileName: string; fileSize: bigint; fileCount: number; field16: number };
      validitySeconds: number;
    };
    assert.equal(applyReq.fileInfo.fileName, 'test1');
    assert.equal(Number(applyReq.fileInfo.fileSize), 4422408);
    assert.equal(applyReq.fileInfo.fileCount, 4);
    assert.equal(applyReq.fileInfo.field16, 2);
    assert.equal(applyReq.validitySeconds, 7776000);

    await commitFlashFileset(nt, PID, pending);
    await uploadFlashThumbnail(nt, PID, pending);
    await uploadFlashMainFiles(nt, PID, pending);

    const commitReq = decode(
      CommitFile.reqSchema,
      nt.calls.find((call) => call.command === 0x93d0)!.body,
    ) as {
      filesetUuid: string;
      commitInfo: Array<{
        fileUuid: string;
        field3: number;
        field4: string;
        field5: number;
        field6: number;
        formatCode: number;
        fileName: string;
        origName: string;
        fileSize: number | bigint;
        field12: number;
        field24: string;
      }>;
    };
    assert.equal(commitReq.filesetUuid, FILESET);
    assert.equal(commitReq.commitInfo.length, 7);
    const entries = commitReq.commitInfo;
    assert.deepEqual(
      entries.map((entry) => ({
        index: entry.field6,
        name: entry.fileName,
        dir: entry.field3 === 1,
        format: entry.formatCode,
        depth: entry.field5,
        size: Number(entry.fileSize),
        children: entry.field12,
        chain: entry.field24,
      })),
      [
        {
          index: 1,
          name: '666_caidan',
          dir: true,
          format: 25,
          depth: 1,
          size: 6976,
          children: 2,
          chain: '',
        },
        {
          index: 2,
          name: 'test2',
          dir: true,
          format: 25,
          depth: 1,
          size: 4415432,
          children: 2,
          chain: '',
        },
        {
          index: 3,
          name: '666send_caidan_hand.png',
          dir: false,
          format: 26,
          depth: 2,
          size: 3678,
          children: 0,
          chain: '1_',
        },
        {
          index: 4,
          name: '666send_caidan_hand6.png',
          dir: false,
          format: 26,
          depth: 2,
          size: 3298,
          children: 0,
          chain: '1_',
        },
        {
          index: 5,
          name: 'bgls.json',
          dir: false,
          format: 11,
          depth: 2,
          size: 3016,
          children: 0,
          chain: '2_',
        },
        {
          index: 6,
          name: 'test3',
          dir: true,
          format: 25,
          depth: 2,
          size: 4412416,
          children: 1,
          chain: '2_',
        },
        {
          index: 7,
          name: '教学任务列表.xls',
          dir: false,
          format: 6,
          depth: 3,
          size: 4412416,
          children: 0,
          chain: '2_6_',
        },
      ],
    );
    // 父目录 UUID 接线：目录条目 f4 为空，子项指向各自的直接父目录。
    assert.equal(entries[0]!.field4, '');
    assert.equal(entries[1]!.field4, '');
    assert.equal(entries[2]!.field4, entries[0]!.fileUuid);
    assert.equal(entries[3]!.field4, entries[0]!.fileUuid);
    assert.equal(entries[4]!.field4, entries[1]!.fileUuid);
    assert.equal(entries[5]!.field4, entries[1]!.fileUuid);
    assert.equal(entries[6]!.field4, entries[5]!.fileUuid);

    // 封面排在全部 7 个条目之后；主文件只上传 4 个，序号取全局序号 3/4/5/7。
    const prepareReqs = nt.calls
      .filter((call) => call.command === 0x12a9 && call.subCommand === 100)
      .map(
        (call) =>
          (
            decode(PrepareUpload.reqSchema, call.body) as {
              payload: {
                filesetWrap: { field4: number };
                wrapper: { fileInfo: { fileName: string } };
              };
            }
          ).payload,
      );
    assert.equal(prepareReqs.length, 5);
    const coverPrep = prepareReqs.find((payload) =>
      /_one\.png$/.test(payload.wrapper.fileInfo.fileName),
    )!;
    assert.equal(coverPrep.filesetWrap.field4, 8);
    const mainPreps = prepareReqs.filter(
      (payload) => !/_one\.png$/.test(payload.wrapper.fileInfo.fileName),
    );
    assert.deepEqual(
      mainPreps.map((payload) => payload.filesetWrap.field4).sort((a, b) => a - b),
      [3, 4, 5, 7],
    );
    assert.deepEqual(
      Object.fromEntries(
        mainPreps.map((payload) => [payload.wrapper.fileInfo.fileName, payload.filesetWrap.field4]),
      ),
      {
        '666send_caidan_hand.png': 3,
        '666send_caidan_hand6.png': 4,
        'bgls.json': 5,
        '教学任务列表.xls': 7,
      },
    );
    assert.equal(
      nt.calls.filter((call) => call.command === 0x12a9 && call.subCommand === 103).length,
      5,
    );
    assert.equal(
      nt.calls.filter((call) => call.command === 0x93d1 && call.subCommand === 1).length,
      1,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('闪传未显式指定有效期默认仍为 14 天，显式空目录也会写入 commit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'weq-flash-folder-empty-'));
  try {
    const file = join(dir, 'a.txt');
    await writeFile(file, 'hello');
    const nt = fakeNative();
    const pending = await createFlashFileset(
      nt,
      PID,
      [
        { path: file, relativePath: 'empty/sub/a.txt' },
        { path: dir, relativePath: 'empty/blank', isDirectory: true },
      ],
      { uploader: { uin: '1', nickname: 'me', uid: 'u_me' } },
    );
    const applyReq = decode(
      ApplyFileset.reqSchema,
      nt.calls.find((call) => call.command === 0x93cf)!.body,
    ) as { validitySeconds: number };
    assert.equal(applyReq.validitySeconds, 1209600);
    assert.deepEqual(
      pending.items.map((item) => ({
        name: item.fileName,
        dir: item.isDirectory,
        chain: item.pathChain,
        children: item.childCount,
      })),
      [
        { name: 'empty', dir: true, chain: '', children: 2 },
        { name: 'sub', dir: true, chain: '1_', children: 1 },
        { name: 'blank', dir: true, chain: '1_', children: 0 },
        { name: 'a.txt', dir: false, chain: '1_2_', children: 0 },
      ],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
