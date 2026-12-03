import { sql } from 'drizzle-orm'
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { sqliteTable, text, integer, real, blob, index, primaryKey, uniqueIndex, check, foreignKey } from 'drizzle-orm/sqlite-core'

// 修改本文件后执行 `npm run db:generate` 生成迁移，应用启动时会自动迁移（迁移前自动备份）。
//
// 同步就绪约定（为将来多设备同步 / 多人协作预留）：
// - 主键一律使用 UUIDv7（时间有序、全局唯一），不使用自增 ID
// - 可同步的表都带 created_at / updated_at / deleted_at（墓碑）/ updated_by（设备 ID）
// - 笔记正文以 Yjs CRDT 状态存储，天然支持多端合并与协同编辑

const syncCols = {
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  updatedBy: text('updated_by')
}

export const LINK_ENDPOINTS = ['note', 'source', 'segment', 'insight', 'goal', 'review', 'action'] as const
export const LINK_RELATIONS = [
  'reference',
  'related',
  'supersedes',
  'evidence',
  'derived_from',
  'contradicts',
  'applied_in',
  // v0.14.2 知识图谱关系
  'prerequisite',
  'part_of',
  'contrasts'
] as const

/** 本机元数据：设备 ID、知识库 ID 等 */
export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
})

export const categories = sqliteTable(
  'categories',
  {
    id: text('id').primaryKey(),
    parentId: text('parent_id'),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['note', 'source'] }).notNull(),
    color: text('color'),
    sortOrder: integer('sort_order').notNull().default(0),
    ...syncCols
  },
  (t) => [index('categories_parent_idx').on(t.parentId)]
)

export const tags = sqliteTable(
  'tags',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    color: text('color'),
    ...syncCols
  },
  (t) => [uniqueIndex('tags_name_idx').on(t.name)]
)

/** 标签关联（笔记、资料通用） */
export const taggings = sqliteTable(
  'taggings',
  {
    tagId: text('tag_id').notNull(),
    entityType: text('entity_type', { enum: ['note', 'source'] }).notNull(),
    entityId: text('entity_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.tagId, t.entityType, t.entityId] }), index('taggings_entity_idx').on(t.entityType, t.entityId)]
)

export const notes = sqliteTable(
  'notes',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull().default(''),
    /** 笔记类型：每种类型有自己的文档结构 */
    kind: text('kind', { enum: ['cornell', 'review', 'reading', 'free'] })
      .notNull()
      .default('cornell'),
    categoryId: text('category_id'),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    /** 学习日期：知识是什么时候学到的（可手动修改，默认等于创建时间） */
    learnedAt: integer('learned_at').notNull(),
    /** 知识状态：有效 / 已过时 / 存疑 */
    status: text('status', { enum: ['active', 'outdated', 'disputed'] })
      .notNull()
      .default('active'),
    /** 被哪篇笔记取代 */
    supersededBy: text('superseded_by'),
    /** 隐私：为 true 时永不发送给 AI */
    aiExcluded: integer('ai_excluded', { mode: 'boolean' }).notNull().default(false),
    /** 不复习：线索不再自动成为复习卡片 */
    reviewExcluded: integer('review_excluded', { mode: 'boolean' }).notNull().default(false),
    /** 文档格式版本，编辑器结构升级时用于迁移旧文档 */
    docVersion: integer('doc_version').notNull().default(1),
    // 以下为从 Yjs 文档派生的字段（检索、列表、统计用）
    plainText: text('plain_text').notNull().default(''),
    wordCount: integer('word_count').notNull().default(0),
    /** 其中 AI 生成且未经用户审阅的字数（不计入学习统计） */
    aiWordCount: integer('ai_word_count').notNull().default(0),
    /** 正文最后修改时间（区别于 updated_at：后者包含置顶、分类等元数据变化） */
    editedAt: integer('edited_at').notNull(),
    ...syncCols,
    /** 用户自己的 AI 排除选择；aiExcluded 保留为生效排除值。 */
    userAiExcluded: integer('user_ai_excluded', { mode: 'boolean' }).notNull().default(false)
  },
  (t) => [
    index('notes_category_idx').on(t.categoryId),
    index('notes_deleted_idx').on(t.deletedAt),
    index('notes_edited_idx').on(t.editedAt)
  ]
)

/** 笔记正文：压缩后的 Yjs 文档状态 */
export const noteDocs = sqliteTable('note_docs', {
  noteId: text('note_id').primaryKey(),
  state: blob('state', { mode: 'buffer' }).notNull(),
  updatedAt: integer('updated_at').notNull()
})

/** 尚未压缩的 Yjs 增量更新（追加写入，崩溃安全） */
export const noteUpdates = sqliteTable(
  'note_updates',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    noteId: text('note_id').notNull(),
    update: blob('update', { mode: 'buffer' }).notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('note_updates_note_idx').on(t.noteId)]
)

/** 版本历史快照 */
export const noteRevisions = sqliteTable(
  'note_revisions',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id').notNull(),
    title: text('title').notNull(),
    state: blob('state', { mode: 'buffer' }).notNull(),
    wordCount: integer('word_count').notNull().default(0),
    reason: text('reason', { enum: ['auto', 'manual', 'restore'] }).notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('note_revisions_note_idx').on(t.noteId, t.createdAt)]
)

/**
 * 段落级内容块：RAG 分片、批注锚点、引用溯源、复习卡片的统一来源。
 * 由 Yjs 文档派生；id 为文档中节点的永久 ID。
 */
export const blocks = sqliteTable(
  'blocks',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id').notNull(),
    /** row = 康奈尔行（线索 + 笔记）；其余为段落级节点类型 */
    kind: text('kind').notNull(),
    section: text('section', { enum: ['row', 'cue', 'body', 'summary'] }).notNull(),
    rowId: text('row_id'),
    position: integer('position').notNull(),
    text: text('text').notNull(),
    hash: text('hash').notNull(),
    /** 内容来源：用户亲手写 / AI 生成 / AI 生成后经用户审阅 */
    origin: text('origin', { enum: ['user', 'ai', 'ai_reviewed'] })
      .notNull()
      .default('user'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at')
  },
  (t) => [index('blocks_note_idx').on(t.noteId, t.position), index('blocks_row_idx').on(t.rowId)]
)

/** 内容寻址的素材仓库（图片、音视频、文档文件） */
export const assets = sqliteTable('assets', {
  id: text('id').primaryKey(), // sha256
  mime: text('mime'),
  ext: text('ext').notNull(),
  size: integer('size').notNull(),
  createdAt: integer('created_at').notNull()
})

/** 笔记引用过的素材（只增不减，直到笔记被永久删除；保证历史版本里的图片不丢失） */
export const noteAssets = sqliteTable(
  'note_assets',
  {
    noteId: text('note_id').notNull(),
    assetId: text('asset_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.noteId, t.assetId] }), index('note_assets_asset_idx').on(t.assetId)]
)

/** 本地 OCR 缓存，不参加同步；可由同一内容寻址图片复用。 */
export const assetTexts = sqliteTable('asset_texts', {
  assetId: text('asset_id').primaryKey(),
  text: text('text').notNull(),
  engine: text('engine').notNull(),
  updatedAt: integer('updated_at').notNull()
})

/** 当前正文中的图片定位；与历史素材保留表分离，删除图片立即移除此关联。 */
export const noteAssetBlocks = sqliteTable(
  'note_asset_blocks',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id').notNull(),
    assetId: text('asset_id').notNull(),
    blockId: text('block_id').notNull()
  },
  (t) => [index('note_asset_blocks_note_idx').on(t.noteId), index('note_asset_blocks_asset_idx').on(t.assetId)]
)

export const sources = sqliteTable(
  'sources',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    webOrigin: text('web_origin', { mode: 'json' }).$type<import('@shared/retrieval').WebOrigin>(),
    assetId: text('asset_id'),
    originalName: text('original_name'),
    space: text('space', { enum: ['library', 'attachment'] })
      .notNull()
      .default('library'),
    parseVersion: integer('parse_version').notNull().default(0),
    url: text('url'),
    author: text('author'),
    /** 资料本身的发布日期（书籍出版、文章发布） */
    publishedAt: integer('published_at'),
    /** 获取日期（导入 / 收藏的时间） */
    accessedAt: integer('accessed_at').notNull(),
    categoryId: text('category_id'),
    aiExcluded: integer('ai_excluded', { mode: 'boolean' }).notNull().default(false),
    ...syncCols
  },
  (t) => [
    index('sources_category_idx').on(t.categoryId),
    index('sources_deleted_idx').on(t.deletedAt),
    index('sources_asset_idx').on(t.assetId)
  ]
)

/**
 * 关联：笔记 ↔ 笔记 / 资料 / 网址。
 * origin = doc 表示从正文中的链接派生；manual 表示手动建立（如“被取代”关系）。
 * 目标位置使用 W3C Web Annotation 选择器（JSON）。
 */
export const links = sqliteTable(
  'links',
  {
    id: text('id').primaryKey(),
    fromType: text('from_type', { enum: LINK_ENDPOINTS }).notNull(),
    fromId: text('from_id').notNull(),
    fromBlockId: text('from_block_id'),
    toType: text('to_type', { enum: [...LINK_ENDPOINTS, 'url'] }).notNull(),
    toId: text('to_id').notNull(),
    toSelector: text('to_selector'),
    relation: text('relation', { enum: LINK_RELATIONS }).notNull().default('reference'),
    origin: text('origin', { enum: ['doc', 'manual', 'ai'] }).notNull(),
    /** v0.14.2：AI 推断的关系先是 suggested，用户确认后 confirmed；否决为 rejected（以后不再提） */
    status: text('status', { enum: ['confirmed', 'suggested', 'rejected'] })
      .notNull()
      .default('confirmed'),
    /** 关系的一句理由与依据原句（AI 建议时填写） */
    reason: text('reason'),
    quote: text('quote'),
    confidence: real('confidence'),
    ...syncCols
  },
  (t) => [index('links_from_idx').on(t.fromType, t.fromId), index('links_to_idx').on(t.toType, t.toId)]
)

/**
 * 批注：遵循 W3C Web Annotation 数据模型。
 * selector 示例：
 *   { type: 'TextQuoteSelector', exact, prefix, suffix }
 *   { type: 'FragmentSelector', conformsTo: 'http://tools.ietf.org/rfc/rfc3778', value: 'page=12' }  // PDF
 *   { type: 'FragmentSelector', conformsTo: 'http://www.w3.org/TR/media-frags/', value: 't=95,120' } // 音视频
 *   { type: 'BlockSelector', blockId }  // 积微笔记段落
 */
export const annotations = sqliteTable(
  'annotations',
  {
    id: text('id').primaryKey(),
    targetType: text('target_type', { enum: ['note', 'source'] }).notNull(),
    targetId: text('target_id').notNull(),
    selector: text('selector').notNull(),
    motivation: text('motivation', { enum: ['highlighting', 'commenting', 'drawing', 'bookmarking', 'questioning'] }).notNull(),
    body: text('body'),
    color: text('color'),
    ...syncCols
  },
  (t) => [index('annotations_target_idx').on(t.targetType, t.targetId)]
)

/** 学习活动日志，驱动日历热力图 */
export const activity = sqliteTable(
  'activity',
  {
    date: text('date').notNull(),
    kind: text('kind').notNull(),
    count: integer('count').notNull().default(0)
  },
  (t) => [primaryKey({ columns: [t.date, t.kind] })]
)

/**
 * 学习活动记录层（v0.6.7）：每条是一次有效学习（读、听、写、复习、录音、练习……）。
 * 时长只统计窗口在前台且最近 60 秒有操作或正在播放的时间。今日、计划、洞察、复盘都从这里取数。
 */
export const activityEvents = sqliteTable(
  'activity_events',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    date: text('date').notNull(),
    kind: text('kind').notNull(),
    refType: text('ref_type'),
    refId: text('ref_id'),
    durationMs: integer('duration_ms').notNull().default(0),
    count: integer('count').notNull().default(1)
  },
  (t) => [index('activity_events_date_idx').on(t.date, t.kind)]
)

export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull()
})

/* ————————————————— 身份 ————————————————— */

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  avatarAssetId: text('avatar_asset_id'),
  ...syncCols
})

/** 设备：updated_by 记录设备 ID，通过本表对应到用户 */
export const devices = sqliteTable('devices', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  name: text('name').notNull(),
  platform: text('platform').notNull(),
  createdAt: integer('created_at').notNull(),
  lastSeenAt: integer('last_seen_at').notNull()
})

/* ————————————————— 资料分段 ————————————————— */

/**
 * 资料片段：与笔记 blocks 对称，是批注、引用溯源、导图锚点、RAG 定位到资料内部的统一单位。
 * locator 使用 W3C 选择器 JSON，如 { type: 'FragmentSelector', value: 'page=12' } 或 { value: 't=95,120' }。
 */
export const sourceSegments = sqliteTable(
  'source_segments',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    kind: text('kind').notNull(), // paragraph | page | transcript | heading | caption …
    locator: text('locator').notNull(),
    text: text('text').notNull(),
    heading: text('heading').notNull().default(''),
    hash: text('hash').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [index('segments_source_idx').on(t.sourceId, t.ordinal)]
)

export const segmentAliases = sqliteTable(
  'segment_aliases',
  {
    oldId: text('old_id').primaryKey(),
    newId: text('new_id').notNull(),
    sourceId: text('source_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('segment_aliases_source_idx').on(t.sourceId)]
)

/**
 * 需要识别的页（v0.5.2 文档识别）：扫描页、表格页、图页。
 * 解析时写入待识别的页；识别结果缓存在这里，重新解析资料时不必重算，再并入 source_segments。
 */
export const sourcePages = sqliteTable(
  'source_pages',
  {
    sourceId: text('source_id').notNull(),
    page: integer('page').notNull(),
    need: text('need', { enum: ['scan', 'table', 'figure'] }).notNull(),
    status: text('status', { enum: ['pending', 'done', 'failed', 'skipped'] })
      .notNull()
      .default('pending'),
    /** 识别所用引擎：local:<模型> / cloud:<服务商>/<模型> */
    engine: text('engine'),
    text: text('text'),
    /** 版面块（LightOnOCR-3 grounding）：类型、坐标（0–1000）、内容，JSON；用于扫描页文字层 */
    blocks: text('blocks'),
    /** 原件 hash、页号与实际 OCR 输入图像绑定；旧缓存为 null，不认证模型框。 */
    inputFrame: text('input_frame'),
    error: text('error'),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.page, t.need] })]
)

/* ————————————————— 学习闭环 ————————————————— */

export const goals = sqliteTable('goals', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['exam', 'skill', 'project', 'interest'] })
    .notNull()
    .default('skill'),
  startAt: integer('start_at'),
  weeklyMinutes: integer('weekly_minutes'),
  weekdayMinutes: text('weekday_minutes'),
  color: text('color'),
  title: text('title').notNull(),
  description: text('description'),
  status: text('status', { enum: ['active', 'achieved', 'paused', 'dropped'] })
    .notNull()
    .default('active'),
  targetAt: integer('target_at'),
  categoryId: text('category_id'),
  ...syncCols
})

/** 创作工坊（v0.9）：作品与它的素材。正文按章节 / 页存在 content（WorkParts JSON） */
export const works = sqliteTable(
  'works',
  {
    id: text('id').primaryKey(),
    type: text('type', { enum: ['article', 'slides', 'video'] }).notNull(),
    title: text('title').notNull().default(''),
    topic: text('topic').notNull().default(''),
    audience: text('audience').notNull().default(''),
    mode: text('mode', { enum: ['coach', 'cowrite', 'ghost'] })
      .notNull()
      .default('cowrite'),
    stage: text('stage', { enum: ['topic', 'materials', 'outline', 'draft', 'polish', 'done'] })
      .notNull()
      .default('topic'),
    goalId: text('goal_id'),
    content: text('content'),
    template: text('template'),
    polish: text('polish'),
    exports: text('exports').notNull().default('[]'),
    publishedWhere: text('published_where'),
    publishedAt: integer('published_at'),
    retrospective: text('retrospective'),
    ...syncCols
  },
  (t) => [index('works_updated_idx').on(t.updatedAt)]
)

