import assert from 'node:assert/strict'
import test from 'node:test'

import type { QueueRow } from './queueModel'
import {
  aggregateResourceUsage,
  extractRunLogs,
  formatBugReport,
  formatGpuSummary,
  formatMemoryBytes,
  parseSessionLogs,
  pickArchivedSession,
  resolveCrashReport,
  resolveErrorDetail,
} from './runDetail'

const GIB = 1024 ** 3

function makeRow(overrides: Partial<QueueRow> = {}): QueueRow {
  return {
    id: 'run-42',
    kind: 'generation',
    name: 'TripoSG',
    status: 'error',
    paused: false,
    modelId: 'triposg/generate',
    workflowId: null,
    opId: null,
    inputs: { image: 'cat.png' },
    params: { steps: 30, remesh: 'quad', hf_token: 'hf_secret_123' },
    inputImage: null,
    createdAt: Date.parse('2026-12-09T10:00:00.000Z') / 1000,
    startedAt: Date.parse('2026-12-09T10:00:01.000Z') / 1000,
    endedAt: Date.parse('2026-12-09T10:00:15.000Z') / 1000,
    steps: [
      { name: 'Loading TripoSG…', status: 'done', started_at: Date.parse('2026-12-09T10:00:01.000Z') / 1000, ended_at: Date.parse('2026-12-09T10:00:05.000Z') / 1000 },
      { name: 'Sampling 12/30', status: 'error', started_at: Date.parse('2026-12-09T10:00:05.000Z') / 1000, ended_at: Date.parse('2026-12-09T10:00:15.000Z') / 1000 },
    ],
    current: null,
    outputPath: null,
    error: 'RuntimeError: CUDA out of memory',
    errorDetail: {
      type: 'ExtensionCrashError',
      message: 'Subprocess died during generation (exit code signal 9).',
      step: 'Sampling 12/30',
      traceback: 'Traceback...\nExtensionCrashError: Subprocess died',
    },
    crashReport: {
      model_id: 'triposg/generate',
      phase: 'during generation',
      exit_code: 'signal 9',
      likely_cause: 'the GPU ran out of memory (VRAM).',
      stderr_tail: ['torch.cuda.OutOfMemoryError: CUDA out of memory'],
    },
    resourceUsage: {
      peak_ram_bytes: 12 * GIB,
      peak_vram_bytes: 22.5 * GIB,
    },
    live: false,
    ...overrides,
  }
}

test('parseSessionLogs parses timestamps, levels, and multiline continuation lines', () => {
  const raw = [
    '[2026-12-09T10:00:01.100Z] [RUNTIME] [ExtensionProcess] started',
    '[2026-12-09T10:00:14.500Z] [RUNTIME] Traceback (most recent call last):',
    '  File "gen.py", line 12, in generate',
    'RuntimeError: boom',
  ].join('\n')
  const entries = parseSessionLogs(raw, 'runtime.log')
  assert.equal(entries.length, 2)
  assert.equal(entries[0].level, 'RUNTIME')
  assert.equal(entries[0].message, '[ExtensionProcess] started')
  assert.match(entries[1].message, /Traceback[\s\S]*RuntimeError: boom/)
})

test('extractRunLogs filters to the run time window, deduplicates errors.log mirrors, and keeps tail', () => {
  const runtime = [
    '[2026-12-09T09:50:00.000Z] [RUNTIME] unrelated earlier run',
    '[2026-12-09T10:00:02.000Z] [RUNTIME] loading weights',
    '[2026-12-09T10:00:14.000Z] [RUNTIME] RuntimeError: CUDA out of memory',
    '[2026-12-09T10:05:00.000Z] [RUNTIME] unrelated later run',
  ].join('\n')
  const errors = '[2026-12-09T10:00:14.000Z] [RUNTIME] RuntimeError: CUDA out of memory\n'
  const modly = '[2026-12-09T10:00:25.000Z] [INFO] cleanup for run-42 finished\n'

  const row = makeRow()
  const extracted = extractRunLogs(
    { 'runtime.log': runtime, 'errors.log': errors, 'modly.log': modly },
    { id: row.id, createdAt: row.createdAt, startedAt: row.startedAt, endedAt: row.endedAt },
  )
  // Deduplicated the mirrored CUDA OOM line, kept the line mentioning run-42, dropped unrelated ones.
  assert.equal(extracted.lines.length, 3)
  assert.equal(extracted.truncated, 0)
  assert.equal(extracted.lines[0].message, 'loading weights')
  assert.equal(extracted.lines[1].message, 'RuntimeError: CUDA out of memory')
  assert.match(extracted.lines[2].message, /run-42/)

  const capped = extractRunLogs(
    { 'runtime.log': runtime, 'errors.log': errors, 'modly.log': modly },
    { id: row.id, createdAt: row.createdAt, startedAt: row.startedAt, endedAt: row.endedAt },
    { maxLines: 2 },
  )
  assert.equal(capped.lines.length, 2)
  assert.equal(capped.truncated, 1)
  assert.equal(capped.lines[0].message, 'RuntimeError: CUDA out of memory')
})

