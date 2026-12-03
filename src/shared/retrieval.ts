import { z } from 'zod'

export const WEB_BACKENDS = ['bocha', 'zhipu', 'tavily', 'brave', 'exa', 'serper', 'searxng', 'deepseek'] as const
export const ACADEMIC_BACKENDS = ['openalex', 'semanticscholar', 'arxiv'] as const
export const BACKEND_IDS = [...WEB_BACKENDS, ...ACADEMIC_BACKENDS] as const
export type WebBackendId = (typeof WEB_BACKENDS)[number]
export type AcademicBackendId = (typeof ACADEMIC_BACKENDS)[number]
export type BackendId = (typeof BACKEND_IDS)[number]

export const WebModeSchema = z.enum(['off', 'auto', 'always'])
export type WebMode = z.infer<typeof WebModeSchema>
export const SearchTypeSchema = z.enum(['web', 'news', 'academic'])
export type SearchType = z.infer<typeof SearchTypeSchema>
export const FreshnessSchema = z.enum(['day', 'week', 'month', 'year'])
export type Freshness = z.infer<typeof FreshnessSchema>

/** 一条搜索结果（各后端统一成这个形状） */
export interface WebResult {
  url: string // 规范化后的网址
  title: string
  snippet: string // 纯文本，最多 600 字
  summary?: string // 搜索服务的长摘要，最多 1000 字；仍然不是已读取的原文
  publishedAt?: number // 毫秒
  site?: string // 站点名或主机名
  backend: BackendId
  rank: number // 在该后端结果中的名次，从 1 开始
  content?: string // 后端直接返回的正文（如 Exa text、智谱 content_size=high），最多 8000 字
  // 学术结果才有
  doi?: string
  authors?: string[] // 最多 6 个
  year?: number
  venue?: string
  citations?: number
  pdfUrl?: string // 开放获取全文
}

export interface BackendState {
  id: BackendId
  kind: 'web' | 'academic'
  keySet: boolean // 有自己的 Key，或使用了服务商的 Key
  keyProviderId: string | null // zhipu / deepseek 可引用已有模型服务的 Key
  baseUrl: string | null // 仅 searxng
  enabled: boolean
  needsKey: boolean
  /** 熔断中：连续失败后暂停到这个时间（毫秒） */
  pausedUntil: number | null
}

export interface RetrievalStatus {
  backends: BackendState[]
  /** 至少有一个网页搜索后端可用（启用且配置完整、未熔断） */
  webAvailable: boolean
  academicEnabled: boolean
  today: { calls: number; limit: number }
}

export const BackendSaveSchema = z.object({
  id: z.enum(BACKEND_IDS),
  /** undefined：不改；空字符串：清除 */
  key: z.string().max(4000).optional(),
  /** zhipu / deepseek：null 表示改用自己的 Key */
  keyProviderId: z.string().max(64).nullable().optional(),
  /** 仅 searxng */
  baseUrl: z.string().max(500).optional(),
  enabled: z.boolean()
})
export type BackendSave = z.infer<typeof BackendSaveSchema>

export const RetrievalSettingsSchema = z.object({
  cloudReader: z.boolean(),
  autoUpgrade: z.boolean(),
  mode: WebModeSchema,
  preferZh: z.enum(WEB_BACKENDS).nullable(),
  preferEn: z.enum(WEB_BACKENDS).nullable(),
  academic: z.boolean(),
  cautious: z.boolean(),
  detailedTraces: z.boolean(),
  modelQueryRewrite: z.boolean(),
  modelAnswerSupport: z.boolean(),
  dailyLimit: z.number().int().min(10).max(5000),
  trustedSites: z.array(z.string().max(200)).max(200),
  lowTrustSites: z.array(z.string().max(200)).max(200)
})
export type RetrievalSettings = z.infer<typeof RetrievalSettingsSchema>

export const RETRIEVAL_DEFAULTS: RetrievalSettings = {
  cloudReader: false,
  autoUpgrade: true,
  mode: 'auto',
  preferZh: null,
  preferEn: null,
  academic: true,
  cautious: false,
  detailedTraces: false,
  modelQueryRewrite: false,
  modelAnswerSupport: false,
  dailyLimit: 300,
  trustedSites: [],
  lowTrustSites: []
}

/** 网页快照（引用卡片打开时用） */
export interface WebPageView {
  webOrigin?: WebOrigin
  id: string
  url: string
  title: string
  siteName: string | null
  publishedAt: number | null
  fetchedAt: number
  method: 'fetch' | 'render' | 'pdf'
  text: string
}

