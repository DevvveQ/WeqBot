import assert from 'node:assert/strict';
import test from 'node:test';
import { assessLiveMessageCompleteness, decodeMessage } from '../src/msg/decode';
import {
  FACE_COMMON_PB,
  FACE_ELEM,
  MARKDOWN_COMMON_PB,
  PIC_COMMON_PB,
  PUSH_MSG_BODY,
  REPLY_PB_RESERVE,
  RESPONSE_HEAD,
  TEXT_PB_RESERVE,
  VIDEO_COMMON_PB,
} from '../src/msg/schemas';
import { decode, encode } from '../src/protobuf';

function wrapGroupBody(elems: Record<string, unknown>[]): Uint8Array {
  return encode(PUSH_MSG_BODY, {
    responseHead: {
      fromUin: 272930246,
      fromUid: 'u_sender',
      grp: { groupUin: 849644691, memberName: '测试成员' },
    },
    contentHead: {
      msgType: 82,
      subType: 0,
      msgId: 3221622224,
      sequence: 70303,
      timestamp: 1796952353,
    },
    body: { richText: { elems } },
  });
}

function wrapC2cBody(elems: Record<string, unknown>[]): Uint8Array {
  return encode(PUSH_MSG_BODY, {
    responseHead: {
      fromUin: 123456,
      fromUid: 'u_friend',
      toUin: 1541519346,
      toUid: 'u_self',
    },
    contentHead: {
      msgType: 166,
      subType: 0,
      msgId: 99999,
      sequence: 10,
      ntMsgSeq: 26,
      timestamp: 1792517322,
    },
    body: { richText: { elems } },
  });
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

test('老式群图片 customFace(tag 8) 单独出现时提升为 pic', () => {
  const md5 = 'b28052837c690d4b362d1091cedfb874';
  const raw = wrapGroupBody([
    {
      customFace: {
        filePath: '{B2805283-7C69-0D4B-362D-1091CEDFB874}.jpg',
        fileId: 3091379690,
        md5: hexBytes(md5),
        thumbUrl: '/gchatpic_new/272930246/849644691-3091379690-MD5/198?term=255&is_origin=0',
        origUrl: '/gchatpic_new/272930246/849644691-3091379690-MD5/0?term=255&is_origin=0',
        imageType: 1001,
        width: 924,
        height: 1042,
        size: 145788,
      },
    },
    { commonElem: { serviceType: 38, businessType: 1, pbElem: new Uint8Array([8, 1]) } },
  ]);

  const decoded = decodeMessage(raw);
  assert.equal(decoded.elements.length, 1);
  assert.deepEqual(decoded.elements[0], {
    kind: 'pic',
    fileName: '{B2805283-7C69-0D4B-362D-1091CEDFB874}.jpg',
    fileSize: 145788,
    imgWidth: 924,
    imgHeight: 1042,
    imgType: 1001,
    md5Bytes: hexBytes(md5),
    fileToken: '3091379690',
    originalUrl: '/gchatpic_new/272930246/849644691-3091379690-MD5/0?term=255&is_origin=0',
    thumbnailUrl: '/gchatpic_new/272930246/849644691-3091379690-MD5/198?term=255&is_origin=0',
  });
});

test('customFace 与 commonElem(48/20) 同图双带时去重，只保留 NT 图片', () => {
  const md5 = '23cc3a147c28f2061362689e21e8c69d';
  const modernPb = encode(PIC_COMMON_PB, {
    file: {
      body: {
        info: {
          fileSize: 12345,
          md5Bytes: md5.toUpperCase(),
          fileName: `${md5.toUpperCase()}.jpg`,
          imgType: { imgType: 1001 },
          imgWidth: 800,
          imgHeight: 600,
          original: 1,
        },
        fileToken: 'nt_token_abc',
      },
      url: { originalUrl: '/download?fileid=nt_token_abc' },
    },
  });

  const raw = wrapGroupBody([
    { text: { str: '图文' } },
    {
      customFace: {
        filePath: `${md5.toUpperCase()}.jpg`,
        fileId: 12345,
        md5: hexBytes(md5),
        origUrl: '/gchatpic_new/legacy/0',
      },
    },
    { commonElem: { serviceType: 48, businessType: 20, pbElem: modernPb } },
  ]);

  const decoded = decodeMessage(raw);
  assert.equal(decoded.elements.length, 2);
  assert.equal(decoded.elements[0]?.kind, 'text');
  assert.equal(decoded.elements[1]?.kind, 'pic');
  assert.equal(decoded.elements[1]?.fileToken, 'nt_token_abc');
});

test('老式私聊图片 notOnlineImage(tag 4) 单独出现时提升为 pic', () => {
  const md5 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const raw = wrapC2cBody([
    {
      notOnlineImage: {
        filePath: 'legacy_c2c.jpg',
        fileLen: 4096,
        downloadPath: '/123456-789-AAAA',
        imgType: 1001,
        picMd5: hexBytes(md5),
        picWidth: 400,
        picHeight: 300,
        origUrl: '/offpic_new/123456/123456-789-AAAA/0?term=2',
      },
    },
  ]);

  const decoded = decodeMessage(raw);
  assert.equal(decoded.elements.length, 1);
  assert.equal(decoded.elements[0]?.kind, 'pic');
  assert.equal(decoded.elements[0]?.fileToken, '/123456-789-AAAA');
  assert.equal(decoded.elements[0]?.originalUrl, '/offpic_new/123456/123456-789-AAAA/0?term=2');
});

test('私聊视频 commonElem(48/11) 正常解为 video', () => {
  const pb = encode(VIDEO_COMMON_PB, {
    files: [
      {
        body: {
          info: {
            fileSize: 23763116,
            md5Bytes: '0da3b5015d9314ab33eda9a26ecb0231',
            contentHash: '592daf0811b8c1fc08cb592b4f940ec897b9335c',
            fileName: '0da3b5015d9314ab33eda9a26ecb0231.mp4',
            videoWidth: 1080,
            videoHeight: 1920,
            videoDuration: 7,
            original: 1,
          },
          fileToken: 'c2c_video_token',
          storeId: 1,
          uploadTime: 1792517322,
          ttl: 604800,
        },
      },
      {
        body: {
          info: {
            fileName: 'forwarded-poster.jpg',
            md5Bytes: '13f36253fb67255b36d07875fa0a814a',
            contentHash: 'ce8afce51ad2af74b068318df3a714525e62403a',
          },
          fileToken: 'c2c_cover_token',
        },
      },
    ],
  });

  const decoded = decodeMessage(
    wrapC2cBody([{ commonElem: { serviceType: 48, businessType: 11, pbElem: pb } }]),
  );
  assert.equal(decoded.elements.length, 1);
  assert.equal(decoded.elements[0]?.kind, 'video');
  assert.equal(decoded.elements[0]?.fileToken, 'c2c_video_token');
  assert.equal(decoded.elements[0]?.videoToken, 'c2c_cover_token');
  assert.equal(decoded.elements[0]?.coverFileName, 'forwarded-poster.jpg');
  assert.equal(decoded.elements[0]?.videoDuration, 7);
});

test('老式视频 videoFile(tag 19) 单独出现时提升为 video，与 commonElem 双带时去重', () => {
  const md5 = 'e8737b2aca5a91bd10e30e6462616d47';
  const legacyOnly = decodeMessage(
    wrapGroupBody([
      {
        videoFile: {
          fileUuid: 'legacy_video_uuid',
          fileMd5: hexBytes(md5),
          fileName: `${md5}.mp4`,
          fileTime: 13,
          fileSize: 4323995,
          thumbWidth: 360,
          thumbHeight: 640,
        },
      },
    ]),
  );
  assert.equal(legacyOnly.elements.length, 1);
  assert.equal(legacyOnly.elements[0]?.kind, 'video');
  assert.equal(legacyOnly.elements[0]?.fileToken, 'legacy_video_uuid');
  assert.equal(legacyOnly.elements[0]?.videoDuration, 13);
  assert.equal(legacyOnly.elements[0]?.videoWidth, 360);
  assert.equal(legacyOnly.elements[0]?.videoHeight, 640);

  const modernPb = encode(VIDEO_COMMON_PB, {
    files: [
      {
        body: {
          info: { md5Bytes: md5, fileName: `${md5}.mp4`, videoDuration: 13 },
          fileToken: 'modern_video_token',
        },
      },
    ],
  });
  const duplicated = decodeMessage(
    wrapGroupBody([
      {
        videoFile: {
          fileUuid: 'legacy_video_uuid',
          fileMd5: hexBytes(md5),
          fileName: `${md5}.mp4`,
          fileTime: 13,
        },
      },
      { commonElem: { serviceType: 48, businessType: 21, pbElem: modernPb } },
    ]),
  );
  assert.equal(duplicated.elements.length, 1);
  assert.equal(duplicated.elements[0]?.fileToken, 'modern_video_token');
});

test('单条无 fromUin 的 @ 不被误杀，紧邻同 uid 的重复 @ 正确去重', () => {
  const onlyUid = encode(TEXT_PB_RESERVE, { subType: 2, atTargetUid: 'u_target' });
  const withUin = encode(TEXT_PB_RESERVE, {
    subType: 2,
    fromUin: 12345678,
    atTargetUid: 'u_target',
  });

  const single = decodeMessage(wrapGroupBody([{ text: { str: '@sora', pbReserve: onlyUid } }]));
  assert.deepEqual(single.elements, [
    { kind: 'at', textContent: '@sora', atTargetUid: 'u_target' },
  ]);

  const dup = decodeMessage(
    wrapGroupBody([
      { text: { str: '@sora', pbReserve: onlyUid } },
      { text: { str: ' ' } },
      { text: { str: '@sora', pbReserve: withUin } },
      { text: { str: ' 你好' } },
    ]),
  );
  assert.deepEqual(dup.elements, [
    { kind: 'text', textContent: ' ' },
    { kind: 'at', textContent: '@sora', atTargetUid: 'u_target' },
    { kind: 'text', textContent: ' 你好' },
  ]);
});

test('群聊引用剥离官方结构化占位 @ 与分隔空格，保留用户真实 @ 与 @全体成员', () => {
  const replyElem = {
    replyElement: {
      origMsgSeq: [13223],
      origSenderUin: 1541519346,
      pbReserve: encode(REPLY_PB_RESERVE, { origSenderUid: 'u_orig' }),
    },
  };
  const placeholder = encode(TEXT_PB_RESERVE, { subType: 2, atTargetUid: 'u_orig' });
  const realAt = encode(TEXT_PB_RESERVE, {
    subType: 2,
    fromUin: 1541519346,
    atTargetUid: 'u_orig',
  });
  const atAll = encode(TEXT_PB_RESERVE, { subType: 1, atTargetUid: 'all' });

  // 官方 QQ 普通引用（无用户 @，且 replyElement 与占位 @ 之间隔着装扮元素）
  const plainReply = decodeMessage(
    wrapGroupBody([
      replyElem,
      { generalFlags: { widgetId: 0 } },
      { bubble: { id: 0 } },
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' ' } },
      { text: { str: '只是一句回复' } },
    ]),
  );
  assert.deepEqual(plainReply.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'text', textContent: '只是一句回复' },
  ]);

  // 官方 QQ 引用 + @原作者：去掉占位 @ 与单空格，保留真实 @ 与正文
  const replyWithAt = decodeMessage(
    wrapGroupBody([
      replyElem,
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' ' } },
      { text: { str: '@原作者', pbReserve: realAt } },
      { text: { str: ' kdl' } },
    ]),
  );
  assert.deepEqual(replyWithAt.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'at', textContent: '@原作者', atTargetUid: 'u_orig' },
    { kind: 'text', textContent: ' kdl' },
  ]);

  // 引用直接跟 @全体成员（subType=1）不被当成结构化占位剥离
  const replyWithAll = decodeMessage(
    wrapGroupBody([replyElem, { text: { str: '@全体成员', pbReserve: atAll } }]),
  );
  assert.deepEqual(replyWithAll.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'at', textContent: '@全体成员', atTargetUid: 'all' },
  ]);

  // 占位 @ 与单空格剥离后，紧随其后即便是不带 fromUin 的真实 @ 也不会被第二次误吞
  const replyWithUidOnlyUserAt = decodeMessage(
    wrapGroupBody([
      replyElem,
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' ' } },
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' 你好' } },
    ]),
  );
  assert.deepEqual(replyWithUidOnlyUserAt.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'at', textContent: '@原作者', atTargetUid: 'u_orig' },
    { kind: 'text', textContent: ' 你好' },
  ]);

  // 占位 @ 后跟两个独立空格时，仅剥离第一个分隔空格
  const replyWithTwoSpaces = decodeMessage(
    wrapGroupBody([
      replyElem,
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' ' } },
      { text: { str: ' ' } },
      { text: { str: '正文' } },
    ]),
  );
  assert.deepEqual(replyWithTwoSpaces.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'text', textContent: ' ' },
    { kind: 'text', textContent: '正文' },
  ]);

  // 私聊不触发群聊占位 @ 剥离
  const c2cReplyWithUidOnlyAt = decodeMessage(
    wrapC2cBody([replyElem, { text: { str: '@对方', pbReserve: placeholder } }]),
  );
  assert.deepEqual(c2cReplyWithUidOnlyAt.elements, [
    {
      kind: 'reply',
      origMsgSeq: 13223,
      origClientSeq: 13223,
      origSenderUin: 1541519346,
      origSenderUid: 'u_orig',
    },
    { kind: 'at', textContent: '@对方', atTargetUid: 'u_orig' },
  ]);

  // 群聊 reply 缺少 origSenderUid 时：孤立无 fromUin 的真实 @ 不被误杀；带单空格+正文的官方占位仍可剥离
  const replyNoUid = { replyElement: { origMsgSeq: [13223], origSenderUin: 1541519346 } };
  const loneUidOnlyAt = decodeMessage(
    wrapGroupBody([replyNoUid, { text: { str: '@某人', pbReserve: placeholder } }]),
  );
  assert.deepEqual(loneUidOnlyAt.elements, [
    { kind: 'reply', origMsgSeq: 13223, origClientSeq: 13223, origSenderUin: 1541519346 },
    { kind: 'at', textContent: '@某人', atTargetUid: 'u_orig' },
  ]);
  const officialNoUidReply = decodeMessage(
    wrapGroupBody([
      replyNoUid,
      { text: { str: '@原作者', pbReserve: placeholder } },
      { text: { str: ' ' } },
      { text: { str: '正文' } },
    ]),
  );
  assert.deepEqual(officialNoUidReply.elements, [
    { kind: 'reply', origMsgSeq: 13223, origClientSeq: 13223, origSenderUin: 1541519346 },
    { kind: 'text', textContent: '正文' },
  ]);
});

