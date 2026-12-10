import test from 'node:test'
import assert from 'node:assert/strict'
import {
  countChecksByStatus,
  parsePrintabilityReport,
  primaryPrintabilityFix,
  printabilityHeadline,
} from './printability'

const PASSING_PAYLOAD = {
  status: 'pass',
  printable: true,
  estimated_min_wall_mm: 3.4,
  overhang_area_mm2: 0,
  overhang_percent: 0,
  checks: [
    { id: 'watertight', label: 'Watertight', status: 'pass', summary: 'Closed solid.', fix: null },
    { id: 'manifold', label: 'Manifold', status: 'pass', summary: 'No non-manifold edges.', fix: null },
  ],
}

test('parsePrintabilityReport parses a valid passing report', () => {
  const report = parsePrintabilityReport(PASSING_PAYLOAD)
  assert.ok(report)
  assert.equal(report.status, 'pass')
  assert.equal(report.printable, true)
  assert.equal(report.estimatedMinWallMm, 3.4)
  assert.equal(report.hasFixableIssues, false)
  assert.equal(primaryPrintabilityFix(report), null)
  assert.deepEqual(printabilityHeadline(report), {
    status: 'pass',
    title: 'Ready to print',
    detail: 'All 2 checks passed.',
  })
})

test('parsePrintabilityReport surfaces failing fixable issues and chooses the failing fix first', () => {
  const report = parsePrintabilityReport({
    status: 'fail',
    printable: false,
    estimated_min_wall_mm: null,
    overhang_area_mm2: 42.5,
    overhang_percent: 9.2,
    checks: [
      {
        id: 'loose_parts',
        label: 'Loose parts',
        status: 'warn',
        summary: '2 shells.',
        fix: null,
      },
      {
        id: 'watertight',
        label: 'Watertight',
        status: 'fail',
        summary: '1 open hole.',
        fix: { op: 'repair_mesh', params: { fill_holes: true } },
      },
    ],
  })
  assert.ok(report)
  assert.equal(report.status, 'fail')
  assert.equal(report.printable, false)
  assert.equal(report.estimatedMinWallMm, null)
  assert.equal(report.hasFixableIssues, true)
  assert.deepEqual(countChecksByStatus(report.checks), { pass: 0, warn: 1, fail: 1 })
  assert.deepEqual(primaryPrintabilityFix(report), { op: 'repair_mesh', params: { fill_holes: true } })
  assert.equal(printabilityHeadline(report).title, 'Not printable yet')
  assert.match(printabilityHeadline(report).detail, /1 issue/)
})

test('parsePrintabilityReport handles warning-only reports cleanly', () => {
  const report = parsePrintabilityReport({
    status: 'warn',
    printable: true,
    estimated_min_wall_mm: 1.0,
    overhang_area_mm2: 120,
    overhang_percent: 18,
    checks: [
      { id: 'overhangs', label: 'Overhangs', status: 'warn', summary: 'Needs supports.', fix: null },
      { id: 'wall_thickness', label: 'Wall thickness', status: 'warn', summary: 'Thin wall.', fix: null },
    ],
  })
  assert.ok(report)
  assert.equal(report.hasFixableIssues, false)
  assert.deepEqual(printabilityHeadline(report), {
    status: 'warn',
    title: 'Printable with warnings',
    detail: '2 warnings — review before slicing.',
  })
})

test('parsePrintabilityReport rejects malformed payloads', () => {
  assert.equal(parsePrintabilityReport(null), null)
  assert.equal(parsePrintabilityReport({ status: 'bogus', checks: [] }), null)
  assert.equal(parsePrintabilityReport({ status: 'pass', checks: 'not-an-array' }), null)
  assert.equal(parsePrintabilityReport({ status: 'pass', checks: [{ id: 'x', label: 'X', status: 'bad' }] }), null)
})
