import type { SourceRef, HealthScope, HealthLocationPrefs } from '@shared/knowledgeHealth'
import { healthLocation, healthSessionDraftField, type AnswerTarget, type HealthSettingsTarget } from '../features/knowledgeHealth/location'
import { create } from 'zustand'
import { canonicalUrl } from '@shared/browserUrl'
import type { NoteSort, WorkspaceContext } from '@shared/types'
import type { ContextPacket } from '@shared/context'
import { toast } from 'sonner'
import { resolveSourceHighlight, type Highlight } from '../lib/sourceHighlight'
import { selectorFromParams, selectorLocator } from '@shared/sourceTarget'
import { settingsTransition } from '../lib/settingsTransition'

export type StarterIntent =
  | { kind: 'chat'; text: string; skill?: string }
  | { kind: 'advisor'; framework: string; question: string }
  | { kind: 'work'; template: string }
  | { kind: 'recipe'; recipe: string }
export type View =
  | 'today'
  | 'recording'
  | 'inbox'
  | 'notes'
  | 'library'
  | 'chat'
  | 'review'
  | 'calendar'
  | 'goals'
  | 'reflect'
  | 'graph'
  | 'feynman'
  | 'trash'
  | 'usage'
  | 'advisor'
  | 'works'

/**
 * 导航五组（v0.6.7，设计见 docs/design/v0.7-platform-and-loop.md §2.1）：今日 · 收集 · 学习 · 创作（v0.9）· 计划。
 * 积微助手（'chat'）不属于任何一组，常驻导航顶部。
 */
export type NavGroup = 'today' | 'collect' | 'learn' | 'create' | 'plan'
export type NavItem =
  | 'today'
  | 'inbox'
  | 'library'
  | 'browser'
  | 'recording'
  | 'notes'
  | 'review'
  | 'feynman'
  | 'graph'
  | 'calendar'
  | 'goals'
  | 'reflect'
  | 'advisor'
  | 'works'
export const NAV_GROUPS: Record<NavGroup, NavItem[]> = {
  today: ['today'],
  collect: ['inbox', 'library', 'browser', 'recording'],
  learn: ['notes', 'review', 'feynman', 'graph'],
  create: ['works', 'advisor'],
  plan: ['calendar', 'goals', 'reflect']
}
/** 当前所在的导航条目（浏览器显示在笔记工作区左栏，算作“收集 · 浏览器”） */
export function currentNavItem(s: { view: View; browserOpen: boolean }): NavItem | null {
  if (s.view === 'notes' && s.browserOpen) return 'browser'
  if (s.view === 'chat' || s.view === 'trash' || s.view === 'usage') return null
  return s.view as NavItem
}
export const groupOf = (item: NavItem): NavGroup => (Object.keys(NAV_GROUPS) as NavGroup[]).find((g) => NAV_GROUPS[g].includes(item))!

/** 笔记列表筛选：全部 / 置顶 / 未分类 / 某分类 / 某标签 */
export type NoteFilter =
  { type: 'all' } | { type: 'pinned' } | { type: 'uncategorized' } | { type: 'category'; id: string } | { type: 'tag'; id: string }

/** 导航位置：前进 / 后退的单位 */
export interface Location {
  view: View
  noteId: string | null
  sourceId: string | null
  sourceReturn?: SourceReturn | null
  browserOpen?: boolean
  browserNote?: string | null
  conversationId?: string | null
  chatProjectId?: string | null
  chatNewProjectId?: string | null
}

type SourceReturn = Pick<
  AppState,
  | 'view'
  | 'noteId'
  | 'conversationId'
  | 'chatProjectId'
  | 'chatNewProjectId'
  | 'decisionId'
  | 'workId'
  | 'goalId'
  | 'reflectionId'
  | 'browserOpen'
  | 'browserNote'
>

const HISTORY_MAX = 100

const emptyContext: WorkspaceContext = {
  noteId: null,
  cursorBlockId: null,
  cursorRowId: null,
  noteSelection: null,
  sourceId: null,
  sourceLocator: null,
  sourceSelection: null,
  sourceSegmentId: null
}

