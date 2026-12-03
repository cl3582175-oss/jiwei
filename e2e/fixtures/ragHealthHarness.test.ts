import JSZip from 'jszip'
import { extractRawText } from 'mammoth'
import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { createHealthWorkspace, healthEnvironment, stagePrivateHealthFile } from './knowledgeHealthAssets'
import { llamaRuntimePath, realManifestPath, speechRuntimePath } from './externalResourcePaths'

describe('knowledge health workspace ownership', () => {
  it('generates repeatable formats and cleans only its own directory', async () => {
    const first = await createHealthWorkspace(process.env.JIWEI_HEALTH_FFMPEG),
      second = await createHealthWorkspace(process.env.JIWEI_HEALTH_FFMPEG)
    try {
      expect(first.directory.split('/').pop()).toMatch(/^rag-health-/)
      expect(readFileSync(first.files.markdown)).toEqual(readFileSync(second.files.markdown))
      expect(readFileSync(first.files.pdf)).toEqual(readFileSync(second.files.pdf))
      expect(first.formats.manifest).toEqual(second.formats.manifest)
      await first.cleanup()
      expect(existsSync(first.directory)).toBe(false)
      expect(existsSync(second.files.markdown)).toBe(true)
      await first.cleanup()
    } finally {
      await first.cleanup()
      await second.cleanup()
    }
  })
  it('generates valid Chinese DOCX, formula/merge XLSX, scan and timed media boundary inputs', async () => {
    const workspace = await createHealthWorkspace()
    try {
      const formats = workspace.formats.files
      const doc = await extractRawText({ buffer: readFileSync(formats['中文表格.docx']) })
      expect(doc.value).toContain('XJ-TAIL-250')
      expect(doc.value).toContain('安全联锁未恢复')
      const workbook = await JSZip.loadAsync(readFileSync(formats['boundary.xlsx']))
      const sheet = await workbook.file('xl/worksheets/sheet1.xml')!.async('string')
      expect(sheet).toContain('mergeCell ref="A1:C1"')
      expect(sheet).toContain('<c r="A250" t="inlineStr"><is><t>XJ-TAIL-250</t>')
      expect(sheet).toContain('<f>SUM(B3:B301)</f><v>2686</v>')
      expect(sheet).toContain('<c r="B303"><f>NOW()</f></c>')
      expect(readFileSync(formats['tone.wav']).subarray(0, 4).toString()).toBe('RIFF')
      expect(readFileSync(formats['scan.pdf']).toString('latin1')).toContain('/Subtype /Image')
      expect(workspace.formats.manifest.files).toHaveLength(17)
      expect(workspace.formats.manifest.qualityGoldState).toBe('not_human_reviewed')
    } finally {
      await workspace.cleanup()
    }
  })
  it('reports an explicitly requested missing media tool as a failure', async () => {
    await expect(createHealthWorkspace('/RAG_HEALTH_MISSING_FFMPEG')).rejects.toThrow('ENOENT')
  })
  it('removes provider, renderer and model cache overrides from inherited environment', () => {
    const env = healthEnvironment('/isolated', {
      PATH: '/bin',
      JIWEI_IMPORT_PROVIDERS_FROM: '/private',
      JIWEI_TEST_MODEL_CACHE_ROOT: '/private',
      JIWEI_RAG_APP_OUT: '/other',
      ELECTRON_RENDERER_URL: 'http://remote',
      NODE_OPTIONS: '--require /private'
    })
    expect(env.PATH).toBe('/bin')
    expect(env.JIWEI_IMPORT_PROVIDERS_FROM).toBeUndefined()
    expect(env.NODE_OPTIONS).toBeUndefined()
    expect(env.ELECTRON_RENDERER_URL).toBeUndefined()
    expect(env.JIWEI_TEST_MODEL_CACHE_ROOT).toBe('/isolated/model-appdata')
  })
  it('passes only an explicitly enabled local projection fixture into the isolated process', async () => {
    const workspace = await createHealthWorkspace()
    try {
      const model = join(workspace.directory, 'source-cache', 'jiwei-models', 'embeddinggemma-2-Q8_0.gguf'),
        runtime = join(workspace.directory, 'exported-runtime'),
        inherited = {
          JIWEI_TEST_MODEL_CACHE_ROOT: join(workspace.directory, 'source-cache'),
          JIWEI_TEST_LLAMA_RUNTIME_DIR: runtime
        }
      mkdirSync(join(workspace.directory, 'source-cache', 'jiwei-models'), { recursive: true })
      mkdirSync(runtime)
      writeFileSync(model, 'model fixture locator')
      const optIn = { ...inherited, JIWEI_PROJECTION_MODEL_TEST: '1' }
      expect(healthEnvironment(workspace.directory, optIn).JIWEI_TEST_PROJECTION_RUNTIME).toBeUndefined()
      writeFileSync(join(runtime, 'llama-server'), 'runtime fixture locator')
      expect(healthEnvironment(workspace.directory, inherited).JIWEI_TEST_PROJECTION_RUNTIME).toBeUndefined()
      expect(healthEnvironment(workspace.directory, optIn)).toMatchObject({
        JIWEI_TEST_PROJECTION_MODEL: model,
        JIWEI_TEST_PROJECTION_RUNTIME: runtime,
        JIWEI_TEST_MODEL_CACHE_ROOT: join(workspace.directory, 'model-appdata')
      })
      const portable = {
        JIWEI_PROJECTION_MODEL_TEST: '1',
        JIWEI_TEST_MODEL_CACHE_ROOT: inherited.JIWEI_TEST_MODEL_CACHE_ROOT,
        JIWEI_E2E_LLAMA_RUNTIME: runtime,
        JIWEI_E2E_REAL_FIXTURES: join(workspace.directory, 'frozen'),
        JIWEI_E2E_SPEECH_RUNTIME: join(workspace.directory, 'speech')
      }
      expect(healthEnvironment(workspace.directory, portable)).toMatchObject({
        JIWEI_E2E_LLAMA_RUNTIME: runtime,
        JIWEI_TEST_PROJECTION_MODEL: model,
        JIWEI_TEST_PROJECTION_RUNTIME: runtime
      })
      expect(realManifestPath(workspace.directory, portable)).toBe(join(portable.JIWEI_E2E_REAL_FIXTURES, 'real-manifest.json'))
      expect(speechRuntimePath(workspace.directory, portable)).toBe(portable.JIWEI_E2E_SPEECH_RUNTIME)
      const installed = join(inherited.JIWEI_TEST_MODEL_CACHE_ROOT, 'jiwei-models', 'llama-b11491')
      mkdirSync(installed)
      writeFileSync(join(installed, 'llama-server'), 'installed fixture locator')
      expect(llamaRuntimePath(workspace.directory, { JIWEI_TEST_MODEL_CACHE_ROOT: inherited.JIWEI_TEST_MODEL_CACHE_ROOT })).toBe(installed)
      expect(llamaRuntimePath(workspace.directory, portable)).toBe(runtime)
    } finally {
      await workspace.cleanup()
    }
  })
  it('stages relative authorized copies by hash without following originalPath', async () => {
    const workspace = await createHealthWorkspace()
    try {
      const bytes = readFileSync(workspace.files.markdown)
      const manifest = join(workspace.directory, 'manifest.json')
      writeFileSync(
        manifest,
        JSON.stringify({
          files: [
            {
              fixturePath: 'inputs/健康检查.md',
              originalPath: '/must-not-read',
              sha256: createHash('sha256').update(bytes).digest('hex'),
              bytes: bytes.length,
              origin: 'user-authorized-real-file'
            }
          ]
        })
      )
      const staged = await stagePrivateHealthFile(workspace.directory, manifest)
      expect(staged).not.toBe(workspace.files.markdown)
      expect(readFileSync(staged)).toEqual(bytes)
      expect(readFileSync(workspace.files.markdown)).toEqual(bytes)
    } finally {
      await workspace.cleanup()
    }
  })
  it('selects an explicit real-fixture path only when it belongs to the manifest', async () => {
    const workspace = await createHealthWorkspace()
    try {
      const manifest = join(workspace.directory, 'manifest.json')
      const markdown = readFileSync(workspace.files.markdown)
      const pdf = readFileSync(workspace.files.pdf)
      writeFileSync(
        manifest,
        JSON.stringify({
          files: [
            {
              fixturePath: 'inputs/健康检查.md',
              sha256: createHash('sha256').update(markdown).digest('hex'),
              bytes: markdown.length,
              origin: 'user-authorized-real-file'
            },
            {
              fixturePath: 'inputs/health.pdf',
              sha256: createHash('sha256').update(pdf).digest('hex'),
              bytes: pdf.length,
              origin: 'user-authorized-real-file'
            }
          ]
        })
      )
      const selected = await stagePrivateHealthFile(workspace.directory, manifest, workspace.files.pdf)
      expect(readFileSync(selected)).toEqual(pdf)
      expect(selected).not.toBe(workspace.files.pdf)
      await expect(stagePrivateHealthFile(workspace.directory, manifest, workspace.files.csv)).rejects.toThrow('manifest entry')
    } finally {
      await workspace.cleanup()
    }
  })
  it('binds a relocated frozen file by its manifest, byte length and digest', async () => {
    const workspace = await createHealthWorkspace()
    try {
      const manifest = join(workspace.directory, 'real-manifest.json'),
        relocated = join(workspace.directory, 'real', 'archived.pdf'),
        bytes = readFileSync(workspace.files.pdf),
        entry = {
          fixturePath: '/old/frozen/real/archived.pdf',
          bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          origin: 'user-authorized-real-file'
        }
      mkdirSync(join(workspace.directory, 'real'))
      writeFileSync(relocated, bytes)
      writeFileSync(manifest, JSON.stringify({ files: [entry] }))
      expect(readFileSync(await stagePrivateHealthFile(workspace.directory, manifest, relocated))).toEqual(bytes)
      expect(readFileSync(await stagePrivateHealthFile(workspace.directory, manifest, 0))).toEqual(bytes)
      await expect(
        stagePrivateHealthFile(workspace.directory, manifest, join(workspace.directory, 'other', 'archived.pdf'))
      ).rejects.toThrow('manifest entry')
      writeFileSync(manifest, JSON.stringify({ files: [entry, { ...entry, fixturePath: '/different/real/archived.pdf' }] }))
      await expect(stagePrivateHealthFile(workspace.directory, manifest, relocated)).rejects.toThrow('manifest entry')
      writeFileSync(manifest, JSON.stringify({ files: [entry] }))
      writeFileSync(relocated, Buffer.alloc(bytes.length))
      await expect(stagePrivateHealthFile(workspace.directory, manifest, relocated)).rejects.toThrow('mismatch')
    } finally {
      await workspace.cleanup()
    }
  })
  it('requires explicit private manifest and refuses changed bytes', async () => {
    const workspace = await createHealthWorkspace()
    try {
      await expect(stagePrivateHealthFile(workspace.directory, undefined)).rejects.toThrow('manifest')
      const manifest = join(workspace.directory, 'manifest.json')
      writeFileSync(
        manifest,
        JSON.stringify({
          files: [{ fixturePath: workspace.files.markdown, sha256: '0'.repeat(64), bytes: 1, origin: 'user-authorized-real-file' }]
        })
      )
      await expect(stagePrivateHealthFile(workspace.directory, manifest)).rejects.toThrow('mismatch')
    } finally {
      await workspace.cleanup()
    }
  })
})
