import assert from 'node:assert/strict';
import test from 'node:test';
import {
  NTV2_UPLOAD_REQ_TOP,
  NTV2_UPLOAD_RESP_TOP,
  UPLOAD_MSG_INFO,
  PTT_WAVEFORM,
} from '../src/highway/ntv2-schemas';
import { decodePttWaveform, buildPttWaveform } from '../src/highway/ptt-waveform';
import { decodeMessage, type RawMessageBody } from '../src/msg/decode';
import { MSG_CONTENT, PUSH_MSG_BODY, TEXT_PB_RESERVE } from '../src/msg/schemas';
import { buildSendRequest, buildSendRequestWithMedia } from '../src/msg/send';
import { buildSendElemsWithMedia } from '../src/msg/send-elements';
import { QFACE_EXTRA, ROUTING_HEAD, SEND_MESSAGE_REQUEST } from '../src/msg/send-schemas';
import { decode, encode } from '../src/protobuf';

type DecodedOutgoingBody = {
  richText?: {
    elems?: Array<
      Record<string, unknown> & {
        commonElem?: { serviceType?: number; businessType?: number; pbElem?: Uint8Array };
        replyElement?: { origMsgSeq?: number[]; origElementsRaw?: Uint8Array[] };
        text?: { str?: string; pbReserve?: Uint8Array };
      }
    >;
  };
};

test('PbSendMsg 私聊纯文本按 QQ 编码 UID 路由、零值与装扮元素', async () => {
  const params = {
    userUin: 123,
    userUid: 'u_test',
    elements: [{ kind: 'text' as const, textContent: 'hi' }],
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  };

  const requestHead = '0a0a0a081206755f746573741206080110001800';
  const plainBodyAndTail = '1a0a0a0812060a040a026869200528073202087b';
  assert.equal(
    Buffer.from(buildSendRequest(params).bytes).toString('hex'),
    `${requestHead}${plainBodyAndTail}`,
  );
  assert.equal(
    Buffer.from((await buildSendRequestWithMedia(params)).bytes).toString('hex'),
    `${requestHead}${plainBodyAndTail}`,
  );

  // 显式字体不附带默认的 flag16=0 与 bubble(id=0)，仅保留字体本身需要的字段。
  const remainingFields =
    'c80200980302a00308b00300b80300c00300b80402c00400' +
    'ca040a0800100018002000380080060012060a040a026869200528073202087b';

  // 核对字号字段 37.19.15 和 37.19.34、显式零值以及两个请求构造入口。
  for (const { dress, bodyStart, sizeField = '900200' } of [
    {
      dress: { fontId2Raw: 0x01010000 },
      bodyStart: '1a500a4e1244aa024108008801009a01397880808408',
    },
    {
      dress: { fontId2Raw: 0x00020acd, fontSizeRaw: 2000 },
      bodyStart: '1a500a4e1244aa024108008801009a013978cd9508',
      sizeField: '9002d00f',
    },
  ]) {
    const expected = `${requestHead}${bodyStart}c80100f00100f80100${sizeField}${remainingFields}`;
    const input = { ...params, dress };
    assert.equal(Buffer.from(buildSendRequest(input).bytes).toString('hex'), expected);
    const { bytes } = await buildSendRequestWithMedia(input);
    assert.equal(Buffer.from(bytes).toString('hex'), expected);
  }
});

