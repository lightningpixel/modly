import assert from 'node:assert/strict'
import test from 'node:test'

import {
  LOW_DISK_SPACE_BYTES,
  evaluateSystemStatus,
  formatGpuMetric,
  formatStorageBytes,
  type SystemStatusSnapshot,
} from './systemStatus'

const GIB = 1024 ** 3

function healthySnapshot(overrides: Partial<SystemStatusSnapshot> = {}): SystemStatusSnapshot {
  return {
    gpu: { accelerator: 'cuda', sm: 89, cudaVersion: 126 },
    gpuMemory: { name: 'NVIDIA GeForce RTX 4090', total: 24 * GIB, used: 2 * GIB, available: 22 * GIB },
    systemMemory: { total: 64 * GIB, used: 16 * GIB, available: 48 * GIB },
    backendStatus: 'ready',
    backendError: null,
    backendHealthy: true,
    extensions: [
      { id: 'triposg', name: 'TripoSG', type: 'model', nodes: [{ id: 'generate', hfRepo: 'VAST-AI/TripoSG' }] },
      { id: 'mesh-repair', name: 'Mesh Repair', type: 'process', nodes: [{ id: 'repair' }] },
    ],
    extensionErrors: {},
    installedModelCount: 1,
    totalModelCount: 1,
    modelsDiskSpace: { path: '/data/models', free: 120 * GIB, total: 500 * GIB },
    ...overrides,
  }
}

test('healthy setup shows everything green with no problems', () => {
  const report = evaluateSystemStatus(healthySnapshot())
  assert.equal(report.overall, 'ok')
  assert.equal(report.headline, 'Ready to generate')
  assert.equal(report.problems.length, 0)
  assert.ok(report.metrics.every((m) => m.tone === 'ok'))
  assert.equal(report.metrics[0].value, 'NVIDIA GeForce RTX 4090')
  assert.equal(report.metrics[0].detail, '24.0 GB VRAM · CUDA 12.6')
  assert.equal(report.metrics[1].value, 'Running')
  assert.equal(report.metrics[2].value, '1 model ready')
  assert.equal(report.metrics[3].value, '120 GB free')
})

test('fresh install with no model shows "No model installed" with button opening Extensions page', () => {
  const report = evaluateSystemStatus(healthySnapshot({
    extensions: [],
    installedModelCount: 0,
    totalModelCount: 0,
  }))
  assert.equal(report.overall, 'error')
  const problem = report.problems.find((p) => p.id === 'no-model')
  assert.ok(problem)
  assert.equal(problem?.title, 'No model installed')
  assert.deepEqual(problem?.action, { kind: 'navigate', page: 'models', label: 'Open Extensions' })
  const modelsMetric = report.metrics.find((m) => m.id === 'models')
  assert.equal(modelsMetric?.tone, 'error')
  assert.equal(modelsMetric?.value, 'No model installed')
})

test('extension errors from GET /extensions/errors link straight to the failing extension', () => {
  const report = evaluateSystemStatus(healthySnapshot({
    extensionErrors: {
      'triposg/generate': 'ImportError: No module named torch\nTraceback...',
    },
  }))
  assert.equal(report.overall, 'error')
  const problem = report.problems.find((p) => p.id === 'ext-error:triposg/generate')
  assert.ok(problem)
  assert.equal(problem?.title, 'Extension error: TripoSG')
  assert.equal(problem?.detail, 'ImportError: No module named torch')
  assert.deepEqual(problem?.action, {
    kind: 'navigate',
    page: 'models',
    params: { extension: 'triposg' },
    label: 'Fix in Extensions',
  })
})

