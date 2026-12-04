import needle from 'needle'
import { getProxyAgent } from '@/modules/utils/proxy.js'
import { stripPromptMarker } from './promptTemplate'

/**
 * AI 提问通道抽象。
 *
 * 目前两种来源：
 *  - xiaoai：小爱音箱内置 AI（由 service.askSpeaker 实现，本文件只定义接口）
 *  - openai：OpenAI 兼容接口（DeepSeek、Moonshot、通义、智谱、Ollama、LM Studio 等）
 *
 * 重试、额度、失败统计统一留在 service 层，provider 只负责「问一次并返回文本」。
 */

export type AiProviderId = 'xiaoai' | 'openai'

export interface AiAskOptions {
  /** 日志/水位线标记；外部模型发送前会剥离，避免模型看到内部前缀 */
  marker?: string
  timeoutMs: number
  /** 仅小爱 provider 使用：轮询对话记录的间隔 */
  pollMs?: number
  /** 仅小爱 provider 使用：等待设备空闲锁的时长 */
  lockWaitMs?: number
  /** 仅小爱 provider 使用：超时提示语 */
  timeoutMessage?: string
  validate?: (answer: string) => boolean
  /** 仅小爱 provider 使用：收到播放回执立即返回，不再等待/重试 */
  abortOnNoise?: boolean
}

export interface AiChatProvider {
  id: AiProviderId
  label: string
  /** 是否需要小爱设备在线（外部模型不需要） */
  needsDevice: boolean
  askOnce(prompt: string, options: AiAskOptions): Promise<string>
}

export interface OpenAiCompatibleConfig {
  baseUrl: string
  apiKey: string
  model: string
  temperature?: number
}

export const DEFAULT_AI_BASE_URL = 'https://api.openai.com/v1'
export const DEFAULT_AI_MODEL = 'gpt-4o-mini'
export const DEFAULT_AI_TIMEOUT_SEC = 15

/** 补齐协议与 /v1：只填域名、填到 /v1、填完整 endpoint 都能用 */
export const normalizeAiBaseUrl = (raw: string): string => {
  let text = String(raw || '').trim().replace(/\/+$/, '')
  if (!text) return DEFAULT_AI_BASE_URL
  if (!/^https?:\/\//i.test(text)) text = `https://${text}`
  // 已带版本号（/v1、/v1beta、/v2 ...）就原样使用
  if (!/\/v\d+[a-z0-9]*$/i.test(text)) text = `${text}/v1`
  return text
}

const buildChatUrl = (baseUrl: string): string => {
  const base = normalizeAiBaseUrl(baseUrl)
  return /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
}

const readResponseBody = (resp: any): any => {
  const body = resp?.body
  if (body && typeof body === 'object') return body
  try {
    return JSON.parse(String(body || ''))
  } catch {
    return null
  }
}

export const createOpenAiProvider = (config: OpenAiCompatibleConfig): AiChatProvider => ({
  id: 'openai',
  label: '外部大模型',
  needsDevice: false,
  async askOnce(prompt: string, options: AiAskOptions): Promise<string> {
    const apiKey = String(config.apiKey || '').trim()
    if (!apiKey) throw new Error('未填写外部模型 API Key')
    const url = buildChatUrl(config.baseUrl)
    const model = String(config.model || '').trim() || DEFAULT_AI_MODEL
    const timeout = Math.max(3000, Math.min(60000, Math.round(Number(options.timeoutMs) || DEFAULT_AI_TIMEOUT_SEC * 1000)))

    let text = String(prompt || '')
    if (options.marker) text = stripPromptMarker(text, options.marker)
    if (!text.trim()) throw new Error('外部模型请求内容为空')

    const body = {
      model,
      temperature: typeof config.temperature === 'number' ? config.temperature : 0.2,
      messages: [
        { role: 'system', content: '只按要求输出一行结果，不要解释，不要寒暄。' },
        { role: 'user', content: text },
      ],
    }

    let resp: any
    try {
      const agent = await getProxyAgent(url, 'app')
      resp = await needle('post', url, body, {
        json: true,
        headers: { Authorization: `Bearer ${apiKey}` },
        agent,
        // 首字节超时即可；模型流式生成时 body 读取不受此限制
        response_timeout: timeout,
        open_timeout: Math.min(timeout, 10000),
      })
    } catch (err: any) {
      const code = String(err?.code || '')
      if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') {
        throw new Error(`外部模型请求超时（${Math.round(timeout / 1000)} 秒）`)
      }
      throw new Error(`外部模型请求失败：${err?.message || err}`)
    }

    const status = Number(resp?.statusCode || 0)
    if (status >= 400) {
      const detail = typeof resp?.body === 'string' ? resp.body : JSON.stringify(resp?.body || '')
      throw new Error(`外部模型返回 ${status}：${String(detail || '').slice(0, 200)}`)
    }

    const data = readResponseBody(resp)
    const answer = String(
      data?.choices?.[0]?.message?.content ??
      data?.choices?.[0]?.text ??
      '',
    ).trim()
    if (!answer) throw new Error('外部模型没有返回内容')
    return answer
  },
})
