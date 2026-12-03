import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Check, Site, Summary } from '../src/lib/model.ts'
import { check, checkAll, logLine, mergeSites, pageMeta, readRuns, topicSites, write } from './probe.ts'

const fake = (url: string, up: boolean, extra: Partial<Check> = {}): Check => ({
  url, up, status: up ? 200 : 503, ttfb: up ? 100 : null, total: up ? 120 : null, dns: 1, connect: 2, tls: 3, wait: 97, upstream: up ? 'replica' : null, colo: 'IAD', bytes: 10, error: null, tries: 1, ...extra,
})
const noWait = async () => {}

test('a failed first try is retried once; only two failures count as down', async () => {
  let calls = 0
  const flaky = async (u: string) => fake(u, ++calls > 1)
  const c = await check('https://a.ms.computer', flaky, noWait)
  assert.equal(c.up, true)
  assert.equal(c.tries, 2)
  assert.equal(c.firstError, 'HTTP 503')

  const down = await check('https://a.ms.computer', async (u) => fake(u, false), noWait)
  assert.equal(down.up, false)
  assert.equal(down.tries, 2)
  assert.equal(down.firstError, undefined)

  let n = 0
  await check('https://a.ms.computer', async (u) => (n++, fake(u, true)), noWait)
  assert.equal(n, 1)
})

test('checkAll keeps the order of the list', async () => {
  const sites = ['a', 'b', 'c', 'd', 'e', 'f'].map((x) => ({ url: `https://${x}.ms.computer`, name: x, repo: null, source: 'list' as const }))
  const out = await checkAll(sites, async (u) => {
    await new Promise((r) => setTimeout(r, Math.random() * 10))
    return fake(u, true)
  })
  assert.deepEqual(out.map((c) => c.url), sites.map((s) => s.url))
})

test('mergeSites: list first, tagged repos after, no duplicates, excludes honoured', () => {
  const topic: Site[] = [
    { url: 'https://a-x1111.ms.computer', name: 'A', repo: 'o/a', source: 'topic' },
    { url: 'https://new-y2222.ms.computer', name: 'New', repo: 'o/new', source: 'topic' },
    { url: 'https://gone-z3333.ms.computer', name: 'Gone', repo: 'o/gone', source: 'topic' },
  ]
  const out = mergeSites(
    { sites: [{ url: 'https://a-x1111.ms.computer/', name: 'Alpha' }, { url: 'not a url' }], exclude: ['https://gone-z3333.ms.computer'] },
    topic,
  )
  assert.deepEqual(out, [
    { url: 'https://a-x1111.ms.computer', name: 'Alpha', repo: 'o/a', source: 'list' },
    { url: 'https://new-y2222.ms.computer', name: 'New', repo: 'o/new', source: 'topic' },
  ])
})

test('topicSites reads the Website field, else the latest ms-computer deployment', async () => {
  const get = async <T,>(path: string): Promise<T> => {
    if (path.startsWith('/search/')) {
      return {
        items: [
          { name: 'a', full_name: 'o/a', homepage: 'https://a-x1111.ms.computer', owner: { login: 'o' } },
          { name: 'b', full_name: 'o/b', homepage: 'https://example.com', owner: { login: 'o' } },
          { name: 'c', full_name: 'o/c', homepage: null, owner: { login: 'o' } },
        ],
      } as T
    }
    if (path === '/repos/o/b/deployments?environment=ms-computer&per_page=1') return [{ id: 7 }] as T
    if (path === '/repos/o/b/deployments/7/statuses?per_page=1') return [{ state: 'success', environment_url: 'https://b-y2222.ms.computer' }] as T
    if (path.startsWith('/repos/o/c/')) throw new Error('403')
    return [] as T
  }
  const out = await topicSites(get)
  assert.deepEqual(out.map((s) => [s.url, s.repo]), [
    ['https://a-x1111.ms.computer', 'o/a'],
    ['https://b-y2222.ms.computer', 'o/b'],
  ])
})