test('经典表情 0 显式写入发送包，并在回读时保留 ID', () => {
  const { bytes } = buildSendRequest({
    userUin: 123,
    userUid: 'u_test',
    elements: [
      { kind: 'text', textContent: 'hi' },
      { kind: 'face', faceId: 0 },
      { kind: 'face', faceId: 14 },
    ],
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as RawMessageBody['body'];
  assert.deepEqual(
    body?.richText?.elems?.map((elem) => elem.face),
    [undefined, { index: 0 }, { index: 14 }],
  );
  assert.deepEqual(decodeMessage(encode(PUSH_MSG_BODY, { body })).elements, [
    { kind: 'text', textContent: 'hi' },
    { kind: 'face', faceId: 0, subType: 1 },
    { kind: 'face', faceId: 14, subType: 1 },
  ]);
});

test('回读旧发送包中的空 Elem.face 时恢复经典表情 0', () => {
  // PushMsgBody.body.richText.elems[0].face，旧编码未写 index。
  const oldFace = Buffer.from('1a060a0412021200', 'hex');
  assert.deepEqual(decodeMessage(oldFace).elements, [{ kind: 'face', faceId: 0, subType: 1 }]);
});

test('私聊文件接收回执和普通文件使用相同载荷但投影为不同元素', () => {
  const contentHead = { msgType: 529, subType: 4, c2cCmd: 4 };
  const file = { fileType: 1, fileName: 'notes.txt', fileSize: 1024n, fileUuid: 'transfer-id' };
  const decodeFile = (head: RawMessageBody['contentHead'], subcmd: number) =>
    decodeMessage(
      encode(PUSH_MSG_BODY, {
        contentHead: head,
        body: { msgContent: encode(MSG_CONTENT, { notOnlineFile: { ...file, subcmd } }) },
      }),
    ).elements[0];
  assert.deepEqual(decodeFile(contentHead, 2), {
    kind: 'grayTipFileRecv',
    subType: 10,
    fileName: 'notes.txt',
    fileSize: 1024,
    fileToken: 'transfer-id',
  });
  assert.equal(decodeFile(contentHead, 1)?.kind, 'file');
  assert.equal(decodeFile({ ...contentHead, c2cCmd: 0 }, 2)?.kind, 'file');
});

test('新版小表情与超级表情回读保留编号、外显名称和类型', () => {
  const { bytes } = buildSendRequest({
    userUin: 123,
    userUid: 'u_test',
    elements: [
      { kind: 'face', faceId: 0, smallFace: true, faceText: '/惊讶' },
      { kind: 'face', faceId: 324, smallFace: true, faceText: '/吃糖' },
      {
        kind: 'face',
        faceId: 358,
        superSticker: { packId: '1', stickerId: '33', sourceType: 2, resultId: '4', text: '/骰子' },
      },
    ],
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody;
  const faces = decodeMessage(encode(PUSH_MSG_BODY, { body })).elements;
  assert.deepEqual(faces, [
    { kind: 'face', faceId: 0, faceText: '/惊讶', subType: 2 },
    { kind: 'face', faceId: 324, faceText: '/吃糖', subType: 2 },
    { kind: 'face', faceId: 358, faceText: '/骰子', subType: 3, AniStickerId: '33', innerId: '4' },
  ]);
});

test('四枚分歧超级表情发送目录贴纸 8，并与真实收包字段对齐', () => {
  const cases = [
    { faceId: 372, packId: '6', text: '/气呼呼' },
    { faceId: 374, packId: '6', text: '/波波流泪' },
    { faceId: 377, packId: '5', text: '/嗨' },
    { faceId: 378, packId: '5', text: '/企鹅笑哭' },
  ];
  const { bytes } = buildSendRequest({
    groupId: 900001,
    elements: cases.map(({ faceId, packId, text }) => ({
      kind: 'face' as const,
      faceId,
      superSticker: { packId, stickerId: '8', stickerType: 1, text },
    })),
    clientSequence: 5,
    random: 7,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as DecodedOutgoingBody;
  const elems = (body?.richText?.elems ?? []).filter((elem) => elem.commonElem?.serviceType === 37);
  assert.equal(elems.length, cases.length);
  for (const [index, item] of cases.entries()) {
    const elem = elems[index]!;
    assert.equal(elem.commonElem?.serviceType, 37);
    assert.equal(elem.commonElem?.businessType, 1);
    const payload = decode(QFACE_EXTRA, elem.commonElem!.pbElem!);
    assert.equal(payload.packId, item.packId);
    assert.equal(payload.stickerId, '8');
    assert.equal(payload.qsid, item.faceId);
    assert.equal(payload.stickerType, 1);
    assert.equal(payload.text, item.text);
  }
  assert.deepEqual(
    decodeMessage(encode(PUSH_MSG_BODY, { body })).elements.filter((elem) => elem.kind === 'face'),
    cases.map((item) => ({
      kind: 'face',
      faceId: item.faceId,
      faceText: item.text,
      subType: 3,
      AniStickerId: '8',
      innerId: '',
      superEmojiFlag1: 1,
    })),
  );
});

test('PbSendMsg group plain text omits default dress elements unless explicitly set', async () => {
  const { bytes } = await buildSendRequestWithMedia({
    groupId: 123,
    elements: [{ kind: 'text', textContent: 'hi' }],
    clientSequence: 5,
    random: 7,
  });

  assert.equal(
    Buffer.from(bytes).toString('hex'),
    '0a041202087b12060801100018001a0a0a0812060a040a02686920052807',
  );

  const nonText = await buildSendRequestWithMedia({
    groupId: 123,
    elements: [{ kind: 'face', faceId: 14 }],
    clientSequence: 5,
    random: 7,
  });
  const nonTextBody = decode(SEND_MESSAGE_REQUEST, nonText.bytes)
    .messageBody as RawMessageBody['body'];
  assert.ok(nonTextBody?.richText?.elems?.some((elem) => elem.generalFlags));
  assert.ok(nonTextBody?.richText?.elems?.some((elem) => elem.bubble));
});

test('PbSendMsg group messages encode an increasing client sequence by default', () => {
  const params = {
    groupId: 123,
    elements: [{ kind: 'text' as const, textContent: 'hi' }],
    random: 7,
  };
  const first = buildSendRequest(params);
  const second = buildSendRequest(params);

  assert.ok(first.clientSequence > 0);
  assert.equal(second.clientSequence, first.clientSequence + 1);
  assert.equal(decode(SEND_MESSAGE_REQUEST, first.bytes).clientSequence, first.clientSequence);
  assert.equal(decode(SEND_MESSAGE_REQUEST, second.bytes).clientSequence, second.clientSequence);
});

test('引用回复编码并回读 pbReserve 中的 origMsgId / origSenderUid / origReceiverUid / origMsgIndex', () => {
  const origMsgId = (0x0100_0000n << 32n) | 123456n;
  const { bytes } = buildSendRequest({
    userUin: 123,
    userUid: 'u_peer',
    elements: [
      {
        kind: 'reply',
        origMsgSeq: 117,
        origMsgIndex: 19377,
        origMsgId,
        origSenderUin: 10001,
        origSenderUid: 'u_me',
        origReceiverUid: 'u_peer',
        origMsgTime: 1796234930,
        origElements: [{ kind: 'text', textContent: '原文' }],
      },
      { kind: 'text', textContent: '然而' },
    ],
    clientSequence: 50001,
    random: 7,
    msgFlag: 123,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as RawMessageBody['body'];
  const decoded = decodeMessage(encode(PUSH_MSG_BODY, { body }));
  assert.deepEqual(decoded.elements, [
    {
      kind: 'reply',
      origMsgSeq: 117,
      origClientSeq: 117,
      origMsgIndex: 19377,
      origMsgId,
      origSenderUin: 10001,
      origSenderUid: 'u_me',
      origReceiverUid: 'u_peer',
      origMsgTime: 1796234930,
      origElements: [{ kind: 'text', textContent: '原文' }],
    },
    { kind: 'text', textContent: '然而' },
  ]);
});

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489' +
    '0000000d4944415478da63f8cf000000040001c028d18a0000000049454e44ae426082',
  'hex',
);

// 真 JPEG（2×3），用于验证封面上传声明与字节格式一致。
const TINY_JPEG = Buffer.from(
  '/9j/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAL/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCgFICf/9k=',
  'base64',
);
const TINY_MP4 = Buffer.from('00000018667479706d703432000000006d70343269736f6d', 'hex');

function makeFastUploadNtMock() {
  const calls: Array<{ command: number; subCommand: number; body: Uint8Array }> = [];
  const resp = (video: boolean) =>
    Buffer.from(
      encode(NTV2_UPLOAD_RESP_TOP, {
        respHead: { retCode: 0 },
        upload: {
          msgInfo: {
            msgInfoBody: [
              { index: { fileUuid: 'mock-file-uuid' }, fileExist: true },
              ...(video ? [{ index: { fileUuid: 'mock-cover-uuid' }, fileExist: true }] : []),
            ],
          },
        },
      }),
    );
  const nt = {
    async sendOidbPacket(
      _sessionId: number,
      command: number,
      subCommand: number,
      body: Buffer,
    ): Promise<Buffer> {
      calls.push({ command, subCommand, body: new Uint8Array(body) });
      return resp(command === 0x11e9 || command === 0x11ea);
    },
    async sendPacket(): Promise<Buffer> {
      throw new Error('fast-upload 场景不应触发 highway 会话请求');
    },
  };
  return { nt, calls };
}

test('视频上传申请按封面实际格式声明 picFormat，私聊、群聊与泡泡共用', async () => {
  for (const [target, kind, thumb, expected, width, height] of [
    [{ userUin: 20002, userUid: 'u_friend' }, 'video', TINY_JPEG, 1000, 2, 3],
    [{ groupId: 654321 }, 'video', TINY_PNG, 1001, 1, 1],
    [
      { groupTemp: { groupUin: 654321, toUid: 'u_temp_peer' } },
      'bubbleVideo',
      undefined,
      1001,
      16,
      24,
    ],
  ] as const) {
    const { nt, calls } = makeFastUploadNtMock();
    await buildSendRequestWithMedia({
      ...target,
      elements: [{ kind, source: TINY_MP4, thumb, width: 16, height: 24, duration: 3 }],
      media: { nt, pid: 1, uin: 10001 },
      clientSequence: 5,
      random: 7,
      msgFlag: 123,
    });
    assert.equal(calls.length, 1);
    const req = decode(NTV2_UPLOAD_REQ_TOP, calls[0]!.body) as {
      upload?: { uploadInfo?: Array<{ fileInfo?: Record<string, unknown>; subFileType?: number }> };
    };
    const [video, cover] = req.upload!.uploadInfo!;
    assert.deepEqual(video!.fileInfo!.type, {
      type: 2,
      picFormat: 0,
      videoFormat: 0,
      voiceFormat: 0,
    });
    assert.equal(video!.subFileType ?? 0, 0);
    assert.deepEqual(cover!.fileInfo!.type, {
      type: 1,
      picFormat: expected,
      videoFormat: 0,
      voiceFormat: 0,
    });
    assert.equal(cover!.subFileType, 100);
    assert.equal(cover!.fileInfo!.width, width);
    assert.equal(cover!.fileInfo!.height, height);
    assert.equal(cover!.fileInfo!.time, undefined);
    assert.equal(
      String(cover!.fileInfo!.fileName).split('.').at(-1),
      expected === 1000 ? 'jpg' : 'png',
    );
  }
});

test('群临时会话图片与语音 NTV2 上传请求在 C2CUserInfo tag 3 携带 grpTmp RoutingHead', async () => {
  const { nt, calls } = makeFastUploadNtMock();
  await buildSendRequestWithMedia({
    groupTemp: { groupUin: 654321, toUid: 'u_temp_peer' },
    elements: [
      { kind: 'image', source: TINY_PNG },
      {
        kind: 'record',
        source: new Uint8Array([0x02, 0x23, 0x21, 0x53, 0x49, 0x4c, 0x4b]),
        duration: 2,
      },
    ],
    media: { nt, pid: 1, uin: 10001 },
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => [c.command, c.subCommand]),
    [
      [0x11c5, 100],
      [0x126d, 100],
    ],
  );
  for (const call of calls) {
    const req = decode(NTV2_UPLOAD_REQ_TOP, call.body) as {
      reqHead?: {
        scene?: {
          sceneType?: number;
          c2c?: { accountType?: number; targetUid?: string; routingHead?: Uint8Array };
        };
      };
    };
    const scene = req.reqHead?.scene;
    assert.equal(scene?.sceneType, 1);
    assert.equal(scene?.c2c?.accountType, 2);
    assert.equal(scene?.c2c?.targetUid, 'u_temp_peer');
    assert.ok(scene?.c2c?.routingHead && scene.c2c.routingHead.length > 0);
    const routing = decode(ROUTING_HEAD, scene.c2c.routingHead) as {
      grpTmp?: { groupUin?: bigint; toUid?: string };
    };
    assert.deepEqual(routing, {
      grpTmp: { groupUin: 654321n, toUid: 'u_temp_peer' },
    });
  }
});

test('普通好友私聊图片 NTV2 上传请求不携带 C2CUserInfo tag 3 routingHead', async () => {
  const { nt, calls } = makeFastUploadNtMock();
  await buildSendRequestWithMedia({
    userUin: 20002,
    userUid: 'u_friend',
    elements: [{ kind: 'image', source: TINY_PNG }],
    media: { nt, pid: 1, uin: 10001 },
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  });

  assert.equal(calls.length, 1);
  const req = decode(NTV2_UPLOAD_REQ_TOP, calls[0]!.body) as {
    reqHead?: { scene?: { c2c?: { targetUid?: string; routingHead?: Uint8Array } } };
  };
  assert.equal(req.reqHead?.scene?.c2c?.targetUid, 'u_friend');
  assert.equal(req.reqHead?.scene?.c2c?.routingHead, undefined);
});

test('群临时会话媒体上传缺少 tempGroupId 时在联网前直接报错', async () => {
  const { nt, calls } = makeFastUploadNtMock();
  await assert.rejects(
    () =>
      buildSendElemsWithMedia([{ kind: 'image', source: TINY_PNG }], {
        nt,
        pid: 1,
        uin: 10001,
        scene: 'group-temp',
        userUid: 'u_temp_peer',
      }),
    /tempGroupId/,
  );
  assert.equal(calls.length, 0);
});

test('引用元素支持单独裸发送并过滤无法编码的空原消息预览项', () => {
  const { bytes } = buildSendRequest({
    groupId: 123456,
    elements: [
      {
        kind: 'reply',
        origMsgSeq: 4786,
        origSenderUin: 10001,
        origMsgTime: 1766670000,
        origElements: [
          { kind: 'text', textContent: '' },
          { kind: 'text', textContent: 'hello' },
        ],
      },
    ],
    clientSequence: 9,
    random: 11,
    msgFlag: 123,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as DecodedOutgoingBody;
  const elems = body?.richText?.elems ?? [];
  // 群聊非纯文本默认在正文前写入 generalFlags 与 bubble 两个装扮元素。
  assert.equal(elems.length, 3);
  assert.ok(elems[0]?.generalFlags);
  assert.ok(elems[1]?.bubble);
  assert.equal(elems[2]?.replyElement?.origMsgSeq?.[0], 4786);
  assert.equal(elems[2]?.replyElement?.origElementsRaw?.length, 1);
});

test('群聊引用含 @ 时前置结构化占位 @ 与空格，回读精准还原且不影响纯引用和私聊', async () => {
  const { bytes } = buildSendRequest({
    groupId: 123456,
    elements: [
      {
        kind: 'reply',
        origMsgSeq: 5057,
        origSenderUin: 4017513584,
        origSenderUid: 'u_orig',
        origSenderName: '章鱼企鹅',
        origMsgTime: 1798892041,
      },
      { kind: 'at', atTargetUin: 4017513584, atTargetUid: 'u_orig', textContent: '@章鱼企鹅' },
      { kind: 'text', textContent: ' 正文' },
    ],
    clientSequence: 12,
    random: 13,
    msgFlag: 123,
  });
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as DecodedOutgoingBody;
  const elems = body?.richText?.elems ?? [];
  assert.equal(elems.length, 7);
  assert.equal(elems[2]?.replyElement?.origMsgSeq?.[0], 5057);
  assert.equal(elems[3]?.text?.str, '@章鱼企鹅');
  assert.deepEqual(decode(TEXT_PB_RESERVE, elems[3]!.text!.pbReserve!), {
    subType: 2,
    atTargetUid: 'u_orig',
  });
  assert.equal(elems[4]?.text?.str, ' ');
  assert.equal(elems[4]?.text?.pbReserve, undefined);
  assert.equal(elems[5]?.text?.str, '@章鱼企鹅');
  assert.deepEqual(decode(TEXT_PB_RESERVE, elems[5]!.text!.pbReserve!), {
    subType: 2,
    fromUin: 4017513584,
    atTargetUid: 'u_orig',
  });
  assert.equal(elems[6]?.text?.str, ' 正文');

  const decoded = decodeMessage(encode(PUSH_MSG_BODY, { body: body as RawMessageBody['body'] }));
  assert.deepEqual(decoded.elements, [
    {
      kind: 'reply',
      origMsgSeq: 5057,
      origClientSeq: 5057,
      origSenderUin: 4017513584,
      origSenderUid: 'u_orig',
      origMsgTime: 1798892041,
    },
    { kind: 'at', textContent: '@章鱼企鹅', atTargetUid: 'u_orig' },
    { kind: 'text', textContent: ' 正文' },
  ]);

  // 回复 A 并 @B（含附图走 buildSendRequestWithMedia）同样插入 A 的占位 @，回读保留 @B 与图。
  const { nt } = makeFastUploadNtMock();
  const withMedia = await buildSendRequestWithMedia({
    groupId: 123456,
    elements: [
      {
        kind: 'reply',
        origMsgSeq: 5057,
        origSenderUin: 4017513584,
        origSenderUid: 'u_orig',
        origSenderName: '原作者',
      },
      { kind: 'at', atTargetUin: 20002, atTargetUid: 'u_other', textContent: '@另一人' },
      { kind: 'image', source: TINY_PNG },
    ],
    media: { nt, pid: 1, uin: 10001 },
    clientSequence: 14,
    random: 15,
    msgFlag: 123,
  });
  const mediaBody = decode(SEND_MESSAGE_REQUEST, withMedia.bytes)
    .messageBody as DecodedOutgoingBody;
  const mediaElems = mediaBody?.richText?.elems ?? [];
  assert.equal(mediaElems[3]?.text?.str, '@原作者');
  assert.deepEqual(decode(TEXT_PB_RESERVE, mediaElems[3]!.text!.pbReserve!), {
    subType: 2,
    atTargetUid: 'u_orig',
  });
  assert.equal(mediaElems[4]?.text?.str, ' ');
  assert.equal(mediaElems[5]?.text?.str, '@另一人');

  // 群聊回复纯文本（无 @）与私聊回复不插入占位 @。
  const plainReply = decode(
    SEND_MESSAGE_REQUEST,
    buildSendRequest({
      groupId: 123456,
      elements: [
        { kind: 'reply', origMsgSeq: 5057, origSenderUin: 4017513584, origSenderUid: 'u_orig' },
        { kind: 'text', textContent: '仅文本' },
      ],
      clientSequence: 16,
      random: 17,
      msgFlag: 123,
    }).bytes,
  ).messageBody as DecodedOutgoingBody;
  assert.equal(plainReply.richText?.elems?.length, 4);
  assert.equal(plainReply.richText?.elems?.[3]?.text?.str, '仅文本');
});

// 将本机生成的上传描述回显给发送器。只在进程中走编解码，不发送音视频文件。
type UploadDescription = {
  uploadInfo: { fileInfo: Record<string, unknown> }[];
  extBizInfo?: {
    ptt?: { waveform?: Uint8Array; bytesGeneralFlags?: Uint8Array; changeVoice?: number };
  };
};
const mediaTargets = [
  { userUin: 20002, userUid: 'u_friend' },
  { groupId: 654321 },
  { groupTemp: { groupUin: 654321, toUid: 'u_temp_peer' } },
] as const;

async function mediaEcho(
  target: (typeof mediaTargets)[number],
  kind: 'record' | 'video' | 'bubbleVideo',
  duration: number,
  responseTime?: number | null,
) {
  const attempts: UploadDescription[] = [];
  const nt = {
    async sendOidbPacket(_id: number, _cmd: number, _sub: number, bytes: Uint8Array) {
      const { upload } = decode(NTV2_UPLOAD_REQ_TOP, bytes) as { upload: UploadDescription };
      attempts.push(upload);
      const msgInfoBody = upload.uploadInfo.map(({ fileInfo }, i) => {
        const info = { ...fileInfo };
        if (i === 0 && responseTime !== undefined) {
          if (responseTime === null) delete info.time;
          else info.time = responseTime;
        }
        return { index: { fileUuid: i ? 'preview' : 'main', info }, fileExist: true };
      });
      return Buffer.from(
        encode(NTV2_UPLOAD_RESP_TOP, {
          respHead: { retCode: 0 },
          upload: { msgInfo: { msgInfoBody } },
        }),
      );
    },
    async sendPacket(): Promise<Buffer> {
      throw new Error('不允许外部传输');
    },
  };
  const samples = Buffer.alloc(60);
  for (let i = 0; i < 30; i++) samples.writeInt16LE(i % 2 ? 32767 : 0, i * 2);
  const { bytes } = await buildSendRequestWithMedia({
    ...target,
    elements: [
      kind === 'record'
        ? {
            kind,
            source: Uint8Array.of(2, 35, 33),
            duration,
            waveform: { pcm: samples },
            voiceChanged: true,
          }
        : { kind, source: TINY_MP4, thumb: TINY_JPEG, width: 24, height: 32, duration },
    ],
    media: { nt, pid: 1, uin: 10001 },
    clientSequence: 5,
    random: 7,
    msgFlag: 123,
  });
  assert.equal(attempts.length, 1);
  const body = decode(SEND_MESSAGE_REQUEST, bytes).messageBody as DecodedOutgoingBody;
  const encoded = body?.richText?.elems?.find((e) => e.commonElem?.serviceType === 48)?.commonElem;
  assert.ok(encoded?.pbElem);
  const info = decode(UPLOAD_MSG_INFO, encoded.pbElem) as {
    extBizInfo?: UploadDescription['extBizInfo'];
    msgInfoBody: { index: { info: { time?: number } } }[];
  };
  const decoded = decodeMessage(encode(PUSH_MSG_BODY, { body })).elements;
  assert.equal(decoded.length, 1);
  return { request: attempts[0]!, info, decoded: decoded[0]!, business: encoded.businessType };
}

test('私聊、群和临时会话的语音从上传描述到最终消息和本地回读都保留时长与 30 个振幅值', async () => {
  for (const target of mediaTargets) {
    const { request, info, decoded, business } = await mediaEcho(target, 'record', 4.8);
    assert.equal(request.uploadInfo[0]!.fileInfo.time, 5);
    assert.equal(Boolean(request.extBizInfo?.ptt?.bytesGeneralFlags), 'groupId' in target);
    assert.equal(business, 22);
    const waveform = info.extBizInfo?.ptt?.waveform;
    assert.ok(waveform);
    assert.deepEqual([...waveform], [...request.extBizInfo!.ptt!.waveform!]);
    const { amplitudes, size } = decodePttWaveform(waveform);
    assert.equal(size, 30);
    assert.deepEqual(
      [...amplitudes],
      Array.from({ length: 30 }, (_, i) => (i % 2 ? 255 : 0)),
    );
    assert.equal(info.extBizInfo?.ptt?.changeVoice, 1);
    assert.equal(decoded.kind, 'ptt');
    assert.equal(decoded.fileToken, 'main');
    assert.equal(decoded.pttDuration, 5);
    assert.deepEqual(Array.from(decoded.waveform as Uint8Array), [...amplitudes]);
  }
});

test('视频与泡泡的时长只属于主片，主片尺寸和封面尺寸分开回读', async () => {
  for (const target of mediaTargets)
    for (const kind of ['video', 'bubbleVideo'] as const) {
      const { info, decoded, business } = await mediaEcho(target, kind, 6.6);
      assert.equal(business, kind === 'bubbleVideo' ? 14 : 'groupId' in target ? 21 : 11);
      assert.equal(info.msgInfoBody[0]?.index.info.time, 7);
      assert.equal(info.msgInfoBody[1]?.index.info.time, undefined);
      assert.equal(decoded.kind, kind);
      assert.equal(decoded.fileToken, 'main');
      assert.equal(decoded.videoToken, 'preview');
      assert.equal(decoded.videoDuration, 7);
      assert.deepEqual(
        [decoded.videoWidth, decoded.videoHeight, decoded.imgWidth, decoded.imgHeight],
        'groupId' in target ? [24, 32, 2, 3] : [undefined, undefined, 2, 3],
      );
    }
});

test('已知时长的短片和短语音至少显示一秒，未提供时长仍保留未知', async () => {
  for (const kind of ['record', 'video', 'bubbleVideo'] as const) {
    const short = await mediaEcho(mediaTargets[0], kind, 0.18);
    assert.equal(short.request.uploadInfo[0]?.fileInfo.time, 1);
    const unknown = await mediaEcho(mediaTargets[0], kind, 0);
    assert.equal(unknown.request.uploadInfo[0]?.fileInfo.time, undefined);
  }
});

test('回执省略时长时保留已知秒数，明确返回的秒数优先，封面始终无时长', async () => {
  for (const kind of ['record', 'video', 'bubbleVideo'] as const) {
    for (const reported of [null, 8]) {
      const { info, decoded } = await mediaEcho(mediaTargets[0], kind, 5, reported);
      assert.equal(kind === 'record' ? decoded.pttDuration : decoded.videoDuration, reported ?? 5);
      assert.equal(info.msgInfoBody[0]?.index.info.time, reported ?? 5);
      assert.equal(info.msgInfoBody[1]?.index.info.time, undefined);
    }
  }
});

test('提供损坏波形时走固定兜底，声明的振幅数量与实际字节不符不能算验证通过', () => {
  assert.throws(() =>
    decodePttWaveform(encode(PTT_WAVEFORM, { size: 31, amplitudes: new Uint8Array(6) })),
  );
  for (const bins of [0, -1, NaN, Infinity]) {
    const fallback = buildPttWaveform({ bins, wav: Uint8Array.of(1) });
    assert.equal(fallback.mocked, true);
    assert.equal(decodePttWaveform(fallback.bytes).size, 30);
  }
});
