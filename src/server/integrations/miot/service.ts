import { MINA_SID, TOKEN_REFRESH_THRESHOLD_HOURS, XIAOMI_IO_SID } from './constants'
import {
  AI_CLASSIFY_MARKER,
  AI_CLASSIFY_POLL_MS,
  AI_CORRECT_MARKER,
  AI_FALLBACK_TYPE,
  AI_INTENT_MARKER,
  AI_INTENT_POLL_MS,
  AI_NOISE_GRACE_MS,
  AI_OTHER_TYPE,
  AI_RECORD_SKEW_MS,
  AI_RETRY_DELAY_MS,
  AI_RETRY_NOISE_DELAY_MS,
  isAiInternalQuery,
  normalizeAiClassifyTimeoutSec,
  normalizeAiFailureThreshold,
  normalizeAiFailureWindow,
  normalizeAiIntentTimeoutSec,
  normalizeAiRetryCount,
} from './aiConstants'
import { buildCorrectionPrompt, parseCorrectedName } from './aiCorrect'
import {
  buildClassifyPrompt,
  collectRecommendations,
  DEFAULT_CLASSIFY_PROMPT_TEMPLATE,
  guessSongType,
  parseSongType,
  songTypeCacheKey,
} from './aiRecommend'
import {
  buildIntentPrompt,
  DEFAULT_INTENT_PROMPT_TEMPLATE,
  formatIntent,
  parseIntentAnswer,
  shouldAnalyzeIntent,
} from './aiIntent'
import { isPlaybackNoiseAnswer, selectLatestInternalAnswer } from './aiAsk'
import { createOpenAiProvider, type AiChatProvider, type AiProviderId } from './aiProvider'
import type { MiotVoiceIntentResult } from './aiIntent'
import { hashAccountKey, randomToken } from './crypto'
import { miotLog } from './log'
import { MinaAuth } from './minaAuth'
import { MinaHTTPClient } from './minaClient'
import { MiotCloudClient } from './miotCloud'
import type { MiotCloudRefreshResult } from './miotCloud'
import { MiotPlayer } from './player'
import { MiotQRLogin } from './qrcode'
import type { StreamFetchStats } from './stream'
import { MiotStore, getDeviceKey } from './store'
import { MiotVoiceMonitor, handleVoiceQuery } from './voice'
import type {
  MiotAccount,
  MiotAiState,
  MiotDeviceConfig,
  MiotDeviceController,
  MiotDeviceInfo,
  MiotDevicePlayState,
  MiotLoginResult,
  MiotPlaybackView,
  MiotPlayCommandResult,
  MiotServiceToken,
  MiotSettings,
  MiotSong,
  MiotVoiceMessage,
  MiotVoiceTestResult,
} from './types'

interface AuthSession {
  auth: MinaAuth
  username: string
  createdAt: number
}

interface QRSession {
  login: MiotQRLogin
  createdAt: number
  polling: boolean
}

export interface MiotQRCodeStartResult {
  success: boolean
  loginId?: string
  qrcodeUrl?: string
  loginUrl?: string
  message?: string
}

export interface MiotQRCodePollResult {
  success: boolean
  state: 'waiting' | 'success' | 'expired' | 'failed'
  message?: string
  accountId?: string
}

const AUTH_SESSION_TTL_MS = 10 * 60 * 1000
const QR_SESSION_TTL_MS = 10 * 60 * 1000
const VOICE_LOG_LIMIT = 100

/** 歌名纠正结果缓存：同一句错识别不重复问 AI，避免反复消耗每日额度 */
const correctionCache = new Map<string, { name: string; at: number }>()
const CORRECTION_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CORRECTION_CACHE_LIMIT = 200

/** 类型未识别的兜底提示按种子去重：同一首歌只播报一次，避免每次队尾预取都重复 */
const fallbackNotified = new Set<string>()
const FALLBACK_NOTIFIED_LIMIT = 200

const rememberCorrection = (key: string, name: string): void => {
  correctionCache.set(key, { name, at: Date.now() })
  if (correctionCache.size <= CORRECTION_CACHE_LIMIT) return
  // Map 保持插入顺序，最早写入的就是最旧的一条
  const oldest = correctionCache.keys().next().value
  if (oldest !== undefined) correctionCache.delete(oldest)
}

class MiotService implements MiotDeviceController {
  readonly store = new MiotStore()
  private clients = new Map<string, MinaHTTPClient>()
  private players = new Map<string, MiotPlayer>()
  private monitors = new Map<string, MiotVoiceMonitor>()
  private authSessions = new Map<string, AuthSession>()
  private qrSessions = new Map<string, QRSession>()
  private refreshing = new Map<string, Promise<boolean>>()
  private ioTokenTasks = new Map<string, Promise<MiotCloudRefreshResult>>()
  private aiLocks = new Map<string, Promise<void>>()
  private aiFailureStreaks = new Map<string, { count: number; lastAt: number }>()
  /** 每个设备每种内部提问已消费到的对话时间戳，重试时不会重复拿旧回答 */
  private askWatermarks = new Map<string, number>()
  private voiceLog: MiotVoiceMessage[] = []
  private started = false

  start(): void {
    if (this.started) return
    this.started = true
    this.store.load()
    if (!this.store.getSettings().enabled) {
      miotLog.info('[MIoT] 功能未启用')
      return
    }
    this.restartMonitors()
    for (const account of this.store.getAccounts()) {
      void this.syncDevices(account.id).catch((err: any) => {
        miotLog.warn(`[MIoT] 启动同步设备失败 account=${account.username}: ${err?.message || err}`)
      })
    }
    miotLog.info(`[MIoT] 服务已启动，账号 ${this.store.getAccounts().length} 个，设备 ${this.store.getDevices().length} 台`)
  }

  shutdown(): void {
    for (const monitor of this.monitors.values()) monitor.stop()
    this.monitors.clear()
    for (const player of this.players.values()) player.shutdown()
    this.players.clear()
    for (const session of this.qrSessions.values()) session.login.reset()
    this.qrSessions.clear()
    this.store.flushSync()
    this.started = false
  }

  getSettings(): MiotSettings {
    return this.store.getSettings()
  }

  getPromptDefaults(): { intent: string; classify: string } {
    return {
      intent: DEFAULT_INTENT_PROMPT_TEMPLATE,
      classify: DEFAULT_CLASSIFY_PROMPT_TEMPLATE,
    }
  }

  updateSettings(patch: Partial<MiotSettings>): MiotSettings {
    if (patch.ai_recommend_enabled === true && this.store.getAiError()) {
      throw new Error('存在未清除的 AI 错误，请先清除错误记录后再开启')
    }
    const wasEnabled = this.store.getSettings().enabled
    const settings = this.store.updateSettings(patch)
    if (patch.ai_recommend_enabled === true || patch.ai_failure_threshold !== undefined || patch.ai_failure_window_min !== undefined) {
      this.aiFailureStreaks.clear()
    }
    if (patch.enabled === false) {
      for (const monitor of this.monitors.values()) monitor.stop()
      this.monitors.clear()
    } else if (patch.enabled === true || patch.voice_enabled !== undefined || patch.poll_interval_sec !== undefined) {
      this.restartMonitors()
      if (patch.enabled === true && !wasEnabled && this.started) {
        for (const account of this.store.getAccounts()) {
          void this.syncDevices(account.id).catch((err: any) => {
            miotLog.warn(`[MIoT] 启用后同步设备失败 account=${account.username}: ${err?.message || err}`)
          })
        }
      }
    }
    return settings
  }

  // ===== 账号登录 =====

  async login(username: string, password: string): Promise<MiotLoginResult> {
    if (!username || !password) return { state: 'failed', error: '请输入小米账号和密码' }
    this.cleanupAuthSessions()
    const auth = new MinaAuth()
    let result: Awaited<ReturnType<MinaAuth['login']>>
    try {
      result = await auth.login(username, password)
    } catch (err: any) {
      return { state: 'failed', error: `登录请求失败: ${err?.message || err}` }
    }
    return this.handleAuthResult(auth, username, result)
  }