test('write: appends the day file, rewrites latest + summary + badges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wt-'))
  try {
    const sites: Site[] = [{ url: 'https://a-x1111.ms.computer', name: 'A', repo: null, source: 'list' }]
    const r1 = { v: 1 as const, at: '2026-11-26T10:00:00.000Z', run: null, sha: null, checks: [fake(sites[0].url, true)] }
    const r2 = { ...r1, at: '2026-11-26T10:05:00.000Z', checks: [fake(sites[0].url, false)] }
    await write(dir, r1, sites, new Date(r1.at))
    await write(dir, r2, sites, new Date(r2.at))
    const day = (await readFile(join(dir, 'days', '2026-11-26.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(day.length, 2)
    assert.equal((await readRuns(dir)).length, 2)
    const summary = JSON.parse(await readFile(join(dir, 'summary.json'), 'utf8')) as Summary
    assert.equal(summary.sites[0].up24, 0.5)
    assert.equal(JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8')).at, r2.at)
    assert.deepEqual(await readdir(join(dir, 'badges')), ['a-x1111.svg'])
    assert.match(await readFile(join(dir, 'badges', 'a-x1111.svg'), 'utf8'), /down/)
  } finally {
    await rm(dir, { recursive: true })
  }
})

test('the log line is readable', () => {
  assert.match(logLine(fake('https://a.ms.computer', true)), /^UP {3}a\.ms\.computer +200 +100 ms +replica +IAD/)
  assert.match(logLine(fake('https://a.ms.computer', true, { tries: 2, firstError: 'HTTP 502' })), /ok on 2nd try \(1st: HTTP 502\)/)
})

test('sites shared in the showcase: real ms.computer names only, the latest first, capped, and never fatal', async () => {
  const { sharedSites, mergeSites } = await import('./probe.ts')
  const entries = [
    { c: 'sites', k: 'old-a1111', v: 1, t: 1 },
    { c: 'sites', k: 'new-b2222', v: 1, t: 5 },
    { c: 'sites', k: 'gone-c3333', v: null, t: 9 },
    { c: 'sites', k: 'evil.com', v: 1, t: 9 },
    { c: 'sites', k: 'x-a1111/../y', v: 1, t: 9 },
    { c: 'posts', k: 'post-d4444', v: 1, t: 9 },
    { c: 'sites', k: 'new-b2222', v: 1, t: 2 },
  ]
  let n = 0
  const fake = (async (url: string) => (n++ === 0 ? new Response(JSON.stringify({ entries })) : Promise.reject(new Error('down')))) as typeof fetch
  const got = await sharedSites(fake)
  assert.deepEqual(got.map((s) => s.url), ['https://new-b2222.ms.computer', 'https://old-a1111.ms.computer'])
  assert.equal(got[0].source, 'shared')
  assert.equal((await sharedSites(fake, 1)).length, 0) // both copies fail now: nothing, no throw
  const merged = mergeSites({ sites: [{ url: 'https://old-a1111.ms.computer', name: 'Old' }], exclude: ['https://new-b2222.ms.computer'] }, [], got)
  assert.deepEqual(merged.map((s) => [s.name, s.source]), [['Old', 'list']])
})

test('pageMeta: the preview picture, as a full ms.computer address', () => {
  const base = 'https://deaddrop-t6036.ms.computer/'
  const html = `<head><meta property="og:image:width" content="1200"><meta property="og:image" content="/share.png?v=2&amp;x=1" /></head>`
  assert.deepEqual(pageMeta(html, {}, base), { image: 'https://deaddrop-t6036.ms.computer/share.png?v=2&x=1', frames: true })
  // twitter:image when there's no og:image; single quotes, name=
  assert.equal(pageMeta(`<meta name='twitter:image' content='https://a-b1234.ms.computer/og.png'>`, {}, base).image, 'https://a-b1234.ms.computer/og.png')
  // pictures elsewhere, or not https, aren't kept
  assert.equal(pageMeta(`<meta property="og:image" content="https://evil.example/x.png">`, {}, base).image, null)
  assert.equal(pageMeta(`<meta property="og:image" content="http://a-b1234.ms.computer/x.png">`, {}, base).image, null)
  assert.equal(pageMeta('<title>no picture</title>', {}, base).image, null)
})

test('pageMeta: whether the page may be shown in a frame', () => {
  const b = 'https://x-a1234.ms.computer/'
  assert.equal(pageMeta('', { 'content-security-policy': "default-src 'none'; frame-ancestors 'none'" }, b).frames, false)
  assert.equal(pageMeta('', { 'content-security-policy': "frame-ancestors 'self'" }, b).frames, false)
  assert.equal(pageMeta('', { 'content-security-policy': 'frame-ancestors https://*.ms.computer' }, b).frames, true)
  assert.equal(pageMeta('', { 'content-security-policy': 'frame-ancestors *' }, b).frames, true)
  assert.equal(pageMeta('', { 'x-frame-options': 'DENY' }, b).frames, false)
  assert.equal(pageMeta('', { 'x-frame-options': 'SAMEORIGIN' }, b).frames, false)
  assert.equal(pageMeta('', {}, b).frames, true)
})
