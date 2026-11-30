import type { MiotSong } from './types'

/** 搜索结果与用户原话的最低可信相似度，低于它视为“没听清/搜偏了” */
export const CONFIDENT_MATCH_SCORE = 0.55

export const normalizeMatchText = (value: unknown): string =>
  String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')

const bigramsOf = (runes: string[]): string[] => {
  if (runes.length < 2) return runes
  const grams: string[] = []
  for (let index = 0; index < runes.length - 1; index++) grams.push(runes[index] + runes[index + 1])
  return grams
}

/** 0~1 相似度：完全一致、包含关系、字符二元组 Dice 系数，取最优 */
export const textSimilarity = (left: unknown, right: unknown): number => {
  const a = normalizeMatchText(left)
  const b = normalizeMatchText(right)
  if (!a || !b) return 0
  if (a === b) return 1
  const aRunes = Array.from(a)
  const bRunes = Array.from(b)
  const [shorter, longer] = aRunes.length <= bRunes.length ? [aRunes, bRunes] : [bRunes, aRunes]
  if (longer.join('').includes(shorter.join(''))) {
    return 0.8 + 0.2 * (shorter.length / longer.length)
  }
  const aGrams = bigramsOf(aRunes)
  const bGrams = bigramsOf(bRunes)
  const counts = new Map<string, number>()
  for (const gram of aGrams) counts.set(gram, (counts.get(gram) || 0) + 1)
  let shared = 0
  for (const gram of bGrams) {
    const remain = counts.get(gram) || 0
    if (remain > 0) {
      shared += 1
      counts.set(gram, remain - 1)
    }
  }
  const total = aGrams.length + bGrams.length
  return total > 0 ? (2 * shared) / total : 0
}

export const songMatchScore = (query: string, song: MiotSong): number => Math.max(
  textSimilarity(query, song.name),
  textSimilarity(query, song.singer),
  textSimilarity(query, song.albumName),
  textSimilarity(query, `${song.name || ''}${song.singer || ''}`),
)

export const hasConfidentSongMatch = (query: string, songs: MiotSong[]): boolean =>
  songs.some(song => songMatchScore(query, song) >= CONFIDENT_MATCH_SCORE)
