import type { CliResult } from './types'

/**
 * Text-mode rendering of a command's data: an aligned table for a listed page, `key: value`
 * lines for one object, and pretty JSON for anything else. Output is plain text with no color
 * or control characters, so it reads the same in a terminal, a pipe and an agent's tool output.
 */

/** The fields that hold a command's listed items, in the order they are looked for. */
const LIST_KEYS = ['documents', 'results', 'items', 'profiles', 'actions', 'groups'] as const

/** Default table columns, in display order, when `--fields` is not given. */
const COLUMN_PRIORITY = [
  'kind', 'id', 'documentId', 'displayName', 'name', 'documentName', 'summaryTitle', 'fileType', 'chunkIndex',
  'status', 'extractionStatus', 'summaryStatus', 'enabled', 'revision', 'indexGeneration', 'memberCount',
  'selectedProfile', 'score', 'startedAt', 'fileName'
]
/** Free-text columns: shown last and allowed to be wider. */
const TEXT_COLUMNS = ['snippet', 'content', 'text']
/** Columns allowed the wider text width when shortened. */
const WIDE_COLUMNS = [...TEXT_COLUMNS, 'prompt']
const MAX_COLUMNS = 7
const MIN_COLUMNS = 4
const CELL_WIDTH = 40
const TEXT_CELL_WIDTH = 80
/** Paging fields that the footer reports instead. */
const FOOTER_KEYS = new Set(['totalCount', 'nextCursor', 'truncated', 'nextCommand'])

type Item = Record<string, unknown>

const isObject = (value: unknown): value is Item => !!value && typeof value === 'object' && !Array.isArray(value)
const isScalar = (value: unknown): boolean => value === null || typeof value !== 'object'