interface AppState extends Location {
  sourceReturn: SourceReturn | null
  healthReturn: { vaultId: string; ref: SourceRef; location: HealthLocationPrefs } | null
  openHealthObject: (ref: SourceRef, scope: HealthScope) => Promise<boolean>
  returnToHealth: () => Promise<boolean>
  returnToAnswer: (target: { vaultId: string; messageId: string; conversationId: string }) => Promise<boolean>
  taskFocusId: string | null
  goalId: string | null
  /** 参谋页当前打开的决策（v0.9） */
  decisionId: string | null
  /** 作品页当前打开的作品（v0.9） */
  workId: string | null
  scheduleGoal: boolean
  openGoal: (id: string, schedule?: boolean) => void
  /** 导航到新位置（记入历史） */
  navigate: (to: Partial<Location>) => void
  back: () => void
  forward: () => void
  history: Location[]
  historyIndex: number

  setView: (v: View) => void
  openNote: (id: string | null) => void
  /** 在工作区左侧打开资料（null 关闭） */
  sourceConversationId: string | null
  sourceProjectId: string | null
  sourceReaderPending: boolean
  openSource: (id: string | null, conversationId?: string | null) => void

  /** 内置浏览器是否显示在工作区左栏（v0.6.0；显示时资料栏让位） */
  browserOpen: boolean
  /** 打开浏览器；input 为网址或搜索词时在新标签页打开 */
  openBrowser: (input?: string, opts?: { incognito?: boolean }) => void
  closeBrowser: () => void
  /** 浏览器旁边的笔记（v0.7.2）：null 时浏览器独占整页 */
  browserNote: string | null
  setBrowserNote: (id: string | null) => void
  /** 从笔记里“在旁边打开浏览器”：浏览器 + 这篇笔记 */
  openBrowserBeside: (noteId: string) => void

  /** 工作区分栏比例（资料栏百分比） */
  sourcePaneSize: number
  /** 资料栏在整理审阅时临时放宽（收起笔记列表、资料栏约 62%），关闭后恢复 */
  sourceFocus: boolean
  setSourceFocus: (on: boolean) => void
  setSourcePaneSize: (n: number) => void

  context: WorkspaceContext
  setContext: (patch: Partial<WorkspaceContext>) => void

  /** 知识结构图的焦点（局部图：note:<id>；null 为全局） */
  graphFocus: string | null
  setGraphFocus: (key: string | null) => void
  openGraph: (focus?: string | null) => void
  /** 用量看板（v0.7.5）：从设置进入时先关闭设置 */
  openUsage: () => Promise<boolean>

  /** 复习页的标签：今日复习 / 掌握度地图 / 方向 */
  reviewTab: 'today' | 'cards' | 'mistakes' | 'mastery'
  setReviewTab: (t: 'today' | 'cards' | 'mistakes' | 'mastery') => void
  /** 自选复习（v0.7.6）：从卡片库选中的卡片，按顺序复习；null 为按计划的今日复习 */
  reviewQueue: string[] | null
  /** today：从今日清单开始（全部计入排期）；custom：从卡片库自选（没到期的只算练习） */
  reviewQueueMode: 'today' | 'custom'
  startReviewQueue: (ids: string[] | null, mode?: 'today' | 'custom') => void

  /** 复盘页中打开的复盘（null 为复盘首页） */
  reflectionId: string | null
  openReflection: (id: string | null) => void

  /** 当前的费曼练习：conversationId 为 null 表示还没开始讲 */
  feynman: { conversationId: string | null; concept: string; noteId: string | null; cardId: string | null } | null
  /** 开始（或继续）一次费曼练习 */
  startFeynman: (f: { concept: string; noteId?: string | null; cardId?: string | null; conversationId?: string | null }) => void
  /** 回到费曼练习首页（v0.7.6） */
  closeFeynman: () => void
  setFeynmanConversation: (id: string) => void

