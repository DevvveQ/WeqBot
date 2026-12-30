/** 代理工作进程专用窄入口，不引入推送/消息完整解码树。 */
export * from './frame';
export * from './recall';

export const MSG_PUSH_COMMAND = 'trpc.msg.olpush.OlPushService.MsgPush';

export { decodeLocationReqPush } from './lbs-push';
