import type { AskMessage } from './models'

/** 小爱点播/播放类回执（多来自官方播放流程），不是对内部提问的真实回答 */
const PLAYBACK_NOISE_RE = /试听版|开通音乐会员|打开小米音箱|请欣赏|为你播放|即将播放|正在播放/

export const isPlaybackNoiseAnswer = (answer: string): boolean =>
  PLAYBACK_NOISE_RE.test(String(answer || ''))

export interface InternalAskAnswer {
  timestamp: number
  answer: string
}

/**
 * 只认发问之后产生、且提问含内部标记的最新对话记录。
 * since 是调用方维护的水位线（发问时间或上一条已消费记录），
 * 避免超时重试时把上一条旧回答当成新回答重复消费。
 */
export const selectLatestInternalAnswer = (
  messages: AskMessage[] | null | undefined,
  marker: string,
  since: number,
): InternalAskAnswer | null => {
  if (!messages || messages.length === 0) return null
  const hit = messages
    .filter(message => message.timestamp_ms > since &&
      String(message.response?.answer?.[0]?.question || '').includes(marker))
    .sort((a, b) => a.timestamp_ms - b.timestamp_ms)
    .pop()
  const answer = String(hit?.response?.answer?.[0]?.content || '').trim()
  return hit && answer ? { timestamp: hit.timestamp_ms, answer } : null
}
