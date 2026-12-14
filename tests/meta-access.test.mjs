// Offline contract tests. All account data and network responses are synthetic.
import assert from 'node:assert/strict'
import { test, after, beforeEach } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'social-meta-'))
const original = globalThis.fetch
after(() => { globalThis.fetch = original; rmSync(dir, { recursive: true, force: true }) })
beforeEach(() => { globalThis.fetch = () => assert.fail('unexpected network access') })
const modules = {}
for (const name of ['facebook', 'instagram', 'threads', 'social', '_threads_api', '_instagram_api']) {
  const path = join(dir, name + '.mjs')
  execFileSync('esbuild', ['social/local/' + name + '.ts', '--bundle', '--platform=node', '--format=esm', '--outfile=' + path], { stdio: 'pipe' })
  modules[name] = await import(pathToFileURL(path))
}
const { facebook, instagram, threads, social } = modules
function project() {
  const tables = {
    social_health: [], social_meta_access: [],
    social_accounts: [{ id: 'c', name: 'example', type: 'facebook', fb_kind: 'page', auth_mode: 'api', api_credential: 'page_token', platform_uid: '123' }],
    social_posts: [{ id: 'p', channel_id: 'c', status: 'scheduled', scheduled_at: '2026-01-01T00:00:00Z', body: 'post' }],
  }
  const db = {
    query: (t, { where = {} } = {}) => ({ list: tables[t].filter(r => Object.entries(where).every(([k, v]) => r[k] === v)) }),
    get: (t, id) => tables[t].find(r => r.id === id),
    update: (t, id, patch) => Object.assign(db.get(t, id), patch),
    insert(t, row) { const r = { ...row, id: String(tables[t].length) }; tables[t].push(r); return r },
  }
  return { db, tables, locale: 'en', progress() {}, secrets: { get: () => 'secret-token' }, browser: { open: () => assert.fail('browser automation') } }
}
const failure = error => new Response(JSON.stringify({ error }), { status: 400 })
const paused = e => e.kind === 'restricted' && e.metaPaused === true

test('Threads deactivation persists across platform invocations until explicit recovery', async () => {
  const ctx = project()
  let calls = 0
  globalThis.fetch = async () => { calls++; return failure({ code: 200, error_subcode: 5258006, message: 'secret-token' }) }
  await assert.rejects(modules._threads_api.request(ctx, '/me', 'secret-token'), paused)
  assert.doesNotMatch(JSON.stringify(ctx.tables), /secret-token/)
  await assert.rejects(facebook.collect({}, ctx), paused)
  await assert.rejects(instagram.login({ mode: 'managed' }, ctx), paused)
  await assert.rejects(threads.publish({ post_id: 'p' }, ctx), paused)
  await assert.rejects(social.publishScheduled({ post_id: 'p' }, ctx), paused)
  assert.equal(ctx.tables.social_posts[0].status, 'failed')
  assert.throws(() => social.resumeMeta({ confirmed: 'yes' }, ctx))
  assert.equal(social.resumeMeta({ confirmed: true }, ctx).cleared, 1)
  assert.equal(calls, 1)
  assert.equal(ctx.tables.social_posts[0].status, 'failed')
  await assert.rejects(instagram.login({ mode: 'browser' }, ctx), /official API/)
})

test('upgrade recognizes previous Meta API errors before the first request', async () => {
  for (const [platform, kind, error] of [
    ['threads', 'permission', 'API access deactivated. (HTTP 400; code 200/5258006)'],
    ['facebook', 'expired', 'Error validating application. Application has been deleted. (190)'],
  ]) {
    const ctx = project()
    ctx.tables.social_health.push({ ok: false, platform, kind, error })
    await assert.rejects(facebook.checkLogin({ channel_id: 'c' }, ctx), paused)
    assert.equal(ctx.tables.social_meta_access.length, 1)
    social.resumeMeta({ confirmed: true }, ctx)
    await assert.rejects(instagram.login({ mode: 'browser' }, ctx), /official API/)
  }
})

test('ordinary permission and token errors do not pause other accounts', async () => {
  const ctx = project()
  for (const code of [190, 200]) {
    globalThis.fetch = async () => failure({ code, message: 'ordinary error' })
    for (const api of [modules._threads_api, modules._instagram_api]) {
      await assert.rejects(api.request(ctx, '/me', 'token'), e => !e.metaPaused && (code === 190 ? e.expired : e.kind === 'permission'))
    }
  }
  assert.deepEqual(ctx.tables.social_meta_access, [])
})

test('Facebook app validation failure overrides expired-token advice', async () => {
  const ctx = project()
  globalThis.fetch = async () => failure({ code: 190, message: 'Error validating application. Application has been deleted.' })
  await assert.rejects(facebook.checkLogin({ channel_id: 'c' }, ctx), paused)
  assert.equal(ctx.tables.social_meta_access[0].platform, 'facebook')
})

test('managed Instagram restriction halts the project, including other Meta accounts', async () => {
  const ctx = project()
  Object.assign(ctx.tables.social_accounts[0], { type: 'instagram', api_credential: 'instagram_managed' })
  ctx.connections = { request: async () => { throw new Error('API access deactivated.') } }
  await assert.rejects(instagram.collect({ channel_id: 'c' }, ctx), paused)
  await assert.rejects(threads.login({ mode: 'oauth' }, ctx), paused)
})

test('legacy accounts and absent mode cannot launch automated flows', async () => {
  for (const [type, api] of [['facebook', facebook], ['instagram', instagram]]) {
    const ctx = project()
    Object.assign(ctx.tables.social_accounts[0], { type, auth_mode: 'browser', browser_profile: 'old' })
    await assert.rejects(api.login({ mode: 'browser' }, ctx), /API/)
    await assert.rejects(api.login({}, ctx), /API|OAuth/)
    for (const fn of ['publish', 'collect', 'checkLogin', 'remove']) {
      await assert.rejects(api[fn]({ channel_id: 'c', post_id: 'p' }, ctx), /API/)
    }
  }
  assert.equal(instagram.tokenGuide, undefined)
})

test('Meta errors containing limit never cause an automatic resubmission', async () => {
  const ctx = project()
  globalThis.fetch = async () => failure({ code: 4, message: 'rate limit' })
  await assert.rejects(social.publishScheduled({ post_id: 'p' }, ctx), /limit/)
  assert.equal(ctx.tables.social_posts[0].status, 'failed')
  assert.equal(ctx.tables.social_posts[0].scheduled_at, '2026-01-01T00:00:00Z')
})

test('a new restriction between preparation and submission blocks the write', async () => {
  const ctx = project()
  ctx.tables.social_meta_access.push({ paused: true, reason: 'application' })
  for (const api of [modules._threads_api, modules._instagram_api]) {
    await assert.rejects(api.request(ctx, '/publish', 'secret', {}, 'POST'), paused)
  }
})

test('resuming once never suppresses a later deactivation', async () => {
  const ctx = project()
  globalThis.fetch = async () => failure({ code: 200, error_subcode: 5258006 })
  for (let n = 0; n < 2; n++) {
    await assert.rejects(modules._threads_api.request(ctx, '/me', 'secret'), paused)
    await assert.rejects(instagram.checkLogin({ channel_id: 'c' }, ctx), paused)
    assert.equal(social.resumeMeta({ confirmed: true }, ctx).cleared, 1)
  }
})