test('pickArchivedSession chooses the earliest archive created at or after the run', () => {
  const runSec = Date.parse('2026-12-09T10:00:00Z') / 1000
  const sessions = ['2026-12-09T15-00-00', '2026-12-09T11-30-00', '2026-12-09T09-00-00']
  assert.equal(pickArchivedSession(runSec, sessions), '2026-12-09T11-30-00')
  assert.equal(pickArchivedSession(Date.parse('2026-12-09T16:00:00Z') / 1000, sessions), null)
})

test('resolveErrorDetail and resolveCrashReport fall back cleanly for legacy records', () => {
  const legacyDeath = [
    '[triposg/generate] Subprocess died during generation (exit code signal 9).',
    '',
    'Likely cause: the GPU ran out of memory (VRAM).',
    '',
    'Last output from the extension:',
    '  CUDA out of memory',
  ].join('\n')

  const row = makeRow({ error: legacyDeath, errorDetail: null, crashReport: null })
  const detail = resolveErrorDetail(row)
  assert.equal(detail?.step, 'Sampling 12/30')
  assert.match(detail?.message ?? '', /Subprocess died during generation/)

  const crash = resolveCrashReport(row)
  assert.equal(crash?.model_id, 'triposg/generate')
  assert.equal(crash?.phase, 'during generation')
  assert.equal(crash?.exit_code, 'signal 9')
  assert.equal(crash?.likely_cause, 'the GPU ran out of memory (VRAM).')
  assert.deepEqual(crash?.stderr_tail, ['CUDA out of memory'])

  const tbRow = makeRow({
    error: 'Traceback (most recent call last):\n  File "a.py", line 1\nValueError: bad mesh',
    errorDetail: null,
    crashReport: null,
  })
  const tbDetail = resolveErrorDetail(tbRow)
  assert.equal(tbDetail?.type, 'ValueError')
  assert.equal(tbDetail?.message, 'bad mesh')
  assert.equal(tbDetail?.step, 'Sampling 12/30')
})

test('aggregateResourceUsage merges peaks across parent workflow and child generations', () => {
  const merged = aggregateResourceUsage(
    { resourceUsage: { peak_ram_bytes: 8 * GIB, peak_vram_bytes: null } },
    [
      { resourceUsage: { peak_ram_bytes: 10 * GIB, peak_vram_bytes: 6 * GIB } },
      { resourceUsage: { peak_ram_bytes: 9 * GIB, peak_vram_bytes: 14 * GIB } },
    ],
  )
  assert.deepEqual(merged, { peak_ram_bytes: 10 * GIB, peak_vram_bytes: 14 * GIB })
  assert.equal(aggregateResourceUsage({ resourceUsage: null }, []), null)
})

test('formatBugReport produces a complete, redacted, paste-ready report', () => {
  const row = makeRow()
  const logs = parseSessionLogs(
    '[2026-12-09T10:00:14.000Z] [RUNTIME] CUDA out of memory',
    'runtime.log',
  )
  const report = formatBugReport({
    row,
    appVersion: '0.5.2',
    platform: 'linux',
    arch: 'x64',
    gpu: { accelerator: 'cuda', sm: 89, cudaVersion: 126 },
    gpuMemory: { name: 'NVIDIA GeForce RTX 4090', total: 24 * GIB, used: 22 * GIB, available: 2 * GIB },
    logs,
  })

  assert.match(report, /Modly 0\.5\.2 \(linux\/x64\)/)
  assert.match(report, /NVIDIA GeForce RTX 4090 \(24\.0 GB VRAM, CUDA 12\.6, SM 89\)/)
  assert.match(report, /TripoSG \(`triposg\/generate`\)/)
  assert.match(report, /\*\*Failing step:\*\* Sampling 12\/30/)
  assert.match(report, /Peak VRAM 22\.5 GB · Peak RAM 12\.0 GB/)
  assert.match(report, /"steps": 30/)
  assert.match(report, /"hf_token": "\[redacted\]"/)
  assert.doesNotMatch(report, /hf_secret_123/)
  assert.match(report, /2\. Sampling 12\/30 — Failed \(10s\) ← failed/)
  assert.match(report, /#### Extension Crash Report/)
  assert.match(report, /#### Run Logs/)
  assert.match(report, /CUDA out of memory/)
})

test('formatMemoryBytes and formatGpuSummary cover all platforms', () => {
  assert.equal(formatMemoryBytes(null), '—')
  assert.equal(formatMemoryBytes(512 * 1024 ** 2), '512 MB')
  assert.equal(formatMemoryBytes(8.5 * GIB), '8.5 GB')
  assert.equal(
    formatGpuSummary({ accelerator: 'mps', sm: 0, cudaVersion: 0 }, null, { total: 32 * GIB, used: 12 * GIB, available: 20 * GIB }),
    'Apple Silicon (MPS, 32.0 GB unified)',
  )
  assert.equal(
    formatGpuSummary({ accelerator: 'rocm', sm: 0, cudaVersion: 0, gfxTarget: 'gfx1200' }, null, null),
    'AMD GPU (gfx1200, ROCm)',
  )
  assert.equal(
    formatGpuSummary({ accelerator: 'cpu', sm: 0, cudaVersion: 0 }, null, null),
    'CPU only (no GPU detected)',
  )
})