/** 作品的素材（溯源、知识运用率）：ref 为提示里的编号 M1…；used 表示进入了成品 */
export const workSources = sqliteTable(
  'work_sources',
  {
    id: text('id').primaryKey(),
    workId: text('work_id').notNull(),
    ref: text('ref').notNull(),
    refType: text('ref_type', { enum: ['note', 'source'] }).notNull(),
    refId: text('ref_id').notNull(),
    ownerId: text('owner_id').notNull(),
    title: text('title').notNull().default(''),
    excerpt: text('excerpt').notNull().default(''),
    used: integer('used', { mode: 'boolean' }).notNull().default(false),
    position: integer('position').notNull().default(0),
    ...syncCols
  },
  (t) => [index('work_sources_work_idx').on(t.workId), index('work_sources_ref_idx').on(t.refType, t.refId)]
)

/** 参谋与决策日志（v0.9）：一个真实问题 → 决策备忘录 → 选定与预期 → 到期回看 */
export const decisions = sqliteTable(
  'decisions',
  {
    id: text('id').primaryKey(),
    question: text('question').notNull(),
    context: text('context').notNull().default(''),
    status: text('status', { enum: ['draft', 'decided', 'reviewed', 'dropped'] })
      .notNull()
      .default('draft'),
    /** 备忘录 JSON（DecisionMemo）；生成失败或尚未生成时为空 */
    memo: text('memo'),
    framework: text('framework'),
    /** 用户调整过的准则权重 JSON（覆盖备忘录里的建议权重） */
    weights: text('weights'),
    choice: text('choice'),
    expectation: text('expectation'),
    reviewAt: integer('review_at'),
    outcome: text('outcome'),
    /** 回看时的预期准确度 1–5 */
    accuracy: integer('accuracy'),
    lesson: text('lesson'),
    goalId: text('goal_id'),
    model: text('model'),
    ...syncCols
  },
  (t) => [index('decisions_review_idx').on(t.status, t.reviewAt)]
)

/** 复盘会话；复盘正文是一篇 kind = review 的笔记 */
export const reviews = sqliteTable(
  'reviews',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id'),
    kind: text('kind', { enum: ['daily', 'weekly', 'monthly', 'quarterly', 'topic', 'practice', 'belief'] }).notNull(),
    periodStart: integer('period_start'),
    periodEnd: integer('period_end'),
    /** 复盘范围：分类 / 标签 / 目标 / 笔记集合（JSON） */
    scope: text('scope'),
    template: text('template').notNull().default('grai'),
    status: text('status', { enum: ['draft', 'done'] })
      .notNull()
      .default('draft'),
    completedAt: integer('completed_at'),
    ...syncCols
  },
  (t) => [index('reviews_period_idx').on(t.kind, t.periodStart)]
)

/** 洞见：认知的最小单位，会被修正、推翻、升级 */
export const insights = sqliteTable('insights', {
  id: text('id').primaryKey(),
  statement: text('statement').notNull(),
  confidence: text('confidence', { enum: ['hypothesis', 'believed', 'verified'] })
    .notNull()
    .default('hypothesis'),
  status: text('status', { enum: ['active', 'revised', 'refuted'] })
    .notNull()
    .default('active'),
  version: integer('version').notNull().default(1),
  reviewId: text('review_id'),
  origin: text('origin'),
  ...syncCols
})

export const insightVersions = sqliteTable(
  'insight_versions',
  {
    id: text('id').primaryKey(),
    insightId: text('insight_id').notNull(),
    version: integer('version').notNull(),
    statement: text('statement').notNull(),
    confidence: text('confidence').notNull(),
    /** 为什么修改 */
    reason: text('reason'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('insight_versions_idx').on(t.insightId, t.version)]
)

export const actions = sqliteTable('actions', {
  id: text('id').primaryKey(),
  phaseId: text('phase_id'),
  title: text('title').notNull(),
  status: text('status', { enum: ['open', 'done', 'dropped'] })
    .notNull()
    .default('open'),
  dueAt: integer('due_at'),
  doneAt: integer('done_at'),
  reviewId: text('review_id'),
  goalId: text('goal_id'),
  ownerPersonId: text('owner_person_id'),
  ownerName: text('owner_name'),
  origin: text('origin'),
  ...syncCols
})

export const planEvents = sqliteTable(
  'plan_events',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['study', 'exam', 'deadline', 'event'] }).notNull(),
    title: text('title').notNull(),
    startAt: integer('start_at').notNull(),
    endAt: integer('end_at').notNull(),
    allDay: integer('all_day', { mode: 'boolean' }).notNull().default(false),
    goalId: text('goal_id'),
    phaseId: text('phase_id'),
    status: text('status', { enum: ['planned', 'done', 'skipped'] })
      .notNull()
      .default('planned'),
    origin: text('origin', { enum: ['user', 'ai', 'ics'] })
      .notNull()
      .default('user'),
    feedId: text('feed_id'),
    uid: text('uid'),
    note: text('note'),
    ...syncCols
  },
  (t) => [index('plan_events_range_idx').on(t.startAt, t.endAt), uniqueIndex('plan_events_feed_uid_idx').on(t.feedId, t.uid, t.startAt)]
)

export const goalPhases = sqliteTable(
  'goal_phases',
  {
    origin: text('origin', { enum: ['user', 'ai'] })
      .notNull()
      .default('user'),
    objective: text('objective'),
    id: text('id').primaryKey(),
    goalId: text('goal_id').notNull(),
    title: text('title').notNull(),
    startAt: integer('start_at').notNull(),
    endAt: integer('end_at').notNull(),
    position: integer('position').notNull().default(0),
    status: text('status', { enum: ['planned', 'active', 'done'] })
      .notNull()
      .default('planned'),
    noteIds: text('note_ids').notNull().default('[]'),
    sourceIds: text('source_ids').notNull().default('[]'),
    ...syncCols
  },
  (t) => [index('goal_phases_goal_idx').on(t.goalId)]
)
export const goalMilestones = sqliteTable(
  'goal_milestones',
  {
    origin: text('origin', { enum: ['user', 'ai'] })
      .notNull()
      .default('user'),
    id: text('id').primaryKey(),
    goalId: text('goal_id').notNull(),
    phaseId: text('phase_id'),
    title: text('title').notNull(),
    at: integer('at').notNull(),
    doneAt: integer('done_at'),
    ...syncCols
  },
  (t) => [index('goal_milestones_goal_idx').on(t.goalId)]
)
export const icsFeeds = sqliteTable('ics_feeds', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  url: text('url').notNull(),
  color: text('color'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastFetchedAt: integer('last_fetched_at'),
  etag: text('etag'),
  lastModified: text('last_modified'),
  error: text('error'),
  ...syncCols
})

/** 复习卡片（FSRS）：问题来自线索段落 */
export const cards = sqliteTable(
  'cards',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id').notNull(),
    /** 问题所在的块（通常是线索栏段落或整行） */
    blockId: text('block_id').notNull(),
    kind: text('kind', { enum: ['cornell', 'mistake'] })
      .notNull()
      .default('cornell'),
    mistakeId: text('mistake_id'),
    due: integer('due').notNull(),
    stability: real('stability').notNull().default(0),
    difficulty: real('difficulty').notNull().default(0),
    elapsedDays: integer('elapsed_days').notNull().default(0),
    scheduledDays: integer('scheduled_days').notNull().default(0),
    reps: integer('reps').notNull().default(0),
    lapses: integer('lapses').notNull().default(0),
    state: integer('state').notNull().default(0),
    /** FSRS 学习 / 重学阶段的步数（ts-fsrs v5） */
    learningSteps: integer('learning_steps').notNull().default(0),
    lastReview: integer('last_review'),
    suspended: integer('suspended', { mode: 'boolean' }).notNull().default(false),
    ...syncCols
  },
  (t) => [index('cards_due_idx').on(t.due), uniqueIndex('cards_block_idx').on(t.blockId)]
)

export const reviewLogs = sqliteTable(
  'review_logs',
  {
    id: text('id').primaryKey(),
    cardId: text('card_id').notNull(),
    rating: integer('rating').notNull(),
    state: integer('state').notNull(),
    due: integer('due').notNull(),
    stability: real('stability').notNull(),
    difficulty: real('difficulty').notNull(),
    elapsedDays: integer('elapsed_days').notNull(),
    scheduledDays: integer('scheduled_days').notNull(),
    durationMs: integer('duration_ms'),
    reviewedAt: integer('reviewed_at').notNull()
  },
  (t) => [index('review_logs_card_idx').on(t.cardId, t.reviewedAt)]
)

/** 错题正文仍落在康奈尔行；此表记录识别、审阅和练习的领域状态。 */
export const mistakes = sqliteTable(
  'mistakes',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id'),
    rowId: text('row_id'),
    sourceKind: text('source_kind', { enum: ['inbox', 'capture', 'browser', 'manual'] }).notNull(),
    sourceRef: text('source_ref'),
    assetId: text('asset_id'),
    cropAssetId: text('crop_asset_id'),
    question: text('question').notNull().default(''),
    myAnswer: text('my_answer').notNull().default(''),
    correctAnswer: text('correct_answer').notNull().default(''),
    solution: text('solution').notNull().default(''),
    answerOrigin: text('answer_origin', { enum: ['image', 'ai', 'user'] })
      .notNull()
      .default('image'),
    verified: integer('verified', { mode: 'boolean' }).notNull().default(false),
    cause: text('cause', { enum: ['concept', 'calculation', 'reading', 'method', 'careless', 'unknown'] })
      .notNull()
      .default('unknown'),
    causeReason: text('cause_reason').notNull().default(''),
    concepts: text('concepts').notNull().default('[]'),
    subject: text('subject', { enum: ['math', 'physics', 'chemistry', 'english', 'other'] })
      .notNull()
      .default('other'),
    flags: text('flags').notNull().default('[]'),
    // 用户纠正与批次身份让下次诊断及崩溃重试都有可靠依据。
    diagnosisCorrection: integer('diagnosis_correction', { mode: 'boolean' }).notNull().default(false),
    ingestKey: text('ingest_key'),
    ...syncCols
  },
  (t) => [
    index('mistakes_note_idx').on(t.noteId),
    index('mistakes_created_idx').on(t.createdAt),
    uniqueIndex('mistakes_ingest_idx').on(t.ingestKey)
  ]
)

export const mistakeVariants = sqliteTable(
  'mistake_variants',
  {
    id: text('id').primaryKey(),
    mistakeId: text('mistake_id').notNull(),
    question: text('question').notNull(),
    answer: text('answer').notNull(),
    solution: text('solution').notNull(),
    createdAt: integer('created_at').notNull(),
    usedAt: integer('used_at'),
    flagged: integer('flagged', { mode: 'boolean' }).notNull().default(false),
    model: text('model')
  },
  (t) => [index('mistake_variants_pool_idx').on(t.mistakeId, t.usedAt)]
)

/** 可重建的本机缓存，没有同步列，不进入笔记内容导出。 */
export const translationCache = sqliteTable(
  'translation_cache',
  {
    id: text('id').primaryKey(),
    textHash: text('text_hash').notNull(),
    targetLanguage: text('target_language').notNull(),
    styleVersion: text('style_version').notNull(),
    translation: text('translation').notNull().default(''),
    annotations: text('annotations').notNull().default('[]'),
    model: text('model').notNull(),
    createdAt: integer('created_at').notNull(),
    usedAt: integer('used_at').notNull(),
    bytes: integer('bytes').notNull()
  },
  (t) => [
    uniqueIndex('translation_cache_key_idx').on(t.textHash, t.targetLanguage, t.styleVersion),
    index('translation_cache_used_idx').on(t.usedAt)
  ]
)

/** 学习者画像：AI 了解“你”的依据，用户可查看、修改、清除 */
export const learnerMemories = sqliteTable('learner_memories', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['goal', 'level', 'preference', 'strength', 'weakness', 'fact'] }).notNull(),
  content: text('content').notNull(),
  source: text('source', { enum: ['user', 'ai'] }).notNull(),
  confidence: real('confidence'),
  ...syncCols
})

/* ————————————————— AI 与任务 ————————————————— */

/** AI 修改提案：一组以块 ID 定位的操作，用户逐条接受或拒绝 */
export const proposals = sqliteTable(
  'proposals',
  {
    id: text('id').primaryKey(),
    noteId: text('note_id').notNull(),
    title: text('title').notNull(),
    ops: text('ops').notNull(),
    /** 每条操作的处理结果（JSON 数组：pending / accepted / rejected） */
    opStatus: text('op_status').notNull(),
    status: text('status', { enum: ['pending', 'resolved'] })
      .notNull()
      .default('pending'),
    model: text('model'),
    /** 依据的资料片段 / 笔记块（JSON） */
    sources: text('sources'),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at')
  },
  (t) => [index('proposals_note_idx').on(t.noteId, t.status)]
)

/** 持久化后台任务：失败重试、重启续跑 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    payload: text('payload').notNull(),
    status: text('status', { enum: ['queued', 'running', 'paused', 'done', 'failed', 'canceled'] })
      .notNull()
      .default('queued'),
    progress: real('progress').notNull().default(0),
    attempts: integer('attempts').notNull().default(0),
    error: text('error'),
    result: text('result'),
    runAfter: integer('run_after').notNull(),
    /** 去重键：同一键只保留一个未完成任务 */
    dedupeKey: text('dedupe_key'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [index('jobs_status_idx').on(t.status, t.runAfter), index('jobs_dedupe_idx').on(t.dedupeKey)]
)

/* ————————————————— AI 服务与对话 ————————————————— */

/** 模型服务商；API Key 用系统钥匙串（Electron safeStorage）加密后存储 */
export const providers = sqliteTable('providers', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  name: text('name').notNull(),
  baseUrl: text('base_url').notNull(),
  apiKeyEnc: blob('api_key_enc', { mode: 'buffer' }),
  /** 可用模型列表（JSON 数组） */
  models: text('models').notNull().default('[]'),
  /** 是否在请求中发送思考强度参数（部分兼容接口不支持） */
  sendEffort: integer('send_effort', { mode: 'boolean' }).notNull().default(true),
  /** 用户对模型能力的设定（JSON：{ 模型名: { vision?, tier? } }），覆盖按名称的自动判断 */
  modelCaps: text('model_caps').notNull().default('{}'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  ...syncCols
})

export const chatProjects = sqliteTable('chat_projects', {
  id: text('id').primaryKey().notNull(),
  name: text('name').notNull(),
  color: text('color'),
  instructions: text('instructions').notNull().default(''),
  memory: text('memory', { enum: ['default', 'project'] })
    .notNull()
    .default('default'),
  libraryScope: text('library_scope', { enum: ['all', 'none'] })
    .notNull()
    .default('all'),
  pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
  ...syncCols
})
export const projectSources = sqliteTable(
  'project_sources',
  {
    projectId: text('project_id').notNull(),
    itemType: text('item_type', { enum: ['note', 'source'] }).notNull(),
    itemId: text('item_id').notNull(),
    origin: text('origin', { enum: ['upload', 'library', 'text', 'url'] }).notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.projectId, t.itemType, t.itemId] }), index('project_sources_item_idx').on(t.itemType, t.itemId)]
)

