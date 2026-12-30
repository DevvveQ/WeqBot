/**
 * 签名登记审计：给「这个平台还需要实测哪些命令」一个机器可查的答案。
 *
 * 三个概念严格分开：
 *   - 注册目录（`sign-registration.ts`）：命令是否显式登记；
 *   - 实测证据（本文件的 `MEASURED_COMMANDS`）：是否真机 probe 过；
 *   - 实际签名判定（`sign-snapshot.ts`）：读当前完整快照 / 同端内置表。
 *
 * 本文件只汇总审计信息，`needsSign/mode` 直接复用内置完整快照，不复制平台规则。
 */

import {
  isRegisteredSignCommand,
  SIGN_REGISTRATIONS,
  UNCONFIRMED_SIGN_COMMANDS,
} from './sign-registration';
import { getBuiltinSignSnapshot, legacyTargetForRuntime } from './sign-snapshot';
import { platformOfSignTarget, type ResolvedSign, type SignTarget } from './sign-types';

export type Platform = NodeJS.Platform;

/**
 * 每条规则的证据等级。
 *
 * Linux 于 2026-11-13、Windows / macOS 于 2026-11-14 各有一批真机观测，
 * Windows / Linux 于 2026-12-27 全量补测，macOS 于 2026-12-28 全量补测；
 * 当前三个平台的待测清单均已清空。签名自验（P4.0）已取消，所以
 * `inferred` 不是待办，只是「这个结论来自别的平台」的事实标注；`missing`
 * 仍然是问题（运行时静默不签），新命令必须补登记。
 */
export interface SignEvidence {
  linux: 'measured' | 'inferred' | 'none';
  win32: 'measured' | 'inferred' | 'none';
  darwin: 'measured' | 'inferred' | 'none';
}

/**
 * 已知的实测覆盖范围（手工维护，与 TODO 的实测记录同源）。
 *
 * 新增实测后在这里登记 —— 这是**唯一**需要人工更新的地方，其余都由
 * `auditSignRules()` 推导。日期写进注释，便于判断结论是否过期。
 */
