/** QQ 幸运字符日抽取额度用尽时的提示；群聊与私聊接口共用。 */
export const LUCKY_WORD_DAILY_LIMIT_MESSAGE = '今日抽取次数已用完，请明天再试。';

/** 识别 QQ 幸运字符接口返回的每日次数上限文案。 */
export function isLuckyWordDailyLimitMessage(message: string): boolean {
  return /over\s+svip\s+max\s+times/i.test(message);
}