  async loginWithCaptcha(loginId: string, captcha: string): Promise<MiotLoginResult> {
    this.cleanupAuthSessions()
    const session = this.authSessions.get(loginId)
    if (!session) return { state: 'failed', error: '登录会话已过期，请重新登录' }
    let result: Awaited<ReturnType<MinaAuth['loginWithCaptcha']>>
    try {
      result = await session.auth.loginWithCaptcha(captcha)
    } catch (err: any) {
      return { state: 'failed', error: `验证码提交失败: ${err?.message || err}` }
    }
    return this.handleAuthResult(session.auth, session.username, result, loginId)
  }

  async loginWithVerifyCode(loginId: string, code: string): Promise<MiotLoginResult> {
    this.cleanupAuthSessions()
    const session = this.authSessions.get(loginId)
    if (!session) return { state: 'failed', error: '登录会话已过期，请重新登录' }
    let result: Awaited<ReturnType<MinaAuth['loginWithVerifyCode']>>
    try {
      result = await session.auth.loginWithVerifyCode(code)
    } catch (err: any) {
      return { state: 'failed', error: `验证码提交失败: ${err?.message || err}` }
    }
    return this.handleAuthResult(session.auth, session.username, result, loginId)
  }

  async loginWithToken(username: string, userId: string, serviceToken: string, ssecurity = ''): Promise<MiotLoginResult> {
    if (!serviceToken) return { state: 'failed', error: 'serviceToken 不能为空' }
    const client = MinaHTTPClient.fromManualToken(userId, serviceToken, ssecurity)
    let valid = false
    try {
      valid = await client.validateToken()
    } catch { /* treated below */ }
    if (!valid) return { state: 'failed', error: 'Token 校验失败，请重新抓取 serviceToken' }
    const account = this.makeAccount(username || '手动Token', client.getTokenInfo(), '')
    this.persistAccount(account)
    await this.syncDevices(account.id).catch((err: any) => miotLog.warn(`[MIoT] 同步设备失败: ${err?.message || err}`))
    return { state: 'success', accountId: account.id }
  }

  // ===== 扫码登录 =====

  async startQRCodeLogin(): Promise<MiotQRCodeStartResult> {
    this.cleanupQRSessions()
    const loginId = randomToken(8)
    const login = new MiotQRLogin()
    try {
      const info = await login.getQRCode()
      if (!info) return { success: false, message: '获取二维码失败，请稍后重试' }
      this.qrSessions.set(loginId, { login, createdAt: Date.now(), polling: false })
      return { success: true, loginId, qrcodeUrl: info.qrcodeUrl, loginUrl: info.loginUrl }
    } catch (err: any) {
      login.reset()
      return { success: false, message: `获取二维码失败: ${err?.message || err}` }
    }
  }

  async pollQRCode(loginId: string): Promise<MiotQRCodePollResult> {
    this.cleanupQRSessions()
    const session = this.qrSessions.get(loginId)
    if (!session) return { success: false, state: 'expired', message: '二维码会话已过期，请刷新' }
    if (session.polling) return { success: false, state: 'waiting', message: '正在等待扫码结果' }

    session.polling = true
    try {
      const result = await session.login.poll()
      if (result.state === 'confirmed' && result.tokenInfo) {
        const userId = result.tokenInfo.user_id || ''
        const username = `小米账号${userId ? ` ${userId}` : ''}`
        const account = this.makeAccount(username, result.tokenInfo, result.passToken || '')
        this.persistAccount(account)
        this.qrSessions.delete(loginId)
        try {
          await this.syncDevices(account.id)
        } catch (err: any) {
          miotLog.warn(`[MIoT] 扫码登录后同步设备失败: ${err?.message || err}`)
        }
        miotLog.info(`[MIoT] 扫码登录成功 account=${account.id}`)
        return { success: true, state: 'success', accountId: account.id, message: '登录成功' }
      }

      if (result.state === 'expired' || result.state === 'failed') {
        this.qrSessions.delete(loginId)
        session.login.reset()
      }
      return {
        success: false,
        state: result.state === 'confirmed' ? 'failed' : result.state,
        message: result.message,
      }
    } catch (err: any) {
      this.qrSessions.delete(loginId)
      session.login.reset()
      return { success: false, state: 'failed', message: err?.message || String(err) }
    } finally {
      session.polling = false
    }
  }

  private cleanupQRSessions(): void {
    const now = Date.now()
    for (const [id, session] of this.qrSessions) {
      if (now - session.createdAt > QR_SESSION_TTL_MS) {
        session.login.reset()
        this.qrSessions.delete(id)
      }
    }
  }

  private handleAuthResult(
    auth: MinaAuth,
    username: string,
    result: Awaited<ReturnType<MinaAuth['login']>>,
    loginId?: string,
  ): MiotLoginResult {
    if (result.state === 'success' && result.tokenInfo) {
      const account = this.makeAccount(username, result.tokenInfo, auth.getPassToken())
      this.persistAccount(account)
      if (loginId) this.authSessions.delete(loginId)
      void this.syncDevices(account.id).catch((err: any) => miotLog.warn(`[MIoT] 同步设备失败: ${err?.message || err}`))
      return { state: 'success', accountId: account.id }
    }

    const id = loginId ?? hashAccountKey(`${username}:${Date.now()}:${Math.random()}`)
    this.authSessions.set(id, { auth, username, createdAt: Date.now() })
    return {
      state: result.state,
      loginId: id,
      captchaImage: result.captchaImage,
      verifyUrl: result.verifyUrl,
      verifyType: result.verifyType,
      error: result.error,
    }
  }

  private makeAccount(username: string, tokenInfo: MiotAccount['token_info'], passToken: string): MiotAccount {
    const userId = tokenInfo.user_id || ''
    const id = hashAccountKey(`${username}:${userId || tokenInfo.device_id}`)
    const now = Date.now()
    return {
      id,
      username,
      user_id: userId,
      device_id: tokenInfo.device_id,
      pass_token: passToken,
      token_info: tokenInfo,
      created_at: now,
      last_login_at: now,
    }
  }

  private persistAccount(account: MiotAccount): void {
    for (const existing of this.store.getAccounts()) {
      if (existing.username === account.username && existing.id !== account.id) this.store.removeAccount(existing.id)
    }
    const previous = this.store.getAccount(account.id)
    if (previous) account.created_at = previous.created_at
    this.store.upsertAccount(account)
    this.clients.delete(account.id)
  }

  private cleanupAuthSessions(): void {
    const now = Date.now()
    for (const [id, session] of this.authSessions) {
      if (now - session.createdAt > AUTH_SESSION_TTL_MS) this.authSessions.delete(id)
    }
  }

  logout(accountId: string): void {
    this.stopAccountRuntime(accountId)
    this.store.removeAccount(accountId)
    this.clients.delete(accountId)
  }

  private stopAccountRuntime(accountId: string): void {
    for (const [key, monitor] of this.monitors) {
      if (key.startsWith(`${accountId}:`)) {
        monitor.stop()
        this.monitors.delete(key)
      }
    }
    for (const [key, player] of this.players) {
      if (key.startsWith(`${accountId}:`)) {
        player.shutdown()
        this.players.delete(key)
      }
    }
  }

  // ===== 设备 =====

