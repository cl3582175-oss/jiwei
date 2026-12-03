import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import type { GraphNode, KnowledgeGraph } from '@shared/types'
import type { SourceRef } from '@shared/ragCore'
import { GraphQualityViewSchema, GraphQualityLayerSchema, type GraphQualityView } from '@shared/knowledgeGraphQuality'
import type { GovernanceTarget } from '@shared/knowledgeGovernance'
import { governanceTargetVault } from '@shared/knowledgeGovernance'
import { Button } from '@/components/ui/shadcn-button'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { FloatingPanel } from '@/components/FloatingPanel'
import { useApp } from '@/store/app'
import { healthRequest, HealthRequestError } from '../knowledgeHealth/queries'
import { LineageTree } from '../knowledgeHealth/LineageTree'
import { TechnicalDetails } from '../knowledgeHealth/TechnicalDetails'
import { healthLocation } from '../knowledgeHealth/location'

type Layer = (typeof GraphQualityLayerSchema.options)[number]
export type QualityGraphRender = {
  graph: KnowledgeGraph
  metadata: GraphQualityView['nodes']
  layers: readonly Layer[]
  focusKey: string | null
  depth: number
  controls: ReactNode
  onDepthChange: (depth: number) => void
  onReload: () => void
  onOpenNode: (key: string) => void
  renderSelection: (node: GraphNode, close: () => void) => ReactNode
}
const labels: Record<Layer, [string, string]> = {
  source: ['来源', 'Sources'],
  citation: ['引用', 'Citations'],
  conflict: ['冲突记录', 'Conflict records'],
  version: ['版本', 'Versions'],
  pending: ['待确认', 'Pending'],
  learning: ['学习状态', 'Learning']
}
function focusRef(vaultId: string, key: string | null): SourceRef | undefined {
  if (!key) return undefined
  const colon = key.indexOf(':'),
    type = key.slice(0, colon),
    id = key.slice(colon + 1)
  if (colon < 1 || !id || !['source', 'note'].includes(type)) throw new HealthRequestError('INVALID_INPUT')
  return { vaultId, entityType: type as 'source' | 'note', entityId: id }
}
const same = (a: SourceRef | null, b: SourceRef) => a?.vaultId === b.vaultId && a.entityType === b.entityType && a.entityId === b.entityId

/** Navigation is a new live read, not authority borrowed from a rendered title.
 * Check the vault on both sides of the Main read and retire every late outcome. */
async function freshGraphRoot(ref: SourceRef, current: () => boolean): Promise<boolean> {
  if (!current()) return false
  const before = (await window.jiwei.vaults.list()).filter((v) => v.active)
  if (!current()) return false
  if (before.length !== 1 || before[0].id !== ref.vaultId) throw new HealthRequestError('WRONG_VAULT')
  const result = await window.jiwei.knowledgeHealth.readGraphQuality({
    vaultId: ref.vaultId,
    focus: ref,
    depth: 0,
    nodeLimit: 1,
    layers: ['source']
  })
  if (!current()) return false
  if (!result.ok) throw new HealthRequestError(result.error.code)
  const actual = GraphQualityViewSchema.parse(result.data)
  if (actual.vaultId !== ref.vaultId || !same(actual.focus, ref) || !actual.nodes.some((n) => same(n.ref, ref)))
    throw new HealthRequestError('WRONG_VAULT')
  const after = (await window.jiwei.vaults.list()).filter((v) => v.active)
  if (!current()) return false
  if (after.length !== 1 || after[0].id !== ref.vaultId) throw new HealthRequestError('WRONG_VAULT')
  return true
}
const targetRoot = (target: GovernanceTarget, fallback: SourceRef): SourceRef => {
  if (target.type === 'unit') {
    if (target.span.rootRef.entityType === 'web') throw new HealthRequestError('UNSUPPORTED')
    return target.span.rootRef
  }
  return 'ref' in target ? target.ref : fallback
}