  /** 当前 AI 对话（null 为新对话） */
  conversationId: string | null
  openConversation: (id: string | null, messageId?: string | null) => void
  /** 项目主页与尚未发送的项目对话分别记录，避免 null 对话产生歧义。 */
  chatProjectId: string | null
  chatNewProjectId: string | null
  chatMessageId: string | null
  openChatProject: (id: string) => void
  startProjectConversation: (id: string) => void
  /** 在积微助手页自动发送的一句话（来自「今日」输入框、晨报回复） */
  assistantDraft: { text: string; context?: NonNullable<ContextPacket['page']> } | null
  askAssistant: (text: string, context?: NonNullable<ContextPacket['page']>) => void
  takeAssistantDraft: () => AppState['assistantDraft']
  /** 角色起步卡的预填：目标页面打开时取走，只填不发 */
  starterIntent: StarterIntent | null
  takeStarterIntent: <K extends StarterIntent['kind']>(kind: K) => Extract<StarterIntent, { kind: K }> | null
  /** 进入选定的二级导航条目 */
  goNav: (item: NavItem) => void
  /** 打开笔记 / 资料后需要定位并高亮的段落（来自 AI 引用） */
  highlight: Highlight
  setHighlight: (h: AppState['highlight']) => void

  noteFilter: NoteFilter
  setNoteFilter: (f: NoteFilter) => void
  /** 笔记列表的多选（v0.7.6）：放在全局，列表栏在书脊与常驻之间切换时不丢 */
  noteSelection: string[]
  setNoteSelection: (ids: string[]) => void
  noteSort: NoteSort
  setNoteSort: (s: NoteSort) => void
  settingsOpen: boolean
  setSettingsOpen: (o: boolean) => Promise<boolean>
  /** 打开设置时定位的标签页 */
  settingsPluginId?: string | null
  settingsTab: string | null
  openSettings: (tab?: string | HealthSettingsTarget) => Promise<boolean>
  /** 模型配置引导对话框（未配置 AI 时从横幅、功能入口打开） */
  modelSetupOpen: boolean
  openModelSetup: () => Promise<boolean>
  paletteOpen: boolean
  setPaletteOpen: (o: boolean) => void
}

const same = (a: Location, b: Location): boolean =>
  a.view === b.view &&
  a.noteId === b.noteId &&
  a.sourceId === b.sourceId &&
  (a.sourceReturn ?? null) === (b.sourceReturn ?? null) &&
  (a.browserOpen ?? false) === (b.browserOpen ?? false) &&
  (a.conversationId ?? null) === (b.conversationId ?? null) &&
  (a.chatProjectId ?? null) === (b.chatProjectId ?? null) &&
  (a.chatNewProjectId ?? null) === (b.chatNewProjectId ?? null)

let sourceOpenRequest = 0