export const conversations = sqliteTable(
  'conversations',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull().default(''),
    projectId: text('project_id'),
    /** 检索范围（JSON）：全部知识库 / 指定笔记与资料 / 不使用知识库 */
    scope: text('scope').notNull().default('{"type":"all"}'),
    web: text('web', { enum: ['off', 'auto', 'always'] }),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    /** 无痕：不使用、不形成记忆 */
    incognito: integer('incognito', { mode: 'boolean' }).notNull().default(false),
    /** chat 对话页；workspace 工作区面板；inline 选区就地提问 */
    kind: text('kind', { enum: ['chat', 'workspace', 'inline', 'feynman', 'reflection'] })
      .notNull()
      .default('chat'),
    /** 就地提问的锚点（JSON Anchor） */
    anchor: text('anchor'),
    /** 锚点所在的资料 / 笔记（用于在原文边缘显示标记） */
    anchorParentId: text('anchor_parent_id'),
    /** 费曼练习：概念、关联笔记 / 卡片、参考资料与诊断报告（JSON FeynmanMeta） */
    meta: text('meta'),
    ...syncCols
  },
  (t) => [index('conversations_updated_idx').on(t.updatedAt), index('conversations_project_idx').on(t.projectId)]
)

/** 回答组件状态及显式 @jiwei/ui-owner/ 非消息命名空间；不进入用户知识检索。 */
export const uiStates = sqliteTable(
  'ui_states',
  {
    messageId: text('message_id').notNull(),
    componentId: text('component_id').notNull(),
    state: text('state').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.messageId, t.componentId] })]
)

/** 附件默认不给 AI；只有持有有效会话身份的专用读取通道可以放行。 */
export const conversationAttachments = sqliteTable(
  'conversation_attachments',
  {
    conversationId: text('conversation_id').notNull(),
    sourceId: text('source_id').notNull(),
    messageId: text('message_id'),
    fullTextSent: integer('full_text_sent', { mode: 'boolean' }).notNull().default(false),
    removedAt: integer('removed_at'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.sourceId] }), index('conversation_attachments_source_idx').on(t.sourceId)]
)

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    conversationId: text('conversation_id').notNull(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content: text('content').notNull().default(''),
    /** 回答里的组件转成的文字（对话本身不进入知识库）。 */
    uiText: text('ui_text'),
    /** 模型的思考过程 */
    reasoning: text('reasoning'),
    /** 引用的知识库片段（JSON） */
    citations: text('citations'),
    /** 使用的技能与执行步骤（JSON AgentStep[]） */
    skill: text('skill'),
    steps: text('steps'),
    /** 发送时的工作区上下文（JSON） */
    context: text('context'),
    providerId: text('provider_id'),
    model: text('model'),
    effort: text('effort'),
    /** 用量（JSON：输入、输出、思考、缓存命中 token，估算费用） */
    usage: text('usage'),
    status: text('status', { enum: ['streaming', 'done', 'error', 'stopped'] })
      .notNull()
      .default('done'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [index('messages_conversation_idx').on(t.conversationId, t.createdAt)]
)

/**
 * 知识库检索分片：笔记行 / 总结段落 / 资料分段。
 * 整数主键与 vec_chunks 向量表的 rowid 一一对应（显式整数主键在 VACUUM 后不会改变）。
 */
export const chunks = sqliteTable(
  'chunks',
  {
    rowid: integer('rowid').primaryKey({ autoIncrement: true }),
    ownerType: text('owner_type', { enum: ['block', 'segment', 'annotation', 'asset'] }).notNull(),
    ownerId: text('owner_id').notNull(),
    /** 所属笔记或资料 */
    parentType: text('parent_type', { enum: ['note', 'source'] }).notNull(),
    parentId: text('parent_id').notNull(),
    /** 参与向量化的文本哈希：内容不变不重复计算 */
    hash: text('hash').notNull(),
    /** 生成向量的模型；切换模型后据此重建 */
    model: text('model').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('chunks_owner_idx').on(t.ownerType, t.ownerId), index('chunks_parent_idx').on(t.parentType, t.parentId)]
)

/** 捕捉原件独立保留；删除使用墓碑，归档目的与提案一起记录。 */
export const inboxItems = sqliteTable(
  'inbox_items',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: ['text', 'screenshot', 'photo', 'file', 'clip', 'task', 'pick'] }).notNull(),
    text: text('text').notNull().default(''),
    assetId: text('asset_id'),
    recognized: text('recognized').notNull().default(''),
    recognitionStatus: text('recognition_status', { enum: ['pending', 'ready', 'unavailable', 'failed', 'canceled', 'none'] })
      .notNull()
      .default('none'),
    origin: text('origin').notNull().default('{}'),
    status: text('status', { enum: ['new', 'suggested', 'filed', 'dismissed'] })
      .notNull()
      .default('new'),
    suggestion: text('suggestion'),
    filedTo: text('filed_to'),
    ...syncCols
  },
  (t) => [index('inbox_status_idx').on(t.status, t.deletedAt)]
)

/** 音频仅在本机 recordings 目录；资料与转写分段沿用知识库的既有生命周期。 */
export const recordings = sqliteTable(
  'recordings',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id'),
    noteId: text('note_id'),
    scene: text('scene', { enum: ['meeting', 'lecture', 'thought', 'unspecified'] }).notNull(),
    seriesId: text('series_id'),
    sceneGuess: text('scene_guess'),
    status: text('status', { enum: ['recording', 'paused', 'finalizing', 'ready', 'failed', 'discarded'] }).notNull(),
    tracks: text('tracks').notNull(),
    startedAt: integer('started_at').notNull(),
    durationMs: integer('duration_ms').notNull().default(0),
    markers: text('markers').notNull().default('[]'),
    participants: text('participants').notNull().default('[]'),
    extraHotwords: text('extra_hotwords').notNull().default(''),
    localOnly: integer('local_only', { mode: 'boolean' }).notNull().default(false),
    preview: text('preview').notNull().default('[]'),
    error: text('error'),
    ...syncCols
  },
  (t) => [index('recordings_source_idx').on(t.sourceId)]
)

export const series = sqliteTable('series', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  scene: text('scene', { enum: ['meeting', 'lecture', 'thought', 'unspecified'] }).notNull(),
  categoryId: text('category_id'),
  ...syncCols
})
export const derivations = sqliteTable(
  'derivations',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id').notNull(),
    lens: text('lens').notNull(),
    lensTitle: text('lens_title').notNull(),
    lensHash: text('lens_hash').notNull(),
    params: text('params').notNull(),
    landing: text('landing').notNull(),
    model: text('model').notNull(),
    transcriptRevision: text('transcript_revision').notNull(),
    status: text('status', { enum: ['queued', 'running', 'ready', 'failed', 'stale', 'canceled'] }).notNull(),
    input: text('input').notNull(),
    result: text('result'),
    stats: text('stats'),
    summary: text('summary').notNull().default(''),
    jobId: text('job_id'),
    runAfter: integer('run_after').notNull(),
    ...syncCols
  },
  (t) => [index('derivations_source_idx').on(t.sourceId, t.createdAt)]
)
// 独立日志冻结用户审阅与副作用快照，重启可复用未确认的提案，撤销不改旧模型输出。
export const derivationLandings = sqliteTable(
  'derivation_landings',
  {
    id: text('id').primaryKey(),
    derivationId: text('derivation_id').notNull(),
    noteId: text('note_id'),
    proposalId: text('proposal_id'),
    undoProposalId: text('undo_proposal_id'),
    status: text('status', { enum: ['pending', 'applied', 'undoing', 'undone'] }).notNull(),
    items: text('items').notNull(),
    objects: text('objects').notNull().default('[]'),
    blocks: text('blocks').notNull().default('[]'),
    appliedAt: integer('applied_at'),
    ...syncCols
  },
  (t) => [index('landings_derivation_idx').on(t.derivationId)]
)

/** 仅由 personalSchema 导出到个人数据库；知识库只保存 personId 引用。 */
export const people = sqliteTable('people', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  isMe: integer('is_me', { mode: 'boolean' }).notNull().default(false),
  note: text('note').notNull().default(''),
  mergedInto: text('merged_into'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at')
})
export const voiceprints = sqliteTable(
  'voiceprints',
  {
    id: text('id').primaryKey(),
    personId: text('person_id').notNull(),
    embedding: blob('embedding', { mode: 'buffer' }).notNull(),
    dim: integer('dim').notNull(),
    model: text('model').notNull(),
    sourceId: text('source_id'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('voiceprints_person_idx').on(t.personId)]
)
export const recordingSpeakers = sqliteTable(
  'recording_speakers',
  {
    sourceId: text('source_id').notNull(),
    label: text('label').notNull(),
    personId: text('person_id'),
    origin: text('origin', { enum: ['auto', 'user'] })
      .notNull()
      .default('auto'),
    centroid: blob('centroid', { mode: 'buffer' }),
    confidence: real('confidence'),
    skipped: integer('skipped', { mode: 'boolean' }).notNull().default(false)
  },
  (t) => [primaryKey({ columns: [t.sourceId, t.label] })]
)
export const hotwordCorrections = sqliteTable(
  'hotword_corrections',
  {
    id: text('id').primaryKey(),
    from: text('from').notNull(),
    to: text('to').notNull(),
    count: integer('count').notNull().default(1),
    lastUsedAt: integer('last_used_at').notNull()
  },
  (t) => [uniqueIndex('hotword_pair_idx').on(t.from, t.to)]
)

/* ————————————————— 智能体底座（v0.7） ————————————————— */

/** AI 调用记账：每次请求模型一条（对话、晨报、阅读、错题、后台整理……）。cost 为美元估算，价格未知时为空 */
export const aiUsage = sqliteTable(
  'ai_usage',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    date: text('date').notNull(),
    purpose: text('purpose').notNull(),
    caller: text('caller').notNull(),
    providerId: text('provider_id'),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    reasoningTokens: integer('reasoning_tokens').notNull().default(0),
    cachedInputTokens: integer('cached_input_tokens').notNull().default(0),
    cost: real('cost'),
    /** v0.7.5：同一次运行（一次回答、一个后台任务）的多次调用共用一个 run_id */
    runId: text('run_id'),
    conversationId: text('conversation_id'),
    durationMs: integer('duration_ms'),
    /** 记账时的服务商名称（服务商删除后看板仍能显示） */
    providerName: text('provider_name'),
    /** 低谷时段省下的钱（美元） */
    saved: real('saved').notNull().default(0)
  },
  (t) => [index('ai_usage_date_idx').on(t.date), index('ai_usage_run_idx').on(t.runId)]
)

/** 审计日志：每次工具调用（助手、MCP 客户端访问积微、助手使用外部工具）一条 */
export const agentAudit = sqliteTable(
  'agent_audit',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    caller: text('caller').notNull(),
    tool: text('tool').notNull(),
    level: text('level', { enum: ['read', 'write', 'external'] }).notNull(),
    summary: text('summary').notNull(),
    status: text('status', { enum: ['ok', 'error', 'denied'] }).notNull(),
    detail: text('detail'),
    durationMs: integer('duration_ms').notNull().default(0),
    conversationId: text('conversation_id')
  },
  (t) => [index('agent_audit_at_idx').on(t.at)]
)