function GraphQualityAlert({ error }: { error: Error | string }) {
  const { t } = useTranslation(),
    code = typeof error === 'string' ? error : error instanceof HealthRequestError ? error.code : 'INTERNAL'
  return (
    <Alert variant="destructive">
      <AlertDescription>
        {t(`graph.quality.errors.${code}`, { defaultValue: t('graph.quality.errors.INTERNAL') })}
        <TechnicalDetails>
          <code>{code}</code>
        </TechnicalDetails>
      </AlertDescription>
    </Alert>
  )
}

/** Uses the existing graph renderer with a separately authorized Main
 * projection. No legacy graph reply, excerpt or relation reason is its input. */
export function GraphQualityWorkspace({
  focusKey,
  onExit,
  onFocus,
  renderGraph
}: {
  focusKey: string | null
  onExit: () => void
  onFocus: (ref: SourceRef) => void
  renderGraph: (props: QualityGraphRender) => ReactNode
}) {
  const { i18n } = useTranslation(),
    text = (zh: string, en: string) => (i18n.language.startsWith('zh') ? zh : en),
    [limit, setLimit] = useState(100),
    [depth, setDepth] = useState(2),
    [layers, setLayers] = useState<Layer[]>([...GraphQualityLayerSchema.options]),
    [epoch, setEpoch] = useState(0),
    [navigationError, setNavigationError] = useState<string | null>(null),
    lifetime = useRef({ live: true, generation: 0, key: '' }),
    navigationId = useRef(0),
    activeView = useRef<GraphQualityView | null>(null),
    deniedRead = useRef<{ requestKey: string; error: HealthRequestError } | null>(null),
    retire = useCallback(() => {
      lifetime.current.generation++
      activeView.current = null
      setEpoch((n) => n + 1)
    }, []),
    owner = useQuery({
      queryKey: ['knowledgeHealth', 'graph-owner'],
      queryFn: async ({ signal }) => {
        signal.throwIfAborted()
        const vaults = await window.jiwei.vaults.list()
        signal.throwIfAborted()
        const active = vaults.filter((v) => v.active)
        if (active.length !== 1) throw new HealthRequestError('VAULT_UNAVAILABLE')
        return active[0].id
      },
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    vaultId = owner.data,
    query = useQuery({
      queryKey: ['knowledgeHealth', vaultId, 'graph-quality', focusKey, limit, depth, layers, epoch],
      enabled: !!vaultId,
      queryFn: async ({ signal }) =>
        GraphQualityViewSchema.parse(
          await healthRequest(signal, () =>
            window.jiwei.knowledgeHealth.readGraphQuality({
              vaultId: vaultId!,
              focus: focusRef(vaultId!, focusKey),
              nodeLimit: limit,
              depth,
              layers
            })
          )
        ),
      gcTime: 0,
      staleTime: 0,
      retry: false
    })
  const requestKey = JSON.stringify([vaultId, focusKey, limit, depth, layers, epoch])
  if (lifetime.current.key !== requestKey) {
    lifetime.current.generation++
    lifetime.current.key = requestKey
  }
  activeView.current = owner.error || query.error || !vaultId || query.data?.vaultId !== vaultId ? null : query.data
  useEffect(() => {
    const owned = lifetime.current
    owned.live = true
    const stop = window.jiweiEvents.on('knowledge:invalidated', retire)
    return () => {
      owned.live = false
      owned.generation++
      activeView.current = null
      stop()
    }
  }, [retire])
  const generation = lifetime.current.generation,
    current = (expected: GraphQualityView, nodeKey: string) => {
      const visible = activeView.current
      // A committed refresh can replace the projection while Main verifies a target.
      // Keep the navigation bound to the visible node, controls and policy.
      return (
        lifetime.current.live &&
        lifetime.current.generation === generation &&
        visible?.vaultId === expected.vaultId &&
        visible.policyEpoch === expected.policyEpoch &&
        visible.graph.nodes.some((node) => node.key === nodeKey)
      )
    }
  const openRendered = async (expected: GraphQualityView, key: string) => {
    const node = expected.nodes.find((n) => n.key === key)
    if (!node || !expected.graph.nodes.some((n) => n.key === key) || !current(expected, key)) return
    const sequence = ++navigationId.current,
      stillCurrent = () => current(expected, key) && sequence === navigationId.current
    setNavigationError(null)
    try {
      if (!(await freshGraphRoot(node.ref, stillCurrent))) return
      if (!stillCurrent()) return
      if (node.ref.entityType === 'note') useApp.getState().openNote(node.ref.entityId)
      else useApp.getState().openSource(node.ref.entityId)
    } catch (error) {
      if (stillCurrent()) {
        setNavigationError(error instanceof HealthRequestError ? error.code : 'INTERNAL')
        retire()
      }
    }
  }
  const toggle = (layer: Layer) =>
    setLayers((old) => (old.includes(layer) ? (old.length === 1 ? old : old.filter((x) => x !== layer)) : [...old, layer]))
  const controls = (
    <div
      className="no-drag flex flex-wrap items-center gap-2 border-b border-border px-4 py-2 text-xs"
      data-testid="quality-graph-controls"
    >
      <Button size="sm" variant="secondary" onClick={onExit}>
        {text('返回图谱', 'Back to graph')}
      </Button>
      {GraphQualityLayerSchema.options.map((layer) => (
        <Button
          key={layer}
          size="sm"
          variant={layers.includes(layer) ? 'secondary' : 'ghost'}
          aria-pressed={layers.includes(layer)}
          onClick={() => toggle(layer)}
        >
          {text(...labels[layer])}
        </Button>
      ))}
      <label htmlFor="quality-graph-limit">{text('节点上限', 'Node limit')}</label>
      <NativeSelect
        id="quality-graph-limit"
        value={String(limit)}
        onChange={(event) => setLimit(Number(event.target.value))}
        className="w-24"
      >
        {[100, 200, 300].map((value) => (
          <NativeSelectOption key={value} value={String(value)}>
            {value}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Button size="sm" variant="outline" data-testid="quality-graph-refresh" onClick={retire}>
        {text('重新读取', 'Refresh')}
      </Button>
      {query.data && !query.error && (
        <span role="status">
          {query.data.state === 'not_collected'
            ? text('未采集可读局部图', 'No readable local graph collected')
            : text('局部投影 · 非完整图谱', 'Local projection · partial')}{' '}
          · {new Date(query.data.snapshotAt).toLocaleTimeString()}
          {query.data.reasonCodes.some((code) => /_LIMIT$/.test(code)) && <> · {text('已到读取上限', 'Read limit reached')}</>}
        </span>
      )}
      {navigationError && <GraphQualityAlert error={navigationError} />}
      <p className="basis-full text-subtle">
        {text(
          '红色：已记录冲突或旧版本；橙色：待确认。同一对节点的全部关系可在列表查看。',
          'Red: recorded conflicts or older versions; orange: pending review. The list retains all relations between a node pair.'
        )}
      </p>
    </div>
  )
  const graphError = owner.error ?? query.error
  // A refetch can clear the current error while it is pending. Keep the denial
  // and its disclosure mounted while the same graph request is checked again.
  if (graphError instanceof HealthRequestError && graphError.code === 'RESTRICTED') deniedRead.current = { requestKey, error: graphError }
  else if (graphError || query.data || deniedRead.current?.requestKey !== requestKey) deniedRead.current = null
  const shownError = graphError ?? deniedRead.current?.error
  if (shownError || !vaultId || !query.data)
    return (
      <FloatingPanel flushLeft className="flex flex-col">
        {controls}
        <div className="p-6" data-testid="quality-graph-state">
          {shownError ? (
            <GraphQualityAlert error={shownError} />
          ) : (
            <Spinner aria-label={text('读取授权图谱', 'Reading authorized graph')} />
          )}
        </div>
      </FloatingPanel>
    )
  const data = query.data
  return renderGraph({
    graph: data.graph,
    metadata: data.nodes,
    layers,
    focusKey: data.focus ? `${data.focus.entityType}:${data.focus.entityId}` : null,
    depth,
    controls,
    onDepthChange: setDepth,
    onReload: retire,
    onOpenNode: (key) => void openRendered(data, key),
    renderSelection: (node, close) => (
      <QualityNode
        key={JSON.stringify([vaultId, node.key, data.policyEpoch, layers, epoch])}
        node={node}
        initial={data}
        layers={layers}
        onClose={close}
        onFocus={onFocus}
        onRetire={retire}
        isCurrent={() => current(data, node.key)}
        beginNavigation={() => {
          const sequence = ++navigationId.current
          return () => current(data, node.key) && sequence === navigationId.current
        }}
      />
    )
  })
}

function QualityNode({
  node,
  initial,
  layers,
  onClose,
  onFocus,
  onRetire,
  isCurrent,
  beginNavigation
}: {
  node: GraphNode
  initial: GraphQualityView
  layers: Layer[]
  onClose: () => void
  onFocus: (ref: SourceRef) => void
  onRetire: () => void
  isCurrent: () => boolean
  beginNavigation: () => () => boolean
}) {
  const { i18n, t } = useTranslation(),
    text = (zh: string, en: string) => (i18n.language.startsWith('zh') ? zh : en),
    ref = useMemo<SourceRef>(
      () => ({ vaultId: initial.vaultId, entityType: node.type, entityId: node.id }),
      [initial.vaultId, node.type, node.id]
    ),
    isInitial = same(initial.focus, ref),
    live = useRef(true),
    [navigationError, setNavigationError] = useState<string | null>(null),
    [pages, setPages] = useState<(string | undefined)[]>([undefined]),
    query = useQuery({
      queryKey: ['knowledgeHealth', ref.vaultId, 'graph-quality-node', ref, layers, initial.policyEpoch],
      enabled: !isInitial,
      queryFn: async ({ signal }) => {
        try {
          return GraphQualityViewSchema.parse(
            await healthRequest(signal, () =>
              window.jiwei.knowledgeHealth.readGraphQuality({ vaultId: ref.vaultId, focus: ref, depth: 0, nodeLimit: 1, layers })
            )
          )
        } catch (error) {
          signal.throwIfAborted()
          onRetire()
          throw error
        }
      },
      gcTime: 0,
      staleTime: 0,
      retry: false
    }),
    page = useQuery({
      queryKey: ['knowledgeHealth', ref.vaultId, 'graph-quality-lineage', ref, pages.at(-1), initial.policyEpoch],
      enabled: pages.length > 1,
      queryFn: async ({ signal }) => {
        try {
          return await healthRequest(signal, () => window.jiwei.knowledgeHealth.lineage({ ref, cursor: pages.at(-1) }))
        } catch (error) {
          signal.throwIfAborted()
          onRetire()
          throw error
        }
      },
      gcTime: 0,
      staleTime: 0,
      retry: false
    })
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])
  const data = isInitial ? initial : query.data,
    metadata = data?.nodes.find((value) => value.key === node.key),
    detail = data?.detail,
    lineage = pages.length > 1 ? page.data : detail?.lineage,
    versionId = metadata?.activeRevisionId,
    detailError = query.error ?? page.error ?? navigationError
  const current = () => live.current && isCurrent()
  const navigate = async (target?: GovernanceTarget) => {
    const intentCurrent = beginNavigation(),
      stillCurrent = () => current() && intentCurrent()
    setNavigationError(null)
    try {
      if (target && governanceTargetVault(target) !== ref.vaultId) throw new HealthRequestError('WRONG_VAULT')
      const destination = target ? targetRoot(target, ref) : ref
      if (!(await freshGraphRoot(ref, stillCurrent))) return
      if (!same(destination, ref) && !(await freshGraphRoot(destination, stillCurrent))) return
      if (!stillCurrent()) return
      if (!target) {
        if (ref.entityType === 'note') useApp.getState().openNote(ref.entityId)
        else useApp.getState().openSource(ref.entityId)
        return
      }
      const restore =
          target.type === 'run'
            ? { type: 'run' as const, runId: target.runId }
            : target.type === 'citation' && target.scopeType === 'message'
              ? { type: 'message' as const, messageId: target.scopeId }
              : { type: 'source' as const, ref: destination },
        tab =
          target.type === 'run'
            ? ('retrieval' as const)
            : target.type === 'citation' && target.scopeType === 'message'
              ? ('evidence' as const)
              : ('governance' as const),
        healthOwner = healthLocation.getSnapshot()
      const opened = await useApp.getState().openSettings({ tab: 'knowledge-health', location: { tab, restore } })
      if (!opened || !stillCurrent()) return
      const active = (await window.jiwei.vaults.list()).filter((v) => v.active)
      if (!stillCurrent()) return
      if (active.length !== 1 || active[0].id !== ref.vaultId) throw new HealthRequestError('WRONG_VAULT')
      const after = healthLocation.getSnapshot()
      if (
        after.vaultId !== ref.vaultId ||
        (healthOwner.vaultId === ref.vaultId && after.authorityGeneration !== healthOwner.authorityGeneration)
      )
        throw new HealthRequestError('WRONG_VAULT')
      if (tab === 'governance')
        healthLocation.updateSession({
          governanceTarget: {
            ref: destination,
            ...('revisionId' in target
              ? { revisionId: target.revisionId }
              : target.type === 'unit'
                ? { revisionId: target.span.revisionId }
                : {})
          },
          governanceInspection: target
        })
    } catch (error) {
      if (stillCurrent()) {
        setNavigationError(error instanceof HealthRequestError ? error.code : 'INTERNAL')
        onRetire()
      }
    }
  }
  const navigateAnswer = async (item: NonNullable<GraphQualityView['detail']>['conflicts'][number]) => {
    const intentCurrent = beginNavigation(),
      stillCurrent = () => current() && intentCurrent()
    setNavigationError(null)
    try {
      if (!(await freshGraphRoot(ref, stillCurrent))) return
      if (!stillCurrent()) return
      await useApp.getState().openSettings({
        tab: 'knowledge-health',
        answerTarget: { messageId: item.messageId, conversationId: item.conversationId, citationNo: null },
        location: { tab: 'evidence', restore: { type: 'message', messageId: item.messageId } }
      })
    } catch (error) {
      if (stillCurrent()) {
        setNavigationError(error instanceof HealthRequestError ? error.code : 'INTERNAL')
        onRetire()
      }
    }
  }
  const versions: Record<NonNullable<typeof metadata>['versionState'], [string, string]> = {
    epoch_current: ['源版本一致；不代表质量通过', 'Source epoch current; quality is unverified'],
    outdated: ['源已改变，索引版本较旧', 'Source changed; indexed revision is older'],
    unavailable: ['版本不可用', 'Version unavailable'],
    not_collected: ['未采集版本', 'Not collected'],
    not_requested: ['未读取版本层', 'Version layer not requested']
  }
  return (
    <aside
      className="paper absolute top-4 right-4 bottom-4 z-20 w-80 max-w-[calc(100%-32px)] overflow-y-auto rounded-xl p-4 shadow-[var(--shadow-2)]"
      data-testid="quality-node"
    >
      <div className="flex items-start justify-between gap-2">
        <h2 className="min-w-0 break-words font-semibold">{node.title}</h2>
        <Button size="sm" variant="ghost" onClick={onClose}>
          {text('关闭', 'Close')}
        </Button>
      </div>
      {((query.isPending && !isInitial) || page.isFetching) && <Spinner aria-label={text('重新核验', 'Checking current authorization')} />}
      {detailError && <GraphQualityAlert error={detailError} />}
      {!query.error && !page.error && metadata && (
        <div className="mt-3 flex flex-col gap-3 text-xs">
          <p>
            {text(
              '记录与建议层，不证明事实支持或冲突。',
              'Recorded relations and suggestions do not establish factual support or conflict.'
            )}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" data-testid="quality-node-open" onClick={() => void navigate()}>
              {text('打开来源', 'Open source')}
            </Button>
            <Button size="sm" variant="outline" onClick={() => onFocus(ref)}>
              {text('以此为中心', 'Center here')}
            </Button>
          </div>
          {layers.includes('version') && (
            <div>
              <h3 className="font-medium">{text('版本', 'Version')}</h3>
              <p>{text(...versions[metadata.versionState])}</p>
              {versionId && (
                <>
                  <Button variant="link" size="sm" onClick={() => void navigate({ type: 'revision', ref, revisionId: versionId })}>
                    {t('graph.quality.openIndexVersion')}
                  </Button>
                  <TechnicalDetails>
                    <code>{versionId}</code>
                  </TechnicalDetails>
                </>
              )}
            </div>
          )}
          {layers.includes('pending') && (
            <div>
              <h3 className="font-medium">{text('待确认', 'Pending')}</h3>
              <p>
                {metadata.pendingRelation
                  ? text('存在待确认关系', 'Suggested relationships are recorded')
                  : text('本局部图未显示待确认关系', 'No pending relationships in this projection')}
              </p>
              <p>
                {text('已读取的本人候选', 'Observed owned candidates')}: {metadata.ownedCandidates.length} · {text('范围不完整', 'partial')}
              </p>
            </div>
          )}
          {layers.includes('learning') && (
            <div>
              <h3 className="font-medium">{text('学习状态', 'Learning state')}</h3>
              <p>
                {metadata.learning.state === 'known' && metadata.learning.value
                  ? t(`mastery.status.${metadata.learning.value}`)
                  : metadata.learning.state === 'not_applicable'
                    ? text('资料不使用笔记掌握度', 'Not applicable to source documents')
                    : text('未知', 'Unknown')}
              </p>
            </div>
          )}
          {layers.includes('conflict') && (
            <div>
              <h3 className="font-medium">{text('冲突记录', 'Conflict records')}</h3>
              <p>
                {metadata.conflictRelation
                  ? text('已有记录的冲突关系；尚需核对条件', 'A recorded contradiction relation still requires condition review')
                  : text('当前局部关系未显示冲突；其他范围未知', 'No contradiction in these local relations; other coverage is unknown')}
              </p>
              <p>
                {text('论断比较读取范围', 'Claim comparison coverage')}:{' '}
                {detail?.conflictState === 'partial' ? text('部分', 'Partial') : text('未采集', 'Not collected')}
              </p>
              {detail?.conflicts.map((item) => (
                <div key={item.id} className="mt-2 border-t border-border pt-2">
                  <p>
                    {text('人工结论', 'Human conclusion')}: {t(`graph.quality.verdict.${item.humanVerdict ?? 'pending'}`)}
                  </p>
                  <p>{text('语义支持未验证', 'Semantic support unverified')}</p>
                  <Button size="sm" variant="link" onClick={() => void navigateAnswer(item)}>
                    {text('打开实际回答与论断', 'Open actual answer and claims')}
                  </Button>
                </div>
              ))}
            </div>
          )}
          {lineage && (
            <>
              <LineageTree
                page={lineage}
                onOpen={(target) => void navigate(target)}
                onNext={(cursor) => setPages((old) => [...old, cursor])}
              />
              <Button size="sm" variant="outline" disabled={pages.length < 2} onClick={() => setPages((old) => old.slice(0, -1))}>
                {text('上一页关系', 'Previous relation page')}
              </Button>
            </>
          )}
        </div>
      )}
    </aside>
  )
}
