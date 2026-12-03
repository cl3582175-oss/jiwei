import { useEffect, useMemo, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import type { OriginalTableReading, PreviewTextRow } from '@shared/knowledgeHealth'
import { Button } from '@/components/ui/shadcn-button'
import { Input } from '@/components/ui/input'
import { Field, FieldLabel } from '@/components/ui/field'

const zh = {
  basis: '原文件的单元格结构视图：保留公式、缓存值和合并范围，不重算公式，不模拟 Excel 排版与显示样式。',
  csvBasis: '原文件的 CSV 记录视图：保留原始字符串、引号内换行和空字段，不推断数值或执行公式。',
  encoding: '原文件编码',
  delimiter: '分隔符（检测结果）',
  rawText: '原始文本（保留引号与换行）',
  bomDeclared: 'BOM 声明',
  inferredEncoding: '编码由解码尝试推断，需人工核验',
  ambiguousDelimiter: '存在并列分隔符候选，需人工核验',
  tab: '制表符',
  unknown: '未知',
  empty: '空字符串',
  search: '搜索原件单元格',
  sheet: '工作表',
  address: '单元格',
  value: '原值',
  formula: '原始公式',
  merge: '合并范围',
  missing: '无缓存值',
  locate: '定位此单元格',
  unbound: '没有唯一的表示位置',
  unlocated: '无法核验位置的原始单元格',
  previous: '上一页',
  next: '下一页'
}
const en: typeof zh = {
  basis:
    'Original file cell structure: formulas, cached values and merge ranges are preserved. Formulas are not evaluated; Excel layout and display styles are not reproduced.',
  csvBasis:
    'Original CSV records retain strings, quoted line breaks and empty fields. Values are not inferred as numbers and formulas are not executed.',
  encoding: 'Original encoding',
  delimiter: 'Detected separator',
  rawText: 'Original text (including quotes and line breaks)',
  bomDeclared: 'Declared by BOM',
  inferredEncoding: 'Encoding was inferred by decoding; human verification is needed',
  ambiguousDelimiter: 'Separator candidates are tied; human verification is needed',
  tab: 'Tab',
  unknown: 'Unknown',
  empty: 'Empty string',
  search: 'Search original cells',
  sheet: 'Sheet',
  address: 'Cell',
  value: 'Original value',
  formula: 'Original formula',
  merge: 'Merged range',
  missing: 'No cached value',
  locate: 'Locate this cell',
  unbound: 'No unique representation position',
  unlocated: 'Original cells without verified positions',
  previous: 'Previous page',
  next: 'Next page'
}

/** Escaped original native facts only. Never renders OOXML as active content,
 * recalculates a formula, or substitutes a human correction for the original. */
export function NativeTableReadingSurface({
  table,
  selectedRowId,
  container,
  focusTarget,
  onSelect
}: {
  table: OriginalTableReading
  selectedRowId: string | null
  container: RefObject<HTMLDivElement | null>
  focusTarget: boolean
  onSelect: (row: PreviewTextRow) => void
}) {
  const { i18n } = useTranslation(),
    m = i18n.language.startsWith('en') ? en : zh,
    [query, setQuery] = useState(''),
    [page, setPage] = useState(0),
    [unlocatedPage, setUnlocatedPage] = useState(0),
    cells = useMemo(
      () =>
        table.cells.filter(
          (cell) =>
            !query || [cell.location.sheetName, cell.value.address, cell.text, cell.value.formula].some((value) => value?.includes(query))
        ),
      [table, query]
    )
  useEffect(() => {
    if (!selectedRowId) return
    const index = table.cells.findIndex((cell) => cell.id === selectedRowId)
    if (index >= 0) {
      setQuery('')
      setPage(Math.floor(index / 100))
    }
  }, [selectedRowId, table])
  useEffect(() => {
    const root = container.current
    if (!root) return
    const selected = () =>
        [...root.querySelectorAll<HTMLElement>('[data-preview-row]')].find((row) => row.dataset.previewRow === selectedRowId),
      locate = () => {
        const row = selected()
        if (!row) return
        const range = document.createRange(),
          value = row.querySelector('td') ?? row
        range.selectNodeContents(value)
        const text = range.getBoundingClientRect(),
          target = text.width ? text : value.getBoundingClientRect(),
          pane = root.getBoundingClientRect()
        // Table row offsetTop is relative to its table, not this scroller.
        // Use one viewport coordinate space and move only this pane.
        if (target.top < pane.top || target.bottom > pane.bottom) root.scrollTop += target.top - pane.top
        if (target.left < pane.left || target.right > pane.right) root.scrollLeft += target.left - pane.left
      }
    locate()
    if (focusTarget && !query) selected()?.focus({ preventScroll: true })
    const observer = new ResizeObserver(locate)
    observer.observe(root)
    return () => observer.disconnect()
  }, [container, selectedRowId, page, query, focusTarget])
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="controlled-native-table">
      <p className="text-xs text-muted-foreground">{table.format === 'csv' ? m.csvBasis : m.basis}</p>
      {table.csv && (
        <details>
          <summary>
            {m.encoding} / {m.delimiter}
          </summary>
          <p>
            {m.encoding}: {table.csv.encoding} · {table.csv.encodingAmbiguity ? m.inferredEncoding : m.bomDeclared}
          </p>
          <p>
            {m.delimiter}: {table.csv.delimiter === '\t' ? m.tab : (table.csv.delimiter ?? m.unknown)}
          </p>
          {table.csv.delimiterAmbiguity === true && <p role="status">{m.ambiguousDelimiter}</p>}
          {table.csv.delimiterAmbiguity === null && <p>{m.unknown}</p>}
        </details>
      )}
      <Field>
        <FieldLabel htmlFor="original-table-search">{m.search}</FieldLabel>
        <Input
          id="original-table-search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value)
            setPage(0)
          }}
        />
      </Field>
      <div ref={container} className="min-h-0 flex-1 overflow-auto">
        <table className="text-xs">
          <thead>
            <tr>
              <th>{m.sheet}</th>
              <th>{m.address}</th>
              <th>{m.value}</th>
              {table.format === 'xlsx' && (
                <>
                  <th>{m.formula}</th>
                  <th>{m.merge}</th>
                </>
              )}
            </tr>
          </thead>
          <tbody>
            {cells.slice(page * 100, (page + 1) * 100).map((cell) => (
              <tr
                key={cell.id}
                data-preview-row={cell.id}
                tabIndex={0}
                aria-current={cell.id === selectedRowId ? 'true' : undefined}
                className="aria-current:bg-accent-soft focus-visible:outline focus-visible:outline-ring"
              >
                <th className="p-1">{cell.location.sheetName}</th>
                <th className="p-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-auto p-1"
                    disabled={cell.boundUnitId === null || cell.location.validationStatus !== 'verified'}
                    aria-label={`${m.locate} ${cell.location.sheetName} ${cell.value.address}`}
                    onClick={() => onSelect({ id: cell.id, kind: 'cell', text: cell.text ?? '', location: cell.location })}
                  >
                    {cell.value.address}
                  </Button>
                  {cell.boundUnitId === null && <span>{m.unbound}</span>}
                </th>
                <td className="max-w-64 whitespace-pre-wrap break-words p-1">{cell.text === '' ? m.empty : (cell.text ?? m.missing)}</td>
                {table.format === 'xlsx' && (
                  <>
                    <td className="max-w-64 whitespace-pre-wrap break-all p-1">{cell.value.formula ?? '—'}</td>
                    <td className="p-1">{cell.value.mergeRange ?? '—'}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {table.csv && (
        <details>
          <summary>{m.rawText}</summary>
          <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-xs" data-testid="controlled-original-csv-text">
            {table.csv.originalText}
          </pre>
        </details>
      )}
      <div className="flex flex-wrap gap-2">
        <span>
          {cells.length ? page * 100 + 1 : 0}–{Math.min((page + 1) * 100, cells.length)} / {cells.length}
        </span>
        <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => setPage((page) => page - 1)}>
          {m.previous}
        </Button>
        <Button size="sm" variant="secondary" disabled={(page + 1) * 100 >= cells.length} onClick={() => setPage((page) => page + 1)}>
          {m.next}
        </Button>
      </div>
      {!!table.unlocatedCells.length && (
        <details>
          <summary>
            {m.unlocated}: {table.unlocatedCells.length}
          </summary>
          <div className="max-h-36 overflow-auto">
            {table.unlocatedCells.slice(unlocatedPage * 100, (unlocatedPage + 1) * 100).map((cell) => (
              <p key={cell.key} className="whitespace-pre-wrap break-words">
                {cell.value.address} · {cell.text ?? m.missing} · {cell.value.formula ?? '—'} · {cell.issues.join(' · ')}
              </p>
            ))}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={unlocatedPage === 0} onClick={() => setUnlocatedPage((page) => page - 1)}>
              {m.previous}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={(unlocatedPage + 1) * 100 >= table.unlocatedCells.length}
              onClick={() => setUnlocatedPage((page) => page + 1)}
            >
              {m.next}
            </Button>
          </div>
        </details>
      )}
    </div>
  )
}
