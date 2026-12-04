import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildIntentPrompt, parseIntentAnswer, shouldAnalyzeIntent } from '../src/server/integrations/miot/aiIntent'
import type { MiotVoiceCommand } from '../src/server/integrations/miot/types'
import { getDefaultVoiceCommands, migrateVoiceCommands, VOICE_COMMAND_DEFAULTS_REV } from '../src/server/integrations/miot/voiceDefaults'

const tempRoot = path.join(os.tmpdir(), `lxserver-miot-test-${process.pid}`)
fs.mkdirSync(tempRoot, { recursive: true })
;(global as any).lx = {
  ...(global as any).lx,
  dataPath: tempRoot,
  userPath: tempRoot,
  config: {
    users: [{ name: 'tester' }],
    maxSnapshotNum: 5,
    'list.addMusicLocationType': 'top',
    'snapshot.backupPath': '',
  },
}

const commands = getDefaultVoiceCommands()
const dislikeTypes = ['dislike_song', 'dislike_artist', 'dislike_album']

test('default commands cover add and remove for three dislike dimensions', () => {
  for (const type of dislikeTypes) {
    const entries = commands.filter(command => command.type === type)
    assert.deepEqual(entries.map(command => command.param).sort(), ['add', 'remove'], type)
    assert.ok(entries.every(command => command.enabled), type)
    assert.ok(entries.every(command => command.keywords.length > 0), type)
  }
})

test('local matching prefers dislike over favorite and reads action param', async () => {
  const { matchVoiceCommand } = await import('../src/server/integrations/miot/voice')
  assert.deepEqual(matchVoiceCommand('不喜欢这首歌', commands)?.command.type, 'dislike_song')
  assert.deepEqual(matchVoiceCommand('不喜欢这首歌', commands)?.command.param, 'add')
  assert.deepEqual(matchVoiceCommand('取消不喜欢这首歌', commands)?.command.param, 'remove')
  assert.deepEqual(matchVoiceCommand('不喜欢这个歌手', commands)?.command.type, 'dislike_artist')
  assert.deepEqual(matchVoiceCommand('取消不喜欢这位歌手', commands)?.command.param, 'remove')
  assert.deepEqual(matchVoiceCommand('不喜欢这张专辑', commands)?.command.type, 'dislike_album')
  assert.deepEqual(matchVoiceCommand('取消不喜欢当前专辑', commands)?.command.param, 'remove')
  assert.deepEqual(matchVoiceCommand('喜欢这首歌', commands)?.command.type, 'favorite')
})

test('one-time migration appends only missing new types', () => {
  const custom: MiotVoiceCommand[] = [
    { type: 'play_song', keywords: ['点歌'], enabled: true },
    { type: 'dislike_song', keywords: ['我的不喜欢'], param: 'add', enabled: false },
  ]
  const migrated = migrateVoiceCommands(custom, 1)
  assert.equal(migrated.changed, true)
  assert.equal(migrated.rev, VOICE_COMMAND_DEFAULTS_REV)
  assert.deepEqual(migrated.commands[0], custom[0])
  const dislikeSong = migrated.commands.filter(command => command.type === 'dislike_song')
  assert.equal(dislikeSong.length, 1)
  assert.deepEqual(dislikeSong[0], custom[1])
  assert.ok(migrated.commands.some(command => command.type === 'dislike_artist'))
  assert.ok(migrated.commands.some(command => command.type === 'dislike_album'))

  const again = migrateVoiceCommands(migrated.commands, migrated.rev)
  assert.equal(again.changed, false)
  assert.deepEqual(again.commands, migrated.commands)

  const afterDelete = migrated.commands.filter(command => command.type !== 'dislike_album')
  const stable = migrateVoiceCommands(afterDelete, migrated.rev)
  assert.equal(stable.changed, false)
  assert.equal(stable.commands.some(command => command.type === 'dislike_album'), false)
})

