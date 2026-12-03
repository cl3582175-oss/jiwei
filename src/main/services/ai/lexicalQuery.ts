import type Database from 'better-sqlite3'
import { readQuery } from '../../db/readQuery'

export const LEXICAL_LIMITS = {
  KW_CANDIDATES: 40,
  SHORT_CANDIDATES: 40,
  TITLE_ROUTE_PER_SOURCE: 2,
  EXACT_CANDIDATES: 20,
  MAX_EXACT_FACETS: 16
} as const

export interface LexicalCandidateQuery {
  manifestId: string
  serializationVersion: string
  scopesJson: string
  inputCount: number
  expression: string | null
  headingTerms: readonly string[]
  exactTerms: readonly string[]
  shortTerms: readonly string[]
  directShortTermCount: number
  titleRoutes: readonly { id: string; score: number }[]
}

export interface LexicalCandidateRow {
  channel: 'keyword' | 'exact' | 'short' | 'title' | 'invalid'
  id: string
  facet: number | null
  score: number
}

export interface LexicalInputRelation {
  /** Snapshot-local field rowids are valid only with the checked inputs. */
  rows: Buffer
  hasHeadings: boolean
  hasInvalid: boolean
}

const ownedRevisions = `WITH owned AS MATERIALIZED (
  SELECT json_extract(value,'$.revision') revision_id,json_extract(value,'$.scope') scope_key FROM json_each(?)
)`

// Payload identity uses covering indexes. Candidate scans do not read payload bytes.
const lexicalInputs = `SELECT c.id,c.revision_id,c.ordinal,s.rowid fields_rowid,e.fts_rowid,CASE
          WHEN a.id IS NULL THEN 'LEXICAL_FIELDS_UNAVAILABLE'
          WHEN e.fts_rowid IS NULL OR NOT EXISTS(SELECT rowid FROM rag_lexical_fts WHERE rowid=e.fts_rowid)
          THEN 'LEXICAL_FTS_UNAVAILABLE'
          WHEN p.id IS NULL THEN 'LEXICAL_INPUT_INVALID'
          WHEN s.lexical_entry_id IS NULL THEN 'LEXICAL_SEARCH_FIELDS_UNAVAILABLE'
          WHEN s.actual_input_hash IS NOT e.actual_input_hash THEN 'LEXICAL_INPUT_HASH_MISMATCH'
          ELSE s.reason_code END reason_code,s.headings!='' has_heading
        FROM owned
      CROSS JOIN retrieval_chunk_revisions c INDEXED BY retrieval_chunk_revisions_i1
        ON c.revision_id=owned.revision_id AND c.payload_scope_key=owned.scope_key
      CROSS JOIN lexical_index_entries e INDEXED BY lexical_index_entries_chunk_revision_id_fk ON e.chunk_revision_id=c.id
      CROSS JOIN manifest_lexical_members m INDEXED BY manifest_lexical_members_u0 ON m.lexical_entry_id=e.id AND m.manifest_id=?
      LEFT JOIN derived_payloads p INDEXED BY derived_payloads_i0
        ON p.id=c.body_payload_id AND p.scope_key=c.payload_scope_key AND p.content_hash=c.content_hash
      LEFT JOIN derived_payloads a INDEXED BY derived_payloads_i0 ON a.id=c.aux_payload_id AND a.scope_key=c.payload_scope_key
      LEFT JOIN lexical_search_fields s ON s.lexical_entry_id=e.id
      WHERE e.state='ready'
      AND c.enabled=1 AND c.availability='available' AND e.serialization_version=?`

const MAX_CAPTURED_INPUTS = 131_072
const EXACT_WITH_OVERFLOW = LEXICAL_LIMITS.EXACT_CANDIDATES + 1

// Match against the admitted rowid set before ranking is truncated. The unary
// plus keeps SQLite from seeking into FTS separately for every admitted row.
function rankKeywords(admittedRowids: string): string {
  return `SELECT e.chunk_revision_id id,rag_lexical_fts.rank relevance FROM rag_lexical_fts
    CROSS JOIN lexical_index_entries e INDEXED BY lexical_index_entries_fts_global ON e.fts_rowid=rag_lexical_fts.rowid
    WHERE rag_lexical_fts MATCH ? AND +rag_lexical_fts.rowid IN (${admittedRowids})
    ORDER BY rag_lexical_fts.rank,e.chunk_revision_id LIMIT ${LEXICAL_LIMITS.KW_CANDIDATES}`
}