test('未适配的业务元素产出 unknown 占位而非静默丢弃，空 elem 忽略', () => {
  const decoded = decodeMessage(
    wrapGroupBody([
      {},
      { commonElem: { serviceType: 99, businessType: 7, pbElem: new Uint8Array([1, 2]) } },
    ]),
  );
  assert.deepEqual(decoded.elements, [
    { kind: 'unknown', elementType: 0, protocolTag: 'common:99/7' },
  ]);
});

test('闪传接收保留独立的封面 URL 和文件集身份', () => {
  const flashTransferInfo = {
    fileSetId: 'file-set',
    thumbnailName: 'thumb.png',
    fileBytes: 12,
    thumbAlt: { fileId: 'thumb-id', urlInfo: { type: 1, url: 'https://example.org/cover.png' } },
  };
  const pbElem = encode(MARKDOWN_COMMON_PB, { markdownContent: '[闪传]', flashTransferInfo });
  const decoded = decodeMessage(
    wrapGroupBody([{ commonElem: { serviceType: 45, businessType: 0, pbElem } }]),
  );
  assert.deepEqual(decoded.elements[0]?.flashTransferInfo, flashTransferInfo);
});

test('超级表情去掉紧邻的升级提示，保留手打同名文字与普通表情', () => {
  const str = '/休假了';
  const face = { faceId: 497, faceText: str, superEmojiFlag1: 1 };
  const sticker = { commonElem: { serviceType: 37, pbElem: encode(FACE_ELEM, face) } };
  const pbReserve = encode(TEXT_PB_RESERVE, {
    fallbackText: '[休假了]请使用最新版手机QQ体验新功能',
  });
  const fallback = { text: { str, pbReserve } };
  const plain = { text: { str } };
  const decoded = (elems: Record<string, unknown>[]) =>
    decodeMessage(wrapGroupBody(elems)).elements;
  assert.deepEqual(decoded([sticker, fallback]), [{ kind: 'face', subType: 3, ...face }]);
  assert.equal(decoded([sticker, plain]).length, 2);
  assert.equal(decoded([sticker, plain, fallback]).length, 3);
  assert.equal(decoded([sticker, { text: { str: '正文', pbReserve } }]).length, 2);
  const bracketStr = '[休假了]';
  const bracketFace = { faceId: 497, faceText: bracketStr, superEmojiFlag1: 1 };
  const bracketSticker = {
    commonElem: { serviceType: 37, pbElem: encode(FACE_ELEM, bracketFace) },
  };
  const bracketReserve = encode(TEXT_PB_RESERVE, {
    fallbackText: '[休假了]]请使用最新版手机QQ体验新功能',
  });
  assert.deepEqual(
    decoded([bracketSticker, { text: { str: bracketStr, pbReserve: bracketReserve } }]),
    [{ kind: 'face', subType: 3, ...bracketFace }],
  );
  assert.equal(decoded([bracketSticker, { text: { str: bracketStr } }]).length, 2);
  const emptyBracketFace = { faceId: 497, faceText: '[]', superEmojiFlag1: 1 };
  assert.equal(
    decoded([
      { commonElem: { serviceType: 37, pbElem: encode(FACE_ELEM, emptyBracketFace) } },
      {
        text: {
          str: '[]',
          pbReserve: encode(TEXT_PB_RESERVE, { fallbackText: '[]]请使用最新版手机QQ体验新功能' }),
        },
      },
    ]).length,
    2,
  );
  const noFlagFace = { faceId: 476, AniStickerId: '0', faceText: '/不是吧' };
  const noFlagReserve = encode(TEXT_PB_RESERVE, {
    fallbackText: '[不是吧]请使用最新版手机QQ体验新功能',
  });
  assert.deepEqual(
    decoded([
      { commonElem: { serviceType: 37, pbElem: encode(FACE_ELEM, noFlagFace) } },
      { text: { str: '/不是吧', pbReserve: noFlagReserve } },
    ]),
    [{ kind: 'face', subType: 3, ...noFlagFace }],
  );
  const normal = { faceId: 264, faceText: '/捂脸' };
  assert.deepEqual(
    decoded([
      { text: { str: 'dq吗' } },
      { commonElem: { serviceType: 33, pbElem: encode(FACE_COMMON_PB, normal) } },
    ]),
    [
      { kind: 'text', textContent: 'dq吗' },
      { kind: 'face', subType: 2, ...normal },
    ],
  );
  assert.equal(
    decoded([
      {
        commonElem: {
          serviceType: 33,
          pbElem: encode(FACE_COMMON_PB, { faceId: 497, faceText: str }),
        },
      },
      fallback,
    ]).length,
    2,
  );
});

