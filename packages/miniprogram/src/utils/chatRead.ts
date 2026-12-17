/**
 * 会话「已读水位」。
 *
 * 后端 ChatSession 只有 id / title / summary / msgCount / lastActiveAt，没有 unread 字段，
 * 小程序端也没有推送通道，所以未读只能本地派生：
 * 记住每个会话最后一次被打开时的 lastActiveAt，列表里比它新就算未读。
 *
 * ISO 8601 字符串（同一时区、定长）可以直接用字典序比较大小。
 */

const STORAGE_KEY = 'niuma-chat-read';
/** 最多记多少个会话的水位，防止 storage 无限膨胀 */
const MAX_MARKS = 50;

export type ReadMarks = Record<string, string>;

export function readMarks(): ReadMarks {
  try {
    const raw: unknown = uni.getStorageSync(STORAGE_KEY);
    if (raw && typeof raw === 'object') return raw as ReadMarks;
    if (typeof raw === 'string' && raw !== '') return JSON.parse(raw) as ReadMarks;
    return {};
  } catch {
    return {};
  }
}

/** 打开会话时打卡：记下当时的 lastActiveAt */
export function markSessionRead(sessionId: string, lastActiveAt: string): void {
  if (!sessionId) return;
  try {
    const marks = readMarks();
    marks[sessionId] = lastActiveAt;
    const keys = Object.keys(marks);
    if (keys.length > MAX_MARKS) {
      for (const stale of keys.slice(0, keys.length - MAX_MARKS)) delete marks[stale];
    }
    uni.setStorageSync(STORAGE_KEY, JSON.stringify(marks));
  } catch {
    // 存储写满等小概率失败：忽略，最多下次仍显示未读
  }
}

export function isUnread(sessionId: string, lastActiveAt: string): boolean {
  if (!sessionId || !lastActiveAt) return false;
  const seen = readMarks()[sessionId];
  if (!seen) return true;
  return lastActiveAt > seen;
}

export function clearChatRead(): void {
  try {
    uni.removeStorageSync(STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}