function rankExact(inputs: 'valid' | 'keyword_inputs'): string {
  const keywordOnly = inputs === 'keyword_inputs'
  return `(
    SELECT json_group_array(id) FROM (
      SELECT i.id FROM ${inputs} i JOIN lexical_search_fields s ON s.rowid=i.fields_rowid
      ${keywordOnly ? '' : 'LEFT JOIN keyword k ON k.id=i.id'}
      WHERE instr(s.search_text,j.value)>0
        AND EXISTS(SELECT 1 FROM json_each(s.exact_fields) field WHERE rag_exact_normalized_match(field.value,j.value)=1)
      ORDER BY ${keywordOnly ? 'i.relevance' : 'k.relevance IS NULL,k.relevance'},
        (SELECT SUM(length(q.term)) FROM query_terms q WHERE q.term!=j.value AND instr(s.search_text,q.term)>0) DESC,
        i.ordinal,i.id
      LIMIT ${EXACT_WITH_OVERFLOW}
    )
  )`
}

/** Capture only the admitted input relation, including invalid rows. Keep the
 * scan bounded if the corpus exceeds the worker's reusable working set. */
export function readLexicalInputRelation(connection: Database.Database, query: LexicalCandidateQuery): LexicalInputRelation | null {
  if (!connection.inTransaction) throw new Error('READ_SNAPSHOT_REQUIRED')
  if (query.inputCount > MAX_CAPTURED_INPUTS) return null
  const result = readQuery(
    connection,
    `${ownedRevisions}
    SELECT CASE WHEN COUNT(*)<=${MAX_CAPTURED_INPUTS}
      THEN jsonb_group_array(jsonb_array(id,revision_id,ordinal,fields_rowid,fts_rowid,reason_code)) END inputs,
      COALESCE(MAX(reason_code IS NULL AND has_heading),0) has_headings,
      COALESCE(MAX(reason_code IS NOT NULL),0) has_invalid
    FROM (${lexicalInputs} LIMIT ${MAX_CAPTURED_INPUTS + 1})`
  ).get(query.scopesJson, query.manifestId, query.serializationVersion) as {
    inputs: Buffer | null
    has_headings: number
    has_invalid: number
  }
  return result.inputs ? { rows: result.inputs, hasHeadings: result.has_headings === 1, hasInvalid: result.has_invalid === 1 } : null
}

/** Rank the intersection of the admitted revisions and the pinned manifest.
 * Only the worker can supply inputs already checked in its matched snapshot. */
