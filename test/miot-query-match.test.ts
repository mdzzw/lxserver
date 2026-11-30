import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CONFIDENT_MATCH_SCORE,
  hasConfidentSongMatch,
  songMatchScore,
  textSimilarity,
} from '../src/server/integrations/miot/queryMatch'
import type { MiotSong } from '../src/server/integrations/miot/types'

const song = (name: string, singer: string): MiotSong => ({ name, singer } as MiotSong)

test('textSimilarity：完全一致与包含关系', () => {
  assert.equal(textSimilarity('小水花', '小水花'), 1)
  assert.ok(textSimilarity('小水花（Live）', '小水花') >= 0.8)
  assert.ok(textSimilarity('小水花', '小水花 (Live)') >= 0.8)
  assert.ok(textSimilarity('周杰伦的歌', '周杰伦') >= 0.8)
})

test('textSimilarity：错别字式查询判为不可靠', () => {
  // 真实现场：语音把歌名识别成“荒萨马慢慢来 / 花扇子嘛慢慢来”，搜索结果分别是
  // “慢慢好起来”和“慌啥子嘛”，都必须低于可信阈值，触发 AI 纠错而不是硬播
  assert.ok(textSimilarity('荒萨马慢慢来', '慢慢好起来') < CONFIDENT_MATCH_SCORE)
  assert.ok(textSimilarity('花扇子嘛慢慢来', '慌啥子嘛') < CONFIDENT_MATCH_SCORE)
  assert.ok(textSimilarity('慢慢来', '慢慢好起来') < CONFIDENT_MATCH_SCORE)
})

test('songMatchScore：歌名、歌手与专辑都参与匹配', () => {
  assert.equal(songMatchScore('小水花', song('小水花', '好好（张轩睿）')), 1)
  assert.equal(songMatchScore('周杰伦', song('稻香', '周杰伦')), 1)
  assert.equal(songMatchScore('情歌梁静茹', song('情歌', '梁静茹')), 1)
  assert.equal(songMatchScore('范特西', { name: '双截棍', singer: '周杰伦', albumName: '范特西' } as MiotSong), 1)
  assert.ok(songMatchScore('荒萨马慢慢来', song('慢慢好起来', '金志文')) < CONFIDENT_MATCH_SCORE)
})

test('hasConfidentSongMatch：空结果与弱匹配都不算可信', () => {
  assert.equal(hasConfidentSongMatch('荒萨马慢慢来', []), false)
  assert.equal(hasConfidentSongMatch('荒萨马慢慢来', [song('慢慢好起来', '金志文')]), false)
  // 原话与真实歌名同样不可靠，需要先纠正歌名再搜
  assert.equal(hasConfidentSongMatch('荒萨马慢慢来', [
    song('慢慢好起来', '金志文'),
    song('急啥子嘛慢慢来', '李成兵'),
  ]), false)
  assert.equal(hasConfidentSongMatch('急啥子嘛慢慢来', [song('急啥子嘛慢慢来', '李成兵')]), true)
  assert.equal(hasConfidentSongMatch('小水花', [song('小水花', '好好（张轩睿）')]), true)
})
