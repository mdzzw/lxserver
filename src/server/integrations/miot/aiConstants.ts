export const AI_SONG_TYPES = [
  '儿歌',
  '流行',
  '摇滚',
  '民谣',
  '古风',
  '说唱',
  '电子',
  '爵士',
  '古典',
  '纯音乐',
  '其他',
] as const

export type MiotSongType = typeof AI_SONG_TYPES[number]

export const AI_TYPE_CACHE_TTL_MS = 30 * 24 * 3600 * 1000
/** “其他”没有区分度，只短暂缓存，避免分类偏差长期污染推荐 */
export const AI_OTHER_TYPE = '其他'
export const AI_OTHER_TYPE_CACHE_TTL_MS = 5 * 60 * 1000
/** 类型未识别时兜底推荐该类型（提示语也用它） */
export const AI_FALLBACK_TYPE = '流行'

export const getAiTypeCacheTtlMs = (type: string): number =>
  type === AI_OTHER_TYPE ? AI_OTHER_TYPE_CACHE_TTL_MS : AI_TYPE_CACHE_TTL_MS
export const AI_DAILY_LIMIT_DEFAULT = 60
export const AI_DAILY_LIMIT_MIN = 1
export const AI_DAILY_LIMIT_MAX = 200

export const normalizeAiDailyLimit = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_DAILY_LIMIT_DEFAULT
  return Math.max(AI_DAILY_LIMIT_MIN, Math.min(AI_DAILY_LIMIT_MAX, number))
}

export const AI_FAILURE_THRESHOLD_DEFAULT = 3
export const AI_FAILURE_THRESHOLD_MIN = 1
export const AI_FAILURE_THRESHOLD_MAX = 10
export const AI_FAILURE_WINDOW_DEFAULT = 10
export const AI_FAILURE_WINDOW_MIN = 1
export const AI_FAILURE_WINDOW_MAX = 60

export const normalizeAiFailureThreshold = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_FAILURE_THRESHOLD_DEFAULT
  return Math.max(AI_FAILURE_THRESHOLD_MIN, Math.min(AI_FAILURE_THRESHOLD_MAX, number))
}

export const normalizeAiFailureWindow = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_FAILURE_WINDOW_DEFAULT
  return Math.max(AI_FAILURE_WINDOW_MIN, Math.min(AI_FAILURE_WINDOW_MAX, number))
}

export const AI_CLASSIFY_TIMEOUT_DEFAULT_SEC = 25
export const AI_CLASSIFY_TIMEOUT_MIN_SEC = 5
export const AI_CLASSIFY_TIMEOUT_MAX_SEC = 60
export const AI_INTENT_TIMEOUT_DEFAULT_SEC = 8
export const AI_INTENT_TIMEOUT_MIN_SEC = 2
export const AI_INTENT_TIMEOUT_MAX_SEC = 30

export const AI_RETRY_DEFAULT = 1
export const AI_RETRY_MIN = 0
export const AI_RETRY_MAX = 5
export const AI_RETRY_DELAY_MS = 800
/** 收到播放回执说明设备还在走官方点播流程，重试前多留一点时间 */
export const AI_RETRY_NOISE_DELAY_MS = 3000
/** 收到播放回执后继续等待真实回答的宽限时间 */
export const AI_NOISE_GRACE_MS = 3000
/** 内部提问只认发问之后产生的对话记录，负偏移仅用于抵消云端时钟误差 */
export const AI_RECORD_SKEW_MS = 2000

export const normalizeAiRetryCount = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_RETRY_DEFAULT
  return Math.max(AI_RETRY_MIN, Math.min(AI_RETRY_MAX, number))
}

export const normalizeAiClassifyTimeoutSec = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_CLASSIFY_TIMEOUT_DEFAULT_SEC
  return Math.max(AI_CLASSIFY_TIMEOUT_MIN_SEC, Math.min(AI_CLASSIFY_TIMEOUT_MAX_SEC, number))
}

export const normalizeAiIntentTimeoutSec = (value: unknown): number => {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return AI_INTENT_TIMEOUT_DEFAULT_SEC
  return Math.max(AI_INTENT_TIMEOUT_MIN_SEC, Math.min(AI_INTENT_TIMEOUT_MAX_SEC, number))
}

export const AI_CLASSIFY_POLL_MS = 900
export const AI_INTENT_POLL_MS = 700

/** 内部询问前缀：语音监听据此跳过口令匹配，避免把 AI 提问当用户指令执行 */
export const AI_CLASSIFY_MARKER = '歌曲类型判断'
export const AI_INTENT_MARKER = '指令解析'
export const AI_CORRECT_MARKER = '歌名纠正'

export const isAiInternalQuery = (query: string): boolean => {
  const text = String(query || '')
  return text.includes(AI_CLASSIFY_MARKER) ||
    text.includes(AI_INTENT_MARKER) ||
    text.includes(AI_CORRECT_MARKER)
}