export function queryLexicalCandidates(
  connection: Database.Database,
  query: LexicalCandidateQuery,
  inputs?: LexicalInputRelation
): LexicalCandidateRow[] {
  const { expression } = query
  const reportInvalid = !inputs || inputs.hasInvalid
  const searchTitles = !inputs || inputs.hasHeadings || query.titleRoutes.length > 0
  const exactFromKeywords = expression !== null && query.exactTerms.length > 0
  // Segmented terms recover candidates missed by the trigram channel. Keep the
  // original short terms independent so explicit short queries still work.
  const suppressShortOverlap = expression !== null && query.directShortTermCount < query.shortTerms.length
  // Only look up trigram membership for rows that contain the short term.
  const matchesShortTerm = suppressShortOverlap
    ? `CASE WHEN instr(s.search_text,j.value)>0
          THEN j.key<? OR i.id NOT IN (SELECT id FROM keyword) ELSE 0 END`
    : 'instr(s.search_text,j.value)>0'
  if (inputs && !reportInvalid && !searchTitles && !query.exactTerms.length && !query.shortTerms.length) {
    if (!expression) return []
    // Keyword-only queries need just the checked FTS rowids. Avoid unpacking
    // the revision and field columns for every row in a large admitted scope.
    return readQuery(
      connection,
      `SELECT 'keyword' channel,id,NULL facet,relevance score FROM (
        ${rankKeywords("SELECT json_extract(value,'$[4]') FROM jsonb_each(?)")}
      ) ORDER BY score,id`
    ).all(expression, inputs.rows) as LexicalCandidateRow[]
  }
  const inputSql = inputs
    ? `WITH ${reportInvalid ? 'inputs' : 'valid'} AS MATERIALIZED (
        SELECT json_extract(value,'$[0]') id,json_extract(value,'$[1]') revision_id,
          json_extract(value,'$[2]') ordinal,json_extract(value,'$[3]') fields_rowid,
          json_extract(value,'$[4]') fts_rowid${reportInvalid ? ",json_extract(value,'$[5]') reason_code" : ''}
        FROM jsonb_each(?)
      )`
    : `${ownedRevisions}, inputs AS MATERIALIZED (${lexicalInputs})`
  // The admitted rowid set is indexed once. SQLite can otherwise nest a
  // materialized relation scan inside every FTS match on a large domain.
  // Exact matches with keyword relevance precede every unranked match.
  // A facet can use that smaller input when it fills both the result budget
  // and the extra row for truncation.
  return readQuery(
    connection,
    `${inputSql},
      ${
        reportInvalid
          ? `valid AS MATERIALIZED (
        SELECT id,revision_id,ordinal,fields_rowid,fts_rowid FROM inputs WHERE reason_code IS NULL
      ),`
          : ''
      }
      query_terms AS MATERIALIZED (
        SELECT value term FROM json_each(?)
      ), keyword AS (
        ${expression ? rankKeywords('SELECT fts_rowid FROM valid') : 'SELECT id,0 relevance FROM valid WHERE 0'}
      )
      ${
        exactFromKeywords
          ? `, keyword_inputs AS MATERIALIZED (
        SELECT i.id,i.ordinal,i.fields_rowid,k.relevance FROM valid i
        CROSS JOIN keyword k ON k.id=i.id WHERE k.relevance IS NOT NULL
      ), exact_terms AS MATERIALIZED (
        SELECT j.key,j.value,${rankExact('keyword_inputs')} keyword_matches FROM json_each(?) j
      )`
          : ''
      }
      , exact_ranked AS (
        SELECT hit.value id,CAST(j.key AS INTEGER) facet,CAST(hit.key AS INTEGER)+1 rn
        FROM ${exactFromKeywords ? 'exact_terms' : 'json_each(?)'} j
        CROSS JOIN json_each(${
          exactFromKeywords
            ? `CASE WHEN json_array_length(j.keyword_matches)=${EXACT_WITH_OVERFLOW}
                THEN j.keyword_matches ELSE ${rankExact('valid')} END`
            : rankExact('valid')
        }) hit
      ), short_ranked AS (
        SELECT i.id,CAST(SUM((length(s.search_text)-length(replace(s.search_text,j.value,'')))/length(j.value)) AS REAL)
          /max(24,length(s.search_text)) score
        FROM json_each(?) j CROSS JOIN valid i JOIN lexical_search_fields s ON s.rowid=i.fields_rowid
        WHERE ${matchesShortTerm}
        GROUP BY i.id ORDER BY score DESC,i.id LIMIT ${LEXICAL_LIMITS.SHORT_CANDIDATES}
      )
      ${
        searchTitles
          ? `, routed AS MATERIALIZED (
        SELECT json_extract(value,'$.id') revision_id,json_extract(value,'$.score') score FROM json_each(?)
      ), titles_scored AS (
        SELECT i.id,i.revision_id,i.ordinal,
          MAX(COALESCE((SELECT SUM(length(q.term)) FROM query_terms q WHERE instr(s.headings,q.term)>0),0),
              COALESCE(r.score,0)) score
        FROM valid i JOIN lexical_search_fields s ON s.rowid=i.fields_rowid
        LEFT JOIN routed r ON r.revision_id=i.revision_id
        WHERE (s.headings!='' OR r.score IS NOT NULL) AND trim(s.search_text)!=''
      ), titles_ranked AS (
        SELECT id,score,ordinal,ROW_NUMBER() OVER(PARTITION BY revision_id ORDER BY score DESC,ordinal,id) rn
        FROM titles_scored WHERE score>0
      ), titles AS (
        SELECT id,score FROM titles_ranked WHERE rn<=${LEXICAL_LIMITS.TITLE_ROUTE_PER_SOURCE}
        ORDER BY score DESC,ordinal,id LIMIT ${LEXICAL_LIMITS.KW_CANDIDATES}
      )`
          : ''
      }
      SELECT * FROM (SELECT 'exact' channel,id,facet,rn score FROM exact_ranked
      UNION ALL SELECT 'short',id,NULL,score FROM short_ranked
      ${searchTitles ? "UNION ALL SELECT 'title',id,NULL,score FROM titles" : ''}
      UNION ALL SELECT 'keyword',id,NULL,relevance FROM keyword
      ${reportInvalid ? "UNION ALL SELECT 'invalid',reason_code,NULL,COUNT(*) FROM inputs WHERE reason_code IS NOT NULL GROUP BY reason_code" : ''})
        ORDER BY channel,facet,CASE WHEN channel IN ('short','title') THEN -score ELSE score END,id`
  ).all(
    ...(inputs ? [inputs.rows] : [query.scopesJson, query.manifestId, query.serializationVersion]),
    JSON.stringify(query.headingTerms),
    ...(expression ? [expression] : []),
    JSON.stringify(query.exactTerms),
    JSON.stringify(query.shortTerms),
    ...(suppressShortOverlap ? [query.directShortTermCount] : []),
    ...(searchTitles ? [JSON.stringify(query.titleRoutes)] : [])
  ) as LexicalCandidateRow[]
}
