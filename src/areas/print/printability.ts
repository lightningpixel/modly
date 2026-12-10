// Pure logic behind the Print page's printability check panel: parsing the
// backend check_printability response, summarizing go / warn / no-go status,
// and finding fixable issues. Kept free of React so node --test can load it.

export type PrintabilityStatus = 'pass' | 'warn' | 'fail'

export interface PrintabilityFix {
  op: string
  params: Record<string, unknown>
}

export interface PrintabilityCheckItem {
  id: string
  label: string
  status: PrintabilityStatus
  summary: string
  fix: PrintabilityFix | null
}

export interface PrintabilityReport {
  status: PrintabilityStatus
  printable: boolean
  estimatedMinWallMm: number | null
  overhangAreaMm2: number
  overhangPercent: number
  checks: PrintabilityCheckItem[]
  hasFixableIssues: boolean
}

const VALID_STATUSES = new Set<PrintabilityStatus>(['pass', 'warn', 'fail'])

function parseStatus(value: unknown): PrintabilityStatus | null {
  return typeof value === 'string' && VALID_STATUSES.has(value as PrintabilityStatus)
    ? (value as PrintabilityStatus)
    : null
}

function parseFix(value: unknown): PrintabilityFix | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as { op?: unknown; params?: unknown }
  if (typeof raw.op !== 'string' || !raw.op.trim()) return null
  const params = raw.params && typeof raw.params === 'object' && !Array.isArray(raw.params)
    ? { ...(raw.params as Record<string, unknown>) }
    : {}
  return { op: raw.op, params }
}

function parseCheckItem(value: unknown): PrintabilityCheckItem | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as {
    id?: unknown
    label?: unknown
    status?: unknown
    summary?: unknown
    fix?: unknown
  }
  const status = parseStatus(raw.status)
  if (typeof raw.id !== 'string' || !raw.id || typeof raw.label !== 'string' || !status) {
    return null
  }
  return {
    id: raw.id,
    label: raw.label,
    status,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    fix: parseFix(raw.fix),
  }
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** Parse POST /optimize/op/check_printability, returning null on invalid shape. */
export function parsePrintabilityReport(body: unknown): PrintabilityReport | null {
  if (!body || typeof body !== 'object') return null
  const raw = body as Record<string, unknown>
  const status = parseStatus(raw.status)
  if (!status || !Array.isArray(raw.checks)) return null

  const checks: PrintabilityCheckItem[] = []
  for (const item of raw.checks) {
    const parsed = parseCheckItem(item)
    if (!parsed) return null
    checks.push(parsed)
  }

  const wall = raw.estimated_min_wall_mm
  const estimatedMinWallMm = typeof wall === 'number' && Number.isFinite(wall) ? wall : null
  const hasFixableIssues = checks.some((c) => c.status !== 'pass' && c.fix !== null)

  return {
    status,
    printable: typeof raw.printable === 'boolean' ? raw.printable : status !== 'fail',
    estimatedMinWallMm,
    overhangAreaMm2: finiteOr(raw.overhang_area_mm2, 0),
    overhangPercent: finiteOr(raw.overhang_percent, 0),
    checks,
    hasFixableIssues,
  }
}

export function countChecksByStatus(
  checks: readonly PrintabilityCheckItem[],
): { pass: number; warn: number; fail: number } {
  const counts = { pass: 0, warn: 0, fail: 0 }
  for (const check of checks) counts[check.status] += 1
  return counts
}

/** First fixable failing/warning check (e.g. repair_mesh for holes or flipped normals). */
export function primaryPrintabilityFix(report: PrintabilityReport): PrintabilityFix | null {
  const failing = report.checks.find((c) => c.status === 'fail' && c.fix !== null)
  if (failing?.fix) return failing.fix
  const warning = report.checks.find((c) => c.status === 'warn' && c.fix !== null)
  return warning?.fix ?? null
}

/** Concise go / warn / no-go banner text for the Printability section. */
export function printabilityHeadline(report: PrintabilityReport): {
  status: PrintabilityStatus
  title: string
  detail: string
} {
  const counts = countChecksByStatus(report.checks)
  if (report.status === 'pass') {
    return {
      status: 'pass',
      title: 'Ready to print',
      detail: `All ${counts.pass} checks passed.`,
    }
  }
  if (report.status === 'warn') {
    return {
      status: 'warn',
      title: 'Printable with warnings',
      detail: `${counts.warn} warning${counts.warn === 1 ? '' : 's'} — review before slicing.`,
    }
  }
  return {
    status: 'fail',
    title: 'Not printable yet',
    detail: `${counts.fail} issue${counts.fail === 1 ? '' : 's'} must be fixed before slicing.`,
  }
}