/** Only cloud reads carry this marker; it never claims actual URL or factual verification. */
export interface WebOrigin {
  provider: 'deepseek'
  urlVerified: false
  truncated: boolean
}

export function webOriginLabel(origin: WebOrigin | undefined, zh: boolean): string {
  if (!origin) return ''
  return (
    (zh ? 'DeepSeek 云端读取 · 最终来源未核验' : 'Read by DeepSeek · final origin unverified') +
    (origin.truncated ? (zh ? ' · 已读取部分正文' : ' · partial text') : '')
  )
}

/** Trusted instruction accompanies every cloud excerpt, including saved-library evidence. */
export function webOriginEvidence(origin: WebOrigin | undefined, zh: boolean): string {
  const label = webOriginLabel(origin, zh)
  return label
    ? label +
        (zh
          ? '。仅依据这份云端返回文本进行总结和引用；不能据此声称官网已确认或实际来源已核实。'
          : '. Summarize and cite this returned text only; it does not confirm the official site or the actual origin.')
    : ''
}

export interface RetrievalUsage {
  range: 'today' | 'month'
  total: number
  cached: number
  failed: number
  byBackend: { backend: string; calls: number }[]
}

export const BACKEND_INFO: Record<
  BackendId,
  {
    name: string
    langs: ('zh' | 'en' | '*')[]
    needsKey: boolean
    keyUrl?: string
    freshness: boolean
    site: boolean
    returnsContent: boolean
    keyProviderKind?: 'zhipu' | 'deepseek'
  }
> = {
  bocha: {
    name: '博查 · Bocha',
    langs: ['zh'],
    needsKey: true,
    keyUrl: 'https://open.bochaai.com/',
    freshness: true,
    site: false,
    returnsContent: false
  },
  zhipu: {
    name: '智谱 · Zhipu Web Search',
    langs: ['zh'],
    needsKey: true,
    keyProviderKind: 'zhipu',
    keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    freshness: true,
    site: true,
    returnsContent: true
  },
  tavily: {
    name: 'Tavily',
    langs: ['en', 'zh'],
    needsKey: true,
    keyUrl: 'https://app.tavily.com/',
    freshness: true,
    site: true,
    returnsContent: false
  },
  brave: {
    name: 'Brave Search',
    langs: ['en'],
    needsKey: true,
    keyUrl: 'https://brave.com/search/api/',
    freshness: true,
    site: true,
    returnsContent: false
  },
  exa: { name: 'Exa', langs: ['en'], needsKey: true, keyUrl: 'https://exa.ai/', freshness: true, site: true, returnsContent: true },
  serper: {
    name: 'Serper（Google 结果）',
    langs: ['en', 'zh'],
    needsKey: true,
    keyUrl: 'https://serper.dev/',
    freshness: true,
    site: true,
    returnsContent: false
  },
  searxng: { name: 'SearXNG（自建）', langs: ['*'], needsKey: false, freshness: true, site: true, returnsContent: false },
  deepseek: {
    name: 'DeepSeek Search',
    langs: ['zh', 'en'],
    needsKey: true,
    keyProviderKind: 'deepseek',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    freshness: true,
    site: true,
    returnsContent: false
  },
  openalex: {
    name: 'OpenAlex',
    langs: ['*'],
    needsKey: false,
    keyUrl: 'https://openalex.org/',
    freshness: false,
    site: false,
    returnsContent: false
  },
  semanticscholar: {
    name: 'Semantic Scholar',
    langs: ['en'],
    needsKey: false,
    keyUrl: 'https://www.semanticscholar.org/product/api',
    freshness: false,
    site: false,
    returnsContent: false
  },
  arxiv: { name: 'arXiv', langs: ['en'], needsKey: false, freshness: false, site: false, returnsContent: false }
}

/** 兼容平台的 Key 不能自动发给 DeepSeek 官方搜索；UI 与主进程共用同一规则。 */
export function canReuseSearchKey(id: BackendId, provider: { kind: string; baseUrl?: string }): boolean {
  const kind = BACKEND_INFO[id].keyProviderKind
  if (!kind || provider.kind !== kind) return false
  if (id !== 'deepseek') return true
  try {
    const url = new URL(provider.baseUrl ?? '')
    return (
      url.origin === 'https://api.deepseek.com' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/(?:v1\/?)?$/.test(url.pathname)
    )
  } catch {
    return false
  }
}
