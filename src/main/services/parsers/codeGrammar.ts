/** Approved frozen grammars. Extension data never selects an arbitrary module or file. */
export const CODE_CORE_VERSION = '0.26.0'
export const CODE_LANGUAGES = ['python', 'javascript', 'typescript', 'tsx'] as const
export type CodeLanguage = (typeof CODE_LANGUAGES)[number]
export const CODE_GRAMMARS = {
  python: ['tree-sitter-python', '0.25.0'],
  javascript: ['tree-sitter-javascript', '0.25.0'],
  typescript: ['tree-sitter-typescript', '0.23.2'],
  tsx: ['tree-sitter-typescript', '0.23.2']
} as const
export const CODE_LANGUAGE_BY_EXTENSION: Readonly<Record<string, CodeLanguage | undefined>> = {
  py: 'python',
  js: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'tsx'
}
