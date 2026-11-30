import type { MiotPlayMode } from './types'

export interface QueueEndRecommendContext {
  autoRecommend: boolean
  hasSeed: boolean
  mode: MiotPlayMode
  index: number
  length: number
  nextIndex: number | null
}

/**
 * 队列播到末尾（含循环/随机模式下的单曲队列）时是否改用 AI 同类推荐续播。
 * 自然播完与手动“下一首/拉黑切歌”共用该判定，避免单曲点歌队列卡在“没有下一首”。
 */
export const shouldContinueWithRecommendations = (context: QueueEndRecommendContext): boolean => {
  if (!context.autoRecommend || !context.hasSeed) return false
  const atQueueEnd = context.index >= context.length - 1
  return context.nextIndex === null ||
    (atQueueEnd && (context.mode === 'loop' || context.mode === 'order')) ||
    (atQueueEnd && context.length === 1 && context.nextIndex === context.index)
}