export const MEASURED_COMMANDS: Readonly<Record<string, ReadonlyArray<keyof SignEvidence>>> = {
  // 2026-11-13 Linux（QQ 3.2.35-54395），probe-sign 真机观测。
  // 同一命令若后来又补测了别的平台，把该平台追加进同一个数组，不要重复建 key。
  // Windows 于 2026-12-27（QQ 9.9.37-54395）、macOS 于 2026-12-28（QQ 7.0.0-52194）
  // 全量补测，下列条目均已补上 'win32' / 'darwin'。
  'OidbSvcTrpcTcp.0xfd4_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xfe5_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xfe7_3': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xfe7_4': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xfe1_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x126b_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x912e_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x912f_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xd69_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xd72_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9154_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9155_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x496_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x990_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93d2_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9407_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9427_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9164_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9c1c_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x904_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xef0_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf00_3': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x8fc_3': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x8a0_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1096_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x89a_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x89a_15': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1253_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x8a7_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x967c_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x967d_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x967e_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1097_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d6_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d6_3': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d8_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x102a_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x102a_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x7e5_104': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x7ed_12': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9067_202': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xcd4_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xcde_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x112e_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xe07_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xdc2_34': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x112a_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1124_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1125_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1126_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x5d6_6': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x5d6_19': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x10c0_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x10c8_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9082_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9083_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9084_1': ['linux'],
  'OidbSvcTrpcTcp.0xed3_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf51_1': ['darwin'],
  'OidbSvcTrpcTcp.0xeb7_1': ['linux', 'win32', 'darwin'],

  // 2026-11-14 Windows（QQ 9.9.35）/ macOS 双端 probe-sign 真机观测，全部不签名。
  // 这批原先只在 UNCONFIRMED_SIGN_COMMANDS 里挂着「未实测」，运行时静默按不签名
  // 发包；实测确认后才敢写成 SIGN_RULES 的 sign: 'none'。Linux 于 2026-12-26
  // 在 QQ 3.2.36-55723 上复测（占位正文），同样全部不签名。
  'MQUpdateSvc_com_qq_ti.web.OidbSvc.0xeb1_1': ['linux', 'win32', 'darwin'],
  'OidbSvc.0x4ff_9_IMCore': ['linux', 'win32', 'darwin'],
  'OidbSvc.0xcf4': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x10eb_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1290_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1291_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x1292_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x5d6_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x5d6_18': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d6_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf90_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf90_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf90_3': ['linux', 'win32', 'darwin'],
  'pttTrans.TransC2CPttReq': ['linux', 'win32', 'darwin'],
  'pttTrans.TransGroupPttReq': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.av_appsvr.AvAppsvr.SsoAcceptInvite': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoDeleteUser': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoEnterRoom': ['linux', 'win32', 'darwin'],
  // 这两条 Linux 侧早前已实测（见上），三端证据齐全。
  'OidbSvcTrpcTcp.0x1255_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xf16_1': ['linux', 'win32', 'darwin'],

  // 2026-11-15/16 三端 probe-sign 实测，P8 新增的 8 条命令。
  // Linux QQ 3.2.35-54395 / Windows QQ 9.9.35-52892 / macOS（与 Windows 一致）。
  // 正对照 `0x88d_0` 通过（它自己签名），命中、0 丢帧 —— 因此「无 tag 24」是真的
  // 不签名。⚠️ 正文是占位：签名决策看命令字，但真实业务正文未验收。
  'OidbSvcTrpcTcp.0x88d_0': ['linux', 'win32', 'darwin'], // 三端都签
  'OidbSvcTrpcTcp.0x929d_0': ['linux', 'win32', 'darwin'], // 不签
  'OidbSvcTrpcTcp.0x6d9_0': ['linux', 'win32', 'darwin'], // 不签
  'OidbSvcTrpcTcp.0x93d4_1': ['linux', 'win32', 'darwin'], // 不签
  'OidbSvcTrpcTcp.0x12a9_200': ['linux', 'win32', 'darwin'], // Linux 不签 / Windows、macOS 签
  'OidbSvcTrpcTcp.0x9060_3': ['linux', 'win32', 'darwin'], // 不签
  'LightAppSvc.mini_app_share.AdaptShareInfo': ['linux', 'win32', 'darwin'], // 不签
  'MQUpdateSvc_com_qq_ti.web.OidbSvc.0xe17_0': ['linux', 'win32', 'darwin'], // 不签

  // ─── 2026-12-27 Windows / Linux、2026-12-28 macOS 全量补测（WeQ `scripts/probe-sign.ts`）──
  // Windows（QQ 9.9.37-54395）：正对照 `0x88d_0` 通过（sign=28），156 条命中、
  // 0 丢帧、0 解析错误。Linux（QQ 3.2.36-55723）：正对照 `0x88d_0` 通过
  // （sign=48），98 条命中、0 丢帧、0 解析错误；其中 `0x89a_8` 实测不签名，
  // 已同步修正平台策略。macOS（QQ 7.0.0-52194）：正对照 `0x88d_0` 通过
  // （sign=28），156 条命中、0 丢帧、0 解析错误；实测修正 `0x116c_1`、`0xfe7_4`
  // 在 macOS 签名、`0x89a_8` 不签名。正文为占位：签名结论看命令字，真实业务
  // 正文成功率未验收。下列命令含 8 条原挂在 UNCONFIRMED_SIGN_COMMANDS 的入口。
  'Faceroam.OpReq': ['linux', 'win32', 'darwin'],
  'Groupeffect.commop': ['linux', 'win32', 'darwin'],
  'HttpConn.0x6ff_501': ['linux', 'win32', 'darwin'],
  'ImgStore.BDHExpressionRoam': ['linux', 'win32', 'darwin'],
  'LongConn.OffPicUp': ['linux', 'win32', 'darwin'],
  'MessageSvc.PbSendMsg': ['linux', 'win32', 'darwin'],
  'OidbSvc.0x42d_4': ['linux', 'win32', 'darwin'],
  'OidbSvc.0x480_9_IMCore': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x10c0_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x10c8_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x113b_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x116c_1': ['linux', 'win32', 'darwin'],
  // 2026-12-29 实测：Windows（9.9.37-54395）不签名，macOS（7.0.6-55723）常规签名（28B）；Linux 待补测。
  'OidbSvcTrpcTcp.0x116d_1': ['win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11c4_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11c5_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11e9_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11e9_200': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11ea_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11ea_200': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x11ec_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x126d_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x126d_200': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x126e_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x126e_200': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x12a9_100': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x12a9_103': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x12b6_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d6_4': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d6_5': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d7_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d7_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d7_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d8_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d8_3': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x6d9_4': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x88d_110': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x89a_8': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x8b7_5': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x8fc_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x902e_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x902f_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9082_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9130_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x91c0_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x921b_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x929b_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93cf_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93d0_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93d1_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93d3_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93d7_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x93db_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9436_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9437_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9474_0': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0x9c8b_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xa80_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xb5d_44': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xe37_1200': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xe37_1700': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xe37_800': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xeac_1': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xeac_2': ['linux', 'win32', 'darwin'],
  'OidbSvcTrpcTcp.0xfe1_3': ['linux', 'win32', 'darwin'],
  'QQLBSShareSvc.report_location': ['linux', 'win32', 'darwin'],
  'QQLBSShareSvc.room_operation': ['linux', 'win32', 'darwin'],
  'QQLBSShareSvc.room_query': ['linux', 'win32', 'darwin'],
  'QunAlbum.trpc.qzone.webapp_qun_feeds.FeedsReader.GetQunFeedDetail': ['linux', 'win32', 'darwin'],
  'QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.DeleteMedias': ['linux', 'win32', 'darwin'],
  'QunAlbum.trpc.qzone.webapp_qun_media.QunMedia.GetMediaList': ['linux', 'win32', 'darwin'],
  'QunAlbum.trpc.qzone.webapp_qun_operation.FeedsWriter.DoQunComment': ['linux', 'win32', 'darwin'],
  'QunAlbum.trpc.qzone.webapp_qun_operation.FeedsWriter.DoQunLike': ['linux', 'win32', 'darwin'],
  'QzoneV4Service.trpc.qzone.feeds_reader.FeedsReader.GetFeedDetail': ['linux', 'win32', 'darwin'],
  'StatSvc.SetBusinessInfo': ['linux', 'win32', 'darwin'],
  'StatSvc.SyncBusinessInfo': ['linux', 'win32', 'darwin'],
  'scupdate.handle': ['linux', 'win32', 'darwin'],
  'trpc.group.long_msg_interface.MsgService.SsoRecvLongMsg': ['linux', 'win32', 'darwin'],
  'trpc.group.long_msg_interface.MsgService.SsoSendLongMsg': ['linux', 'win32', 'darwin'],
  'trpc.msg.msg_svc.MsgService.SsoC2CRecallMsg': ['linux', 'win32', 'darwin'],
  'trpc.msg.msg_svc.MsgService.SsoGroupRecallMsg': ['linux', 'win32', 'darwin'],
  'trpc.msg.msg_svc.MsgService.SsoReadedReport': ['linux', 'win32', 'darwin'],
  'trpc.msg.register_proxy.RegisterProxy.SsoGetC2cMsg': ['linux', 'win32', 'darwin'],
  'trpc.msg.register_proxy.RegisterProxy.SsoGetGroupMsg': ['linux', 'win32', 'darwin'],
  // 2026-12-31 Windows 真机以默认不签名发包实测通过（添加有效红包封面 / 查询已有封面）。
  'trpc.qpay.red_pack_skin.Skin.SsoAddSkin': ['win32'],
  'trpc.qpay.red_pack_skin.Skin.SsoGetSkinInfo': ['linux', 'win32', 'darwin'],
  'trpc.qpay.red_pack_skin.Skin.SsoGetUserSkin': ['win32'],
  'trpc.qq_lbs.qq_lbs_ark.LocationArk.SsoSendMessage': ['linux', 'win32', 'darwin'],
  'trpc.qq_new_tech.status_svc.StatusService.SetStatus': ['linux', 'win32', 'darwin'],
  'trpc.qq_sports.user_server.CommInfo.SsoUserStep': ['linux', 'win32', 'darwin'],
  'trpc.qqhb.hbpanel.Hongbao.SsoGetToken': ['linux', 'win32', 'darwin'],
  'trpc.qqhb.qqhb_proxy.Handler.sso_handle': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.av_appsvr.AvAppsvr.SsoCreateRoom': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.av_appsvr.AvAppsvr.SsoInviteUser': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.av_appsvr.AvAppsvr.SsoLogOut': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoCreateRoom': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoInviteRoom': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoMultiTerminalSync': ['linux', 'win32', 'darwin'],
  'trpc.qqrtc.mav_appsvr.MavAppsvr.SsoQueryRoom': ['linux', 'win32', 'darwin'],
  'trpc.qqva.gift_midground_panel.GiftMidgroundPanel.SsoGetSceneItem': ['linux', 'win32', 'darwin'],
  'trpc.qqva.qc_userinfo_server.QcUserinfoServer.SsoGetUserOrFriendUsing': [
    'linux',
    'win32',
    'darwin',
  ],
  'yundong_report.steps': ['linux', 'win32', 'darwin'],
};

export interface SignAuditEntry {
  /** wire 命令。 */
  command: string;
  /** 是否在注册目录中登记（只用于审计，不影响自动查表）。 */
  registered: boolean;
  /** 当前平台内置完整表给出的判定。 */
  needsSign: boolean;
  /** 当前平台内置完整表给出的 VM mode。 */
  mode: 2 | 3;
  /** 证据等级。 */
  evidence: 'measured' | 'inferred' | 'none';
  /** 优先级：`missing` 最危险（未登记或静默不签）。 */
  priority: 'missing' | 'inferred';
}

export interface SignAuditOptions {
  /** 待审计的命令；不传则审计注册目录 + 待确认 + 该端内置表全集。 */
  commands?: readonly string[];
  platform?: Platform;
  /** 显式五端目标；不传时按平台兼容映射选择内置表。 */
  target?: SignTarget;
}

function evidenceFor(command: string, platform: Platform): SignAuditEntry['evidence'] {
  const measured = Object.hasOwn(MEASURED_COMMANDS, command)
    ? MEASURED_COMMANDS[command]
    : undefined;
  if (Array.isArray(measured) && measured.includes(platform as keyof SignEvidence)) {
    return 'measured';
  }
  return isRegisteredSignCommand(command) || Object.hasOwn(UNCONFIRMED_SIGN_COMMANDS, command)
    ? 'inferred'
    : 'none';
}

function defaultAuditCommands(target: SignTarget): string[] {
  const snapshot = getBuiltinSignSnapshot(target);
  return [
    ...new Set([
      ...Object.keys(SIGN_REGISTRATIONS),
      ...Object.keys(UNCONFIRMED_SIGN_COMMANDS),
      ...snapshot.mode2,
      ...snapshot.mode3,
    ]),
  ].sort();
}

/**
 * 生成某平台的待审计清单。
 *
 * 实际 `needsSign/mode` 直接取自内置完整快照，不再在审计模块重复一份平台规则。
 */
export function auditSignRules(options: SignAuditOptions = {}): SignAuditEntry[] {
  if (options.platform !== undefined && options.target !== undefined) {
    const targetPlatform = platformOfSignTarget(options.target);
    if (targetPlatform !== options.platform) {
      throw new Error(
        `审计平台与 target 冲突：platform=${options.platform}，target=${options.target}（${targetPlatform}）`,
      );
    }
  }
  const platform =
    options.platform ??
    (options.target !== undefined ? platformOfSignTarget(options.target) : process.platform);
  const target = options.target ?? legacyTargetForRuntime(platform);
  const commands = options.commands ?? defaultAuditCommands(target);
  const snapshot = getBuiltinSignSnapshot(target);

  const entries: SignAuditEntry[] = [];
  for (const command of commands) {
    const evidence = evidenceFor(command, platform);
    if (evidence === 'measured') continue;
    const resolved: ResolvedSign = snapshot.resolve(command);
    entries.push({
      command,
      registered: isRegisteredSignCommand(command),
      needsSign: resolved.needSign,
      mode: resolved.mode,
      evidence,
      priority: evidence === 'none' ? 'missing' : 'inferred',
    });
  }

  return entries.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority === 'missing' ? -1 : 1;
    return left.command.localeCompare(right.command);
  });
}

/** 人类可读的清单（CLI 输出用）。 */
export function formatSignAudit(entries: readonly SignAuditEntry[], platform: Platform): string {
  const missing = entries.filter((entry) => entry.priority === 'missing');
  const inferred = entries.filter((entry) => entry.priority === 'inferred');
  const lines: string[] = [
    `签名实测清单（${platform}）`,
    `  未登记 / 无证据（优先处理）：${missing.length} 条`,
    `  有登记但本平台未实测（结论来自表/推断）：${inferred.length} 条`,
    '',
  ];

  if (missing.length > 0) {
    lines.push('## 未登记 / 无证据');
    for (const entry of missing) lines.push(`  ${entry.command}`);
    lines.push('');
  }
  if (inferred.length > 0) {
    lines.push('## 本平台未实测');
    for (const entry of inferred) {
      const needsSign = entry.needsSign ? `需要签名(mode=${entry.mode})` : '不签名';
      lines.push(`  ${entry.command.padEnd(46)} 当前表判定：${needsSign}`);
    }
  }
  return lines.join('\n');
}