test('商城表情后的同名兜底文字归并，只保留 mface；真实混合文字仍保留', () => {
  const guid = '036a748cf94e1cb2aa2c4fbb7f0e38d4';
  const mface = {
    marketFace: {
      faceName: '[端庄]',
      itemType: 6,
      faceInfo: 1,
      marketEmoticonId: hexBytes(guid),
      emojiPackId: 248897,
      subType: 2,
      encryptKey: '2f8f2e2c013ad17e',
      previewWidth: 200,
      previewHeight: 200,
    },
  };
  const decoded = (elems: Record<string, unknown>[]) =>
    decodeMessage(wrapGroupBody(elems)).elements;

  const onlyFace = decoded([mface, { text: { str: '[端庄]' } }]);
  assert.equal(onlyFace.length, 1);
  assert.equal(onlyFace[0]?.kind, 'mface');
  assert.equal(onlyFace[0]?.faceName, '[端庄]');
  assert.equal(onlyFace[0]?.emojiPackId, 248897);
  assert.equal(Buffer.from(onlyFace[0]?.marketEmoticonId as Uint8Array).toString('hex'), guid);

  for (const fallback of ['端庄', '[商城表情]', '[动画表情]']) {
    assert.equal(decoded([mface, { text: { str: fallback } }]).length, 1);
  }
  assert.equal(decoded([mface, { text: { str: '后面真的还有字' } }]).length, 2);
  assert.equal(decoded([{ text: { str: '前面' } }, mface, { text: { str: '[端庄]' } }]).length, 3);
  assert.equal(decoded([mface, mface, { text: { str: '[端庄]' } }]).length, 3);
});