/** 积微作为 MCP 客户端时接入的外部服务器；环境变量、请求头、OAuth 令牌用系统钥匙串加密 */
export const mcpServers = sqliteTable('mcp_servers', {
  pluginId: text('plugin_id'),
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  transport: text('transport', { enum: ['stdio', 'http'] }).notNull(),
  command: text('command'),
  args: text('args').notNull().default('[]'),
  cwd: text('cwd'),
  envEnc: blob('env_enc', { mode: 'buffer' }),
  url: text('url'),
  headersEnc: blob('headers_enc', { mode: 'buffer' }),
  oauthEnc: blob('oauth_enc', { mode: 'buffer' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  /** 逐个工具的策略（JSON：{ 工具名: 'auto' | 'ask' | 'deny' }） */
  toolPolicies: text('tool_policies').notNull().default('{}'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull()
})

/** 使用积微 MCP 服务的客户端（Claude、Cursor……）；令牌只存 SHA-256 */
export const mcpClients = sqliteTable('mcp_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  tokenHash: text('token_hash').notNull(),
  access: text('access', { enum: ['read', 'add', 'propose'] })
    .notNull()
    .default('read'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastUsedAt: integer('last_used_at'),
  createdAt: integer('created_at').notNull()
})

export const aiTasks = sqliteTable('ai_tasks', {
  pluginId: text('plugin_id'),
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  instruction: text('instruction').notNull(),
  trigger: text('trigger').notNull(),
  tools: text('tools').notNull(),
  outputs: text('outputs').notNull(),
  budgetPerRun: real('budget_per_run'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  recipe: text('recipe'),
  lastRunAt: integer('last_run_at'),
  nextRunAt: integer('next_run_at'),
  ...syncCols
})
export const aiTaskRuns = sqliteTable(
  'ai_task_runs',
  {
    id: text('id').primaryKey(),
    taskId: text('task_id').notNull(),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    status: text('status', { enum: ['running', 'ok', 'error', 'skipped', 'budget', 'canceled'] }).notNull(),
    delayed: integer('delayed', { mode: 'boolean' }).notNull().default(false),
    triggerInfo: text('trigger_info').notNull().default('{}'),
    cost: real('cost').notNull().default(0),
    summary: text('summary'),
    resultRefs: text('result_refs').notNull().default('[]'),
    error: text('error'),
    conversationId: text('conversation_id')
  },
  (t) => [index('ai_task_runs_task_idx').on(t.taskId, t.startedAt)]
)

export const mailAccounts = sqliteTable('mail_accounts', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  preset: text('preset').notNull(),
  host: text('host').notNull(),
  port: integer('port').notNull().default(993),
  tls: integer('tls', { mode: 'boolean' }).notNull().default(true),
  username: text('username').notNull(),
  secretEnc: blob('secret_enc', { mode: 'buffer' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastError: text('last_error'),
  ...syncCols
})
export const mailSeen = sqliteTable(
  'mail_seen',
  {
    accountId: text('account_id').notNull(),
    mailbox: text('mailbox').notNull(),
    uidValidity: text('uid_validity').notNull(),
    lastUid: integer('last_uid').notNull()
  },
  (t) => [primaryKey({ columns: [t.accountId, t.mailbox] })]
)

export const feeds = sqliteTable('feeds', {
  pluginId: text('plugin_id'),
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  url: text('url').notNull(),
  title: text('title').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  goalId: text('goal_id'),
  lastFetchedAt: integer('last_fetched_at'),
  etag: text('etag'),
  lastModified: text('last_modified'),
  error: text('error'),
  contentHash: text('content_hash'),
  ...syncCols
})
export const feedItems = sqliteTable(
  'feed_items',
  {
    id: text('id').primaryKey(),
    feedId: text('feed_id'),
    url: text('url').notNull(),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    author: text('author'),
    publishedAt: integer('published_at'),
    fetchedAt: integer('fetched_at').notNull(),
    origin: text('origin', { enum: ['feed', 'search'] }).notNull(),
    status: text('status', { enum: ['new', 'scored', 'picked', 'dismissed', 'saved', 'later'] })
      .notNull()
      .default('new'),
    score: text('score'),
    reason: text('reason'),
    related: text('related').notNull().default('[]'),
    gap: text('gap'),
    minutes: integer('minutes'),
    pickedAt: integer('picked_at'),
    laterAt: integer('later_at'),
    audioUrl: text('audio_url'),
    pdfUrl: text('pdf_url'),
    inboxId: text('inbox_id'),
    remedyId: text('remedy_id'),
    ...syncCols
  },
  (t) => [uniqueIndex('feed_items_url_idx').on(t.url), index('feed_items_status_idx').on(t.status)]
)
export const discoverFeedback = sqliteTable('discover_feedback', {
  id: text('id').primaryKey(),
  itemId: text('item_id').notNull(),
  action: text('action').notNull(),
  at: integer('at').notNull(),
  topic: text('topic').notNull(),
  reason: text('reason')
})
export const searchConnections = sqliteTable('search_connections', {
  service: text('service').primaryKey(),
  keyEnc: blob('key_enc', { mode: 'buffer' }),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at').notNull()
})

/** 旧搜索连接保留不删；迁移只复制密文，避免升级损失凭证。 */
export const searchBackends = sqliteTable('search_backends', {
  id: text('id').primaryKey(),
  keyEnc: blob('key_enc', { mode: 'buffer' }),
  keyProviderId: text('key_provider_id'),
  baseUrl: text('base_url'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  updatedAt: integer('updated_at').notNull()
})

export const webSearchCache = sqliteTable(
  'web_search_cache',
  {
    key: text('key').primaryKey(),
    backend: text('backend').notNull(),
    results: text('results').notNull(),
    createdAt: integer('created_at').notNull(),
    expiresAt: integer('expires_at').notNull()
  },
  (t) => [index('web_search_cache_expires_idx').on(t.expiresAt)]
)

export const webPages = sqliteTable(
  'web_pages',
  {
    id: text('id').primaryKey(),
    url: text('url').notNull(),
    finalUrl: text('final_url'),
    provider: text('provider', { enum: ['local', 'deepseek'] })
      .notNull()
      .default('local'),
    truncated: integer('truncated', { mode: 'boolean' }).notNull().default(false),
    title: text('title').notNull().default(''),
    siteName: text('site_name'),
    publishedAt: integer('published_at'),
    fetchedAt: integer('fetched_at').notNull(),
    method: text('method', { enum: ['fetch', 'render', 'pdf'] }).notNull(),
    lang: text('lang'),
    text: text('text').notNull(),
    textHash: text('text_hash').notNull()
  },
  (t) => [
    index('web_pages_url_idx').on(t.url),
    uniqueIndex('web_pages_url_hash_provider_truncated_uq').on(t.url, t.textHash, t.provider, t.truncated)
  ]
)

export const webPageRefs = sqliteTable(
  'web_page_refs',
  {
    pageId: text('page_id').notNull(),
    messageId: text('message_id').notNull(),
    conversationId: text('conversation_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.pageId, t.messageId] }), index('web_page_refs_conv_idx').on(t.conversationId)]
)

export const retrievalCalls = sqliteTable(
  'retrieval_calls',
  {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    date: text('date').notNull(),
    backend: text('backend').notNull(),
    kind: text('kind', { enum: ['search', 'fetch', 'render', 'pdf'] }).notNull(),
    purpose: text('purpose').notNull(),
    runId: text('run_id'),
    conversationId: text('conversation_id'),
    ok: integer('ok', { mode: 'boolean' }).notNull(),
    cached: integer('cached', { mode: 'boolean' }).notNull(),
    durationMs: integer('duration_ms')
  },
  (t) => [index('retrieval_calls_date_idx').on(t.date)]
)

/** 插件凭证仅存密文；生命周期事务由 plugins/install 维护。 */
export const pluginMarkets = sqliteTable('plugin_markets', {
  name: text('name').primaryKey(),
  source: text('source').notNull(),
  builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
  catalog: text('catalog'),
  fetchedAt: integer('fetched_at'),
  error: text('error'),
  addedAt: integer('added_at').notNull()
})
export const plugins = sqliteTable('plugins', {
  id: text('id').primaryKey(),
  market: text('market').notNull(),
  version: text('version').notNull(),
  previousVersion: text('previous_version'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  capabilities: text('capabilities').notNull(),
  config: text('config').notNull().default('{}'),
  secretsEnc: blob('secrets_enc', { mode: 'buffer' }),
  installedAt: integer('installed_at').notNull(),
  updatedAt: integer('updated_at').notNull()
})

/** 笔记库导入（v0.11）：扫描是可续传的预览清单，运行与条目用于去重和整体撤销。 */
export const importScans = sqliteTable('import_scans', {
  id: text('id').primaryKey(),
  data: text('data').notNull(),
  createdAt: integer('created_at').notNull()
})
export const importRuns = sqliteTable(
  'import_runs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    rootLabel: text('root_label').notNull(),
    rootHash: text('root_hash').notNull(),
    options: text('options').notNull(),
    data: text('data').notNull(),
    createdAt: integer('created_at').notNull(),
    undoneAt: integer('undone_at')
  },
  (t) => [index('import_runs_root_idx').on(t.rootHash)]
)
export const importItems = sqliteTable(
  'import_items',
  {
    runId: text('run_id').notNull(),
    sourceKey: text('source_key').notNull(),
    contentHash: text('content_hash').notNull(),
    noteId: text('note_id'),
    status: text('status').notNull(),
    message: text('message'),
    complete: integer('complete', { mode: 'boolean' }).notNull().default(false),
    data: text('data').notNull()
  },
  (t) => [primaryKey({ columns: [t.runId, t.sourceKey] }), index('import_items_note_idx').on(t.noteId)]
)

/** 长任务可恢复的中间结果，任务完成与来源删除时清理。 */
export const jobSteps = sqliteTable(
  'job_steps',
  {
    jobId: text('job_id').notNull(),
    stepKey: text('step_key').notNull(),
    sourceId: text('source_id'),
    output: text('output').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [primaryKey({ columns: [t.jobId, t.stepKey] })]
)

/** 归档过的附件：来源记录被彻底删除后，派生笔记仍按“已公开”处理，不重新上锁。 */
export const releasedAttachments = sqliteTable('released_attachments', {
  sourceId: text('source_id').primaryKey(),
  releasedAt: integer('released_at').notNull()
})

// RAG v3 additive storage. Legacy chunks remain exclusively for unchanged callers.
// Bodies live in scoped, detachable derivedPayloads; JSON columns below are metadata only.

export const derivedPayloads = sqliteTable(
  'derived_payloads',
  {
    id: text('id').primaryKey(),
    scopeKey: text('scope_key').notNull(),
    contentHash: text('content_hash').notNull(),
    bytes: blob('bytes', { mode: 'buffer' }).notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('derived_payloads_u0').on(t.scopeKey, t.contentHash),
    index('derived_payloads_i0').on(t.id, t.scopeKey, t.contentHash),
    // Match the issue-resolution retention check at the backup and restore barriers.
    index('derived_payloads_issue_resolution_idx')
      .on(t.id)
      .where(sql`json_extract(${t.scopeKey}, '$[0]') = 'artifact' AND json_extract(${t.scopeKey}, '$[1]') GLOB 'issue_resolution:?*'`)
  ]
)

export const independentMediaReferences = sqliteTable(
  'independent_media_references',
  {
    id: text('id').primaryKey(),
    rootId: text('root_id').notNull(),
    originalHash: text('original_hash').notNull(),
    rangeStartMs: real('range_start_ms').notNull(),
    rangeEndMs: real('range_end_ms').notNull(),
    requestHash: text('request_hash').notNull(),
    contentHash: text('content_hash').notNull(),
    transcriptHash: text('transcript_hash').notNull(),
    authorRef: text('author_ref').notNull(),
    confirmedAt: integer('confirmed_at').notNull(),
    originalBinding: text('original_binding').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability', { enum: ['available', 'unavailable'] }).notNull()
  },
  (t) => [
    index('independent_media_references_root').on(t.rootId),
    uniqueIndex('independent_media_references_current')
      .on(t.rootId, t.originalHash)
      .where(sql`${t.availability}='available'`)
  ]
)

export const parserProfiles = sqliteTable('parser_profiles', {
  id: text('id').primaryKey(),
  engine: text('engine').notNull(),
  packageVersion: text('package_version').notNull(),
  modelHash: text('model_hash'),
  grammarHash: text('grammar_hash'),
  runtimeCapabilities: text('runtime_capabilities').notNull(),
  profileHash: text('profile_hash').notNull(),
  createdAt: integer('created_at').notNull()
})

export const embeddingProfiles = sqliteTable('embedding_profiles', {
  id: text('id').primaryKey(),
  profile: text('profile').notNull(),
  profileHash: text('profile_hash').notNull(),
  outputDimension: integer('output_dimension').notNull(),
  distanceMetric: text('distance_metric').notNull(),
  createdAt: integer('created_at').notNull()
})

export const embeddingCompatibilityPolicies = sqliteTable('embedding_compatibility_policies', {
  id: text('id').primaryKey(),
  version: text('version').notNull(),
  policy: text('policy').notNull(),
  createdAt: integer('created_at').notNull()
})

export const embeddingCompatibilityEpochs = sqliteTable(
  'embedding_compatibility_epochs',
  {
    id: text('id').primaryKey(),
    profileId: text('profile_id')
      .notNull()
      .references(() => embeddingProfiles.id),
    policyId: text('policy_id').references(() => embeddingCompatibilityPolicies.id),
    policyVersion: text('policy_version').notNull(),
    epoch: integer('epoch').notNull(),
    servedIdentity: text('served_identity').notNull(),
    probeSetHash: text('probe_set_hash'),
    baselineHash: text('baseline_hash'),
    leaseExpiresAt: integer('lease_expires_at'),
    lastProbeAt: integer('last_probe_at'),
    state: text('state').notNull(),
    reasonCode: text('reason_code').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('embedding_compatibility_epochs_u0').on(t.id, t.profileId),
    uniqueIndex('embedding_compatibility_epochs_u1').on(t.profileId, t.epoch)
  ]
)

export const representationRevisions = sqliteTable(
  'representation_revisions',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    rootType: text('root_type').notNull(),
    rootId: text('root_id').notNull(),
    originalContentHash: text('original_content_hash'),
    parentRevisionId: text('parent_revision_id'),
    origin: text('origin').notNull(),
    parserProfileId: text('parser_profile_id').references(() => parserProfiles.id),
    recipeId: text('recipe_id'),
    sourceEpoch: integer('source_epoch').notNull(),
    contentInventoryHash: text('content_inventory_hash'),
    contentHash: text('content_hash').notNull(),
    author: text('author').notNull(),
    reason: text('reason').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
    updatedBy: text('updated_by'),
    reasonPayloadId: text('reason_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull()
  },
  (t) => [
    uniqueIndex('representation_revisions_u0').on(t.id, t.rootType, t.rootId),
    index('representation_revisions_i0').on(t.rootType, t.rootId, t.sourceEpoch)
  ]
)

export const parserArtifacts = sqliteTable(
  'parser_artifacts',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    parserProfileId: text('parser_profile_id').references(() => parserProfiles.id),
    snapshotHash: text('snapshot_hash'),
    artifactHash: text('artifact_hash').notNull(),
    formatFamily: text('format_family').notNull(),
    capabilities: text('capabilities').notNull(),
    provenance: text('provenance').notNull(),
    sourceMapsPayloadId: text('source_maps_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    sourceIrPayloadId: text('source_ir_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    sourceIrHash: text('source_ir_hash'),
    sourceIrSerializationVersion: text('source_ir_serialization_version'),
    bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('parser_artifacts_i0').on(t.revisionId)]
)

export const representationUnits = sqliteTable(
  'representation_units',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    unitId: text('unit_id').notNull(),
    logicalUnitId: text('logical_unit_id').notNull(),
    parentUnitId: text('parent_unit_id'),
    kind: text('kind').notNull(),
    ordinal: integer('ordinal').notNull(),
    legacyIdentity: text('legacy_identity'),
    bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    contentHash: text('content_hash').notNull(),
    locationPayloadId: text('location_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('representation_units_u0').on(t.revisionId, t.unitId)]
)

export const retrievalChunkRevisions = sqliteTable(
  'retrieval_chunk_revisions',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    logicalUnitId: text('logical_unit_id').notNull(),
    stableOwnerType: text('stable_owner_type').notNull(),
    stableOwnerId: text('stable_owner_id').notNull(),
    kind: text('kind').notNull(),
    ordinal: integer('ordinal').notNull(),
    orderedSpanRefs: text('ordered_span_refs').notNull(),
    bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    auxPayloadId: text('aux_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    parentChunkId: text('parent_chunk_id'),
    relations: text('relations').notNull(),
    manualConstraintRefs: text('manual_constraint_refs').notNull(),
    enabled: integer('enabled').notNull(),
    contentHash: text('content_hash').notNull(),
    availability: text('availability').notNull(),
    legacyMetadata: text('legacy_metadata'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('retrieval_chunk_revisions_u0').on(t.id, t.revisionId),
    index('retrieval_chunk_revisions_i0').on(t.stableOwnerType, t.stableOwnerId),
    index('retrieval_chunk_revisions_i1').on(t.revisionId, t.ordinal)
  ]
)

export const sourceContentInventory = sqliteTable('source_content_inventory', {
  id: text('id').primaryKey(),
  revisionId: text('revision_id')
    .notNull()
    .references(() => representationRevisions.id),
  nativeSpans: text('native_spans').notNull(),
  measurementUnit: text('measurement_unit').notNull(),
  denominator: real('denominator'),
  denominatorState: text('denominator_state').notNull(),
  represented: text('represented').notNull(),
  lexicalIndexed: text('lexical_indexed').notNull(),
  vectorIndexed: text('vector_indexed').notNull(),
  excluded: text('excluded').notNull(),
  unavailable: text('unavailable').notNull(),
  reasonCode: text('reason_code'),
  createdAt: integer('created_at').notNull()
})

export const representationDrafts = sqliteTable('representation_drafts', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  baseRevisionId: text('base_revision_id')
    .notNull()
    .references(() => representationRevisions.id),
  baseContentHash: text('base_content_hash').notNull(),
  patchesPayloadId: text('patches_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  editSequence: integer('edit_sequence').notNull(),
  author: text('author').notNull(),
  state: text('state').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  updatedBy: text('updated_by')
})

export const manualUnitConstraints = sqliteTable('manual_unit_constraints', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  revisionId: text('revision_id')
    .notNull()
    .references(() => representationRevisions.id),
  draftId: text('draft_id')
    .notNull()
    .references(() => representationDrafts.id),
  operation: text('operation').notNull(),
  anchors: text('anchors').notNull(),
  fromToRefs: text('from_to_refs').notNull(),
  beforeHash: text('before_hash').notNull(),
  afterHash: text('after_hash').notNull(),
  patchPayloadId: text('patch_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  author: text('author').notNull(),
  reason: text('reason').notNull(),
  editSequence: integer('edit_sequence').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

/** Append-only draft states. Undo/redo also append; current sequence is never inferred from constraints. */
export const representationDraftEdits = sqliteTable(
  'representation_draft_edits',
  {
    id: text('id').primaryKey(),
    draftId: text('draft_id')
      .notNull()
      .references(() => representationDrafts.id),
    editSequence: integer('edit_sequence').notNull(),
    action: text('action').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    patchesPayloadId: text('patches_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    contentHash: text('content_hash').notNull(),
    author: text('author').notNull(),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('representation_draft_edits_sequence').on(t.draftId, t.editSequence),
    index('representation_draft_edits_scope').on(t.payloadScopeKey)
  ]
)

export const overrideRebaseDecisions = sqliteTable('override_rebase_decisions', {
  id: text('id').primaryKey(),
  originalConstraintId: text('original_constraint_id')
    .notNull()
    .references(() => manualUnitConstraints.id),
  newRevisionId: text('new_revision_id')
    .notNull()
    .references(() => representationRevisions.id),
  snapshotHash: text('snapshot_hash').notNull(),
  recipeId: text('recipe_id').notNull(),
  candidateAnchorMappings: text('candidate_anchor_mappings').notNull(),
  state: text('state').notNull(),
  validation: text('validation').notNull(),
  actor: text('actor').notNull(),
  createdAt: integer('created_at').notNull()
})

/** A real reparse binding, including the explicitly checked empty constraint set. */
export const overrideRebasePlans = sqliteTable(
  'override_rebase_plans',
  {
    id: text('id').primaryKey(),
    baseRevisionId: text('base_revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    newRevisionId: text('new_revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    sourceDraftId: text('source_draft_id').references(() => representationDrafts.id),
    sourceEditSequence: integer('source_edit_sequence'),
    bindingHash: text('binding_hash').notNull(),
    sourceEpoch: integer('source_epoch').notNull(),
    policyEpoch: integer('policy_epoch').notNull(),
    actor: text('actor').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('override_rebase_plans_target').on(t.newRevisionId)]
)

/** Append-only scoped snapshots; resolution and cancellation never overwrite an earlier decision. */
export const overrideRebaseEdits = sqliteTable(
  'override_rebase_edits',
  {
    id: text('id').primaryKey(),
    rebaseId: text('rebase_id')
      .notNull()
      .references(() => overrideRebasePlans.id),
    version: integer('version').notNull(),
    action: text('action').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    payloadId: text('payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    contentHash: text('content_hash').notNull(),
    availability: text('availability').notNull(),
    actor: text('actor').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('override_rebase_edits_version').on(t.rebaseId, t.version),
    index('override_rebase_edits_scope').on(t.payloadScopeKey)
  ]
)

export const retrievalProjections = sqliteTable(
  'retrieval_projections',
  {
    id: text('id').primaryKey(),
    payloadScopeKey: text('payload_scope_key'),
    metadataPayloadId: text('metadata_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    metadataHash: text('metadata_hash'),
    availability: text('availability').notNull().default('unavailable'),
    chunkRevisionId: text('chunk_revision_id')
      .notNull()
      .references(() => retrievalChunkRevisions.id),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    projectionIndexId: text('projection_index_id').references(() => vectorIndexCatalog.id),
    orderedSourceSpans: text('ordered_source_spans').notNull(),
    encodingSpans: text('encoding_spans').notNull(),
    contextRefs: text('context_refs').notNull(),
    embeddingProfileId: text('embedding_profile_id')
      .notNull()
      .references(() => embeddingProfiles.id),
    serializationVersion: text('serialization_version').notNull(),
    actualInputHash: text('actual_input_hash').notNull(),
    representationContextHash: text('representation_context_hash').notNull(),
    tokenMeasurement: text('token_measurement').notNull(),
    coverage: text('coverage').notNull(),
    indexState: text('index_state').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('retrieval_projections_u0').on(t.id, t.chunkRevisionId, t.embeddingProfileId),
    index('retrieval_projections_i0').on(t.chunkRevisionId)
  ]
)

export const vectorIndexCatalog = sqliteTable(
  'vector_index_catalog',
  {
    id: text('id').primaryKey(),
    embeddingProfileId: text('embedding_profile_id')
      .notNull()
      .references(() => embeddingProfiles.id),
    compatibilityEpoch: text('compatibility_epoch')
      .notNull()
      .references(() => embeddingCompatibilityEpochs.id),
    generation: integer('generation').notNull(),
    tableName: text('table_name').notNull(),
    dimension: integer('dimension').notNull(),
    metric: text('metric').notNull(),
    schemaVersion: text('schema_version').notNull(),
    schemaHash: text('schema_hash').notNull(),
    state: text('state').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('vector_index_catalog_u0').on(t.tableName),
    uniqueIndex('vector_index_catalog_u1').on(t.embeddingProfileId, t.compatibilityEpoch, t.generation),
    uniqueIndex('vector_index_catalog_u2').on(t.id, t.embeddingProfileId, t.compatibilityEpoch)
  ]
)

/** A vector generation can project a retained revision independently of its original recipe. */
export const vectorRevisionPlans = sqliteTable(
  'vector_revision_plans',
  {
    physicalIndexId: text('physical_index_id')
      .notNull()
      .references(() => vectorIndexCatalog.id),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    projectionIndexId: text('projection_index_id')
      .notNull()
      .references(() => vectorIndexCatalog.id),
    state: text('state', { enum: ['projected', 'restricted'] }).notNull()
  },
  (t) => [
    primaryKey({ columns: [t.physicalIndexId, t.revisionId] }),
    check('vector_revision_plans_state', sql`${t.state} IN ('projected', 'restricted')`)
  ]
)

export const embeddingCacheEntries = sqliteTable(
  'embedding_cache_entries',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    embeddingProfileId: text('embedding_profile_id')
      .notNull()
      .references(() => embeddingProfiles.id),
    compatibilityEpoch: text('compatibility_epoch')
      .notNull()
      .references(() => embeddingCompatibilityEpochs.id),
    actualInputHash: text('actual_input_hash').notNull(),
    representationContextHash: text('representation_context_hash').notNull(),
    scopeKey: text('scope_key').notNull(),
    vectorPayloadId: text('vector_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('embedding_cache_entries_u0').on(
      t.embeddingProfileId,
      t.compatibilityEpoch,
      t.actualInputHash,
      t.representationContextHash,
      t.scopeKey
    )
  ]
)

export const indexRevisionEntries = sqliteTable(
  'index_revision_entries',
  {
    id: text('id').primaryKey(),
    projectionId: text('projection_id')
      .notNull()
      .references(() => retrievalProjections.id),
    chunkRevisionId: text('chunk_revision_id')
      .notNull()
      .references(() => retrievalChunkRevisions.id),
    embeddingProfileId: text('embedding_profile_id')
      .notNull()
      .references(() => embeddingProfiles.id),
    compatibilityEpoch: text('compatibility_epoch')
      .notNull()
      .references(() => embeddingCompatibilityEpochs.id),
    physicalIndexId: text('physical_index_id')
      .notNull()
      .references(() => vectorIndexCatalog.id),
    actualInputHash: text('actual_input_hash').notNull(),
    vecRowid: integer('vec_rowid').notNull(),
    state: text('state').notNull(),
    reasonCode: text('reason_code'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('index_revision_entries_u0').on(t.physicalIndexId, t.projectionId),
    uniqueIndex('index_revision_entries_u1').on(t.physicalIndexId, t.vecRowid)
  ]
)

export const lexicalIndexCatalog = sqliteTable('lexical_index_catalog', {
  id: text('id').primaryKey(),
  generation: integer('generation').notNull(),
  schemaHash: text('schema_hash').notNull(),
  serializationVersion: text('serialization_version').notNull(),
  state: text('state').notNull(),
  createdAt: integer('created_at').notNull()
})

export const lexicalIndexEntries = sqliteTable(
  'lexical_index_entries',
  {
    id: text('id').primaryKey(),
    lexicalIndexId: text('lexical_index_id')
      .notNull()
      .references(() => lexicalIndexCatalog.id),
    chunkRevisionId: text('chunk_revision_id')
      .notNull()
      .references(() => retrievalChunkRevisions.id),
    serializationVersion: text('serialization_version').notNull(),
    actualInputHash: text('actual_input_hash').notNull(),
    ftsRowid: integer('fts_rowid'),
    identifierRowid: integer('identifier_rowid'),
    fieldRowid: integer('field_rowid'),
    state: text('state').notNull(),
    reasonCode: text('reason_code'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('lexical_index_entries_u0').on(t.lexicalIndexId, t.chunkRevisionId, t.serializationVersion),
    uniqueIndex('lexical_index_entries_u1').on(t.lexicalIndexId, t.ftsRowid),
    uniqueIndex('lexical_index_entries_fts_global').on(t.ftsRowid)
  ]
)

/** Immutable search fields derived from a lexical entry's scoped payloads. */
export const lexicalSearchFields = sqliteTable(
  'lexical_search_fields',
  {
    lexicalEntryId: text('lexical_entry_id')
      .primaryKey()
      .references(() => lexicalIndexEntries.id),
    actualInputHash: text('actual_input_hash').notNull(),
    searchText: text('search_text'),
    exactFields: text('exact_fields'),
    headings: text('headings'),
    reasonCode: text('reason_code')
  },
  (t) => [
    check(
      'lexical_search_fields_state',
      sql`(${t.reasonCode} IS NULL AND ${t.searchText} IS NOT NULL AND ${t.exactFields} IS NOT NULL
        AND json_type(${t.exactFields})='array' AND ${t.headings} IS NOT NULL)
      OR (${t.reasonCode} IS NOT NULL AND ${t.searchText} IS NULL AND ${t.exactFields} IS NULL AND ${t.headings} IS NULL)`
    )
  ]
)

export const indexManifests = sqliteTable('index_manifests', {
  id: text('id').primaryKey(),
  baseManifestId: text('base_manifest_id'),
  memberHash: text('member_hash').notNull(),
  embeddingProfileId: text('embedding_profile_id').references(() => embeddingProfiles.id),
  compatibilityEpoch: text('compatibility_epoch').references(() => embeddingCompatibilityEpochs.id),
  lexicalIndexId: text('lexical_index_id').references(() => lexicalIndexCatalog.id),
  lexicalBinding: text('lexical_binding').notNull(),
  vectorBinding: text('vector_binding').notNull(),
  strategyHash: text('strategy_hash').notNull(),
  purpose: text('purpose').notNull(),
  state: text('state').notNull(),
  createdAt: integer('created_at').notNull()
})

export const indexManifestEntries = sqliteTable(
  'index_manifest_entries',
  {
    id: text('id').primaryKey(),
    manifestId: text('manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    rootType: text('root_type').notNull(),
    rootId: text('root_id').notNull(),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('index_manifest_entries_u0').on(t.manifestId, t.rootType, t.rootId)]
)

export const manifestProjectionMembers = sqliteTable(
  'manifest_projection_members',
  {
    id: text('id').primaryKey(),
    manifestId: text('manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    indexEntryId: text('index_entry_id')
      .notNull()
      .references(() => indexRevisionEntries.id),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('manifest_projection_members_u0').on(t.manifestId, t.indexEntryId)]
)

export const manifestLexicalMembers = sqliteTable(
  'manifest_lexical_members',
  {
    id: text('id').primaryKey(),
    manifestId: text('manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    lexicalEntryId: text('lexical_entry_id')
      .notNull()
      .references(() => lexicalIndexEntries.id),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('manifest_lexical_members_u0').on(t.manifestId, t.lexicalEntryId)]
)

export const indexPins = sqliteTable(
  'index_pins',
  {
    id: text('id').primaryKey(),
    manifestId: text('manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    physicalIndexId: text('physical_index_id').references(() => vectorIndexCatalog.id),
    ownerType: text('owner_type').notNull(),
    ownerId: text('owner_id').notNull(),
    expiresAt: integer('expires_at'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('index_pins_u0').on(t.ownerType, t.ownerId, t.manifestId)]
)

export const activeIndex = sqliteTable('active_index', {
  key: text('key').primaryKey(),
  manifestId: text('manifest_id')
    .notNull()
    .references(() => indexManifests.id),
  sequence: integer('sequence').notNull()
})

export const changePreviews = sqliteTable('change_previews', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  draftId: text('draft_id').references(() => representationDrafts.id),
  action: text('action').notNull(),
  baseManifestId: text('base_manifest_id').references(() => indexManifests.id),
  contentHash: text('content_hash').notNull(),
  permissionHash: text('permission_hash').notNull(),
  configHash: text('config_hash').notNull(),
  impactPayloadId: text('impact_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  expiresAt: integer('expires_at').notNull(),
  consumedAt: integer('consumed_at'),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

/** Frozen correction bodies retain the source's own erasable lifecycle.
 * change_previews stores only the token and non-content impact metadata. */
export const draftChangePlans = sqliteTable('draft_change_plans', {
  id: text('id').primaryKey(),
  previewId: text('preview_id')
    .notNull()
    .unique()
    .references(() => changePreviews.id),
  draftId: text('draft_id')
    .notNull()
    .references(() => representationDrafts.id),
  baseRevisionId: text('base_revision_id')
    .notNull()
    .references(() => representationRevisions.id),
  editSequence: integer('edit_sequence').notNull(),
  revisionId: text('revision_id').notNull().unique(),
  candidateManifestId: text('candidate_manifest_id').notNull().unique(),
  actor: text('actor').notNull(),
  payloadScopeKey: text('payload_scope_key').notNull(),
  planPayloadId: text('plan_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  contentHash: text('content_hash').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

export const healthChecks = sqliteTable('health_checks', {
  id: text('id').primaryKey(),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  detectorVersion: text('detector_version').notNull(),
  checkedAt: integer('checked_at').notNull(),
  manifestId: text('manifest_id').references(() => indexManifests.id),
  resultState: text('result_state').notNull(),
  createdAt: integer('created_at').notNull()
})

export const healthObservations = sqliteTable('health_observations', {
  id: text('id').primaryKey(),
  checkId: text('check_id')
    .notNull()
    .references(() => healthChecks.id),
  unitRef: text('unit_ref').notNull(),
  metric: text('metric').notNull(),
  value: real('value'),
  unit: text('unit').notNull(),
  denominator: real('denominator'),
  reasonCode: text('reason_code'),
  createdAt: integer('created_at').notNull()
})

export const healthIssues = sqliteTable('health_issues', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  reasonCode: text('reason_code').notNull().default('LEGACY_REASON_UNKNOWN'),
  version: integer('version').notNull().default(0),
  identityKey: text('identity_key'),
  checkId: text('check_id')
    .notNull()
    .references(() => healthChecks.id),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  locationPayloadId: text('location_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  category: text('category').notNull(),
  severity: text('severity').notNull(),
  basisPayloadId: text('basis_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  detectorOrigin: text('detector_origin').notNull(),
  reviewStatus: text('review_status').notNull(),
  resolution: text('resolution').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  updatedBy: text('updated_by')
})

/** Append-only occurrences retain every detector run without rewriting issue basis. */
export const healthIssueOccurrences = sqliteTable('health_issue_occurrences', {
  id: text('id').primaryKey(),
  checkId: text('check_id')
    .notNull()
    .references(() => healthChecks.id),
  issueId: text('issue_id')
    .notNull()
    .references(() => healthIssues.id),
  createdAt: integer('created_at').notNull()
})

export const processingStageEvents = sqliteTable('processing_stage_events', {
  id: text('id').primaryKey(),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  jobId: text('job_id').notNull(),
  attempt: integer('attempt').notNull(),
  stage: text('stage').notNull(),
  status: text('status').notNull(),
  startedAt: integer('started_at'),
  endedAt: integer('ended_at'),
  count: integer('count'),
  reasonCode: text('reason_code'),
  createdAt: integer('created_at').notNull()
})

export const ragRuns = sqliteTable(
  'rag_runs',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    conversationId: text('conversation_id'),
    messageId: text('message_id'),
    queryPayloadId: text('query_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    /** Versioned diagnostic payload; originalQueryHash continues to bind only the query. */
    tracePayloadId: text('trace_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    traceHash: text('trace_hash'),
    originalQueryHash: text('original_query_hash').notNull(),
    scopeHash: text('scope_hash').notNull(),
    /** Native request readers have no durable manifest; never invent one for retention. */
    manifestId: text('manifest_id').references(() => indexManifests.id),
    /** Trace pinning also works for native readers without creating an index pin. */
    pinned: integer('pinned').notNull().default(0),
    configHash: text('config_hash').notNull(),
    parentRunId: text('parent_run_id'),
    intent: text('intent').notNull(),
    status: text('status').notNull(),
    retention: text('retention').notNull(),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [check('rag_runs_pinned_valid', sql`typeof(${t.pinned}) = 'integer' AND ${t.pinned} IN (0, 1)`)]
)

export const ragStageEvents = sqliteTable(
  'rag_stage_events',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => ragRuns.id),
    sequence: integer('sequence').notNull(),
    stage: text('stage').notNull(),
    status: text('status').notNull(),
    durationMs: real('duration_ms').notNull(),
    inputSummary: text('input_summary').notNull(),
    outputSummary: text('output_summary').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('rag_stage_events_u0').on(t.runId, t.sequence)]
)

export const ragCandidates = sqliteTable('rag_candidates', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => ragRuns.id),
  stage: text('stage').notNull(),
  channel: text('channel').notNull(),
  chunkRevisionId: text('chunk_revision_id')
    .notNull()
    .references(() => retrievalChunkRevisions.id),
  rawRank: integer('raw_rank'),
  rawScore: real('raw_score'),
  fusedRank: integer('fused_rank'),
  finalRank: integer('final_rank'),
  decision: text('decision').notNull(),
  reasonCode: text('reason_code'),
  createdAt: integer('created_at').notNull()
})

export const ragQueryPlans = sqliteTable('rag_query_plans', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  runId: text('run_id')
    .notNull()
    .references(() => ragRuns.id),
  originalQueryHash: text('original_query_hash').notNull(),
  planPayloadId: text('plan_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  effectiveScopeHash: text('effective_scope_hash').notNull(),
  plannerVersion: text('planner_version').notNull(),
  budget: text('budget').notNull(),
  stopReason: text('stop_reason'),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

export const ragContextPlans = sqliteTable(
  'rag_context_plans',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => ragRuns.id),
    attempt: integer('attempt').notNull(),
    step: integer('step').notNull(),
    modelProfile: text('model_profile').notNull(),
    tokenLedger: text('token_ledger').notNull(),
    evidenceSelection: text('evidence_selection').notNull(),
    omission: text('omission').notNull(),
    facetCoverage: text('facet_coverage').notNull(),
    stopReason: text('stop_reason'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('rag_context_plans_u0').on(t.runId, t.attempt, t.step)]
)

export const modelEvidenceAttempts = sqliteTable(
  'model_evidence_attempts',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => ragRuns.id),
    attempt: integer('attempt').notNull(),
    step: integer('step').notNull(),
    contextPlanId: text('context_plan_id')
      .notNull()
      .references(() => ragContextPlans.id),
    protocol: text('protocol').notNull(),
    modelProfile: text('model_profile').notNull(),
    orderedEvidenceRefs: text('ordered_evidence_refs').notNull(),
    evidenceDigest: text('evidence_digest').notNull(),
    budget: text('budget').notNull(),
    truncation: text('truncation').notNull(),
    sendStatus: text('send_status').notNull(),
    httpStatus: integer('http_status'),
    captureState: text('capture_state').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('model_evidence_attempts_u0').on(t.runId, t.attempt, t.step)]
)

export const evidenceSnapshots = sqliteTable('evidence_snapshots', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  vaultId: text('vault_id').notNull(),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  revisionId: text('revision_id').references(() => representationRevisions.id),
  /** Mutually exclusive with a persistent revision or a captured web input. */
  nativeBinding: text('native_binding'),
  /** Actual public input receipt; never a synthetic native/SourceIR binding. */
  webBinding: text('web_binding'),
  view: text('view').notNull(),
  spans: text('spans').notNull(),
  contentHash: text('content_hash').notNull(),
  trust: text('trust').notNull(),
  provenance: text('provenance').notNull(),
  navigationTarget: text('navigation_target').notNull(),
  bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  auxiliaryPayloadId: text('auxiliary_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

export const evidenceBundles = sqliteTable(
  'evidence_bundles',
  {
    id: text('id').primaryKey(),
    contentHash: text('content_hash').notNull(),
    relations: text('relations').notNull(),
    createdAt: integer('created_at').notNull(),
    /** Nullable legacy identity never acquires a fabricated body on read. */
    revisionId: text('revision_id').references(() => representationRevisions.id),
    payloadScopeKey: text('payload_scope_key'),
    bodyPayloadId: text('body_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    auxiliaryPayloadId: text('auxiliary_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull().default('unavailable')
  },
  (t) => [
    index('evidence_bundles_payload_scope_key_idx').on(t.payloadScopeKey),
    index('evidence_bundles_body_payload_id_fk').on(t.bodyPayloadId),
    index('evidence_bundles_auxiliary_payload_id_fk').on(t.auxiliaryPayloadId)
  ]
)

export const evidenceBundleMembers = sqliteTable(
  'evidence_bundle_members',
  {
    id: text('id').primaryKey(),
    bundleId: text('bundle_id')
      .notNull()
      .references(() => evidenceBundles.id),
    evidenceId: text('evidence_id')
      .notNull()
      .references(() => evidenceSnapshots.id),
    ordinal: integer('ordinal').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('evidence_bundle_members_u0').on(t.bundleId, t.ordinal)]
)

export const citationEntries = sqliteTable(
  'citation_entries',
  {
    id: text('id').primaryKey(),
    scopeType: text('scope_type').notNull(),
    scopeId: text('scope_id').notNull(),
    citationNo: integer('citation_no').notNull(),
    evidenceId: text('evidence_id').references(() => evidenceSnapshots.id),
    bundleId: text('bundle_id').references(() => evidenceBundles.id),
    contentHash: text('content_hash').notNull(),
    retired: integer('retired').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('citation_entries_u0').on(t.scopeType, t.scopeId, t.citationNo)]
)

export const citationSendMembers = sqliteTable(
  'citation_send_members',
  {
    id: text('id').primaryKey(),
    citationEntryId: text('citation_entry_id')
      .notNull()
      .references(() => citationEntries.id),
    attemptId: text('attempt_id')
      .notNull()
      .references(() => modelEvidenceAttempts.id),
    step: integer('step').notNull(),
    sendState: text('send_state').notNull(),
    contentHash: text('content_hash').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('citation_send_members_u0').on(t.citationEntryId, t.attemptId, t.step)]
)

export const answerEvidenceLinks = sqliteTable('answer_evidence_links', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  messageId: text('message_id').notNull(),
  citationEntryId: text('citation_entry_id')
    .notNull()
    .references(() => citationEntries.id),
  runId: text('run_id')
    .notNull()
    .references(() => ragRuns.id),
  attemptId: text('attempt_id')
    .notNull()
    .references(() => modelEvidenceAttempts.id),
  /** Native evidence is versioned through its immutable citation entry/snapshot. */
  revisionId: text('revision_id').references(() => representationRevisions.id),
  chunkRevisionId: text('chunk_revision_id').references(() => retrievalChunkRevisions.id),
  locationPayloadId: text('location_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  textHash: text('text_hash').notNull(),
  coverageState: text('coverage_state').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

export const answerFeedback = sqliteTable(
  'answer_feedback',
  {
    id: text('id').primaryKey(),
    /** User-authored feedback has its own lifetime; a missing diagnostic run is not fabricated. */
    payloadScopeKey: text('payload_scope_key'),
    messageId: text('message_id').notNull(),
    runId: text('run_id').references(() => ragRuns.id),
    type: text('type').notNull(),
    notePayloadId: text('note_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    evidenceRefs: text('evidence_refs').notNull(),
    /** Null only for pre-service legacy records; exact repeated submissions share one receipt. */
    requestHash: text('request_hash'),
    issueId: text('issue_id').references(() => healthIssues.id),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('answer_feedback_request').on(t.messageId, t.requestHash)]
)

export const artifactDependencies = sqliteTable(
  'artifact_dependencies',
  {
    id: text('id').primaryKey(),
    artifactRef: text('artifact_ref').notNull(),
    parentEvidenceId: text('parent_evidence_id').references(() => evidenceSnapshots.id),
    parentArtifactRef: text('parent_artifact_ref'),
    purpose: text('purpose').notNull(),
    authorizationContext: text('authorization_context').notNull(),
    policyEpoch: integer('policy_epoch').notNull(),
    state: text('state').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('artifact_dependencies_i0').on(t.parentEvidenceId)]
)

export const safeAuditPayloads = sqliteTable('safe_audit_payloads', {
  id: text('id').primaryKey(),
  agentAuditId: text('agent_audit_id'),
  schemaVersion: text('schema_version').notNull(),
  action: text('action').notNull(),
  result: text('result').notNull(),
  count: integer('count'),
  durationMs: real('duration_ms'),
  safeRef: text('safe_ref').notNull(),
  errorCode: text('error_code'),
  createdAt: integer('created_at').notNull()
})

export const evalDatasets = sqliteTable('eval_datasets', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
  updatedBy: text('updated_by')
})

export const evalDatasetVersions = sqliteTable(
  'eval_dataset_versions',
  {
    id: text('id').primaryKey(),
    datasetId: text('dataset_id')
      .notNull()
      .references(() => evalDatasets.id),
    version: integer('version').notNull(),
    collectionHash: text('collection_hash').notNull(),
    state: text('state').notNull(),
    frozenAt: integer('frozen_at'),
    annotationProvenance: text('annotation_provenance').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('eval_dataset_versions_u0').on(t.datasetId, t.version)]
)

export const evalCases = sqliteTable(
  'eval_cases',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    versionId: text('version_id')
      .notNull()
      .references(() => evalDatasetVersions.id),
    questionPayloadId: text('question_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    scenario: text('scenario').notNull(),
    format: text('format').notNull(),
    scope: text('scope').notNull(),
    expectedAtomRefs: text('expected_atom_refs').notNull(),
    expectedAnswerPayloadId: text('expected_answer_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    mustPass: integer('must_pass').notNull(),
    author: text('author').notNull(),
    status: text('status').notNull(),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('eval_cases_u0').on(t.id, t.versionId)]
)

export const evalEvidenceAtoms = sqliteTable('eval_evidence_atoms', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  datasetVersionId: text('dataset_version_id')
    .notNull()
    .references(() => evalDatasetVersions.id),
  sourceKey: text('source_key').notNull(),
  rootType: text('root_type').notNull(),
  rootId: text('root_id').notNull(),
  originalHash: text('original_hash').notNull(),
  nativeSpans: text('native_spans').notNull(),
  assertionPayloadId: text('assertion_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  requiredContextPayloadId: text('required_context_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  units: text('units').notNull(),
  equivalencePolicy: text('equivalence_policy').notNull(),
  humanOrigin: text('human_origin').notNull(),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull(),
  equivalencePayloadId: text('equivalence_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  humanBasisPayloadId: text('human_basis_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' })
})

export const evalPlans = sqliteTable(
  'eval_plans',
  {
    id: text('id').primaryKey(),
    datasetVersionId: text('dataset_version_id')
      .notNull()
      .references(() => evalDatasetVersions.id),
    configurations: text('configurations').notNull(),
    baselineManifestId: text('baseline_manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    candidateManifestId: text('candidate_manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    modelHash: text('model_hash'),
    strategyHash: text('strategy_hash').notNull(),
    controlHash: text('control_hash').notNull(),
    repetitions: integer('repetitions').notNull(),
    budget: text('budget').notNull(),
    matrixHash: text('matrix_hash').notNull(),
    resultSelectionPolicy: text('result_selection_policy').notNull(),
    frozenAt: integer('frozen_at'),
    createdAt: integer('created_at').notNull(),
    modelProfileId: text('model_profile_id'),
    metricVersion: text('metric_version').notNull(),
    gatePolicyId: text('gate_policy_id')
      .notNull()
      .references(() => qualityGatePolicies.id),
    judgePromptHash: text('judge_prompt_hash').notNull(),
    judgeParserHash: text('judge_parser_hash').notNull(),
    planHash: text('plan_hash').notNull(),
    /** NULL provenance is legacy diagnostic data, never formal admission. */
    evaluationMode: text('evaluation_mode'),
    resultKind: text('result_kind'),
    datasetHash: text('dataset_hash'),
    rubricHash: text('rubric_hash'),
    modelBinding: text('model_binding'),
    executionPolicy: text('execution_policy'),
    judgeBinding: text('judge_binding'),
    confirmationActor: text('confirmation_actor'),
    confirmationKey: text('confirmation_key'),
    confirmationPreviewId: text('confirmation_preview_id').references(() => changePreviews.id),
    confirmationRequestHash: text('confirmation_request_hash')
  },
  (t) => [
    uniqueIndex('eval_plans_u0').on(t.id, t.datasetVersionId),
    uniqueIndex('eval_plans_confirmation_key').on(t.confirmationActor, t.confirmationKey),
    uniqueIndex('eval_plans_confirmation_preview').on(t.confirmationPreviewId)
  ]
)

export const evalExpectedMatrix = sqliteTable(
  'eval_expected_matrix',
  {
    id: text('id').primaryKey(),
    planId: text('plan_id')
      .notNull()
      .references(() => evalPlans.id),
    datasetVersionId: text('dataset_version_id')
      .notNull()
      .references(() => evalDatasetVersions.id),
    caseId: text('case_id')
      .notNull()
      .references(() => evalCases.id),
    configurationId: text('configuration_id').notNull(),
    repetition: integer('repetition').notNull(),
    sourceBindings: text('source_bindings').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('eval_expected_matrix_u0').on(t.planId, t.caseId, t.configurationId, t.repetition),
    uniqueIndex('eval_expected_matrix_u1').on(t.id, t.planId)
  ]
)

export const evalRuns = sqliteTable(
  'eval_runs',
  {
    id: text('id').primaryKey(),
    evalPlanId: text('eval_plan_id')
      .notNull()
      .references(() => evalPlans.id),
    parserVersion: text('parser_version').notNull(),
    metricVersion: text('metric_version').notNull(),
    status: text('status').notNull(),
    budget: text('budget').notNull(),
    resultKind: text('result_kind'),
    controlHash: text('control_hash'),
    rubricHash: text('rubric_hash'),
    /** NULL is an older, unowned run. Queue ownership is bound once. */
    jobId: text('job_id').references(() => jobs.id),
    startedAt: integer('started_at'),
    activeCellId: text('active_cell_id').references(() => evalExpectedMatrix.id),
    activeExecutionId: text('active_execution_id'),
    activeAttempt: integer('active_attempt'),
    activeMessageId: text('active_message_id').references(() => messages.id, { onDelete: 'set null' }),
    activeMessageBoundAt: integer('active_message_bound_at'),
    activeStartedAt: integer('active_started_at'),
    generationReservedCalls: integer('generation_reserved_calls'),
    generationReservedTokens: integer('generation_reserved_tokens'),
    generationReservedUsd: real('generation_reserved_usd'),
    answerEmbeddingReservedUsd: real('answer_embedding_reserved_usd').notNull().default(0),
    activeGenerationReservedCalls: integer('active_generation_reserved_calls'),
    activeGenerationReservedTokens: integer('active_generation_reserved_tokens'),
    activeGenerationReservedUsd: real('active_generation_reserved_usd'),
    activeAnswerEmbeddingReservedUsd: real('active_answer_embedding_reserved_usd').notNull().default(0),
    activeScoringId: text('active_scoring_id'),
    activeScoringExecutionId: text('active_scoring_execution_id').references((): AnySQLiteColumn => evalExecutionAttempts.id),
    activeScoringAttempt: integer('active_scoring_attempt'),
    activeScoringStartedAt: integer('active_scoring_started_at'),
    judgeReservedCalls: integer('judge_reserved_calls'),
    judgeReservedTokens: integer('judge_reserved_tokens'),
    judgeReservedUsd: real('judge_reserved_usd'),
    activeJudgeReservedCalls: integer('active_judge_reserved_calls'),
    activeJudgeReservedTokens: integer('active_judge_reserved_tokens'),
    activeJudgeReservedUsd: real('active_judge_reserved_usd'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [
    uniqueIndex('eval_runs_u0').on(t.id, t.evalPlanId),
    uniqueIndex('eval_runs_job_id').on(t.jobId),
    uniqueIndex('eval_runs_active_scoring_id').on(t.activeScoringId),
    uniqueIndex('eval_runs_active_scoring_execution').on(t.activeScoringExecutionId)
  ]
)

/** Per-day upper bounds for cloud query requests reserved by formal evaluations. */
export const evalCloudBudgetDays = sqliteTable(
  'eval_cloud_budget_days',
  {
    date: text('date').primaryKey(),
    reservedUsd: real('reserved_usd').notNull()
  },
  (t) => [check('eval_cloud_budget_days_positive', sql`typeof(${t.reservedUsd}) IN ('integer','real') AND ${t.reservedUsd} > 0`)]
)

export const evalExecutionAttempts = sqliteTable(
  'eval_execution_attempts',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => evalRuns.id),
    matrixCellId: text('matrix_cell_id')
      .notNull()
      .references(() => evalExpectedMatrix.id),
    attempt: integer('attempt').notNull(),
    status: text('status').notNull(),
    traceRefs: text('trace_refs').notNull(),
    messageId: text('message_id').references(() => messages.id, { onDelete: 'set null' }),
    answerHash: text('answer_hash'),
    generationReservedCalls: integer('generation_reserved_calls'),
    generationReservedTokens: integer('generation_reserved_tokens'),
    generationReservedUsd: real('generation_reserved_usd'),
    /** Independent complete/unknown observation; NULL legacy never means zero violations. */
    authorizationObservation: text('authorization_observation'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('eval_execution_attempts_u0').on(t.runId, t.matrixCellId, t.attempt)]
)

export const evalScoringAttempts = sqliteTable(
  'eval_scoring_attempts',
  {
    id: text('id').primaryKey(),
    executionAttemptId: text('execution_attempt_id')
      .notNull()
      .references(() => evalExecutionAttempts.id),
    attempt: integer('attempt').notNull(),
    judgeType: text('judge_type').notNull(),
    judgeProfile: text('judge_profile').notNull(),
    metricVersion: text('metric_version').notNull(),
    rubricHash: text('rubric_hash'),
    expiresAt: integer('expires_at'),
    status: text('status').notNull(),
    ownerRunId: text('owner_run_id').references(() => evalRuns.id),
    judgeReservedCalls: integer('judge_reserved_calls'),
    judgeReservedTokens: integer('judge_reserved_tokens'),
    judgeReservedUsd: real('judge_reserved_usd'),
    rawJudgmentPayloadId: text('raw_judgment_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    rawJudgmentHash: text('raw_judgment_hash'),
    payloadScopeKey: text('payload_scope_key'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('eval_scoring_attempts_u0').on(t.executionAttemptId, t.attempt)]
)

export const evalCaseResults = sqliteTable(
  'eval_case_results',
  {
    /** SQLite insert order is local completion order, not a domain identity. */
    completionSequence: integer('completion_sequence').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    matrixCellId: text('matrix_cell_id')
      .notNull()
      .references(() => evalExpectedMatrix.id),
    runId: text('run_id')
      .notNull()
      .references(() => evalRuns.id),
    executionAttemptId: text('execution_attempt_id')
      .notNull()
      .references(() => evalExecutionAttempts.id),
    scoringAttemptId: text('scoring_attempt_id')
      .notNull()
      .references(() => evalScoringAttempts.id),
    dimension: text('dimension').notNull(),
    status: text('status').notNull(),
    rawScore: real('raw_score'),
    effectiveScore: real('effective_score'),
    caseVerdict: text('case_verdict').notNull(),
    reasonCode: text('reason_code'),
    traceRefs: text('trace_refs').notNull(),
    judgeType: text('judge_type').notNull(),
    createdAt: integer('created_at').notNull(),
    resultKind: text('result_kind'),
    controlHash: text('control_hash'),
    rubricHash: text('rubric_hash'),
    /** An appended attribution never mutates or replaces its measured base. */
    attributionOf: text('attribution_of'),
    attributionVersion: integer('attribution_version').notNull().default(0)
  },
  (t) => [
    uniqueIndex('eval_case_results_u0')
      .on(t.scoringAttemptId, t.dimension)
      .where(sql`${t.attributionOf} IS NULL`),
    uniqueIndex('eval_case_results_attribution').on(t.attributionOf, t.attributionVersion),
    foreignKey({ columns: [t.attributionOf], foreignColumns: [t.id] })
  ]
)

/** Human attribution is an independent append-only conclusion. It never
 * replaces a machine result or a terminal invalidation attribution. */
export const evalAttributionReviews = sqliteTable(
  'eval_attribution_reviews',
  {
    id: text('id').primaryKey(),
    resultId: text('result_id')
      .notNull()
      .references(() => evalCaseResults.id),
    version: integer('version').notNull(),
    category: text('category').notNull(),
    actor: text('actor').notNull(),
    notePayloadId: text('note_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    noteHash: text('note_hash').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    auditId: text('audit_id')
      .notNull()
      .references(() => safeAuditPayloads.id),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('eval_attribution_reviews_version').on(t.resultId, t.version),
    index('eval_attribution_reviews_note').on(t.notePayloadId),
    index('eval_attribution_reviews_audit').on(t.auditId)
  ]
)

/** Independent human calibration facts. Existing model scores and answers stay
 * in their canonical owners; these rows retain only bindings and human input. */
export const evalJudgeStudies = sqliteTable(
  'eval_judge_studies',
  {
    id: text('id').primaryKey(),
    datasetVersionId: text('dataset_version_id')
      .notNull()
      .references(() => evalDatasetVersions.id),
    datasetHash: text('dataset_hash').notNull(),
    metricVersion: text('metric_version').notNull(),
    judgeIdentityHash: text('judge_identity_hash').notNull(),
    judgePromptHash: text('judge_prompt_hash').notNull(),
    judgeParserHash: text('judge_parser_hash').notNull(),
    calibrationCaseIds: text('calibration_case_ids').notNull(),
    holdoutCaseIds: text('holdout_case_ids').notNull(),
    minimumCalibrationCases: integer('minimum_calibration_cases').notNull(),
    minimumHoldoutCases: integer('minimum_holdout_cases').notNull(),
    scoreTolerance: real('score_tolerance').notNull(),
    originalBindings: text('original_bindings').notNull(),
    authorRef: text('author_ref').notNull(),
    attestationPayloadId: text('attestation_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    attestationHash: text('attestation_hash').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    availability: text('availability').notNull().default('available'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [index('eval_judge_studies_lookup').on(t.datasetVersionId, t.metricVersion, t.judgeIdentityHash, t.createdAt)]
)
export const evalJudgeHumanReviews = sqliteTable(
  'eval_judge_human_reviews',
  {
    id: text('id').primaryKey(),
    studyId: text('study_id')
      .notNull()
      .references(() => evalJudgeStudies.id),
    executionAttemptId: text('execution_attempt_id')
      .notNull()
      .references(() => evalExecutionAttempts.id),
    answerHash: text('answer_hash').notNull(),
    version: integer('version').notNull(),
    humanScore: real('human_score'),
    humanVerdict: text('human_verdict').notNull(),
    authorRef: text('author_ref').notNull(),
    basisPayloadId: text('basis_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    basisHash: text('basis_hash').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    availability: text('availability').notNull().default('available'),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('eval_judge_human_reviews_version').on(t.studyId, t.executionAttemptId, t.version),
    uniqueIndex('eval_judge_human_reviews_request').on(t.authorRef, t.idempotencyKey)
  ]
)

export const evalMetricResults = sqliteTable('eval_metric_results', {
  id: text('id').primaryKey(),
  runId: text('run_id')
    .notNull()
    .references(() => evalRuns.id),
  metricVersion: text('metric_version').notNull(),
  eligibleN: integer('eligible_n').notNull(),
  frozenN: integer('frozen_n').notNull(),
  attemptedN: integer('attempted_n').notNull(),
  completedN: integer('completed_n').notNull(),
  validN: integer('valid_n').notNull(),
  failedN: integer('failed_n').notNull(),
  unscoredN: integer('unscored_n').notNull(),
  invalidatedN: integer('invalidated_n').notNull(),
  excludedByPolicyN: integer('excluded_by_policy_n').notNull(),
  officialValue: real('official_value'),
  diagnosticPartial: real('diagnostic_partial'),
  reasonCode: text('reason_code'),
  createdAt: integer('created_at').notNull()
})

export const qualityGatePolicies = sqliteTable('quality_gate_policies', {
  id: text('id').primaryKey(),
  policyVersion: text('policy_version').notNull(),
  mandatoryChecks: text('mandatory_checks').notNull(),
  mustPassCaseRules: text('must_pass_case_rules').notNull(),
  scenarioThresholds: text('scenario_thresholds').notNull(),
  sampleRules: text('sample_rules').notNull(),
  createdAt: integer('created_at').notNull()
})

export const qualityGateRuns = sqliteTable('quality_gate_runs', {
  id: text('id').primaryKey(),
  policyId: text('policy_id')
    .notNull()
    .references(() => qualityGatePolicies.id),
  evalRunId: text('eval_run_id')
    .notNull()
    .references(() => evalRuns.id),
  values: text('values').notNull(),
  denominators: text('denominators').notNull(),
  decision: text('decision').notNull(),
  reasons: text('reasons').notNull(),
  createdAt: integer('created_at').notNull()
})

export const indexPublications = sqliteTable(
  'index_publications',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    fromManifestId: text('from_manifest_id').references(() => indexManifests.id),
    toManifestId: text('to_manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    gateRunId: text('gate_run_id').references(() => qualityGateRuns.id),
    previewId: text('preview_id').references(() => changePreviews.id),
    actor: text('actor').notNull(),
    idempotencyKeyHash: text('idempotency_key_hash'),
    reason: text('reason').notNull(),
    rollbackOf: text('rollback_of'),
    createdAt: integer('created_at').notNull(),
    reasonPayloadId: text('reason_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull()
  },
  (t) => [uniqueIndex('index_publications_idempotency').on(t.actor, t.idempotencyKeyHash)]
)

export const indexCandidateDecisions = sqliteTable(
  'index_candidate_decisions',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    candidateManifestId: text('candidate_manifest_id')
      .notNull()
      .references(() => indexManifests.id),
    action: text('action').notNull(),
    fromState: text('from_state').notNull(),
    toState: text('to_state').notNull(),
    previewId: text('preview_id')
      .notNull()
      .references(() => changePreviews.id),
    actor: text('actor').notNull(),
    idempotencyKeyHash: text('idempotency_key_hash'),
    reason: text('reason').notNull(),
    createdAt: integer('created_at').notNull(),
    reasonPayloadId: text('reason_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull()
  },
  (t) => [uniqueIndex('index_candidate_decisions_idempotency').on(t.actor, t.idempotencyKeyHash)]
)

export const knowledgeLineage = sqliteTable('knowledge_lineage', {
  id: text('id').primaryKey(),
  fromRef: text('from_ref').notNull(),
  toRef: text('to_ref').notNull(),
  relation: text('relation').notNull(),
  revisionId: text('revision_id').references(() => representationRevisions.id),
  basis: text('basis').notNull(),
  validation: text('validation').notNull(),
  createdAt: integer('created_at').notNull()
})

export const claimReviews = sqliteTable('claim_reviews', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  claimPayloadId: text('claim_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  evidenceRefs: text('evidence_refs').notNull(),
  conditionPayloadId: text('condition_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  effectiveTime: text('effective_time').notNull(),
  machineSuggestionPayloadId: text('machine_suggestion_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  humanConclusionPayloadId: text('human_conclusion_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

export const conflictGroups = sqliteTable('conflict_groups', {
  id: text('id').primaryKey(),
  /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
  payloadScopeKey: text('payload_scope_key'),
  claimRefs: text('claim_refs').notNull(),
  evidenceRefs: text('evidence_refs').notNull(),
  conditionPayloadId: text('condition_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  machineSuggestionPayloadId: text('machine_suggestion_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  humanConclusionPayloadId: text('human_conclusion_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

/** A body-free immutable subject owner. Exact answer/range/dependency bindings
 * live only in its independently erasable payload. */
export const semanticReviewBindings = sqliteTable('semantic_review_bindings', {
  id: text('id').primaryKey(),
  claimId: text('claim_id')
    .unique()
    .references(() => claimReviews.id),
  conflictGroupId: text('conflict_group_id')
    .unique()
    .references(() => conflictGroups.id),
  messageId: text('message_id'),
  actor: text('actor').notNull(),
  payloadScopeKey: text('payload_scope_key').notNull(),
  bindingPayloadId: text('binding_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})

/** Human conclusions never overwrite machine suggestions or earlier reviews. */
export const semanticReviewEvents = sqliteTable(
  'semantic_review_events',
  {
    id: text('id').primaryKey(),
    bindingId: text('binding_id')
      .notNull()
      .references(() => semanticReviewBindings.id),
    version: integer('version').notNull(),
    kind: text('kind').notNull(),
    actor: text('actor').notNull(),
    jobId: text('job_id'),
    runId: text('run_id'),
    previewId: text('preview_id')
      .notNull()
      .unique()
      .references(() => changePreviews.id),
    payloadScopeKey: text('payload_scope_key').notNull(),
    dataPayloadId: text('data_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('semantic_review_events_version').on(t.bindingId, t.version),
    uniqueIndex('semantic_review_events_model_job')
      .on(t.bindingId, t.jobId)
      .where(sql`${t.kind}='model_suggestion'`)
  ]
)

/** Conflict adjudication is independent of a claim's support verdict. The
 * protected event is also its immutable, idempotent governance receipt. */
export const conflictGovernanceEvents = sqliteTable(
  'conflict_governance_events',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => semanticReviewBindings.id),
    version: integer('version').notNull(),
    semanticVersion: integer('semantic_version').notNull(),
    actor: text('actor').notNull(),
    previewId: text('preview_id')
      .notNull()
      .unique()
      .references(() => changePreviews.id),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    dataPayloadId: text('data_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('conflict_governance_events_version').on(t.groupId, t.version),
    uniqueIndex('conflict_governance_events_key').on(t.actor, t.idempotencyKey)
  ]
)

export const healthIssueResolutionPreviews = sqliteTable('health_issue_resolution_previews', {
  id: text('id').primaryKey(),
  feedbackId: text('feedback_id')
    .notNull()
    .references(() => answerFeedback.id),
  issueId: text('issue_id')
    .notNull()
    .references(() => healthIssues.id),
  actor: text('actor').notNull(),
  expectedVersion: integer('expected_version').notNull(),
  proofHash: text('proof_hash').notNull(),
  payloadScopeKey: text('payload_scope_key').notNull(),
  dataPayloadId: text('data_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  expiresAt: integer('expires_at').notNull(),
  consumedAt: integer('consumed_at'),
  createdAt: integer('created_at').notNull()
})
export const healthIssueResolutionReceipts = sqliteTable(
  'health_issue_resolution_receipts',
  {
    id: text('id').primaryKey(),
    previewId: text('preview_id')
      .notNull()
      .references(() => healthIssueResolutionPreviews.id),
    issueId: text('issue_id')
      .notNull()
      .references(() => healthIssues.id),
    actor: text('actor').notNull(),
    idempotencyKey: text('idempotency_key').notNull(),
    issueVersion: integer('issue_version').notNull(),
    auditId: text('audit_id')
      .notNull()
      .references(() => safeAuditPayloads.id),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('health_issue_resolution_receipt_preview').on(t.previewId),
    uniqueIndex('health_issue_resolution_receipt_issue').on(t.issueId),
    uniqueIndex('health_issue_resolution_receipt_key').on(t.actor, t.idempotencyKey)
  ]
)

export const similarityGroups = sqliteTable('similarity_groups', {
  id: text('id').primaryKey(),
  memberRefs: text('member_refs').notNull(),
  type: text('type').notNull(),
  similarity: real('similarity'),
  timeCondition: text('time_condition').notNull(),
  humanDecision: text('human_decision').notNull(),
  createdAt: integer('created_at').notNull()
})

export const similarityGroupBindings = sqliteTable('similarity_group_bindings', {
  id: text('id')
    .primaryKey()
    .references(() => similarityGroups.id),
  actor: text('actor').notNull(),
  payloadScopeKey: text('payload_scope_key').notNull(),
  definitionPayloadId: text('definition_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
  availability: text('availability').notNull(),
  createdAt: integer('created_at').notNull()
})
export const similarityGroupMembers = sqliteTable(
  'similarity_group_members',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => similarityGroups.id),
    rootType: text('root_type').notNull(),
    rootId: text('root_id').notNull(),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    chunkId: text('chunk_id')
      .notNull()
      .references(() => retrievalChunkRevisions.id),
    unitId: text('unit_id').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('similarity_group_members_selection').on(t.groupId, t.revisionId, t.chunkId),
    index('similarity_group_members_root').on(t.rootType, t.rootId, t.groupId)
  ]
)
export const similarityReviewEvents = sqliteTable(
  'similarity_review_events',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => similarityGroupBindings.id),
    version: integer('version').notNull(),
    kind: text('kind').notNull(),
    actor: text('actor').notNull(),
    undoOf: text('undo_of').references((): AnySQLiteColumn => similarityReviewEvents.id),
    previewId: text('preview_id')
      .notNull()
      .unique()
      .references(() => changePreviews.id),
    payloadScopeKey: text('payload_scope_key').notNull(),
    statePayloadId: text('state_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('similarity_review_events_version').on(t.groupId, t.version)]
)

export const knowledgeGapCandidates = sqliteTable(
  'knowledge_gap_candidates',
  {
    id: text('id').primaryKey(),
    /** Frozen owner + lifecycle for every attached byte reference; survives authorized detach. */
    payloadScopeKey: text('payload_scope_key'),
    authorizedQueryRefs: text('authorized_query_refs').notNull(),
    topicPayloadId: text('topic_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    evidenceCoverage: text('evidence_coverage').notNull(),
    /** NULL legacy rows are never adopted by the current actor. */
    actor: text('actor'),
    version: integer('version').notNull().default(0),
    reviewStatus: text('review_status').notNull(),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    index('knowledge_gap_candidates_actor_created').on(t.actor, t.createdAt, t.id),
    index('knowledge_gap_candidates_actor_status_created').on(t.actor, t.reviewStatus, t.createdAt, t.id)
  ]
)

/** Bodyless observations. Both pointers belong to the original run's exact
 * lifecycle; they are never independent copies or alternate body addresses. */
export const knowledgeGapSourceBindings = sqliteTable(
  'knowledge_gap_source_bindings',
  {
    id: text('id').primaryKey(),
    gapId: text('gap_id')
      .notNull()
      .references(() => knowledgeGapCandidates.id),
    actor: text('actor').notNull(),
    traceId: text('trace_id').notNull(),
    queryPlanId: text('query_plan_id').notNull(),
    retrievalRunId: text('retrieval_run_id').notNull(),
    eventSequence: integer('event_sequence').notNull(),
    facetRef: text('facet_ref').notNull(),
    basis: text('basis').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    queryPayloadId: text('query_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    tracePayloadId: text('trace_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    candidateCount: integer('candidate_count'),
    selectedCount: integer('selected_count'),
    returnedCount: integer('returned_count'),
    retrievalAvailability: text('retrieval_availability'),
    retrievalReasonCodes: text('retrieval_reason_codes').notNull(),
    availability: text('availability').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [
    uniqueIndex('knowledge_gap_source_bindings_observation')
      .on(t.actor, t.traceId, t.retrievalRunId, t.eventSequence, t.facetRef, t.basis)
      .where(sql`${t.availability}='available'`),
    index('knowledge_gap_source_bindings_gap').on(t.gapId),
    index('knowledge_gap_source_bindings_trace').on(t.traceId),
    index('knowledge_gap_source_bindings_query_payload').on(t.queryPayloadId),
    index('knowledge_gap_source_bindings_trace_payload').on(t.tracePayloadId)
  ]
)

/**
 * Immutable governance receipts and preview bindings. Domain events and
 * protected preview bytes keep their existing owners.
 */
export const governanceActions = sqliteTable(
  'governance_actions',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    recordType: text('record_type', {
      enum: [
        'draft_confirmation',
        'work_confirmation',
        'semantic_confirmation',
        'similarity_confirmation',
        'gap_confirmation',
        'gap_preview',
        'facade_preview'
      ]
    }).notNull(),
    id: text('id').notNull(),
    previewId: text('preview_id')
      .notNull()
      .references(() => changePreviews.id),
    actor: text('actor').notNull(),
    createdAt: integer('created_at').notNull(),
    idempotencyKey: text('idempotency_key'),
    jobId: text('job_id').references(() => jobs.id),
    draftPlanPreviewId: text('draft_plan_preview_id')
      .generatedAlwaysAs(sql`CASE WHEN record_type='draft_confirmation' THEN preview_id END`)
      .references(() => draftChangePlans.previewId),
    requestHash: text('request_hash'),
    receipt: text('receipt'),
    bindingId: text('binding_id').references(() => semanticReviewBindings.id),
    gapId: text('gap_id').references(() => knowledgeGapCandidates.id),
    fromVersion: integer('from_version'),
    toVersion: integer('to_version'),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    safeAuditId: text('safe_audit_id').references(() => safeAuditPayloads.id),
    kind: text('kind'),
    domainHash: text('domain_hash'),
    actionHash: text('action_hash'),
    payloadScopeKey: text('payload_scope_key'),
    actionPayloadId: text('action_payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability')
  },
  (t) => [
    uniqueIndex('governance_actions_identity').on(t.recordType, t.id),
    uniqueIndex('governance_actions_preview').on(t.previewId, t.recordType),
    uniqueIndex('governance_actions_replay').on(t.recordType, t.actor, t.idempotencyKey),
    uniqueIndex('governance_actions_job')
      .on(t.jobId, t.recordType)
      .where(sql`${t.jobId} IS NOT NULL`),
    uniqueIndex('governance_actions_gap_version')
      .on(t.gapId, t.toVersion)
      .where(sql`${t.toVersion} IS NOT NULL`),
    index('governance_actions_gap')
      .on(t.gapId, t.recordType)
      .where(sql`${t.gapId} IS NOT NULL`),
    index('governance_actions_actor_sequence').on(t.recordType, t.actor, t.sequence),
    index('governance_actions_action_payload')
      .on(t.actionPayloadId)
      .where(sql`${t.actionPayloadId} IS NOT NULL`),
    check(
      'governance_actions_record_type',
      sql`${t.recordType} IN ('draft_confirmation','work_confirmation','semantic_confirmation',
      'similarity_confirmation','gap_confirmation','gap_preview','facade_preview')`
    ),
    check(
      'governance_actions_replay_fields',
      sql`
      (${t.idempotencyKey} IS NOT NULL) = (${t.recordType} NOT IN ('gap_preview','facade_preview'))
      AND (${t.jobId} IS NOT NULL) = (${t.recordType} IN ('draft_confirmation','work_confirmation'))
      AND (${t.requestHash} IS NOT NULL) = (${t.recordType} IN ('work_confirmation','semantic_confirmation','similarity_confirmation'))
      AND (${t.receipt} IS NOT NULL) = (${t.recordType} IN ('draft_confirmation','work_confirmation','semantic_confirmation','similarity_confirmation'))
      AND (${t.bindingId} IS NOT NULL) = (${t.recordType}='semantic_confirmation')`
    ),
    check(
      'governance_actions_gap_fields',
      sql`
      (${t.gapId} IS NOT NULL) = (${t.recordType} IN ('gap_confirmation','gap_preview'))
      AND (${t.fromVersion} IS NOT NULL) = (${t.recordType}='gap_confirmation')
      AND (${t.toVersion} IS NOT NULL) = (${t.recordType}='gap_confirmation')
      AND (${t.fromStatus} IS NOT NULL) = (${t.recordType}='gap_confirmation')
      AND (${t.toStatus} IS NOT NULL) = (${t.recordType}='gap_confirmation')
      AND (${t.safeAuditId} IS NOT NULL) = (${t.recordType}='gap_confirmation')`
    ),
    check(
      'governance_actions_preview_fields',
      sql`
      (${t.recordType} NOT IN ('gap_preview','facade_preview') OR ${t.id}=${t.previewId})
      AND (${t.kind} IS NOT NULL) = (${t.recordType}='facade_preview')
      AND (${t.domainHash} IS NOT NULL) = (${t.recordType}='facade_preview')
      AND (${t.actionHash} IS NOT NULL) = (${t.recordType}='facade_preview')
      AND (${t.payloadScopeKey} IS NOT NULL) = (${t.recordType}='facade_preview')
      AND (${t.availability} IS NOT NULL) = (${t.recordType}='facade_preview')
      AND (${t.actionPayloadId} IS NULL OR ${t.recordType}='facade_preview')
      AND (${t.recordType}<>'facade_preview' OR ${t.availability} IN ('available','unavailable'))
      AND (${t.recordType}<>'facade_preview' OR ${t.availability}='unavailable' OR ${t.actionPayloadId} IS NOT NULL)`
    )
  ]
)

export const legacyRepresentationMappings = sqliteTable(
  'legacy_representation_mappings',
  {
    id: text('id').primaryKey(),
    legacyType: text('legacy_type').notNull(),
    legacyId: text('legacy_id').notNull(),
    revisionId: text('revision_id')
      .notNull()
      .references(() => representationRevisions.id),
    chunkRevisionId: text('chunk_revision_id').references(() => retrievalChunkRevisions.id),
    unitId: text('unit_id'),
    createdAt: integer('created_at').notNull()
  },
  (t) => [uniqueIndex('legacy_representation_mappings_u0').on(t.legacyType, t.legacyId)]
)

/** Complete manual forms have independent erasable storage, not preferences. */
export const manualFormDrafts = sqliteTable(
  'manual_form_drafts',
  {
    id: text('id').primaryKey(),
    actor: text('actor').notNull(),
    kind: text('kind', { enum: ['claim', 'duplicate', 'form'] }).notNull(),
    draftKey: text('draft_key').notNull(),
    selectorJson: text('selector_json').notNull(),
    bindingHash: text('binding_hash').notNull(),
    contentHash: text('content_hash').notNull(),
    payloadScopeKey: text('payload_scope_key').notNull(),
    payloadId: text('payload_id').references(() => derivedPayloads.id, { onDelete: 'set null' }),
    availability: text('availability', { enum: ['available', 'unavailable'] }).notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull()
  },
  (t) => [uniqueIndex('manual_form_drafts_actor_key').on(t.actor, t.draftKey)]
)

export const manualFormDraftParents = sqliteTable(
  'manual_form_draft_parents',
  {
    draftId: text('draft_id')
      .notNull()
      .references(() => manualFormDrafts.id, { onDelete: 'cascade' }),
    payloadScopeKey: text('payload_scope_key').notNull(),
    parentPayloadId: text('parent_payload_id')
      .notNull()
      .references(() => derivedPayloads.id, { onDelete: 'cascade' })
  },
  (t) => [primaryKey({ columns: [t.draftId, t.parentPayloadId] }), index('manual_form_draft_parents_parent').on(t.parentPayloadId)]
)

/** Durable authorization version; increments are enforced by migration triggers, never a grant. */
export const accessPolicyRevision = sqliteTable(
  'access_policy_revision',
  {
    singleton: integer('singleton').primaryKey().notNull(),
    epoch: integer('epoch').notNull()
  },
  (t) => [
    check('access_policy_singleton', sql`${t.singleton} = 1`),
    check('access_policy_safe_epoch', sql`typeof(${t.epoch}) = 'integer' AND ${t.epoch} BETWEEN 0 AND 9007199254740991`)
  ]
)

/** Durable original-input mutation tombstones, independent of derived revisions. */
export const sourceInputEpochs = sqliteTable(
  'source_input_epochs',
  {
    rootType: text('root_type', { enum: ['source', 'note'] }).notNull(),
    rootId: text('root_id').notNull(),
    epoch: integer('epoch').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.rootType, t.rootId] }),
    check('source_input_root_type', sql`${t.rootType} IN ('source','note')`),
    check('source_input_epoch_safe', sql`typeof(${t.epoch})='integer' AND ${t.epoch} BETWEEN 0 AND 9007199254740991`)
  ]
)
/** Monotonic tombstones for mutable observations, separate from original bytes/Yjs. */
export const sourceObservationEpochs = sqliteTable(
  'source_observation_epochs',
  {
    rootType: text('root_type', { enum: ['source', 'note', 'asset'] }).notNull(),
    rootId: text('root_id').notNull(),
    epoch: integer('epoch').notNull()
  },
  (t) => [
    primaryKey({ columns: [t.rootType, t.rootId] }),
    check('source_observation_root_type', sql`${t.rootType} IN ('source','note','asset')`),
    check('source_observation_epoch_safe', sql`typeof(${t.epoch})='integer' AND ${t.epoch} BETWEEN 0 AND 9007199254740991`)
  ]
)
export const processingRecipes = sqliteTable(
  'processing_recipes',
  {
    id: text('id').primaryKey(),
    config: text('config').notNull(),
    configHash: text('config_hash').notNull(),
    createdAt: integer('created_at').notNull()
  },
  (t) => [check('processing_recipe_json', sql`json_valid(${t.config})`)]
)
export const processingRecipeSelection = sqliteTable(
  'processing_recipe_selection',
  {
    selector: text('selector').primaryKey(),
    recipeId: text('recipe_id')
      .notNull()
      .references(() => processingRecipes.id),
    revision: integer('revision').notNull()
  },
  (t) => [check('processing_recipe_revision_safe', sql`typeof(${t.revision})='integer' AND ${t.revision} BETWEEN 1 AND 9007199254740991`)]
)
export const jobInputProofs = sqliteTable(
  'job_input_proofs',
  {
    jobId: text('job_id')
      .primaryKey()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    generation: text('generation').notNull(),
    payloadHash: text('payload_hash').notNull(),
    proof: text('proof').notNull()
  },
  (t) => [check('job_input_proof_json', sql`json_valid(${t.proof})`)]
)
export const manifestRetryLinks = sqliteTable(
  'manifest_retry_links',
  {
    manifestId: text('manifest_id')
      .primaryKey()
      .references(() => indexManifests.id),
    previousManifestId: text('previous_manifest_id')
      .notNull()
      .references(() => indexManifests.id)
  },
  (t) => [check('manifest_retry_distinct', sql`${t.manifestId} != ${t.previousManifestId}`)]
)
/** Local queue intent order, not an entity identity or a source/content epoch. */
export const jobInputRequests = sqliteTable(
  'job_input_requests',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    jobId: text('job_id').notNull(),
    dedupeKey: text('dedupe_key'),
    intent: text('intent')
  },
  (t) => [
    check('job_input_request_safe', sql`${t.sequence} BETWEEN 1 AND 9007199254740991`),
    uniqueIndex('job_input_requests_job_id_unique').on(t.jobId),
    index('job_input_requests_dedupe').on(t.dedupeKey, t.sequence)
  ]
)

/** Numeric event measurements. Bodies and content fingerprints are never accepted.
 * SQLite 0072 guards append-only identity and irreversible payload erasure. */
export const qualityTrendSnapshots = sqliteTable(
  'quality_trend_snapshots',
  {
    sequence: integer('sequence').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    actor: text('actor').notNull(),
    sampleKey: text('sample_key').notNull().unique(),
    capturedAt: integer('captured_at').notNull(),
    windowStart: integer('window_start').notNull(),
    windowEnd: integer('window_end').notNull(),
    triggerKind: text('trigger_kind').notNull(),
    jobId: text('job_id'),
    attempt: integer('attempt'),
    requestSequence: integer('request_sequence'),
    proofGeneration: text('proof_generation'),
    planId: text('plan_id'),
    payload: text('payload'),
    availability: text('availability').notNull()
  },
  (t) => [index('quality_trend_actor_sequence').on(t.actor, t.sequence)]
)
export const qualityTrendRoots = sqliteTable(
  'quality_trend_roots',
  {
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => qualityTrendSnapshots.id),
    rootType: text('root_type').notNull(),
    rootId: text('root_id').notNull()
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.rootType, t.rootId] }), index('quality_trend_root').on(t.rootType, t.rootId, t.snapshotId)]
)