export const useApp = create<AppState>((set, get) => {
  settingsTransition.register('knowledge-health.location', healthLocation)
  settingsTransition.register('knowledge-health.session-drafts', healthSessionDraftField)
  let highlightRequest = 0
  const leaveSettings = (key: string, commit: () => void): Promise<boolean> => {
    if (!get().settingsOpen && !settingsTransition.getSnapshot().pending) {
      commit()
      return Promise.resolve(true)
    }
    return settingsTransition.request(key, () => {
      set({ settingsOpen: false })
      commit()
    })
  }
  const apply = (loc: Location): void => {
    sourceOpenRequest++
    set((s) => ({
      ...loc,
      sourceReturn: loc.sourceReturn ?? null,
      conversationId: loc.conversationId ?? null,
      chatProjectId: loc.chatProjectId ?? null,
      chatNewProjectId: loc.chatNewProjectId ?? null,
      chatMessageId: null,
      sourceProjectId: loc.sourceId === s.sourceId ? s.sourceProjectId : null,
      sourceReaderPending: !!loc.sourceId && (loc.sourceId !== s.sourceId || s.sourceReaderPending),
      context: {
        ...s.context,
        noteId: loc.noteId,
        sourceId: loc.sourceId,
        ...(loc.sourceId !== s.sourceId ? { sourceLocator: null, sourceSelection: null, sourceSegmentId: null } : {})
      }
    }))
  }

  return {
    view: 'today',
    taskFocusId: null,
    goalId: null,
    scheduleGoal: false,
    decisionId: null,
    workId: null,
    openGoal: (id, schedule = false) => {
      get().goNav('goals')
      set({ goalId: id, scheduleGoal: schedule })
    },
    noteId: null,
    sourceId: null,
    sourceReturn: null,
    healthReturn: null,
    history: [{ view: 'today', noteId: null, sourceId: null }],
    historyIndex: 0,

    navigate: (to) => {
      if (get().settingsOpen) {
        void leaveSettings(`navigate:${JSON.stringify(to)}`, () => get().navigate(to))
        return
      }
      const s = get()
      const next: Location = {
        view: to.view ?? s.view,
        noteId: to.noteId !== undefined ? to.noteId : s.noteId,
        sourceId: to.sourceId !== undefined ? to.sourceId : s.sourceId,
        sourceReturn: to.sourceReturn !== undefined ? to.sourceReturn : (to.view ?? s.view) === 'notes' ? s.sourceReturn : null,
        browserOpen: to.browserOpen ?? s.browserOpen,
        browserNote: to.browserNote !== undefined ? to.browserNote : s.browserNote,
        conversationId: to.conversationId !== undefined ? to.conversationId : s.conversationId,
        chatProjectId: to.chatProjectId !== undefined ? to.chatProjectId : s.chatProjectId,
        chatNewProjectId: to.chatNewProjectId !== undefined ? to.chatNewProjectId : s.chatNewProjectId
      }
      const cur = s.history[s.historyIndex]
      if (cur && same(cur, next)) return apply(next)
      const history = [...s.history.slice(0, s.historyIndex + 1), next].slice(-HISTORY_MAX)
      set({ history, historyIndex: history.length - 1 })
      apply(next)
    },
    back: () => {
      if (get().settingsOpen) {
        void leaveSettings('navigate:back', () => get().back())
        return
      }
      const { historyIndex, history } = get()
      if (historyIndex <= 0) return
      set({ historyIndex: historyIndex - 1 })
      apply(history[historyIndex - 1])
    },
    forward: () => {
      if (get().settingsOpen) {
        void leaveSettings('navigate:forward', () => get().forward())
        return
      }
      const { historyIndex, history } = get()
      if (historyIndex >= history.length - 1) return
      set({ historyIndex: historyIndex + 1 })
      apply(history[historyIndex + 1])
    },

    setView: (view) => get().navigate({ view }),
    // 浏览器打开时，打开的笔记显示在浏览器旁边（v0.7.2）
    openNote: (noteId) => {
      if (get().browserOpen) set({ browserNote: noteId })
      get().navigate({ view: 'notes', noteId })
    },
    openHealthObject: (ref, scope) => {
      if (scope.type !== 'current' || ref.entityType === 'native' || ref.vaultId !== healthLocation.getSnapshot().vaultId)
        return Promise.resolve(false)
      return settingsTransition.request(`health-source:${JSON.stringify(ref)}`, async (current) => {
        const generation = healthLocation.getSnapshot().generation
        const assertAuthority = () => {
          const state = healthLocation.getSnapshot()
          if (state.vaultId !== ref.vaultId || state.generation !== generation) throw new Error('PERMISSION_CHANGED')
        }
        const active = (await window.jiwei.vaults.list()).find((vault) => vault.active)
        if (!current()) return
        if (active?.id !== ref.vaultId) throw new Error('WRONG_VAULT')
        const result = await window.jiwei.knowledgeHealth.sourceDetail({ ref })
        if (!current()) return
        if (!result.ok) throw new Error(result.error.code)
        const after = (await window.jiwei.vaults.list()).find((vault) => vault.active)
        if (!current()) return
        if (after?.id !== ref.vaultId) throw new Error('WRONG_VAULT')
        assertAuthority()
        const location = structuredClone(healthLocation.getSnapshot().prefs)
        set({ settingsOpen: false, healthReturn: { vaultId: ref.vaultId, ref, location } })
        if (ref.entityType === 'note') {
          get().navigate({ view: 'notes', noteId: ref.entityId, sourceId: null, sourceReturn: null, browserOpen: false })
        } else get().openSource(ref.entityId)
      })
    },
    returnToHealth: async () => {
      const target = get().healthReturn
      if (!target) return false
      const active = (await window.jiwei.vaults.list()).find((vault) => vault.active)
      if (active?.id !== target.vaultId) {
        set({ healthReturn: null })
        return false
      }
      const returned = await get().openSettings({ tab: 'knowledge-health', location: target.location })
      if (returned) set({ healthReturn: null })
      return returned
    },
    returnToAnswer: (target) =>
      settingsTransition.request(`answer-return:${JSON.stringify(target)}`, async (current) => {
        const authorityGeneration = healthLocation.getSnapshot().authorityGeneration
        const active = (await window.jiwei.vaults.list()).find((vault) => vault.active)
        if (!current()) return
        if (active?.id !== target.vaultId) throw new Error('WRONG_VAULT')
        const reply = await window.jiwei.knowledgeHealth.answerEvidence({ vaultId: target.vaultId, messageId: target.messageId })
        if (!current()) return
        if (!reply.ok || reply.data.messageId !== target.messageId || reply.data.conversationId !== target.conversationId)
          throw new Error('ANSWER_OWNER_UNAVAILABLE')
        const after = (await window.jiwei.vaults.list()).find((vault) => vault.active)
        if (!current()) return
        if (
          after?.id !== target.vaultId ||
          healthLocation.getSnapshot().vaultId !== target.vaultId ||
          healthLocation.getSnapshot().authorityGeneration !== authorityGeneration
        )
          throw new Error('PERMISSION_CHANGED')
        set({ settingsOpen: false })
        get().openConversation(target.conversationId, target.messageId)
      }),
    sourceConversationId: null,
    sourceProjectId: null,
    sourceReaderPending: false,
    openSource: (sourceId, sourceConversationId = null) => {
      if (!sourceId && get().healthReturn?.ref.entityType === 'source' && get().healthReturn?.ref.entityId === get().sourceId) {
        void get().returnToHealth()
        return
      }
      set({ sourceConversationId })
      const s = get()
      if (!sourceId) {
        if (s.sourceReturn) {
          const origin = s.sourceReturn
          set(origin)
          get().navigate({ ...origin, sourceId: null, sourceReturn: null })
        } else get().navigate({ sourceId: null })
        return
      }
      // 在笔记旁打开（笔记页里正开着一篇笔记，如点了笔记里的引用）：资料放在这篇笔记左边；
      // 从资料库、今日、对话等其他地方打开：右边是这份资料的记笔记起始页，而不是上次打开的笔记（v0.7.6）
      const beside = s.view === 'notes' && !!s.noteId && !s.browserOpen
      const sourceReturn =
        s.view === 'notes' && s.sourceId && s.sourceReturn
          ? s.sourceReturn
          : beside
            ? null
            : {
                view: s.view,
                noteId: s.noteId,
                conversationId: s.conversationId,
                chatProjectId: s.chatProjectId,
                chatNewProjectId: s.chatNewProjectId,
                decisionId: s.decisionId,
                workId: s.workId,
                goalId: s.goalId,
                reflectionId: s.reflectionId,
                browserOpen: s.browserOpen,
                browserNote: s.browserNote
              }
      get().navigate({ view: 'notes', sourceId, sourceReturn, browserOpen: false, ...(!beside ? { noteId: null } : {}) })
    },
    browserOpen: false,
    openBrowser: (input, opts) => {
      if (get().settingsOpen) {
        void leaveSettings(`browser:${input ?? ''}:${!!opts?.incognito}`, () => get().openBrowser(input, opts))
        return
      }
      sourceOpenRequest++
      set({ browserOpen: true })
      if (get().view !== 'notes') get().navigate({ view: 'notes' })
      if (input !== undefined || opts?.incognito) void window.jiwei.browser.open(input ?? '', { newTab: true, incognito: opts?.incognito })
      else
        void window.jiwei.browser.state().then((st) => {
          if (!st.tabs.length) void window.jiwei.browser.open('', { newTab: true })
        })
    },
    closeBrowser: () => {
      sourceOpenRequest++
      // 下次从「浏览」进入时浏览器独占整页
      set({ browserOpen: false, browserNote: null })
      void window.jiwei.browser.setBounds(null)
    },
    browserNote: null,
    setBrowserNote: (browserNote) => set({ browserNote }),
    openBrowserBeside: (noteId) => {
      set({ browserNote: noteId })
      get().openBrowser()
    },

    sourcePaneSize: 38.2,
    sourceFocus: false,
    setSourceFocus: (sourceFocus) => set({ sourceFocus }),
    setSourcePaneSize: (sourcePaneSize) => set({ sourcePaneSize }),

    context: emptyContext,
    setContext: (patch) => set((s) => ({ context: { ...s.context, ...patch } })),

    graphFocus: null,
    setGraphFocus: (graphFocus) => set({ graphFocus }),
    openGraph: (focus) => {
      set({ graphFocus: focus ?? null })
      get().navigate({ view: 'graph' })
    },
    openUsage: () => leaveSettings('navigate:usage', () => get().navigate({ view: 'usage' })),

    reviewTab: 'today',
    setReviewTab: (reviewTab) => set({ reviewTab }),
    reviewQueue: null,
    reviewQueueMode: 'custom',
    startReviewQueue: (ids, mode = 'custom') => {
      set({ reviewQueue: ids && ids.length ? ids : null, reviewQueueMode: mode, reviewTab: 'today' })
      if (ids?.length && get().view !== 'review') get().navigate({ view: 'review' })
    },

    reflectionId: null,
    openReflection: (reflectionId) => {
      set({ reflectionId })
      get().navigate({ view: 'reflect' })
    },

    feynman: null,
    startFeynman: (f) => {
      set({
        feynman: { conversationId: f.conversationId ?? null, concept: f.concept.trim(), noteId: f.noteId ?? null, cardId: f.cardId ?? null }
      })
      get().navigate({ view: 'feynman' })
    },
    closeFeynman: () => set({ feynman: null }),
    setFeynmanConversation: (id) => set((s) => (s.feynman ? { feynman: { ...s.feynman, conversationId: id } } : {})),

    conversationId: null,
    chatProjectId: null,
    chatNewProjectId: null,
    chatMessageId: null,
    openConversation: (conversationId, messageId = null) => {
      get().navigate({ view: 'chat', conversationId, chatProjectId: null, chatNewProjectId: null })
      set({ chatMessageId: messageId })
    },
    openChatProject: (chatProjectId) => {
      get().navigate({ view: 'chat', conversationId: null, chatProjectId, chatNewProjectId: null })
      set({ chatMessageId: null })
    },
    startProjectConversation: (chatNewProjectId) => {
      get().navigate({ view: 'chat', conversationId: null, chatProjectId: null, chatNewProjectId })
      set({ chatMessageId: null })
    },
    assistantDraft: null,
    askAssistant: (text, context) => {
      set({ assistantDraft: { text, context }, chatMessageId: null })
      get().navigate({ view: 'chat', conversationId: null, chatProjectId: null, chatNewProjectId: null })
    },
    starterIntent: null,
    takeStarterIntent: (kind) => {
      const intent = get().starterIntent
      if (intent?.kind !== kind) return null
      set({ starterIntent: null })
      return intent as never
    },
    takeAssistantDraft: () => {
      const d = get().assistantDraft
      if (d) set({ assistantDraft: null })
      return d
    },
    goNav: (item) => {
      const s = get()
      if (item === 'browser') return s.openBrowser()
      if (s.browserOpen && item === 'notes') s.closeBrowser()
      if (item === 'graph') return s.openGraph(null)
      if (item === 'notes' && s.view === 'notes' && !s.browserOpen) return s.openNote(null)
      s.navigate({ view: item })
    },
    highlight: null,
    setHighlight: (highlight) => {
      const request = ++highlightRequest
      if (highlight?.type === 'segment' && highlight.id) {
        set({ highlight: null })
        void resolveSourceHighlight(highlight, (id) => window.jiwei.segments.get(id, highlight.conversationId)).then((resolved) => {
          // 等待 IPC 时用户可能跳到另一处；迟到的别名结果不能覆盖新的定位。
          if (highlightRequest === request) set({ highlight: resolved })
        })
      } else set({ highlight })
    },

    noteFilter: { type: 'all' },
    setNoteFilter: (noteFilter) => set({ noteFilter, noteSelection: [] }),
    noteSelection: [],
    setNoteSelection: (noteSelection) => set({ noteSelection }),
    noteSort: 'edited',
    setNoteSort: (noteSort) => set({ noteSort }),
    settingsOpen: false,
    setSettingsOpen: (settingsOpen) => {
      if (!settingsOpen) return leaveSettings('close', () => {})
      return get().openSettings()
    },
    settingsTab: null,
    openSettings: (target) => {
      const tab = typeof target === 'object' ? target.tab : (target ?? get().settingsTab)
      const location = typeof target === 'object' ? target.location : undefined
      const answerTarget = typeof target === 'object' ? target.answerTarget : undefined
      if (tab !== 'knowledge-health' && !get().settingsOpen && settingsTransition.isClean()) {
        // Keep the legacy menu selection and Dialog mount in one event turn.
        // Health hydration and any pending/failed/dirty owner still use the barrier.
        set({ settingsOpen: true, settingsTab: tab, modelSetupOpen: false })
        return Promise.resolve(true)
      }
      let hydrated = false
      const commit = async (current: () => boolean): Promise<void> => {
        let answerVault: string | undefined,
          activeVault: string | undefined,
          resolvedAnswer: AnswerTarget | undefined,
          answerScope: HealthScope | undefined,
          requestedLocation = location
        if (answerTarget) {
          const readOwner = healthLocation.captureReadOwner(),
            owner = readOwner.snapshot,
            registry = await window.jiwei.vaults.list(),
            active = registry.filter((vault) => vault.active)
          if (!current()) return
          if (active.length !== 1 || (!answerTarget.vaultId && !answerTarget.conversationId)) throw new Error('VAULT_UNAVAILABLE')
          activeVault = active[0].id
          answerVault = answerTarget.vaultId ?? activeVault
          if (!registry.some((vault) => vault.id === answerVault)) throw new Error('VAULT_UNAVAILABLE')
          const reply = await window.jiwei.knowledgeHealth.answerEvidence({ vaultId: answerVault, messageId: answerTarget.messageId })
          if (!current()) return
          if (!readOwner.isCurrent()) throw new Error('PERMISSION_CHANGED')
          if (
            !reply.ok ||
            reply.data.messageId !== answerTarget.messageId ||
            !reply.data.conversationId ||
            (answerTarget.conversationId && reply.data.conversationId !== answerTarget.conversationId) ||
            reply.data.state === 'restricted' ||
            reply.data.answer === null
          )
            throw new Error('ANSWER_OWNER_UNAVAILABLE')
          resolvedAnswer = {
            vaultId: answerVault,
            messageId: reply.data.messageId,
            conversationId: reply.data.conversationId,
            citationNo: answerTarget.citationNo
          }
          answerScope =
            owner.session.scope.type === 'all-accessible'
              ? owner.session.scope
              : answerVault === activeVault
                ? { type: 'current' }
                : { type: 'vault', vaultId: answerVault }
          if ((answerVault !== activeVault || answerScope.type === 'all-accessible') && location?.restore?.type === 'message') {
            const { restore: _restore, ...localPreferences } = location
            requestedLocation = localPreferences
          }
        }
        if (tab === 'knowledge-health' && !hydrated) {
          const receipt = await healthLocation.hydrate(requestedLocation, current)
          if (!current()) return
          if (resolvedAnswer && !receipt?.isCurrent()) throw new Error('PERMISSION_CHANGED')
          hydrated = true
        }
        // Explicit targets are preferences too. Retry/discard must not reapply the
        // target after a failed save; hydration above is one-shot for this intent.
        if (tab === 'knowledge-health' && current()) {
          const owner = healthLocation.captureReadOwner()
          await healthLocation.flush()
          if (resolvedAnswer && current()) {
            // The initial read rejects a bad destination before preferences
            // change. Recheck after hydration/saving so a late owner denial
            // cannot install the old navigation metadata into a new session.
            const reply = await window.jiwei.knowledgeHealth.answerEvidence({
              vaultId: resolvedAnswer.vaultId,
              messageId: resolvedAnswer.messageId
            })
            if (!current()) return
            if (
              !reply.ok ||
              reply.data.messageId !== resolvedAnswer.messageId ||
              reply.data.conversationId !== resolvedAnswer.conversationId ||
              reply.data.state === 'restricted' ||
              reply.data.answer === null
            )
              throw new Error('ANSWER_OWNER_UNAVAILABLE')
            const registry = await window.jiwei.vaults.list(),
              after = registry.filter((vault) => vault.active),
              state = healthLocation.getSnapshot()
            if (!current()) return
            if (
              after.length !== 1 ||
              after[0].id !== activeVault ||
              state.vaultId !== activeVault ||
              !registry.some((vault) => vault.id === answerVault) ||
              !owner.isCurrent()
            )
              throw new Error('PERMISSION_CHANGED')
            healthLocation.updateSession({ scope: answerScope!, answerTarget: resolvedAnswer })
          }
          // The original caller may have returned false on a failed save. Retire
          // this exact return intent here so retry/discard also removes its banner.
          if (current() && location && get().healthReturn?.location === location) set({ healthReturn: null })
        }
        if (current()) set({ settingsOpen: true, settingsTab: tab, modelSetupOpen: false })
      }
      return settingsTransition.request(`tab:${tab}:${JSON.stringify([location ?? null, answerTarget ?? null])}`, commit)
    },
    modelSetupOpen: false,
    openModelSetup: () => leaveSettings('model-setup', () => set({ modelSetupOpen: true })),
    paletteOpen: false,
    setPaletteOpen: (paletteOpen) => set({ paletteOpen })
  }
})

