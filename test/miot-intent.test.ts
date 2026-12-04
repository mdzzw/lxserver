import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { createOpenAiProvider, normalizeAiBaseUrl } from '../src/server/integrations/miot/aiProvider'
import {
  getAiTypeCacheTtlMs,
  normalizeAiClassifyTimeoutSec,
  normalizeAiFailureThreshold,
  normalizeAiFailureWindow,
  normalizeAiIntentTimeoutSec,
  normalizeAiRetryCount,
} from '../src/server/integrations/miot/aiConstants'
import { buildIntentPrompt, parseIntentAnswer, sanitizeIntentQuery, shouldAnalyzeIntent } from '../src/server/integrations/miot/aiIntent'
import type { MiotVoiceCommand } from '../src/server/integrations/miot/types'
import { getDefaultVoiceCommands } from '../src/server/integrations/miot/voiceDefaults'

const commands = getDefaultVoiceCommands()

test('local music gate skips non-song requests', () => {
  for (const query of ['今天天气怎么样', '播放新闻', '讲个笑话', '关闭空调', '把灯关掉', '我想听新闻', '放盐']) {
    assert.equal(shouldAnalyzeIntent(query, commands), false, query)
  }
})

test('local music gate keeps song and player requests', () => {
  for (const query of ['放首周杰伦', '放周杰伦', '随便放点歌曲', '来点适合睡觉的', '下一首', '播放歌曲', '播放时间都去哪儿了', '这首歌谁唱的', '这是谁唱的', '放的什么歌']) {
    assert.equal(shouldAnalyzeIntent(query, commands), true, query)
  }
})

test('gate and prompt follow configured command keywords', () => {
  const custom: MiotVoiceCommand[] = [{ type: 'play_song', keywords: ['点歌'], enabled: true }]
  assert.equal(shouldAnalyzeIntent('点歌晴天', custom), true)
  const prompt = buildIntentPrompt('点歌晴天', '', custom)
  assert.ok(prompt.includes('点歌'))
  assert.ok(prompt.includes('随机听歌'))
  assert.deepEqual(parseIntentAnswer('点歌：晴天', custom).intent, { type: 'play_song', argument: '晴天', param: undefined })
})

test('parser uses configured command table', () => {
  assert.deepEqual(parseIntentAnswer('播放歌曲：夜曲', commands).intent, { type: 'play_song', argument: '夜曲', param: undefined })
  assert.deepEqual(parseIntentAnswer('播放歌手：周杰伦的歌', commands).intent, { type: 'play_artist', argument: '周杰伦', param: undefined })
  assert.deepEqual(parseIntentAnswer('播放热歌榜', commands).intent, { type: 'play_chart', argument: '热歌榜', param: undefined })
  assert.deepEqual(parseIntentAnswer('播放榜单：飙升榜', commands).intent, { type: 'play_chart', argument: '飙升榜', param: undefined })
  assert.deepEqual(parseIntentAnswer('播放榜单', commands).intent, { type: 'play_chart', argument: '热歌榜', param: undefined })
  assert.deepEqual(parseIntentAnswer('下一首', commands).intent, { type: 'next', argument: undefined, param: undefined })
  assert.deepEqual(parseIntentAnswer('取消收藏', commands).intent, { type: 'favorite', argument: undefined, param: 'remove' })
  assert.deepEqual(parseIntentAnswer('收藏到歌单：我的收藏', commands).intent, { type: 'favorite_to', argument: '我的收藏', param: undefined })
})

test('parser keeps random and hot extensions', () => {
  assert.deepEqual(parseIntentAnswer('随机听歌：摇滚', commands).intent, { type: 'play_random', argument: '摇滚', param: undefined })
  assert.deepEqual(parseIntentAnswer('播放热门', commands).intent, { type: 'play_hot', argument: undefined, param: undefined })
  assert.deepEqual(parseIntentAnswer('播放热门歌曲', commands).intent, { type: 'play_hot', argument: undefined, param: undefined })
})

test('parser understands song info requests', () => {
  assert.deepEqual(parseIntentAnswer('查询歌曲信息', commands).intent, { type: 'query_song_info', argument: undefined, param: undefined })
  assert.deepEqual(parseIntentAnswer('歌曲信息', commands).intent, { type: 'query_song_info', argument: undefined, param: undefined })
  assert.deepEqual(parseIntentAnswer('这首歌谁唱的', commands).intent, { type: 'query_song_info', argument: undefined, param: undefined })
  // 口令表里没有该功能时不能自创
  const withoutInfo: MiotVoiceCommand[] = [{ type: 'play_song', keywords: ['播放歌曲'], enabled: true }]
  assert.equal(parseIntentAnswer('查询歌曲信息', withoutInfo).intent, null)
})

test('intent prompt exposes song info action for the model', () => {
  const prompt = buildIntentPrompt('这首歌是谁唱的', '', commands)
  assert.ok(prompt.includes('查询歌曲信息'))
  assert.ok(prompt.includes('歌曲信息') || prompt.includes('这首歌谁唱的'))
})

test('parser treats unrelated and unknown answers as no execution', () => {
  assert.deepEqual(parseIntentAnswer('无关', commands), { intent: null, noIntent: true })
  assert.deepEqual(parseIntentAnswer('播放歌曲', commands), { intent: null, noIntent: true })
  assert.deepEqual(parseIntentAnswer('你好呀', commands), { intent: null, noIntent: false })
})

