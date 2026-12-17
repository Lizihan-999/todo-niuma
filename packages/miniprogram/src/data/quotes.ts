/** 逾期语录 */
export const overdueQuotes = [
  '时间不等人，牛马也别等了',
  '逾期一时爽，一直逾期一直慌',
  '赶紧补上，别让未来的自己骂人',
  '拖延的活不会自己消失',
  '逾期不代表失败，放弃才是',
] as const;

/** 登录安慰语 */
export const loginComfortQuotes = [
  '深呼吸，再来一次',
  '牛马不怕跌倒，怕的是不爬起来',
  '稳住，我们能赢',
  '打字的手不要抖',
] as const;

/** 欢迎语 */
export const welcomeQuotes = [
  '欢迎回来，继续搬砖！🧱',
  '牛马归位，今天也要加油！💪',
  '打卡成功，开干！🔨',
  '回来啦，你的活在等你 📦',
] as const;

/** 完成鼓励语 */
export const completionQuotes = [
  '又干完一个活，牛马威武！🎉',
  '完美收工，给自己鼓个掌 👏',
  '效率杠杠的，继续冲！🚀',
  '这条活已被优雅地干掉 ✨',
] as const;

export function pickRandom<T>(quotes: readonly T[]): T {
  return quotes[Math.floor(Math.random() * quotes.length)];
}