  async syncDevices(accountId: string): Promise<MiotDeviceConfig[]> {
    const client = await this.getClient(accountId)
    if (!client) throw new Error('账号不存在或登录已失效')
    const devices = await client.getDeviceList()
    if (devices.length === 0 && !(await client.validateToken())) {
      throw new Error('登录已失效，请重新登录小米账号')
    }

    const existing = new Map(this.store.getDevices(accountId).map(item => [item.device_id, item]))
    const seen = new Set<string>()
    const defaults = this.store.getSettings()

    for (const device of devices) {
      seen.add(device.deviceID)
      const old = existing.get(device.deviceID)
      this.store.upsertDevice({
        account_id: accountId,
        device_id: device.deviceID,
        name: device.alias || device.name || device.deviceID,
        alias: device.alias ?? '',
        model: device.model ?? '',
        hardware: device.hardware ?? '',
        miot_did: device.miotDID ?? '',
        presence: device.presence ?? '',
        managed: old?.managed ?? true,
        voice_enabled: old?.voice_enabled ?? defaults.voice_enabled,
        volume: old?.volume ?? 0,
        play_mode: old?.play_mode ?? 'order',
        mode_before_ai: old?.mode_before_ai ?? '',
        last_selected_at: old?.last_selected_at ?? 0,
      })
    }
    for (const old of existing.values()) {
      if (!seen.has(old.device_id)) this.store.removeDevice(accountId, old.device_id)
    }
    this.restartMonitors()
    miotLog.info(`[MIoT] 账号 ${accountId} 同步设备 ${devices.length} 台`)
    return this.store.getDevices(accountId)
  }

  updateDevice(accountId: string, deviceId: string, patch: Partial<MiotDeviceConfig>): MiotDeviceConfig | undefined {
    const allowed: Partial<MiotDeviceConfig> = {}
    if (patch.managed !== undefined) allowed.managed = !!patch.managed
    if (patch.voice_enabled !== undefined) allowed.voice_enabled = !!patch.voice_enabled
    if (patch.play_mode !== undefined) allowed.play_mode = patch.play_mode
    if (patch.volume !== undefined) allowed.volume = Math.max(0, Math.min(100, Math.floor(Number(patch.volume) || 0)))
    if (patch.last_selected_at !== undefined) allowed.last_selected_at = Number(patch.last_selected_at) || 0
    const device = this.store.updateDevice(accountId, deviceId, allowed)
    if (device && (patch.managed !== undefined || patch.voice_enabled !== undefined)) this.restartMonitors()
    return device
  }

  listDevices(): MiotDeviceInfo[] {
    return this.store.getDevices().map(device => {
      const account = this.store.getAccount(device.account_id)
      return {
        accountId: device.account_id,
        accountName: account?.username ?? '',
        deviceId: device.device_id,
        name: device.name,
        alias: device.alias,
        model: device.model,
        hardware: device.hardware,
        miotDID: device.miot_did,
        presence: device.presence,
        managed: device.managed,
        voiceEnabled: device.voice_enabled,
        volume: device.volume,
        playMode: device.play_mode,
        lastSelectedAt: device.last_selected_at,
      }
    })
  }

  getAccountsSafe(): Array<{ id: string; username: string; user_id: string; last_login_at: number; token_expires_at: number }> {
    return this.store.getAccounts().map(account => ({
      id: account.id,
      username: account.username,
      user_id: account.user_id,
      last_login_at: account.last_login_at,
      token_expires_at: account.token_info?.services?.[MINA_SID]?.expires_at ?? 0,
    }))
  }

  getPlayer(accountId: string, deviceId: string): MiotPlayer | null {
    if (!this.store.getAccount(accountId) || !this.store.getDevice(accountId, deviceId)) return null
    const key = getDeviceKey(accountId, deviceId)
    let player = this.players.get(key)
    if (!player) {
      player = new MiotPlayer(accountId, deviceId, {
        store: this.store,
        controller: this,
        getSettings: () => this.store.getSettings(),
        recommend: (seed, exclude, limit) => this.recommendSameType(accountId, deviceId, seed, exclude, limit),
      })
      this.players.set(key, player)
    }
    return player
  }

  async getPlayback(accountId: string, deviceId: string): Promise<MiotPlaybackView | null> {
    const player = this.getPlayer(accountId, deviceId)
    return player ? player.getView() : null
  }

  // ===== AI 分类与同类推荐 =====

  getAiState(): MiotAiState {
    const settings = this.store.getSettings()
    const daily = this.store.getAiDailyCount()
    return {
      enabled: settings.ai_recommend_enabled,
      error: this.store.getAiError(),
      cachedTypes: this.store.getAiTypeCount(),
      dailyCount: daily.count,
      dailyLimit: settings.ai_daily_limit,
      provider: settings.ai_provider,
      providerLabel: settings.ai_provider === 'openai' ? '外部大模型' : '小爱音箱内置 AI',
      model: settings.ai_provider === 'openai' ? settings.ai_api_model : '',
      intentEnabled: settings.ai_intent_enabled,
      correctEnabled: settings.ai_correct_enabled,
    }
  }

  clearAiError(): MiotAiState {
    this.store.clearAiError()
    this.aiFailureStreaks.clear()
    return this.getAiState()
  }

  private resetAiFailure(key: string): void {
    this.aiFailureStreaks.delete(key)
  }

  private recordAiFailure(key: string): { count: number; threshold: number; disabled: boolean } {
    const settings = this.store.getSettings()
    const threshold = normalizeAiFailureThreshold(settings.ai_failure_threshold)
    const windowMs = normalizeAiFailureWindow(settings.ai_failure_window_min) * 60000
    const now = Date.now()
    const previous = this.aiFailureStreaks.get(key)
    const count = previous && now - previous.lastAt <= windowMs ? previous.count + 1 : 1
    this.aiFailureStreaks.set(key, { count, lastAt: now })
    return { count, threshold, disabled: count >= threshold }
  }

