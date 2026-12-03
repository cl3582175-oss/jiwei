import type Database from 'better-sqlite3'

/** Storage ownership, not authorization. SQL migration 0043 enforces this mapping as well.
 * Root/evidence bodies never alias run/dataset/artifact lifecycles. Artifact IDs are entity-kind qualified.
 * Embedding cache's existing scope_key is its explicit owner; it is part of the immutable cache identity.
 * Hash mappings cover only bytes actually represented by that field, never composite/input hashes of aux/vector bytes.
 */
export interface PayloadOwnershipRule {
  table: string
  ownerSql: string
  /** Full lifecycle identity where the domain has one fixed owner-specific encoding. */
  scopeSql?: string
  /** Terminal facts allow detach only as the actual payload FK is deleted. Their
   * domain owner maintains status; generic erasure must not invent availability. */
  detachViaForeignKey?: boolean
  /** Upgrade validation runs before new columns exist on an older database. */
  legacyOwner?: { beforeColumn: string; sql: string }
  references: { column: string; hashColumn?: string }[]
  scopeColumn?: string
}
export const payloadOwnership: readonly PayloadOwnershipRule[] = [
  {
    table: 'independent_media_references',
    ownerSql: "json_array('source',r.root_id)",
    scopeSql: 'r.payload_scope_key',
    references: [{ column: 'body_payload_id', hashColumn: 'content_hash' }]
  },
  {
    table: 'manual_form_draft_parents',
    ownerSql: "json_array(json_extract(r.payload_scope_key,'$[0]'),json_extract(r.payload_scope_key,'$[1]'))",
    scopeSql: 'r.payload_scope_key',
    references: [{ column: 'parent_payload_id' }],
    detachViaForeignKey: true
  },
  {
    table: 'manual_form_drafts',
    ownerSql: "json_array('artifact','manual_form_draft:'||r.id)",
    scopeSql: "json_array('artifact','manual_form_draft:'||r.id,'manual-form-v1')",
    references: [{ column: 'payload_id', hashColumn: 'content_hash' }]
  },
  {
    table: 'representation_revisions',
    ownerSql: 'json_array(r.root_type,r.root_id)',
    references: [
      {
        column: 'reason_payload_id'
      }
    ]
  },
  {
    table: 'parser_artifacts',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [
      { column: 'source_ir_payload_id', hashColumn: 'source_ir_hash' },
      {
        column: 'source_maps_payload_id'
      },
      {
        column: 'body_payload_id',
        hashColumn: 'artifact_hash'
      }
    ]
  },
  {
    table: 'representation_units',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [
      {
        column: 'body_payload_id',
        hashColumn: 'content_hash'
      },
      {
        column: 'location_payload_id'
      }
    ]
  },
  {
    table: 'retrieval_chunk_revisions',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [
      {
        column: 'body_payload_id',
        hashColumn: 'content_hash'
      },
      {
        column: 'aux_payload_id'
      }
    ]
  },
  {
    table: 'retrieval_projections',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [{ column: 'metadata_payload_id', hashColumn: 'metadata_hash' }]
  },
  {
    table: 'representation_drafts',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.base_revision_id)',
    references: [
      {
        column: 'patches_payload_id'
      }
    ]
  },
  {
    table: 'manual_unit_constraints',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [
      {
        column: 'patch_payload_id'
      }
    ]
  },
  {
    table: 'representation_draft_edits',
    ownerSql:
      '(SELECT json_array(v.root_type,v.root_id) FROM representation_drafts d JOIN representation_revisions v ON v.id=d.base_revision_id WHERE d.id=r.draft_id)',
    references: [{ column: 'patches_payload_id', hashColumn: 'content_hash' }]
  },
  {
    table: 'override_rebase_edits',
    ownerSql:
      '(SELECT json_array(v.root_type,v.root_id) FROM override_rebase_plans p JOIN representation_revisions v ON v.id=p.new_revision_id WHERE p.id=r.rebase_id)',
    references: [{ column: 'payload_id', hashColumn: 'content_hash' }]
  },
  {
    table: 'draft_change_plans',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.base_revision_id)',
    references: [{ column: 'plan_payload_id', hashColumn: 'content_hash' }]
  },
  {
    table: 'embedding_cache_entries',
    ownerSql: "json_array(json_extract(r.scope_key,'$[0]'),json_extract(r.scope_key,'$[1]'))",
    references: [
      {
        column: 'vector_payload_id'
      }
    ],
    scopeColumn: 'scope_key'
  },
  {
    table: 'change_previews',
    ownerSql: "json_array('artifact','change_preview:'||r.id)",
    references: [
      {
        column: 'impact_payload_id'
      }
    ]
  },
  {
    table: 'health_issues',
    ownerSql:
      '(SELECT json_array(c.root_type,c.root_id) FROM health_checks c WHERE c.id=r.check_id AND c.root_type=r.root_type AND c.root_id=r.root_id)',
    references: [
      {
        column: 'location_payload_id'
      },
      {
        column: 'basis_payload_id'
      }
    ]
  },
  {
    table: 'rag_runs',
    ownerSql: "json_array('run',r.id)",
    references: [
      {
        column: 'query_payload_id',
        hashColumn: 'original_query_hash'
      },
      {
        column: 'trace_payload_id',
        hashColumn: 'trace_hash'
      }
    ]
  },
  {
    table: 'rag_query_plans',
    ownerSql: "(SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=r.run_id)",
    references: [
      {
        column: 'plan_payload_id'
      }
    ]
  },
  {
    table: 'evidence_snapshots',
    ownerSql:
      '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id AND v.root_type=r.root_type AND v.root_id=r.root_id)',
    references: [
      {
        column: 'body_payload_id',
        hashColumn: 'content_hash'
      },
      {
        column: 'auxiliary_payload_id'
      }
    ]
  },
  {
    table: 'evidence_bundles',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [{ column: 'body_payload_id', hashColumn: 'content_hash' }, { column: 'auxiliary_payload_id' }]
  },
  {
    table: 'answer_evidence_links',
    ownerSql: '(SELECT json_array(v.root_type,v.root_id) FROM representation_revisions v WHERE v.id=r.revision_id)',
    references: [
      {
        column: 'location_payload_id'
      }
    ]
  },
  {
    table: 'answer_feedback',
    ownerSql:
      "CASE WHEN r.request_hash IS NOT NULL THEN json_array('artifact','answer_feedback:'||r.id) ELSE (SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=r.run_id) END",
    legacyOwner: { beforeColumn: 'request_hash', sql: "(SELECT json_array('run',v.id) FROM rag_runs v WHERE v.id=r.run_id)" },
    references: [
      {
        column: 'note_payload_id'
      }
    ]
  },
  {
    table: 'eval_cases',
    ownerSql: "(SELECT json_array('dataset_version',v.id) FROM eval_dataset_versions v WHERE v.id=r.version_id)",
    references: [
      {
        column: 'question_payload_id'
      },
      {
        column: 'expected_answer_payload_id'
      }
    ]
  },
  {
    table: 'eval_evidence_atoms',
    ownerSql: "(SELECT json_array('dataset_version',v.id) FROM eval_dataset_versions v WHERE v.id=r.dataset_version_id)",
    references: [
      {
        column: 'assertion_payload_id'
      },
      {
        column: 'required_context_payload_id'
      },
      {
        column: 'equivalence_payload_id'
      },
      {
        column: 'human_basis_payload_id'
      }
    ]
  },
  {
    table: 'eval_attribution_reviews',
    ownerSql: "json_array('run',r.id)",
    scopeSql: "json_array('run',r.id,'evaluation-attribution-review-v1')",
    detachViaForeignKey: true,
    references: [{ column: 'note_payload_id', hashColumn: 'note_hash' }]
  },
  {
    table: 'eval_scoring_attempts',
    ownerSql: "json_array('run',r.id)",
    scopeSql: "json_array('run',r.id,'evaluation-scoring-v1')",
    detachViaForeignKey: true,
    references: [{ column: 'raw_judgment_payload_id', hashColumn: 'raw_judgment_hash' }]
  },
  {
    table: 'eval_judge_studies',
    ownerSql: "json_array('dataset_version',r.dataset_version_id)",
    scopeSql: "json_array('dataset_version',r.dataset_version_id,'evaluation-judge-study-v1:'||r.id)",
    detachViaForeignKey: true,
    references: [{ column: 'attestation_payload_id', hashColumn: 'attestation_hash' }]
  },
  {
    table: 'eval_judge_human_reviews',
    ownerSql: "(SELECT json_array('dataset_version',s.dataset_version_id) FROM eval_judge_studies s WHERE s.id=r.study_id)",
    scopeSql:
      "(SELECT json_array('dataset_version',s.dataset_version_id,'evaluation-judge-human-review-v1:'||r.id) FROM eval_judge_studies s WHERE s.id=r.study_id)",
    detachViaForeignKey: true,
    references: [{ column: 'basis_payload_id', hashColumn: 'basis_hash' }]
  },
  {
    table: 'index_publications',
    ownerSql: "json_array('artifact','index_publication:'||r.id)",
    references: [
      {
        column: 'reason_payload_id'
      }
    ]
  },
  {
    table: 'index_candidate_decisions',
    ownerSql: "json_array('artifact','index_candidate_decision:'||r.id)",
    references: [
      {
        column: 'reason_payload_id'
      }
    ]
  },
  {
    table: 'claim_reviews',
    ownerSql: "json_array('artifact','claim_review:'||r.id)",
    references: [
      {
        column: 'claim_payload_id'
      },
      {
        column: 'condition_payload_id'
      },
      {
        column: 'machine_suggestion_payload_id'
      },
      {
        column: 'human_conclusion_payload_id'
      }
    ]
  },
  {
    table: 'conflict_groups',
    ownerSql: "json_array('artifact','conflict_group:'||r.id)",
    references: [
      {
        column: 'condition_payload_id'
      },
      {
        column: 'machine_suggestion_payload_id'
      },
      {
        column: 'human_conclusion_payload_id'
      }
    ]
  },
  {
    table: 'similarity_group_bindings',
    ownerSql: "json_array('artifact','similarity_group:'||r.id)",
    scopeSql: "json_array('artifact','similarity_group:'||r.id,'similarity-group-v1')",
    references: [{ column: 'definition_payload_id' }]
  },
  {
    table: 'similarity_review_events',
    ownerSql: "json_array('artifact','similarity_group:'||r.group_id)",
    scopeSql: '(SELECT b.payload_scope_key FROM similarity_group_bindings b WHERE b.id=r.group_id)',
    references: [{ column: 'state_payload_id' }]
  },
  {
    table: 'knowledge_gap_candidates',
    ownerSql: "json_array('artifact','knowledge_gap_candidate:'||r.id)",
    references: [
      {
        column: 'topic_payload_id'
      }
    ]
  },
  {
    table: 'knowledge_gap_source_bindings',
    ownerSql: "json_array('run',r.trace_id)",
    references: [{ column: 'query_payload_id' }, { column: 'trace_payload_id' }]
  },
  {
    table: 'semantic_review_bindings',
    ownerSql:
      "CASE WHEN r.claim_id IS NOT NULL THEN json_array('artifact','claim_review:'||r.claim_id) ELSE json_array('artifact','conflict_group:'||r.conflict_group_id) END",
    scopeSql:
      "CASE WHEN r.claim_id IS NOT NULL THEN json_array('artifact','claim_review:'||r.claim_id,'claim-review-v1') ELSE json_array('artifact','conflict_group:'||r.conflict_group_id,'conflict-review-v1') END",
    references: [{ column: 'binding_payload_id' }]
  },
  {
    table: 'semantic_review_events',
    ownerSql:
      "(SELECT CASE WHEN b.claim_id IS NOT NULL THEN json_array('artifact','claim_review:'||b.claim_id) ELSE json_array('artifact','conflict_group:'||b.conflict_group_id) END FROM semantic_review_bindings b WHERE b.id=r.binding_id)",
    scopeSql: '(SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=r.binding_id)',
    references: [{ column: 'data_payload_id' }]
  },
  {
    table: 'conflict_governance_events',
    ownerSql: "json_array('artifact','conflict_group:'||r.group_id)",
    scopeSql: '(SELECT b.payload_scope_key FROM semantic_review_bindings b WHERE b.id=r.group_id)',
    references: [{ column: 'data_payload_id' }]
  },
  {
    table: 'governance_actions',
    ownerSql: "json_array('artifact','change_preview:'||r.preview_id)",
    scopeSql: '(SELECT p.payload_scope_key FROM change_previews p WHERE p.id=r.preview_id)',
    references: [{ column: 'action_payload_id' }]
  },
  {
    table: 'health_issue_resolution_previews',
    ownerSql: "json_array('artifact','issue_resolution:'||r.id)",
    scopeSql: 'r.payload_scope_key',
    references: [{ column: 'data_payload_id' }],
    detachViaForeignKey: true
  }
]

/** Pre-migration validation and restore also read physical 0077–0084 vaults. */
export function storedPayloadOwnership(connection: Database.Database): readonly PayloadOwnershipRule[] {
  if (connection.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='governance_actions'").get()) return payloadOwnership
  return payloadOwnership.map((rule) => (rule.table === 'governance_actions' ? { ...rule, table: 'governance_preview_bindings' } : rule))
}