test('AI prompt and parser understand configured dislike commands', () => {
  for (const query of ['不喜欢这首歌', '不喜欢这个歌手', '不喜欢这张专辑']) {
    assert.equal(shouldAnalyzeIntent(query, commands), true, query)
  }
  assert.deepEqual(parseIntentAnswer('不喜欢这首歌', commands).intent, { type: 'dislike_song', argument: undefined, param: 'add' })
  assert.deepEqual(parseIntentAnswer('取消不喜欢这首歌', commands).intent, { type: 'dislike_song', argument: undefined, param: 'remove' })
  assert.deepEqual(parseIntentAnswer('不喜欢这个歌手', commands).intent, { type: 'dislike_artist', argument: undefined, param: 'add' })
  assert.deepEqual(parseIntentAnswer('取消不喜欢这张专辑', commands).intent, { type: 'dislike_album', argument: undefined, param: 'remove' })

  const prompt = buildIntentPrompt('不喜欢这张专辑', '', commands)
  assert.ok(prompt.includes('不喜欢当前歌曲'))
  assert.ok(prompt.includes('不喜欢当前歌手'))
  assert.ok(prompt.includes('不喜欢当前专辑'))
  assert.ok(prompt.includes('取消不喜欢当前歌曲'))
})

test('song dislike records name with singer and skips after marking', async () => {
  const { handleVoiceQuery } = await import('../src/server/integrations/miot/voice')
  const { getUserSpace } = await import('../src/user')
  const calls: string[] = []
  const player = {
    async ensureCurrentSong() {
      return { name: '晴天', singer: '周杰伦', source: 'test' }
    },
    async announce(text: string) {
      calls.push(`say:${text}`)
    },
    async next() {
      calls.push('next')
      return true
    },
  } as any
  const context = { player, settings: { username: 'tester' } as any, deviceName: '测试音箱' }

  const added = await handleVoiceQuery('不喜欢这首歌', commands, context)
  assert.equal(added.executed, true)
  assert.deepEqual(calls, ['next', 'say:已不喜欢晴天，已切到下一首'])
  assert.ok(added.note.includes('晴天 - 周杰伦'))

  const entries = getUserSpace('tester').dislikeManage.dislikeDataManage.dislikeRules.dislikeList
  const entry = entries.find(item => item.name === '晴天')
  assert.ok(entry)
  assert.equal(entry.singer, '周杰伦')
  assert.equal(entry.dislikeRule, '晴天@周杰伦')

  calls.length = 0
  const removed = await handleVoiceQuery('取消不喜欢这首歌', commands, context)
  assert.equal(removed.executed, true)
  assert.deepEqual(calls, ['say:已取消不喜欢晴天'])
  const after = getUserSpace('tester').dislikeManage.dislikeDataManage.dislikeRules.dislikeList
  assert.equal(after.some(item => item.name === '晴天'), false)
})

// —— 播放前过滤：与落雪一致，命中不喜欢规则的歌曲不进入播放队列 ——

test('小爱播放队列按歌名 + 歌手过滤不喜欢歌曲', async () => {
  const { getUserSpace } = await import('../src/user')
  const { invalidateDislikeCache } = await import('../src/server/utils/dislikeCache')
  const { loadMiotDislikeFilter } = await import('../src/server/integrations/miot/dislikeFilter')
  await getUserSpace('tester').dislikeManage.dislikeDataManage.addDislikeInfo([
    { name: '晴天', singer: '周杰伦', source: 'wy' } as any,
  ])
  invalidateDislikeCache('tester')

  const filter = await loadMiotDislikeFilter('tester')
  assert.ok(filter, '有规则时应返回过滤器')
  // 歌名 + 歌手都对上才命中
  assert.equal(filter!.isDisliked({ name: '晴天', singer: '周杰伦', source: 'wy' }), true)
  // 歌名相同、歌手不同不命中
  assert.equal(filter!.isDisliked({ name: '晴天', singer: '孙燕姿', source: 'wy' }), false)
  // 平台隔离（crossSource 默认关闭）
  assert.equal(filter!.isDisliked({ name: '晴天', singer: '周杰伦', source: 'tx' }), false)
  // 歌名去版本后缀归一化
  assert.equal(filter!.isDisliked({ name: '晴天 (Live)', singer: '周杰伦', source: 'wy' }), true)
  // 合唱歌曲任一歌手命中即算（duetMode=any）
  assert.equal(filter!.isDisliked({ name: '晴天', singer: '周杰伦、袁咏琳', source: 'wy' }), true)

  const kept = filter!.filter([
    { id: '1', name: '晴天', singer: '周杰伦', source: 'wy' },
    { id: '2', name: '稻香', singer: '周杰伦', source: 'wy' },
    { id: '3', name: '晴天', singer: '孙燕姿', source: 'wy' },
  ])
  assert.deepEqual(kept.map(song => song.id), ['2', '3'])
})