/** Columns a terminal uses for one code point: 0 for combining marks, 2 for wide East Asian forms and emoji. */
const codePointWidth = (code: number): number => {
  if ((code >= 0x300 && code <= 0x36f) || (code >= 0x200b && code <= 0x200f) || code === 0xfe0f) return 0
  if (
    (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) || (code >= 0x1f300 && code <= 0x1f64f) || (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  ) return 2
  return 1
}

export const displayWidth = (value: string): number => {
  let width = 0
  for (const character of value) width += codePointWidth(character.codePointAt(0)!)
  return width
}

const pad = (value: string, width: number): string => value + ' '.repeat(Math.max(0, width - displayWidth(value)))

/** Cuts a value to at most `width` columns, marking the cut with `...`. */
const shorten = (value: string, width: number): string => {
  if (displayWidth(value) <= width) return value
  let result = ''
  let used = 0
  for (const character of value) {
    const next = codePointWidth(character.codePointAt(0)!)
    if (used + next > width - 3) break
    result += character
    used += next
  }
  return `${result}...`
}

/** Control characters (escape sequences included) would move the cursor or recolor a terminal. */
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

const formatValue = (value: unknown): string => {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n').replace(CONTROL, ' ')
  if (Array.isArray(value) && value.every((entry) => isScalar(entry))) return value.length ? value.map(formatValue).join(', ') : '(none)'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/** A long session value the app sends by reference, read with `sessions content`. */
const isContentReference = (value: unknown): value is { contentId: string; totalChars: number } =>
  isObject(value) && typeof value.contentId === 'string' && Number.isSafeInteger(value.totalChars)

const cell = (value: unknown): string =>
  isContentReference(value)
    ? `(${value.totalChars} characters; --json shows its contentId for sessions content)`
    : formatValue(value).replace(/\s*\n\s*/g, ' ')

/** An aligned table: a header of field names, then one line per item. */
export const renderTable = (items: readonly Item[], columns: readonly string[], shortenCells = false): string[] => {
  const rows = items.map((item) => columns.map((column) => {
    const value = cell(item[column])
    return shortenCells ? shorten(value, WIDE_COLUMNS.includes(column) ? TEXT_CELL_WIDTH : CELL_WIDTH) : value
  }))
  const widths = columns.map((column, index) => Math.max(displayWidth(column), ...rows.map((row) => displayWidth(row[index]!))))
  const line = (values: readonly string[]): string =>
    values.map((value, index) => (index === values.length - 1 ? value : pad(value, widths[index]!))).join('  ')
  return [line(columns), ...rows.map(line)]
}

/** The columns `--fields` asked for, the command's preferred columns, or the key columns present in the items. */
const columnsFor = (items: readonly Item[], explicit: boolean, preferred?: readonly string[]): string[] => {
  const present: string[] = []
  for (const item of items) for (const key of Object.keys(item)) if (!present.includes(key)) present.push(key)
  if (explicit) return present
  if (preferred) {
    return preferred.filter((key) => present.includes(key))
  }
  const scalar = present.filter((key) => items.every((item) => isScalar(item[key]) || (Array.isArray(item[key]) && (item[key] as unknown[]).every(isScalar))))
  const chosen = COLUMN_PRIORITY.filter((key) => scalar.includes(key)).slice(0, MAX_COLUMNS)
  for (const key of scalar) {
    if (chosen.length >= MIN_COLUMNS) break
    if (!chosen.includes(key) && !TEXT_COLUMNS.includes(key)) chosen.push(key)
  }
  return [...chosen, ...TEXT_COLUMNS.filter((key) => scalar.includes(key))]
}

/** Flattens nested objects into dotted keys; lists of objects are returned separately as tables. */
const flatten = (data: Item, prefix = '', lines: [string, string][] = [], tables: [string, Item[]][] = []) => {
  for (const [key, value] of Object.entries(data)) {
    const name = `${prefix}${key}`
    if (isObject(value) && Object.keys(value).length) flatten(value, `${name}.`, lines, tables)
    else if (Array.isArray(value) && value.length && value.every(isObject)) tables.push([name, value])
    else lines.push([name, formatValue(value)])
  }
  return { lines, tables }
}

const renderObject = (data: Item): string[] => {
  const { lines, tables } = flatten(data)
  const width = Math.max(0, ...lines.map(([key]) => key.length + 1))
  const indent = ' '.repeat(width + 2)
  const output = lines.map(([key, value]) => `${pad(`${key}:`, width)}  ${value.replace(/\n/g, `\n${indent}`)}`)
  for (const [key, items] of tables) {
    if (output.length) output.push('')
    output.push(`${key}:`, ...renderTable(items, columnsFor(items, false), true).map((line) => `  ${line}`))
  }
  return output
}

const listKey = (data: Item): string | undefined =>
  LIST_KEYS.find((key) => Array.isArray(data[key]) && (data[key] as unknown[]).every(isObject))

/** Paging: how many of the total are shown, and the command for the next page. Empty when there is nothing to add. */
const footer = (data: Item, shown: number): string[] => {
  const lines = typeof data.totalCount === 'number' ? [`Showing ${shown} of ${data.totalCount}.`] : []
  if (typeof data.nextCommand === 'string') lines.push(`Next: ${data.nextCommand}`)
  else if (data.truncated === true) lines.push('More may exist; refine the query to narrow them.')
  return lines
}

export interface TextOptions {
  /** `--fields` was given: show exactly those columns, in full. */
  fields?: boolean
  /** Print the result message after the data, as write commands do. */
  message?: boolean
}

/** Renders a successful result's data for text mode. */
export const renderText = (result: CliResult, options: TextOptions = {}): string => {
  const data = result.textData ?? result.data
  const trailer = options.message ? ['', result.message] : []
  if (!isObject(data)) return [JSON.stringify(data ?? null, null, 2), ...trailer].join('\n')
  const key = listKey(data)
  if (!key) {
    const lines = renderObject(data)
    return lines.length ? [...lines, ...trailer].join('\n') : result.message
  }
  const items = data[key] as Item[]
  // Context such as the snapshot or revision comes first, then the items, then paging.
  const rest = Object.fromEntries(Object.entries(data).filter(([name]) => name !== key && !FOOTER_KEYS.has(name)))
  const lines = Object.keys(rest).length ? [...renderObject(rest), ''] : []
  lines.push(...(items.length ? renderTable(items, columnsFor(items, !!options.fields, result.columns), !options.fields) : ['(no items)']))
  const closing = options.message ? [result.message] : footer(data, items.length)
  if (closing.length) lines.push('', ...closing)
  return lines.join('\n')
}
