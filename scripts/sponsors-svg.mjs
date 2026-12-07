#!/usr/bin/env node
// Builds the sponsor wall shown in the README: current GitHub sponsors in a
// first row, past sponsors smaller below. Writes sponsors-light.svg and
// sponsors-dark.svg (one per GitHub theme) into the given folder.
//
//   node scripts/sponsors-svg.mjs <output folder>
//
// Needs a GitHub token in SPONSORS_TOKEN or GITHUB_TOKEN. Private sponsorships
// are never requested (includePrivate: false), so only people who chose to
// sponsor publicly appear. Avatars are embedded in the SVG: GitHub does not
// load external images inside an SVG shown in a README.
//
// .github/workflows/sponsors.yml runs this every day and publishes the result
// on the `sponsors` branch.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAINTAINER = 'lightningpixel'

const WIDTH = 720
const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'Noto Sans', Helvetica, Arial, sans-serif"

// Colors from GitHub's own light and dark themes.
const THEMES = {
  light: { muted: '#59636e', ring: '#d1d9e0' },
  dark:  { muted: '#9198a1', ring: '#3d444d' },
}

// Current sponsors are shown bigger than past ones.
const CURRENT = { cell: 68, avatar: 56, height: 68 }
const PAST    = { cell: 42, avatar: 32, height: 42 }

const SPONSORSHIPS = `
  query ($login: String!, $activeOnly: Boolean!, $after: String) {
    user(login: $login) {
      sponsorshipsAsMaintainer(first: 100, after: $after, activeOnly: $activeOnly, includePrivate: false,
                               orderBy: { field: CREATED_AT, direction: ASC }) {
        pageInfo { hasNextPage endCursor }
        nodes {
          sponsorEntity {
            ... on User         { login avatarUrl(size: 128) }
            ... on Organization { login avatarUrl(size: 128) }
          }
        }
      }
    }
  }`

async function graphql(token, query, variables) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'modly-sponsors',
    },
    body: JSON.stringify({ query, variables }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body.errors) {
    const detail = body.errors?.map((e) => e.message).join('; ') || body.message || ''
    throw new Error(`GitHub GraphQL: HTTP ${res.status} ${detail}`)
  }
  return body.data
}

// Sponsors oldest first, each login once (someone who stopped and came back
// keeps their first place).
async function listSponsors(token, activeOnly) {
  const sponsors = new Map()
  let after = null
  do {
    const data = await graphql(token, SPONSORSHIPS, { login: MAINTAINER, activeOnly, after })
    const page = data.user.sponsorshipsAsMaintainer
    for (const { sponsorEntity } of page.nodes) {
      // A deleted account comes back as null.
      if (sponsorEntity?.login && !sponsors.has(sponsorEntity.login)) {
        sponsors.set(sponsorEntity.login, sponsorEntity)
      }
    }
    after = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null
  } while (after)
  return [...sponsors.values()]
}

async function embedAvatar(url) {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Avatar ${url}: HTTP ${res.status}`)
  const type = (res.headers.get('content-type') || 'image/png').split(';')[0]
  const data = Buffer.from(await res.arrayBuffer()).toString('base64')
  return `data:${type};base64,${data}`
}

function escapeXml(text) {
  return text.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c])
}

// Rows of round avatars, each row centered. Returns the SVG elements and the
// height used.
function grid(sponsors, size, top, theme) {
  const perRow = Math.max(1, Math.floor(WIDTH / size.cell))
  const parts = []
  sponsors.forEach((sponsor, i) => {
    const row = Math.floor(i / perRow)
    const inRow = Math.min(perRow, sponsors.length - row * perRow)
    const left = (WIDTH - inRow * size.cell) / 2
    const cx = left + (i % perRow) * size.cell + size.cell / 2
    const y = top + row * size.height
    const r = size.avatar / 2
    parts.push(
      `<image href="${sponsor.avatar}" x="${cx - r}" y="${y}" width="${size.avatar}" height="${size.avatar}" clip-path="url(#round)"/>`,
      `<circle cx="${cx}" cy="${y + r}" r="${r - 0.5}" fill="none" stroke="${theme.ring}"/>`,
    )
  })
  return { parts, height: Math.ceil(sponsors.length / perRow) * size.height }
}

function render(current, past, theme) {
  const parts = []
  let y = 8
  if (current.length === 0 && past.length === 0) {
    parts.push(`<text x="${WIDTH / 2}" y="${y + 20}" font-size="14" fill="${theme.muted}" text-anchor="middle">Be the first to sponsor Modly</text>`)
    y += 32
  }
  if (current.length > 0) {
    const block = grid(current, CURRENT, y, theme)
    parts.push(...block.parts)
    y += block.height
  }
  if (past.length > 0) {
    if (current.length > 0) y += 12
    parts.push(`<text x="${WIDTH / 2}" y="${y + 12}" font-size="12" fill="${theme.muted}" text-anchor="middle">Past sponsors</text>`)
    y += 24
    const block = grid(past, PAST, y, theme)
    parts.push(...block.parts)
    y += block.height
  }
  const names = [...current, ...past].map((s) => s.login).join(', ')
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${y}" viewBox="0 0 ${WIDTH} ${y}" font-family="${escapeXml(FONT)}">`,
    `<title>${escapeXml(names ? `Modly sponsors: ${names}` : 'Modly sponsors')}</title>`,
    `<defs><clipPath id="round" clipPathUnits="objectBoundingBox"><circle cx="0.5" cy="0.5" r="0.5"/></clipPath></defs>`,
    ...parts,
    `</svg>`,
    '',
  ].join('\n')
}

async function main() {
  const outDir = process.argv[2]
  const token = process.env.SPONSORS_TOKEN || process.env.GITHUB_TOKEN
  if (!outDir) throw new Error('Usage: node scripts/sponsors-svg.mjs <output folder>')
  if (!token) throw new Error('Set SPONSORS_TOKEN or GITHUB_TOKEN')

  const [everyone, active] = await Promise.all([listSponsors(token, false), listSponsors(token, true)])
  const activeLogins = new Set(active.map((s) => s.login))
  const withAvatars = await Promise.all(
    everyone.map(async (s) => ({ login: s.login, avatar: await embedAvatar(s.avatarUrl) })),
  )
  const current = withAvatars.filter((s) => activeLogins.has(s.login))
  const past = withAvatars.filter((s) => !activeLogins.has(s.login))

  mkdirSync(outDir, { recursive: true })
  for (const [name, theme] of Object.entries(THEMES)) {
    writeFileSync(join(outDir, `sponsors-${name}.svg`), render(current, past, theme))
  }
  console.log(`Current sponsors (${current.length}): ${current.map((s) => s.login).join(', ') || '-'}`)
  console.log(`Past sponsors (${past.length}): ${past.map((s) => s.login).join(', ') || '-'}`)
}

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
