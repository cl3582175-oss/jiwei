import { v7 as uuidv7 } from 'uuid'
import { SourceIRSchema, SemanticUnitSchema, type SourceIR, type SemanticUnit } from '../../../shared/ragCore'

/** Structural evidence units; no token/character/page boundary and no guessed continuation. */
export function deriveDocumentUnits(input: SourceIR): SemanticUnit[] {
  const ir = SourceIRSchema.parse(input)
  if (!['document', 'presentation', 'image'].includes(ir.formatFamily)) throw new Error('DOCUMENT_FAMILY_REQUIRED')
  const nodes = new Map(ir.nodes.map((n) => [n.id, n]))
  const tableRow = (node: (typeof ir.nodes)[number]) =>
    node.kind === 'row' && node.document?.basis !== 'model' && !!node.parentId && nodes.get(node.parentId)?.kind === 'table'
  const absorbed = new Map<string, string>(),
    members = new Map<string, typeof ir.nodes>()
  for (const node of ir.nodes)
    if (['text_run', 'footnote_reference', 'endnote_reference', 'comment_reference'].includes(node.document?.role ?? '')) {
      let parent = node.parentId
      while (parent) {
        const candidate = nodes.get(parent)!
        const paragraph = !absorbed.has(node.id) && ['paragraph', 'shape'].includes(candidate.kind),
          row = tableRow(candidate)
        if (paragraph || (row && candidate.text === null && node.text !== null)) {
          if (paragraph) absorbed.set(node.id, parent)
          const group = members.get(parent) ?? []
          group.push(node)
          members.set(parent, group)
        }
        // A nested table owns its own runs. An outer row may refer to it
        // structurally, while its searchable record contains its own cells.
        if (row) break
        parent = candidate.parentId
      }
    }
  const headings = new Map<string | null, { id: string; level: number }[]>()
  const listParents = new Map<string | null, { listId: string; items: { id: string; level: number }[] }>()
  const units: SemanticUnit[] = []
  for (const node of ir.nodes) {
    if (
      ['document', 'page_inventory', 'native_text_evidence', 'unassigned_text'].includes(node.document?.role ?? '') ||
      absorbed.has(node.id)
    )
      continue
    const role = node.document?.role,
      stack = headings.get(node.parentId) ?? []
    let context: string | undefined
    if (role === 'section_header' || role === 'title') {
      const level = node.document?.level ?? 1
      while (stack.length && stack.at(-1)!.level >= level) stack.pop()
      context = stack.at(-1)?.id
      stack.push({ id: node.id, level })
      headings.set(node.parentId, stack)
    } else context = stack.at(-1)?.id
    let listContext: string | undefined
    if (role === 'list_item' && node.document?.listId) {
      let list = listParents.get(node.parentId)
      if (!list || list.listId !== node.document.listId) {
        list = { listId: node.document.listId, items: [] }
        listParents.set(node.parentId, list)
      }
      const level = node.document.level ?? 1
      while (list.items.length && list.items.at(-1)!.level >= level) list.items.pop()
      listContext = list.items.at(-1)?.id
      list.items.push({ id: node.id, level })
    } else listParents.delete(node.parentId)
    const parent =
      listContext ?? context ?? (node.parentId && nodes.get(node.parentId)?.document?.role !== 'document' ? node.parentId : null)
    const group = members.get(node.id) ?? [],
      refs = [...node.nativeRefs, ...group.flatMap((child) => child.nativeRefs)]
    const links = [
      ...(node.document?.links ?? []),
      ...group.flatMap((child) => child.document?.links ?? []),
      ...(context
        ? [
            {
              targetId: context,
              type: 'requires_context' as const,
              validationState: node.document?.basis === 'model' ? ('suggested' as const) : ('verified' as const),
              basis: node.document?.basis ?? ('parser' as const)
            }
          ]
        : [])
    ]
    units.push(
      SemanticUnitSchema.parse({
        unitId: node.id,
        revisionId: node.nativeRefs[0].revisionId,
        kind: tableRow(node)
          ? 'record'
          : node.kind === 'table'
            ? 'table_region'
            : ['section', 'slide'].includes(node.kind) || role === 'section_header' || role === 'title'
              ? 'section'
              : node.kind === 'paragraph'
                ? 'paragraph'
                : 'native_block',
        nativeRefs: refs,
        orderedSpans: refs,
        parent,
        children: [],
        relations: links
          .filter((link) => link.targetId !== node.id)
          .map((link) => ({
            id: uuidv7(),
            from: node.nativeRefs[0],
            to: nodes.get(link.targetId)!.nativeRefs[0],
            type: link.type,
            basis: link.basis ?? 'parser',
            validationState: link.validationState,
            version: 1
          })),
        basis: 'structure',
        manualConstraintRefs: [],
        enabled: true
      })
    )
  }
  const byId = new Map(units.map((unit) => [unit.unitId, unit]))
  for (const unit of units) if (unit.parent) byId.get(unit.parent)?.children.push(unit.unitId)
  return units.map((unit) => SemanticUnitSchema.parse(unit))
}