test('corrupted extension is deduplicated against GET /extensions/errors', () => {
  const report = evaluateSystemStatus(healthySnapshot({
    extensions: [
      { id: 'broken', name: 'Broken Ext', type: 'model', corrupted: true, manifestError: 'incomplete', nodes: [] },
    ],
    extensionErrors: {
      broken: 'Setup failed',
    },
  }))
  assert.equal(report.problems.filter((p) => p.id.includes('broken')).length, 1)

  const withoutApiErr = evaluateSystemStatus(healthySnapshot({
    extensions: [
      { id: 'broken', name: 'Broken Ext', type: 'model', corrupted: true, manifestError: 'incomplete', nodes: [] },
    ],
  }))
  const corruptedProblem = withoutApiErr.problems.find((p) => p.id === 'ext-corrupted:broken')
  assert.ok(corruptedProblem)
  assert.match(corruptedProblem?.detail ?? '', /did not finish/i)
})

test('backend down or unhealthy reports an error with restart action', () => {
  const crashed = evaluateSystemStatus(healthySnapshot({
    backendStatus: 'error',
    backendError: 'FastAPI exited with code 1',
  }))
  assert.equal(crashed.overall, 'error')
  const problem = crashed.problems.find((p) => p.id === 'backend-down')
  assert.ok(problem)
  assert.equal(problem?.title, 'Backend is down')
  assert.equal(problem?.detail, 'FastAPI exited with code 1')
  assert.deepEqual(problem?.action, { kind: 'restart-backend', label: 'Restart backend' })

  const failedHealth = evaluateSystemStatus(healthySnapshot({
    backendStatus: 'ready',
    backendHealthy: false,
  }))
  assert.equal(failedHealth.overall, 'error')
  assert.ok(failedHealth.problems.some((p) => p.id === 'backend-down'))

  const starting = evaluateSystemStatus(healthySnapshot({
    backendStatus: 'starting',
    backendHealthy: null,
  }))
  assert.equal(starting.overall, 'loading')
  assert.equal(starting.problems.length, 0)
})

test('CPU-only machine and low disk space produce actionable warnings sorted after errors', () => {
  const report = evaluateSystemStatus(healthySnapshot({
    gpu: { accelerator: 'cpu', sm: 0, cudaVersion: 0 },
    gpuMemory: null,
    modelsDiskSpace: { path: '/small/models', free: LOW_DISK_SPACE_BYTES - 1, total: 50 * GIB },
    installedModelCount: 0,
  }))
  assert.equal(report.overall, 'error')
  assert.equal(report.problems[0].severity, 'error')
  assert.equal(report.problems[0].id, 'no-model')
  const warnIds = report.problems.filter((p) => p.severity === 'warning').map((p) => p.id)
  assert.deepEqual(warnIds, ['no-gpu', 'low-disk'])
  const lowDisk = report.problems.find((p) => p.id === 'low-disk')
  assert.deepEqual(lowDisk?.action, {
    kind: 'navigate',
    page: 'settings',
    params: { section: 'storage' },
    label: 'Storage settings',
  })
})

test('formatGpuMetric covers Apple Silicon MPS, AMD ROCm, and storage formatting', () => {
  const mps = formatGpuMetric(
    { accelerator: 'mps', sm: 0, cudaVersion: 0 },
    null,
    { total: 32 * GIB, used: 10 * GIB, available: 22 * GIB },
  )
  assert.equal(mps.tone, 'ok')
  assert.equal(mps.value, 'Apple Silicon (MPS)')
  assert.equal(mps.detail, '32.0 GB unified')

  const rocm = formatGpuMetric({ accelerator: 'rocm', sm: 0, cudaVersion: 0, gfxTarget: 'gfx1200' }, null, null)
  assert.equal(rocm.tone, 'ok')
  assert.equal(rocm.value, 'AMD GPU (gfx1200)')
  assert.equal(rocm.detail, 'ROCm')

  assert.equal(formatStorageBytes(0), '0 MB')
  assert.equal(formatStorageBytes(512 * 1024 ** 2), '512 MB')
  assert.equal(formatStorageBytes(12.5 * GIB), '12.5 GB')
  assert.equal(formatStorageBytes(1.5 * 1024 ** 4), '1.5 TB')
})