/** 读取当前工作区上下文（AI 请求时随附） */
export const getWorkspaceContext = (): WorkspaceContext => useApp.getState().context

/**
 * 打开资料并定位：seg 片段、page 页码、t 秒（出处链接 jiwei://source/<id>?seg=&page=&t=）。
 * 定位信息通过 highlight 交给资料面板处理。
 */
export function openSourceAt(id: string, q: URLSearchParams, conversationId: string | null = null): void {
  const request = ++sourceOpenRequest
  const current = () => request === sourceOpenRequest
  const s = useApp.getState()
  const selector = selectorFromParams(q)
  const seg = selector.ownerId
  const locator = selectorLocator(selector)
  void (async () => {
    const source = await window.jiwei.sources.get(id)
    if (!current()) return
    if (source?.kind === 'web' && source.url && q.has('t')) {
      const at = Number(q.get('t'))
      if (!Number.isFinite(at) || at < 0) return
      const state = await window.jiwei.browser.state()
      if (!current()) return
      const existing = state.tabs.find((t) => !t.incognito && !t.sensitive && canonicalUrl(t.url) === canonicalUrl(source.url!))
      const tabId = existing?.id ?? (await window.jiwei.browser.open(source.url, { newTab: true }))
      if (!current()) return
      if (existing) await window.jiwei.browser.activate(tabId)
      if (!current()) return
      await window.jiwei.browser.seek(tabId, at, true)
      if (!current()) return
      s.openBrowser()
      return
    }
    if (seg || locator || selector.quote)
      s.setHighlight({ type: 'segment', id: seg ?? '', sourceId: id, locator, selector, conversationId })
    s.openSource(id, conversationId)
  })().catch((e: Error) => {
    if (current()) toast.error(e.message)
  })
}
