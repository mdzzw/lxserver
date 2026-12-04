import { AI_CORRECT_MARKER } from './aiConstants'

const UNKNOWN_EXACT_RE = /^(未知|无法判断|无法确定|不确定|不知道|查不到|不清楚)$/
const UNKNOWN_PREFIX_RE = /^(抱歉|我没听清)/

export const buildCorrectionPrompt = (query: string): string => {
  const text = String(query || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[“”"`]/g, '')
    .trim()
    .slice(0, 40)
  // play_song 与 play_artist 共用这段纠正逻辑，说法要同时覆盖歌名和歌手名
  return `${AI_CORRECT_MARKER}：用户的语音被识别成了「${text}」，可能是歌名或歌手名，有错别字。`
    + '请判断最可能的真实歌曲（或歌手），只回复一行：歌名 - 歌手（歌手不确定可省略）；无法判断时只回复：未知。不要解释。'
}

/** 从小爱回答里提取纠正后的歌名；识别失败返回 null */
export const parseCorrectedName = (answer: string): string | null => {
  const firstLine = String(answer || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean) || ''
  if (!firstLine) return null
  const book = firstLine.match(/《([^》]{1,40})》/)
  let name = (book ? book[1] : firstLine).trim()
  name = name
    .replace(/^(歌名|歌曲|曲名|名字)\s*[：:]\s*/, '')
    .replace(/^[“"']+/, '')
    .replace(/[”"']+$/, '')
    .replace(/\s*[-–—]\s*$/, '')
    .replace(/[。.!！?？,，]+$/, '')
    .trim()
  if (!name || Array.from(name).length > 40) return null
  if (UNKNOWN_EXACT_RE.test(name) || UNKNOWN_PREFIX_RE.test(name)) return null
  return name
}

/** 纠正结果可能带“ - 歌手”后缀：先搜纯歌名，再退化到带歌手的整体 */
export const correctedSearchTerms = (corrected: string): string[] => {
  const text = String(corrected || '').trim()
  if (!text) return []
  const [name] = text.split(/\s+[-–—]\s+/)
  const trimmed = (name || '').trim()
  // 带「 - 歌手」的整体在各平台搜索基本搜不到，放前面只会白跑一次
  if (trimmed && trimmed !== text) return [trimmed, text]
  return [text]
}
