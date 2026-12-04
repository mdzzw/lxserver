import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCorrectionPrompt, correctedSearchTerms, parseCorrectedName } from '../src/server/integrations/miot/aiCorrect'
import { AI_CORRECT_MARKER, isAiInternalQuery } from '../src/server/integrations/miot/aiConstants'

test('buildCorrectionPrompt：带内部标记并保留原话', () => {
  const prompt = buildCorrectionPrompt('荒萨马慢慢来')
  assert.ok(prompt.startsWith(`${AI_CORRECT_MARKER}：`))
  assert.ok(prompt.includes('荒萨马慢慢来'))
  // play_song 与 play_artist 共用，提示词要同时覆盖歌名和歌手名
  assert.ok(prompt.includes('歌名或歌手名'))
  assert.ok(isAiInternalQuery(prompt))
})

test('parseCorrectedName：提取歌名与歌手', () => {
  assert.equal(parseCorrectedName('急啥子嘛慢慢来 - 李成兵'), '急啥子嘛慢慢来 - 李成兵')
  assert.equal(parseCorrectedName('为你播放《急啥子嘛慢慢来》'), '急啥子嘛慢慢来')
  assert.equal(parseCorrectedName('歌名：小水花\n歌手：好好（张轩睿）'), '小水花')
  assert.equal(parseCorrectedName('《小水花》。'), '小水花')
  // 歌手省略时可能留下尾部「-」
  assert.equal(parseCorrectedName('晴天 -'), '晴天')
})

test('parseCorrectedName：无法判断与空回答返回 null', () => {
  assert.equal(parseCorrectedName('未知'), null)
  assert.equal(parseCorrectedName('无法判断'), null)
  assert.equal(parseCorrectedName('抱歉，我没听清'), null)
  assert.equal(parseCorrectedName(''), null)
  assert.equal(parseCorrectedName('   \n  '), null)
  assert.equal(parseCorrectedName('这是一首歌名' + '特别'.repeat(20) + '长的回答'), null)
})

test('correctedSearchTerms：先搜纯歌名，再退化到带歌手的整体', () => {
  // 带「 - 歌手」的整体在各平台搜不到，放前面只会白跑一次
  assert.deepEqual(correctedSearchTerms('急啥子嘛慢慢来 - 李成兵'), ['急啥子嘛慢慢来', '急啥子嘛慢慢来 - 李成兵'])
  assert.deepEqual(correctedSearchTerms('甲乙丙丁 (你我怎么两清)'), ['甲乙丙丁 (你我怎么两清)'])
  assert.deepEqual(correctedSearchTerms('小水花'), ['小水花'])
  assert.deepEqual(correctedSearchTerms(''), [])
})
