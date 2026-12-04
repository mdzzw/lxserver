import { isDisliked, type DislikeMatchInput, type DislikeMatchOptions, type DislikeRuleSet } from '@/modules/dislike/match'
import { getCachedDislikeRuleSet } from '@/server/utils/dislikeCache'
import { openLibraryUser } from '@/server/music/playbackFallback'
import { getUserSpace } from '@/user'
import { getSongAlbumName } from './dislike'
import { miotLog } from './log'
import type { MiotSong } from './types'

/**
 * 小爱播放前的不喜欢过滤。
 *
 * 与落雪（LX Music / Subsonic / 网页）保持同一套判定：歌曲维度要求「歌名 + 歌手」
 * 同时命中，命中项不进入播放队列；队列里残留的命中项在播放前也会被跳过。
 * 规则解析走 dislikeCache（30 秒 TTL，写入后立即失效），因此语音拉黑后马上生效。
 */

export interface MiotDislikeFilter {
  isDisliked: (song: MiotSong | null | undefined) => boolean
  filter: (songs: MiotSong[]) => MiotSong[]
}

/** 匹配选项与 Subsonic / 网页共用同一份用户配置，避免同一条规则在两处解释不一致 */
const matchOptions = (): DislikeMatchOptions => ({
  crossSource: global.lx.config['subsonic.dislikeCrossSource'] === true,
  duetMode: (global.lx.config['subsonic.dislikeDuetMode'] || 'any') as 'any' | 'all' | 'primary',
  normalizeName: global.lx.config['subsonic.dislikeNormalizeName'] !== false,
  requireSinger: global.lx.config['subsonic.dislikeRequireSinger'] !== false,
})

const toMatchInput = (song: MiotSong): DislikeMatchInput => ({
  name: String(song.name || ''),
  singer: String(song.singer || ''),
  source: String(song.source || ''),
  albumName: getSongAlbumName(song),
  albumId: song.meta?.albumId ?? song.meta?.album?.id ?? song.albumId,
})

const hasRules = (set: DislikeRuleSet | null): boolean => {
  if (!set) return false
  if (set.exact.size > 0 || set.musicNames.size > 0 || set.singerNames.size > 0 || set.albums.size > 0) return true
  if (set.scoped) {
    for (const rules of set.scoped.values()) {
      if (hasRules(rules)) return true
    }
  }
  return false
}

/**
 * 载入当前用户的不喜欢过滤器。
 * @param username 小爱设置里的落雪用户（内部按 openLibraryUser 归一到数据目录名）
 * @returns 没有规则或读取失败时返回 null，调用方按“不过滤”处理
 */
export const loadMiotDislikeFilter = async (username: string): Promise<MiotDislikeFilter | null> => {
  const user = openLibraryUser(String(username || ''))
  let ruleSet: DislikeRuleSet | null = null
  try {
    ruleSet = await getCachedDislikeRuleSet(user, async () => {
      return getUserSpace(user).dislikeManage.dislikeDataManage.getDislikeRulesString()
    })
  } catch (err: any) {
    // 读规则失败不能拦住播放，但要留下日志便于排查
    miotLog.warn(`[MIoT] 读取不喜欢规则失败: ${err?.message || err}`)
    return null
  }
  if (!ruleSet || !hasRules(ruleSet)) return null

  const options = matchOptions()
  const activeRuleSet = ruleSet
  const isSongDisliked = (song: MiotSong | null | undefined): boolean => {
    if (!song) return false
    try {
      return isDisliked(toMatchInput(song), activeRuleSet, options)
    } catch (err: any) {
      miotLog.warn(`[MIoT] 判定不喜欢失败 "${song.name}": ${err?.message || err}`)
      return false
    }
  }

  return {
    isDisliked: isSongDisliked,
    filter: (songs: MiotSong[]) => {
      if (!songs || songs.length === 0) return songs
      return songs.filter(song => !isSongDisliked(song))
    },
  }
}