  private async acquireAiLock(key: string, waitMs: number): Promise<(() => void) | null> {
    const startedAt = Date.now()
    while (this.aiLocks.has(key)) {
      if (Date.now() - startedAt >= waitMs) return null
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    this.aiLocks.set(key, gate)
    return () => {
      if (this.aiLocks.get(key) === gate) this.aiLocks.delete(key)
      release()
    }
  }

  /**
   * 按当前设置创建 AI 提问通道。
   * 小爱内置 AI 需要设备在线并且会打断播放；外部模型走 OpenAI 兼容接口，两者共用上层的重试/额度/失败统计。
   */
  private createAiProvider(accountId: string, deviceId: string): AiChatProvider {
    const settings = this.store.getSettings()
    if (settings.ai_provider === 'openai') {
      return createOpenAiProvider({
        baseUrl: settings.ai_api_base_url,
        apiKey: settings.ai_api_key,
        model: settings.ai_api_model,
        temperature: settings.ai_api_temperature,
      })
    }
    return {
      id: 'xiaoai',
      label: '小爱音箱内置 AI',
      needsDevice: true,
      askOnce: (prompt, options) => this.askSpeaker(
        accountId,
        deviceId,
        prompt,
        options.marker || '',
        options.timeoutMs,
        options.pollMs || AI_INTENT_POLL_MS,
        false,
        options.lockWaitMs ?? 0,
        options.timeoutMessage || '小爱没有返回内容',
        options.validate,
        options.abortOnNoise === true,
      ),
    }
  }

  /**
   * 内部提问只认发问之后产生、含标记且未消费过的新对话记录（水位线防止重试复用旧回答）。
   * 播放回执类回答（官方点播应答）不算真实回答，默认继续等一小段宽限时间；
   * abortOnNoise=true 时立即返回回执交给上层放弃本次提问——小爱把问题当点歌执行，
   * 继续等待或重试只会反复起播官方音源。
   */
  private async askSpeaker(
    accountId: string,
    deviceId: string,
    prompt: string,
    marker: string,
    timeoutMs: number,
    pollMs: number,
    silent: boolean,
    lockWaitMs: number,
    timeoutMessage: string,
    validate?: (answer: string) => boolean,
    abortOnNoise = false,
  ): Promise<string> {
    const key = getDeviceKey(accountId, deviceId)
    const release = await this.acquireAiLock(key, lockWaitMs)
    if (!release) throw new Error('AI 正在处理其他请求，请稍后再试')
    try {
      const device = this.store.getDevice(accountId, deviceId)
      if (!device) throw new Error('设备不存在，请重新同步设备')
      if (!device.miot_did) throw new Error('设备缺少 miotDID，请重新同步设备后再试')
      if (!device.hardware) throw new Error('设备缺少硬件型号，无法读取小爱回答')

      const cloud = await this.getCloudClient(accountId)
      const client = await this.getClient(accountId)
      if (!client) throw new Error('小爱客户端未初始化，请重新登录')

      const watermarkKey = `${key}|${marker}`
      const startedAt = Date.now()
      await cloud.executeTextDirective(device.miot_did, prompt, silent)

      let lastAnswer = ''
      let lastNoiseAt = 0
      while (Date.now() - startedAt < timeoutMs) {
        if (lastNoiseAt && Date.now() - lastNoiseAt >= AI_NOISE_GRACE_MS) break
        await new Promise(resolve => setTimeout(resolve, pollMs))
        let messages: Awaited<ReturnType<MinaHTTPClient['getLatestAskFromXiaoai']>> = null
        try {
          messages = await client.getLatestAskFromXiaoai(deviceId, device.hardware, 5)
        } catch (err: any) {
          miotLog.warn(`[MIoT] AI 读取对话失败: ${err?.message || err}`)
        }
        const since = Math.max(startedAt - AI_RECORD_SKEW_MS, this.askWatermarks.get(watermarkKey) || 0)
        const item = selectLatestInternalAnswer(messages, marker, since)
        if (!item) continue
        this.askWatermarks.set(watermarkKey, item.timestamp)
        if (!validate || validate(item.answer)) return item.answer
        lastAnswer = item.answer
        if (!isPlaybackNoiseAnswer(item.answer)) return item.answer
        if (abortOnNoise) return item.answer
        lastNoiseAt = Date.now()
        miotLog.info(`[MIoT] ${marker} 收到播放回执，继续等待真实回答: ${item.answer.slice(0, 80)}`)
      }
      if (lastAnswer) return lastAnswer
      throw new Error(timeoutMessage)
    } finally {
      release()
    }
  }

  /**
   * 带重试的 AI 询问：首次额度由调用方预扣，每次重试再扣一次；
   * 超时/异常重试，validate 判定回答不可用（如分类无法识别）同样重试。
   * abortOnNoise=true 时播放回执直接作为最终结果返回，不再重试——
   * 每次重试都会重新下发文本指令，小爱会再次起播官方音源。
   * 全部尝试失败时抛出最后一次错误；只有回答不可用时返回最后一次回答，交给调用方兜底。
   */
  private async askSpeakerWithRetry(
    accountId: string,
    deviceId: string,
    prompt: string,
    marker: string,
    timeoutMs: number,
    pollMs: number,
    lockWaitMs: number,
    timeoutMessage: string,
    retries: number,
    validate?: (answer: string) => boolean,
    abortOnNoise = false,
  ): Promise<string> {
    const attempts = 1 + normalizeAiRetryCount(retries)
    const provider = this.createAiProvider(accountId, deviceId)
    let lastAnswer = ''
    let lastError: any = null
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) {
        const limit = this.store.getSettings().ai_daily_limit
        const quota = this.store.bumpAiDaily(limit)
        if (!quota.allowed) throw new Error(`AI 分析达到每日上限（${limit} 次），停止重试`)
      }
      let retryDelay = AI_RETRY_DELAY_MS
      try {
        const answer = await provider.askOnce(prompt, {
          marker,
          timeoutMs,
          pollMs,
          lockWaitMs,
          timeoutMessage,
          validate,
          abortOnNoise,
        })
        lastAnswer = answer
        lastError = null
        if (!validate || validate(answer)) return answer
        const noise = isPlaybackNoiseAnswer(answer)
        if (noise) retryDelay = AI_RETRY_NOISE_DELAY_MS
        miotLog.warn(`[MIoT] ${marker} 回答无法识别（第 ${attempt}/${attempts} 次${noise ? `，播放回执${abortOnNoise ? '，已停止重试' : ''}` : ''}）: ${answer.slice(0, 120)}`)
        if (noise && abortOnNoise) return lastAnswer
      } catch (err: any) {
        lastError = err
        const message = String(err?.message || err)
        // 额度/占用/登录/设备配置/密钥与请求参数类问题重试也不会成功，直接交给上层
        if (/每日上限|正在处理其他请求|登录|token|认证|授权|passToken|ssecurity|未初始化|账号不存在|401|403|unauthorized|forbidden|设备不存在|miotDID|硬件型号|重新同步设备|未填写外部模型 API Key|外部模型返回 4\d\d/i.test(message)) {
          throw err
        }
        miotLog.warn(`[MIoT] ${marker} 第 ${attempt}/${attempts} 次失败: ${message}`)
      }
      if (attempt < attempts) await new Promise(resolve => setTimeout(resolve, retryDelay))
    }
    if (lastError) throw lastError
    return lastAnswer
  }

  private async classifySongType(
    accountId: string,
    deviceId: string,
    song: MiotSong,
    beforeAsk?: () => void,
  ): Promise<{ type: string; cached: boolean }> {
    const cacheKey = songTypeCacheKey(song)
    const cached = this.store.getSongType(cacheKey)
    if (cached) return { type: cached, cached: true }

    const device = this.store.getDevice(accountId, deviceId)
    const settings = this.store.getSettings()
    // 小爱内置 AI 依赖设备字段；外部模型只用设备做日志归属，不要求设备在线
    if (settings.ai_provider !== 'openai') {
      if (!device) throw new Error('设备不存在，请重新同步设备')
      if (!device.miot_did) throw new Error('设备缺少 miotDID，请重新同步设备后再试')
      if (!device.hardware) throw new Error('设备缺少硬件型号，无法读取小爱回答')
    }

    const limit = settings.ai_daily_limit
    const quota = this.store.bumpAiDaily(limit)
    if (!quota.allowed) throw new Error(`AI 分析达到每日上限（${limit} 次）`)

    const prompt = buildClassifyPrompt(song, settings.ai_classify_prompt)
    miotLog.info(`[MIoT] AI 分类请求 provider=${settings.ai_provider} device=${device?.name || deviceId} song="${song.name}"`)
    this.recordAiLog(accountId, deviceId, {
      question: prompt,
      command: 'ai_classify_request',
      note: `AI 分类请求：${song.name}${song.singer ? ` - ${song.singer}` : ''}`,
    })

    // 只有小爱内置 AI 会打断播放，外部模型不需要暂停/取流基线
    if (settings.ai_provider !== 'openai') beforeAsk?.()
    const answer = await this.askSpeakerWithRetry(
      accountId,
      deviceId,
      prompt,
      AI_CLASSIFY_MARKER,
      normalizeAiClassifyTimeoutSec(settings.ai_classify_timeout_sec) * 1000,
      AI_CLASSIFY_POLL_MS,
      15000,
      'AI 分类超时，小爱没有返回类型',
      normalizeAiRetryCount(settings.ai_retry_count),
      value => !!parseSongType(value),
      // 小爱把分类问题当成点歌执行时只会回播放回执，再重试会反复起播官方音源
      true,
    )
    this.resetAiFailure(getDeviceKey(accountId, deviceId))

    const type = parseSongType(answer)
    if (!type) {
      miotLog.warn(`[MIoT] AI 分类回答无法识别: ${answer.slice(0, 120)}`)
      this.recordAiLog(accountId, deviceId, {
        question: `AI 分类返回：${song.name}`,
        answer,
        command: 'ai_classify_result',
        note: '回答无法识别，本次按“其他”处理且不缓存',
        executed: false,
      })
      return { type: AI_OTHER_TYPE, cached: false }
    }
    this.store.setSongType(cacheKey, type)
    miotLog.info(`[MIoT] AI 分类 "${song.name}" → ${type}`)
    this.recordAiLog(accountId, deviceId, {
      question: `AI 分类返回：${song.name}`,
      answer,
      command: 'ai_classify_result',
      note: `类型 → ${type}（${type === AI_OTHER_TYPE ? '缓存 5 分钟' : '已缓存'}）`,
    })
    return { type, cached: false }
  }

  async resolveVoiceIntent(
    accountId: string,
    deviceId: string,
    query: string,
  ): Promise<MiotVoiceIntentResult> {
    const settings = this.store.getSettings()
    if (!settings.ai_recommend_enabled) return { intent: null }
    if (!settings.ai_intent_enabled) return { intent: null }
    const commands = this.store.getVoiceCommands()
    if (!shouldAnalyzeIntent(query, commands)) return { intent: null }
    const device = this.store.getDevice(accountId, deviceId)
    if (!device) return { intent: null }

    const lockKey = getDeviceKey(accountId, deviceId)
    if (this.aiLocks.has(lockKey)) {
      miotLog.info(`[MIoT] AI 正忙，跳过意图解析 device=${device.name} query="${query}"`)
      return { intent: null }
    }

    const limit = settings.ai_daily_limit
    const quota = this.store.bumpAiDaily(limit)
    if (!quota.allowed) {
      miotLog.warn(`[MIoT] AI 意图解析达到每日上限（${limit} 次），跳过`)
      return { intent: null }
    }

    const prompt = buildIntentPrompt(query, settings.ai_intent_prompt, commands)
    const player = this.getPlayer(accountId, deviceId)
    this.recordAiLog(accountId, deviceId, {
      question: `AI 指令解析请求：${query}`,
      answer: prompt,
      answer_label: '发送文本',
      command: 'ai_intent_request',
      note: 'AI 指令解析请求',
    })

    try {
      const answer = await this.askSpeakerWithRetry(
        accountId,
        deviceId,
        prompt,
        AI_INTENT_MARKER,
        normalizeAiIntentTimeoutSec(settings.ai_intent_timeout_sec) * 1000,
        AI_INTENT_POLL_MS,
        0,
        'AI 指令解析超时，小爱没有返回内容',
        normalizeAiRetryCount(settings.ai_retry_count),
        value => {
          const parsed = parseIntentAnswer(value, commands)
          return parsed.noIntent || !!parsed.intent
        },
      )
      this.resetAiFailure(lockKey)
      const parsed = parseIntentAnswer(answer, commands)
      if (parsed.noIntent) {
        this.recordAiLog(accountId, deviceId, {
          question: `AI 指令解析返回：${query}`,
          answer,
          command: 'ai_intent_result',
          note: '未识别到可执行口令，本次跳过',
          executed: false,
        })
        return { intent: null }
      }
      if (!parsed.intent) {
        miotLog.warn(`[MIoT] AI 意图回答无法识别: ${answer.slice(0, 120)}`)
        this.recordAiLog(accountId, deviceId, {
          question: `AI 指令解析返回：${query}`,
          answer,
          command: 'ai_intent_result',
          note: '回答无法识别，本次跳过（不影响 AI 开关）',
          executed: false,
        })
        return { intent: null }
      }
      miotLog.info(`[MIoT] AI 指令解析 "${query}" → ${formatIntent(parsed.intent)}`)
      this.recordAiLog(accountId, deviceId, {
        question: `AI 指令解析返回：${query}`,
        answer,
        command: 'ai_intent_result',
        note: `口令 → ${formatIntent(parsed.intent)}`,
      })
      return { intent: parsed.intent }
    } catch (err: any) {
      const outcome = await this.handleAiFailure(accountId, deviceId, err, player, 'intent')
      return { intent: null, failed: true, disabled: outcome.disabled, note: outcome.note }
    }
  }

  /**
   * 点歌搜索不可靠时（多为语音识别错别字），借小爱把歌名纠正一次。
   * 返回纠正后可重新搜索的名称；AI 关闭、无额度或纠正失败时返回 null。
   */
  async correctSongName(
    accountId: string,
    deviceId: string,
    query: string,
  ): Promise<string | null> {
    const settings = this.store.getSettings()
    if (!settings.ai_recommend_enabled) return null
    if (!settings.ai_correct_enabled) return null
    const text = String(query || '').replace(/\s+/g, ' ').trim()
    if (!text || text.length > 40) return null
    const device = this.store.getDevice(accountId, deviceId)
    if (!device) return null

    const cacheKey = text.toLowerCase()
    const cached = correctionCache.get(cacheKey)
    if (cached && Date.now() - cached.at < CORRECTION_CACHE_TTL_MS) {
      miotLog.info(`[MIoT] 歌名纠正命中缓存 "${text}" → "${cached.name}"`)
      return cached.name
    }

    const lockKey = getDeviceKey(accountId, deviceId)
    if (this.aiLocks.has(lockKey)) {
      miotLog.info(`[MIoT] AI 正忙，跳过歌名纠正 device=${device.name} query="${text}"`)
      return null
    }

    const limit = settings.ai_daily_limit
    const quota = this.store.bumpAiDaily(limit)
    if (!quota.allowed) {
      miotLog.warn(`[MIoT] AI 歌名纠正达到每日上限（${limit} 次），跳过`)
      return null
    }

    const prompt = buildCorrectionPrompt(text)
    this.recordAiLog(accountId, deviceId, {
      question: `AI 歌名纠正请求：${text}`,
      answer: prompt,
      answer_label: '发送文本',
      command: 'ai_correct_request',
      note: 'AI 歌名纠正请求',
    })

    try {
      const answer = await this.askSpeakerWithRetry(
        accountId,
        deviceId,
        prompt,
        AI_CORRECT_MARKER,
        normalizeAiIntentTimeoutSec(settings.ai_intent_timeout_sec) * 1000,
        AI_INTENT_POLL_MS,
        0,
        'AI 歌名纠正超时，小爱没有返回内容',
        normalizeAiRetryCount(settings.ai_retry_count),
        value => !!parseCorrectedName(value),
      )
      this.resetAiFailure(lockKey)
      const corrected = parseCorrectedName(answer)
      if (!corrected) {
        this.recordAiLog(accountId, deviceId, {
          question: `AI 歌名纠正返回：${text}`,
          answer,
          command: 'ai_correct_result',
          note: '未纠正出可用的歌名',
          executed: false,
        })
        return null
      }
      miotLog.info(`[MIoT] AI 歌名纠正 "${text}" → "${corrected}"`)
      rememberCorrection(cacheKey, corrected)
      this.recordAiLog(accountId, deviceId, {
        question: `AI 歌名纠正返回：${text}`,
        answer,
        command: 'ai_correct_result',
        note: `歌名纠正 → ${corrected}`,
      })
      return corrected
    } catch (err: any) {
      const outcome = await this.handleAiFailure(
        accountId,
        deviceId,
        err,
        this.getPlayer(accountId, deviceId),
        'correct',
      )
      miotLog.warn(`[MIoT] AI 歌名纠正失败: ${err?.message || err}${outcome.note ? `（${outcome.note}）` : ''}`)
      return null
    }
  }

  private async handleAiFailure(
    accountId: string,
    deviceId: string,
    error: any,
    player: MiotPlayer | null,
    source: 'recommend' | 'intent' | 'correct' = 'recommend',
  ): Promise<{ disabled: boolean; note: string }> {
    const device = this.store.getDevice(accountId, deviceId)
    const key = getDeviceKey(accountId, deviceId)
    const message = String(error?.message || error || '未知错误')
    const sourceLabel = source === 'intent' ? '意图解析' : source === 'correct' ? '歌名纠正' : '自动推歌'

    if (/每日上限|正在处理其他请求/.test(message)) {
      miotLog.warn(`[MIoT] AI ${sourceLabel}跳过: ${message}`)
      return { disabled: false, note: 'AI 正忙或达到每日额度，本次跳过' }
    }

    const authFailure = /登录|token|认证|授权|passToken|ssecurity|未初始化|账号不存在|401|403|unauthorized|forbidden/i.test(message)
    const configFailure = /设备不存在|miotDID|硬件型号|重新同步设备/i.test(message)
    const immediate = authFailure || configFailure

    if (!immediate) {
      const failure = this.recordAiFailure(key)
      if (!failure.disabled) {
        miotLog.warn(`[MIoT] AI ${sourceLabel}暂时未响应（${failure.count}/${failure.threshold}），保持开启: ${message}`)
        this.recordAiLog(accountId, deviceId, {
          question: source === 'intent'
            ? 'AI 意图解析暂时未响应'
            : source === 'correct' ? 'AI 歌名纠正暂时未响应' : 'AI 推荐暂时未响应',
          answer: message,
          answer_label: '错误信息',
          command: 'ai_retry',
          note: `连续失败 ${failure.count}/${failure.threshold}，保持 AI 开启，等待下次重试`,
          executed: false,
        })
        return { disabled: false, note: `AI 暂时未响应（${failure.count}/${failure.threshold}），保持开启` }
      }
      return this.disableAi(accountId, deviceId, message, player, source, device?.name || '',
        `连续 ${failure.count} 次未响应，已自动关闭 AI 分析`)
    }

    this.aiFailureStreaks.delete(key)
    return this.disableAi(accountId, deviceId, message, player, source, device?.name || '',
      authFailure ? '登录或 Token 异常，已自动关闭 AI 分析' : '设备配置异常，已自动关闭 AI 分析')
  }

  private async disableAi(
    accountId: string,
    deviceId: string,
    message: string,
    player: MiotPlayer | null,
    source: 'recommend' | 'intent' | 'correct',
    deviceName: string,
    note: string,
  ): Promise<{ disabled: boolean; note: string }> {
    const sourceLabel = source === 'intent' ? '意图解析' : source === 'correct' ? '歌名纠正' : '自动推歌'
    this.store.setAiError({
      message,
      at: Date.now(),
      account_id: accountId,
      device_id: deviceId,
      device_name: deviceName,
    })
    this.store.updateSettings({ ai_recommend_enabled: false })
    miotLog.warn(`[MIoT] AI ${sourceLabel}异常，已自动关闭: ${message}`)
    this.recordAiLog(accountId, deviceId, {
      question: source === 'intent'
        ? 'AI 意图解析异常'
        : source === 'correct' ? 'AI 歌名纠正异常' : 'AI 推荐异常',
      answer: message,
      answer_label: '错误信息',
      command: 'ai_error',
      note,
      executed: false,
    })
    // 外部模型的错误与音箱无关，不用 TTS 播报，避免 API 异常时音箱反复说话
    if (player && this.store.getSettings().ai_provider !== 'openai') {
      const short = message.length > 48 ? `${message.slice(0, 48)}…` : message
      await player.announce(`AI分析出错：${short}。已关闭AI分析，请在小爱页面清除错误记录后重新开启。`)
    }
    return { disabled: true, note: 'AI 分析异常，已关闭 AI 开关' }
  }

  /**
   * 自动推歌核心：开启 AI 时先分类（有缓存不重复询问），连续未响应达到阈值才关闭 AI 并继续兜底；
   * 返回的歌曲已排除种子同名翻唱与队列中已存在的曲目。
   */
  async recommendSameType(
    accountId: string,
    deviceId: string,
    seed: MiotSong,
    exclude: string[],
    limit = 20,
  ): Promise<{ songs: MiotSong[]; type: string }> {
    const settings = this.store.getSettings()
    const player = this.getPlayer(accountId, deviceId)
    let type: string = guessSongType(seed)
    let forceChart = false

    if (settings.ai_recommend_enabled) {
      let streamBaseline: StreamFetchStats | null = null
      let spokeFallback = false
      try {
        const result = await this.classifySongType(accountId, deviceId, seed, () => {
          streamBaseline = player?.captureStreamFetchStats() ?? null
        })
        if (result.type === AI_OTHER_TYPE) {
          // 类型未识别：固定用流行兜底推荐，并在该种子首次判定时提示一次
          type = AI_FALLBACK_TYPE
          forceChart = true
          const seedKey = songTypeCacheKey(seed)
          const announce = !result.cached && !fallbackNotified.has(seedKey) && !!player
          if (announce) {
            fallbackNotified.add(seedKey)
            if (fallbackNotified.size > FALLBACK_NOTIFIED_LIMIT) fallbackNotified.clear()
          }
          miotLog.info(`[MIoT] AI 分类未识别 "${seed.name}"，兜底推荐${AI_FALLBACK_TYPE}${announce ? '（已提示用户）' : ''}`)
          if (announce) {
            spokeFallback = true
            await player.announce(`歌曲类型未识别，现在帮你推荐${AI_FALLBACK_TYPE}歌曲`)
            // 播报会打断种子播放，主动恢复；设备已停止时重发当前歌
            await player.ensureDevicePlaying(true).catch(() => {})
          }
        } else if (result.type) {
          type = result.type
        }
        if (result.cached) miotLog.info(`[MIoT] AI 分类命中缓存: "${seed.name}" → ${result.type}`)
      } catch (err: any) {
        await this.handleAiFailure(accountId, deviceId, err, player)
      } finally {
        // 分类提问会打断音箱当前播放，回答问题后恢复；被官方会话顶掉时按基线重发落雪音源；
        // 歌曲已自然结束时不要重播。外部模型不打断播放，无需恢复；
        // 兜底播报后已经主动恢复过，不重复处理。
        if (player && !spokeFallback && settings.ai_provider !== 'openai') {
          await player.ensureDevicePlaying(false, streamBaseline ?? undefined)
        }
      }
    }

    try {
      const result = await collectRecommendations(seed, {
        username: settings.username,
        type,
        exclude,
        limit,
        forceChart,
      })
      miotLog.info(`[MIoT] 同类推荐 seed="${seed.name}" type=${result.type || '未知'} 数量=${result.songs.length}`)
      const fallback = !this.store.getSettings().ai_recommend_enabled
      this.recordAiLog(accountId, deviceId, {
        question: `AI 同类推荐：${seed.name}${seed.singer ? ` - ${seed.singer}` : ''}`,
        answer: result.songs.slice(0, 3).map(song => `${song.name}${song.singer ? ` - ${song.singer}` : ''}`).join('；'),
        answer_label: '推荐歌曲',
        command: 'ai_recommend',
        note: `类型 ${result.type || '未知'} · ${result.songs.length} 首${forceChart ? `（类型未识别，兜底${AI_FALLBACK_TYPE}）` : ''}${fallback ? '（兜底推荐）' : ''}`,
        executed: result.songs.length > 0,
      })
      return { songs: result.songs, type: result.type || type }
    } catch (err: any) {
      miotLog.warn(`[MIoT] 同类推荐失败 seed="${seed.name}": ${err?.message || err}`)
      this.recordAiLog(accountId, deviceId, {
        question: `AI 同类推荐失败：${seed.name}`,
        answer: String(err?.message || err),
        answer_label: '错误信息',
        command: 'ai_error',
        note: '同类推荐获取失败，本次不续播',
        executed: false,
      })
      return { songs: [], type }
    }
  }

  // ===== 客户端与 token 刷新 =====

  async getClient(accountId: string): Promise<MinaHTTPClient | null> {
    const account = this.store.getAccount(accountId)
    if (!account) return null
    this.maybeRefresh(account)
    let client = this.clients.get(accountId)
    if (!client) {
      client = new MinaHTTPClient(account.token_info, () => this.refreshAccount(accountId))
      this.clients.set(accountId, client)
    }
    return client
  }

  private maybeRefresh(account: MiotAccount): void {
    if (!account.pass_token) return
    const service = account.token_info?.services?.[MINA_SID]
    if (!service?.expires_at) return
    if (service.expires_at - Date.now() > TOKEN_REFRESH_THRESHOLD_HOURS * 3600 * 1000) return
    void this.refreshAccount(account.id)
  }

  /**
   * MIoT 云端接口（文本指令）需要 xiaomiio 的 serviceToken，扫码登录只拿到 micoapi。
   * 这里用保存的 passToken 懒换取并缓存，过期前 3 小时自动续期。
   * 云端若仍返回 401（本地 expires_at 不可信），refreshToken 会强制重换一次再重试。
   */
  async getCloudClient(accountId: string): Promise<MiotCloudClient> {
    const account = this.store.getAccount(accountId)
    if (!account) throw new Error('小米账号不存在，请重新登录')
    const token = this.getCachedCloudToken(accountId) ?? await this.ensureXiaomiIoToken(accountId)

    return new MiotCloudClient({
      userId: token.userId || account.user_id,
      deviceId: account.device_id,
      serviceToken: token.serviceToken,
      refreshToken: () => {
        miotLog.warn(`[MIoT] 小米云 token 被拒绝，强制刷新授权: ${account.username}`)
        return this.ensureXiaomiIoToken(accountId, true)
      },
    })
  }

  private isCloudTokenFresh(service?: MiotServiceToken): boolean {
    if (!service?.service_token || !service.ssecurity) return false
    const expiresAt = Number(service.expires_at)
    if (!Number.isFinite(expiresAt)) return false
    return expiresAt - Date.now() > TOKEN_REFRESH_THRESHOLD_HOURS * 3600 * 1000
  }

  private getCachedCloudToken(accountId: string): MiotCloudRefreshResult | null {
    const account = this.store.getAccount(accountId)
    const service = account?.token_info?.services?.[XIAOMI_IO_SID]
    if (!account || !this.isCloudTokenFresh(service)) return null
    return { serviceToken: service!, userId: account.user_id }
  }

  private ensureXiaomiIoToken(accountId: string, force = false): Promise<MiotCloudRefreshResult> {
    const existing = this.ioTokenTasks.get(accountId)
    if (existing) return existing

    if (!force) {
      const cached = this.getCachedCloudToken(accountId)
      if (cached) return Promise.resolve(cached)
    }

    const account = this.store.getAccount(accountId)
    if (!account) return Promise.reject(new Error('小米账号不存在，请重新登录'))

    const task = this.refreshXiaomiIoToken(account).finally(() => {
      this.ioTokenTasks.delete(accountId)
    })
    this.ioTokenTasks.set(accountId, task)
    return task
  }

  private async refreshXiaomiIoToken(account: MiotAccount): Promise<MiotCloudRefreshResult> {
    if (!account.pass_token) {
      throw new Error('账号缺少 passToken，无法调用小米云；请改用扫码或密码重新登录')
    }
    miotLog.info(`[MIoT] 获取小米云授权: ${account.username}`)
    let result: Awaited<ReturnType<MinaAuth['refreshByPassToken']>>
    try {
      const auth = new MinaAuth(account.device_id)
      result = await auth.refreshByPassToken(account.pass_token, account.user_id, XIAOMI_IO_SID)
    } catch (err: any) {
      throw new Error(`获取小米云授权失败: ${err?.message || err}`)
    }
    const service = result.tokenInfo?.services?.[XIAOMI_IO_SID]
    if (result.state !== 'success' || !service?.service_token || !service.ssecurity) {
      throw new Error(result.error || '获取小米云授权失败，请重新登录小米账号')
    }
    const userId = result.tokenInfo?.user_id || account.user_id
    const current = this.store.getAccount(account.id)
    if (current) {
      current.token_info.services = { ...current.token_info.services, [XIAOMI_IO_SID]: service }
      if (userId) current.user_id = userId
      this.store.upsertAccount(current)
    }
    miotLog.info(`[MIoT] 小米云授权已更新: ${account.username}`)
    return { serviceToken: service, userId }
  }

  private refreshAccount(accountId: string): Promise<boolean> {
    const existing = this.refreshing.get(accountId)
    if (existing) return existing
    const task = this.doRefresh(accountId).finally(() => this.refreshing.delete(accountId))
    this.refreshing.set(accountId, task)
    return task
  }

  private async doRefresh(accountId: string): Promise<boolean> {
    const account = this.store.getAccount(accountId)
    if (!account || !account.pass_token) return false
    miotLog.info(`[MIoT] 刷新账号 token: ${account.username}`)
    try {
      const auth = new MinaAuth(account.device_id)
      const result = await auth.refreshByPassToken(account.pass_token, account.user_id)
      if (result.state !== 'success' || !result.tokenInfo) {
        miotLog.warn(`[MIoT] token 刷新失败 ${account.username}: ${result.error || result.state}`)
        return false
      }
      // 只更新 micoapi，保留已缓存的 xiaomiio 云端授权
      account.token_info = {
        ...result.tokenInfo,
        services: { ...account.token_info.services, ...result.tokenInfo.services },
      }
      account.user_id = result.tokenInfo.user_id || account.user_id
      account.last_login_at = Date.now()
      account.pass_token = auth.getPassToken() || account.pass_token
      this.store.upsertAccount(account)
      this.clients.get(accountId)?.updateTokenInfo(result.tokenInfo)
      return true
    } catch (err: any) {
      miotLog.warn(`[MIoT] token 刷新异常 ${account.username}: ${err?.message || err}`)
      return false
    }
  }

  // ===== 设备控制器（供播放器使用） =====

  async playUrl(accountId: string, deviceId: string, url: string, meta: { title: string; artist?: string }): Promise<MiotPlayCommandResult> {
    const client = await this.getClient(accountId)
    if (!client) return 'failed'
    const device = this.store.getDevice(accountId, deviceId)
    return client.playByUrl(deviceId, url, device?.hardware ?? '', this.store.getSettings().keep_light)
  }

  async pause(accountId: string, deviceId: string): Promise<'paused' | 'stopped' | 'failed'> {
    const client = await this.getClient(accountId)
    return client ? client.playerPauseVerified(deviceId) : 'failed'
  }

  async resume(accountId: string, deviceId: string): Promise<boolean> {
    const client = await this.getClient(accountId)
    return client ? client.playerResume(deviceId) : false
  }

  async stop(accountId: string, deviceId: string): Promise<boolean> {
    const client = await this.getClient(accountId)
    return client ? client.playerStop(deviceId) : false
  }

  async getPlayState(accountId: string, deviceId: string): Promise<MiotDevicePlayState | null> {
    const client = await this.getClient(accountId)
    if (!client) return null
    const result = await client.getPlayerStatus(deviceId, { verify: true })
    const info = (result?.data as { info?: unknown } | undefined)?.info
    if (typeof info !== 'string') return null
    try {
      const parsed = JSON.parse(info) as {
        status?: unknown
        play_song_detail?: { position?: unknown; duration?: unknown }
      }
      if (typeof parsed.status !== 'number' || !Number.isFinite(parsed.status) || parsed.status < 0) return null
      const rawPosition = parsed.play_song_detail?.position
      const rawDuration = parsed.play_song_detail?.duration
      const hasPosition = typeof rawPosition === 'number' && Number.isFinite(rawPosition) && rawPosition >= 0
      const position = hasPosition ? (rawPosition as number) / 1000 : 0
      const duration = typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
        ? (rawDuration as number) / 1000
        : 0
      return { status: parsed.status, position, duration, hasPosition }
    } catch {
      return null
    }
  }

  async readVolume(accountId: string, deviceId: string): Promise<number> {
    const client = await this.getClient(accountId)
    return client ? client.getVolume(deviceId) : -1
  }

  async setVolume(accountId: string, deviceId: string, volume: number): Promise<boolean> {
    const client = await this.getClient(accountId)
    return client ? client.setVolume(deviceId, volume) : false
  }

  async textToSpeech(accountId: string, deviceId: string, text: string): Promise<boolean | null> {
    const client = await this.getClient(accountId)
    return client ? client.textToSpeech(deviceId, text) : false
  }

  // ===== 语音监听 =====

  private voiceMonitorContext() {
    return {
      getPlayer: (accountId: string, deviceId: string) => this.getPlayer(accountId, deviceId),
      getSettings: () => this.store.getSettings(),
      getCommands: () => this.store.getVoiceCommands(),
      getHardware: (accountId: string, deviceId: string) => this.store.getDevice(accountId, deviceId)?.hardware ?? null,
      getLatestAsk: async (accountId: string, deviceId: string, hardware: string, limit: number) => {
        const client = await this.getClient(accountId)
        if (!client) return null
        const messages = await client.getLatestAskFromXiaoai(deviceId, hardware, limit)
        if (messages === null) return null
        return messages.map(message => ({
          timestamp_ms: message.timestamp_ms,
          query: message.response?.answer?.[0]?.question ?? '',
          answer: message.response?.answer?.[0]?.content ?? '',
        }))
      },
      isInternalQuery: (question: string) => isAiInternalQuery(question),
      resolveIntent: (accountId: string, deviceId: string, query: string) =>
        this.resolveVoiceIntent(accountId, deviceId, query),
      correctSongName: (accountId: string, deviceId: string, query: string) =>
        this.correctSongName(accountId, deviceId, query),
      onMessage: (message: MiotVoiceMessage) => this.recordVoice(message),
    }
  }

  restartMonitors(): void {
    for (const monitor of this.monitors.values()) monitor.stop()
    this.monitors.clear()
    const settings = this.store.getSettings()
    if (!settings.enabled || !settings.voice_enabled) return
    for (const device of this.store.getDevices()) {
      if (!device.managed || !device.voice_enabled) continue
      const monitor = new MiotVoiceMonitor(device.account_id, device.device_id, device.name, this.voiceMonitorContext())
      this.monitors.set(getDeviceKey(device.account_id, device.device_id), monitor)
      monitor.start()
    }
  }

  private recordVoice(message: MiotVoiceMessage): void {
    this.voiceLog.unshift(message)
    if (this.voiceLog.length > VOICE_LOG_LIMIT) this.voiceLog.length = VOICE_LOG_LIMIT
  }

  /** AI 推荐事件写入设备对话记录，便于在页面上核对调用与返回 */
  private recordAiLog(accountId: string, deviceId: string, entry: {
    question: string
    answer?: string
    answer_label?: string
    command: string
    note?: string
    executed?: boolean
  }): void {
    const device = this.store.getDevice(accountId, deviceId)
    this.recordVoice({
      account_id: accountId,
      device_id: deviceId,
      device_name: device?.name || '',
      timestamp_ms: Date.now(),
      question: entry.question,
      answer: entry.answer || '',
      answer_label: entry.answer_label,
      received_at: Date.now(),
      executed: entry.executed ?? true,
      command: entry.command,
      note: entry.note,
    })
  }

  getVoiceLog(accountId?: string, deviceId?: string): MiotVoiceMessage[] {
    return this.voiceLog.filter(item =>
      (!accountId || item.account_id === accountId) &&
      (!deviceId || item.device_id === deviceId))
  }

  async testVoice(query: string, accountId?: string, deviceId?: string, execute = false): Promise<MiotVoiceTestResult> {
    const player = execute && accountId && deviceId ? this.getPlayer(accountId, deviceId) : null
    const device = accountId && deviceId ? this.store.getDevice(accountId, deviceId) : undefined
    return handleVoiceQuery(query, this.store.getVoiceCommands(), {
      player,
      settings: this.store.getSettings(),
      deviceName: device?.name ?? '测试',
      resolveIntent: accountId && deviceId
        ? (text: string) => this.resolveVoiceIntent(accountId, deviceId, text)
        : undefined,
      correctSongName: accountId && deviceId
        ? (text: string) => this.correctSongName(accountId, deviceId, text)
        : undefined,
    })
  }

  /**
   * AI 面板「测试连接」：只测外部 provider 的连通性，不消耗每日额度。
   * 传入字段优先于已保存配置，方便保存前先验证；apiKey 传脱敏占位时沿用已保存的 key。
   */
  async testAiProvider(patch?: {
    baseUrl?: string
    apiKey?: string
    model?: string
    timeoutSec?: number
  }): Promise<{ ok: boolean; provider: AiProviderId; model: string; latencyMs: number; reply?: string; error?: string }> {
    const settings = this.store.getSettings()
    const baseUrl = String(patch?.baseUrl || settings.ai_api_base_url || '').trim()
    const apiKeyInput = String(patch?.apiKey || '').trim()
    const apiKey = apiKeyInput && !apiKeyInput.includes('••') ? apiKeyInput : settings.ai_api_key
    const model = String(patch?.model || settings.ai_api_model || '').trim()
    const timeoutSec = Number(patch?.timeoutSec || settings.ai_api_timeout_sec) || 15
    const startedAt = Date.now()
    try {
      const provider = createOpenAiProvider({ baseUrl, apiKey, model, temperature: settings.ai_api_temperature })
      const reply = await provider.askOnce('只回复两个字：正常', { timeoutMs: timeoutSec * 1000 })
      return { ok: true, provider: 'openai', model, latencyMs: Date.now() - startedAt, reply: reply.slice(0, 120) }
    } catch (err: any) {
      return { ok: false, provider: 'openai', model, latencyMs: Date.now() - startedAt, error: String(err?.message || err) }
    }
  }

  /**
   * AI 面板「意图测试」：用当前 provider 解析一句话，返回原始回答和解析结果。
   * 不扣每日额度；小爱 provider 需要传设备。
   */
  async testAiIntent(
    query: string,
    accountId?: string,
    deviceId?: string,
  ): Promise<{
    ok: boolean
    provider: AiProviderId
    model: string
    latencyMs: number
    answer?: string
    intent?: { type: string; argument?: string; param?: string } | null
    note?: string
  }> {
    const settings = this.store.getSettings()
    const providerId: AiProviderId = settings.ai_provider === 'openai' ? 'openai' : 'xiaoai'
    const model = providerId === 'openai' ? settings.ai_api_model : ''
    const text = String(query || '').trim()
    if (!text) return { ok: false, provider: providerId, model, latencyMs: 0, note: '缺少测试文本' }
    if (!settings.ai_recommend_enabled) {
      return { ok: false, provider: providerId, model, latencyMs: 0, note: 'AI 分析未开启，请先打开总开关' }
    }

    const commands = this.store.getVoiceCommands()
    const prompt = buildIntentPrompt(text, settings.ai_intent_prompt, commands)
    const timeoutMs = normalizeAiIntentTimeoutSec(settings.ai_intent_timeout_sec) * 1000
    const startedAt = Date.now()
    try {
      let answer = ''
      if (providerId === 'openai') {
        const provider = createOpenAiProvider({
          baseUrl: settings.ai_api_base_url,
          apiKey: settings.ai_api_key,
          model: settings.ai_api_model,
          temperature: settings.ai_api_temperature,
        })
        answer = await provider.askOnce(prompt, { marker: AI_INTENT_MARKER, timeoutMs })
      } else {
        if (!accountId || !deviceId) {
          return { ok: false, provider: providerId, model, latencyMs: 0, note: '小爱内置 AI 需要先在页面上选择设备' }
        }
        answer = await this.askSpeaker(
          accountId,
          deviceId,
          prompt,
          AI_INTENT_MARKER,
          timeoutMs,
          AI_INTENT_POLL_MS,
          false,
          0,
          'AI 指令解析超时，小爱没有返回内容',
          value => {
            const parsed = parseIntentAnswer(value, commands)
            return parsed.noIntent || !!parsed.intent
          },
        )
      }
      const parsed = parseIntentAnswer(answer, commands)
      return {
        ok: true,
        provider: providerId,
        model,
        latencyMs: Date.now() - startedAt,
        answer: answer.slice(0, 200),
        intent: parsed.intent,
        note: parsed.intent ? undefined : (parsed.noIntent ? '未识别到可执行口令' : '回答无法识别'),
      }
    } catch (err: any) {
      return { ok: false, provider: providerId, model, latencyMs: Date.now() - startedAt, note: String(err?.message || err) }
    }
  }

  async shutdownPlayer(accountId: string, deviceId: string): Promise<void> {
    const player = this.players.get(getDeviceKey(accountId, deviceId))
    if (player) {
      player.shutdown()
      this.players.delete(getDeviceKey(accountId, deviceId))
    }
  }
}

let instance: MiotService | null = null

export const getMiotService = (): MiotService => {
  if (!instance) instance = new MiotService()
  return instance
}

export type { MiotService }