test('纯歌名规则默认不单独命中，关闭 requireSinger 后按歌名屏蔽', async () => {
  const { getUserSpace } = await import('../src/user')
  const { invalidateDislikeCache } = await import('../src/server/utils/dislikeCache')
  const { loadMiotDislikeFilter } = await import('../src/server/integrations/miot/dislikeFilter')
  await getUserSpace('tester').dislikeManage.dislikeDataManage.addDislikeInfo([
    { name: '稻香', singer: '', source: 'wy' } as any,
  ])
  invalidateDislikeCache('tester')

  let filter = await loadMiotDislikeFilter('tester')
  assert.ok(filter)
  // 默认 requireSinger=true：只记歌名不单独命中
  assert.equal(filter!.isDisliked({ name: '稻香', singer: '任何歌手', source: 'wy' }), false)

  ;(global as any).lx.config['subsonic.dislikeRequireSinger'] = false
  invalidateDislikeCache('tester')
  filter = await loadMiotDislikeFilter('tester')
  assert.ok(filter)
  assert.equal(filter!.isDisliked({ name: '稻香', singer: '任何歌手', source: 'wy' }), true)
  ;(global as any).lx.config['subsonic.dislikeRequireSinger'] = true
})

test('小爱同样受歌手与专辑规则约束', async () => {
  const { setArtistsDisliked, setAlbumDisliked } = await import('../src/server/integrations/miot/dislike')
  const { loadMiotDislikeFilter } = await import('../src/server/integrations/miot/dislikeFilter')
  const song = { name: '七里香', singer: '周杰伦', source: 'wy', albumName: '七里香', meta: { albumId: 'alb_1' } } as any
  await setArtistsDisliked('tester', song, true)
  await setAlbumDisliked('tester', song, true)

  const filter = await loadMiotDislikeFilter('tester')
  assert.ok(filter)
  assert.equal(filter!.isDisliked({ name: '任意歌曲', singer: '周杰伦', source: 'wy' }), true)
  // 专辑维度要求专辑名 + 专辑歌手同时对上
  assert.equal(filter!.isDisliked({ name: '其他歌', singer: '周杰伦', source: 'wy', albumName: '七里香' }), true)
  assert.equal(filter!.isDisliked({ name: '别的歌', singer: '别人', source: 'wy', albumName: '七里香' }), false)
})

test('没有不喜欢规则时返回 null，按不过滤处理', async () => {
  ;(global as any).lx.config.users.push({ name: 'empty_user' })
  const { loadMiotDislikeFilter } = await import('../src/server/integrations/miot/dislikeFilter')
  assert.equal(await loadMiotDislikeFilter('empty_user'), null)
})

test('播放动词 + 类型在本地命中随机听歌', async () => {
  const { matchBuiltinType } = await import('../src/server/integrations/miot/voice')
  const cases: Array<[string, string]> = [
    ['播放儿歌', '儿歌'],
    ['放点儿歌', '儿歌'],
    ['我想听儿歌', '儿歌'],
    ['放首儿歌', '儿歌'],
    ['播放一首儿歌', '儿歌'],
    ['播放儿歌吧', '儿歌'],
    ['来点摇滚', '摇滚'],
    ['听童谣', '儿歌'],
    ['来一首古风', '古风'],
    ['播放纯音乐', '纯音乐'],
    ['播放轻音乐', '纯音乐'],
  ]
  for (const [query, type] of cases) {
    const matched = matchBuiltinType(query)
    assert.equal(matched?.command.type, 'play_random', query)
    assert.equal(matched?.argument, type, query)
  }
})

test('类型短语不抢榜单与其他口令，带额外内容仍交给 AI', async () => {
  const { matchBuiltinType } = await import('../src/server/integrations/miot/voice')
  const skipped = [
    '播放儿歌榜', '播放歌曲', '播放周杰伦', '播放热门', '来点榜单', '播放列表',
    '播放第3首', '播放其他', '播放儿歌哄孩子睡觉', '听歌', '播放', '放一放',
  ]
  for (const query of skipped) assert.equal(matchBuiltinType(query), null, query)
})