test('RESPONSE_HEAD tag 3/4 解码为 fromAppId 与 fromInstId', () => {
  const bytes = encode(RESPONSE_HEAD, {
    fromUin: 10001,
    fromUid: 'u_sender',
    fromAppId: 1001,
    fromInstId: 537391628,
    toUin: 10002,
    toUid: 'u_self',
  });
  const head = decode(RESPONSE_HEAD, bytes);
  assert.equal(head.fromAppId, 1001);
  assert.equal(head.fromInstId, 537391628);
  assert.equal('type' in head, false);
  assert.equal('sigMap' in head, false);
});

test('decodeMessage 暴露 session.tempGroupUin 并提供结构化实时完整度判定', () => {
  const tempMsgBytes = encode(PUSH_MSG_BODY, {
    responseHead: {
      fromUin: 123456,
      fromUid: 'u_friend',
      toUin: 10001,
      toUid: 'u_self',
      forward: { tempGroupUin: 70001, friendName: '群友' },
    },
    contentHead: {
      msgType: 141,
      subType: 0,
      msgId: 101,
      sequence: 10,
      ntMsgSeq: 26,
      timestamp: 1792517322,
    },
    body: { richText: { elems: [{ text: { str: '临时会话消息' } }] } },
  });
  const tempDecoded = decodeMessage(tempMsgBytes);
  assert.equal(tempDecoded.session.tempGroupUin, 70001);
  assert.deepEqual(tempDecoded.liveCompleteness, { complete: true, reasons: [] });

  const normalDecoded = decodeMessage(wrapC2cBody([{ text: { str: '普通私聊' } }]));
  assert.equal(normalDecoded.session.tempGroupUin, undefined);
  assert.equal('tempGroupUin' in normalDecoded.session, false);
  assert.deepEqual(normalDecoded.liveCompleteness, { complete: true, reasons: [] });

  // 老视频缺 md5 且同消息携带新版 commonElem(48/21) → 存在去重歧义
  const modernVideoPb = encode(VIDEO_COMMON_PB, {
    files: [{ body: { info: { fileName: 'v.mp4' }, fileToken: 'tok' } }],
  });
  const ambiguousVideo = decodeMessage(
    wrapGroupBody([
      {
        videoFile: {
          fileUuid: 'legacy_uuid',
          fileName: 'v.mp4',
          fileTime: 5,
        },
      },
      { commonElem: { serviceType: 48, businessType: 21, pbElem: modernVideoPb } },
    ]),
  );
  assert.equal(ambiguousVideo.liveCompleteness.complete, false);
  assert.ok(ambiguousVideo.liveCompleteness.reasons.includes('ambiguous-video-element'));

  // 视频 commonElem(48/11) 与正文混在同一 Elem 内 → mixed-element-payload
  const mixedPayload = assessLiveMessageCompleteness({
    body: {
      richText: {
        elems: [
          {
            commonElem: { serviceType: 48, businessType: 11, pbElem: modernVideoPb },
            text: { str: 'mixed' },
          },
        ],
      },
    },
  });
  assert.equal(mixedPayload.complete, false);
  assert.ok(mixedPayload.reasons.includes('mixed-element-payload'));

  // 非文件 msgContent → unhandled-msg-content
  const unhandledContent = assessLiveMessageCompleteness({
    body: { msgContent: new Uint8Array([0x08, 0x01]) },
  });
  assert.equal(unhandledContent.complete, false);
  assert.ok(unhandledContent.reasons.includes('unhandled-msg-content'));
});