test('custom prompt without placeholders gets catalog and query appended', () => {
  const prompt = buildIntentPrompt('放周杰伦', '只输出一行口令。用户原话：{query}。口令：', commands)
  assert.ok(prompt.includes('口令表'))
  assert.ok(prompt.indexOf('口令表') < prompt.indexOf('用户原话'))
  const noPlaceholder = buildIntentPrompt('放周杰伦', '只输出一行口令。', commands)
  assert.ok(noPlaceholder.includes('口令表'))
  assert.ok(noPlaceholder.includes('用户原话：放周杰伦'))
})

test('sanitizeIntentQuery flattens and trims user text', () => {
  assert.equal(sanitizeIntentQuery('  播放\n“夜曲”\t'), '播放 夜曲')
  assert.ok(sanitizeIntentQuery('播'.repeat(100)).length <= 60)
})

test('failure settings are clamped', () => {
  assert.equal(normalizeAiFailureThreshold(0), 1)
  assert.equal(normalizeAiFailureThreshold(99), 10)
  assert.equal(normalizeAiFailureWindow(0), 1)
  assert.equal(normalizeAiFailureWindow(99), 60)
  assert.equal(normalizeAiFailureThreshold('bad'), 3)
  assert.equal(normalizeAiFailureWindow('bad'), 10)
})

test('ai timeouts are clamped', () => {
  assert.equal(normalizeAiClassifyTimeoutSec(0), 5)
  assert.equal(normalizeAiClassifyTimeoutSec(99), 60)
  assert.equal(normalizeAiClassifyTimeoutSec('bad'), 25)
  assert.equal(normalizeAiIntentTimeoutSec(0), 2)
  assert.equal(normalizeAiIntentTimeoutSec(99), 30)
  assert.equal(normalizeAiIntentTimeoutSec('bad'), 8)
})

test('“其他” uses a short cache ttl', () => {
  assert.equal(getAiTypeCacheTtlMs('其他'), 5 * 60 * 1000)
  assert.equal(getAiTypeCacheTtlMs('儿歌'), 30 * 24 * 3600 * 1000)
})

test('ai retry count is clamped', () => {
  assert.equal(normalizeAiRetryCount(-1), 0)
  assert.equal(normalizeAiRetryCount(0), 0)
  assert.equal(normalizeAiRetryCount(9), 5)
  assert.equal(normalizeAiRetryCount('bad'), 1)
  assert.equal(normalizeAiRetryCount(2.7), 2)
})

// —— 外部大模型（OpenAI 兼容）provider ——

test('normalizeAiBaseUrl 补齐协议与版本号', () => {
  assert.equal(normalizeAiBaseUrl(''), 'https://api.openai.com/v1')
  assert.equal(normalizeAiBaseUrl('api.deepseek.com'), 'https://api.deepseek.com/v1')
  assert.equal(normalizeAiBaseUrl('http://localhost:11434'), 'http://localhost:11434/v1')
  assert.equal(normalizeAiBaseUrl('https://api.openai.com/v1/'), 'https://api.openai.com/v1')
  assert.equal(normalizeAiBaseUrl('https://example.com/v1beta'), 'https://example.com/v1beta')
})

test('外部模型缺少 API Key 或 prompt 为空时直接失败', async () => {
  const noKey = createOpenAiProvider({ baseUrl: 'https://example.com/v1', apiKey: '', model: 'test-model' })
  assert.equal(noKey.id, 'openai')
  assert.equal(noKey.needsDevice, false)
  await assert.rejects(() => noKey.askOnce('ping', { timeoutMs: 1000 }), /未填写外部模型 API Key/)

  const withKey = createOpenAiProvider({ baseUrl: 'https://example.com/v1', apiKey: 'sk-test', model: 'test-model' })
  await assert.rejects(() => withKey.askOnce('   ', { timeoutMs: 1000 }), /请求内容为空/)
})

test('OpenAI 兼容接口：请求体构造、标记剥离与回答解析', async () => {
  let captured: { url?: string; auth?: string; body?: any } = {}
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      captured = {
        url: req.url,
        auth: String(req.headers.authorization || ''),
        body: JSON.parse(raw || '{}'),
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: '  正常  ' } }] }))
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as any).port
  // 本机回环不应被环境变量代理带走
  const savedProxy = process.env.HTTPS_PROXY
  delete process.env.HTTPS_PROXY
  try {
    const provider = createOpenAiProvider({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test',
      model: 'demo-model',
      temperature: 0.3,
    })
    const answer = await provider.askOnce('AI_INTENT：测试一句话', { marker: 'AI_INTENT', timeoutMs: 5000 })
    assert.equal(answer, '正常')
    assert.equal(captured.url, '/v1/chat/completions')
    assert.equal(captured.auth, 'Bearer sk-test')
    assert.equal(captured.body.model, 'demo-model')
    assert.equal(captured.body.temperature, 0.3)
    // 内部标记只用于小爱对话过滤，不该发给外部模型
    assert.equal(captured.body.messages[1].content, '测试一句话')
  } finally {
    if (savedProxy) process.env.HTTPS_PROXY = savedProxy
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
