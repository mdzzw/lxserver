import assert from 'node:assert/strict'
import test from 'node:test'
import { isPlaybackNoiseAnswer, selectLatestInternalAnswer } from '../src/server/integrations/miot/aiAsk'
import { AI_CLASSIFY_MARKER, AI_INTENT_MARKER } from '../src/server/integrations/miot/aiConstants'
import type { AskMessage } from '../src/server/integrations/miot/models'

const record = (timestamp_ms: number, question: string, content: string): AskMessage => ({
  timestamp_ms,
  response: { answer: [{ question, content }] },
})

test('playback acknowledgements are noise, real answers are not', () => {
  for (const text of [
    '好，请欣赏小水花 试听版，手机打开小米音箱APP，开通音乐会员听全曲。',
    '好呀，一起听小水花 试听版，手机打开小米音箱APP，开通音乐会员听全曲。',
    '即将为你播放',
  ]) {
    assert.equal(isPlaybackNoiseAnswer(text), true, text)
  }
  for (const text of ['少爷将继续为您推荐儿歌。', '播放歌曲：小水花', '无关', '']) {
    assert.equal(isPlaybackNoiseAnswer(text), false, text)
  }
})

test('only records newer than the watermark are consumed', () => {
  const messages = [
    record(1000, `${AI_CLASSIFY_MARKER}：小水花`, '其他'),
    record(2000, '播放小水花', '好，请欣赏小水花 试听版'),
    record(3000, `${AI_CLASSIFY_MARKER}：小水花`, '少爷将继续为您推荐儿歌。'),
  ]
  assert.deepEqual(selectLatestInternalAnswer(messages, AI_CLASSIFY_MARKER, 1500), {
    timestamp: 3000,
    answer: '少爷将继续为您推荐儿歌。',
  })
  // 水位线推进到已消费记录后，旧记录不会被重试再次消费
  assert.equal(selectLatestInternalAnswer(messages, AI_CLASSIFY_MARKER, 3000), null)
})

test('marker, empty content and missing messages are ignored', () => {
  assert.equal(selectLatestInternalAnswer(null, AI_CLASSIFY_MARKER, 0), null)
  assert.equal(selectLatestInternalAnswer([], AI_CLASSIFY_MARKER, 0), null)
  assert.equal(
    selectLatestInternalAnswer([record(1000, '播放小水花', '好')], AI_CLASSIFY_MARKER, 0),
    null,
  )
  assert.equal(
    selectLatestInternalAnswer([record(1000, `${AI_INTENT_MARKER}：来点摇滚`, '')], AI_INTENT_MARKER, 0),
    null,
  )
  assert.deepEqual(
    selectLatestInternalAnswer([record(1000, `${AI_INTENT_MARKER}：来点摇滚`, '随机听歌：摇滚')], AI_INTENT_MARKER, 0),
    { timestamp: 1000, answer: '随机听歌：摇滚' },
  )
})

test('classify prompt forbids playback before naming the song', async () => {
  // aiRecommend 依赖音乐 SDK 与用户目录，加载前准备最小的全局环境
  if (!(global as any).lx) {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const path = await import('node:path')
    const dataPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-miot-ask-'))
    const userPath = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-miot-users-'))
    ;(global as any).lx = { dataPath, userPath }
  }
  const { buildClassifyPrompt, DEFAULT_CLASSIFY_PROMPT_TEMPLATE } = await import('../src/server/integrations/miot/aiRecommend')
  assert.match(DEFAULT_CLASSIFY_PROMPT_TEMPLATE, /^只回答歌曲类型，不要播放/)
  const prompt = buildClassifyPrompt({ id: '1', name: '加油鸭', singer: '元气少女', source: 'wy' })
  assert.ok(prompt.startsWith(`${AI_CLASSIFY_MARKER}：`))
  assert.match(prompt, /不要播放/)
  assert.match(prompt, /「加油鸭，元气少女」/)
  assert.ok(prompt.indexOf('不要播放') < prompt.indexOf('加油鸭'))
})
