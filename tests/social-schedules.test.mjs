import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

test('social schedules only publish posts when due', () => {
  const dir = new URL('../social/schedules/', import.meta.url)
  const jobs = readdirSync(dir).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(readFileSync(new URL(name, dir), 'utf8')))
  assert.deepEqual(jobs.map(job => job.fn), ['social/social.publishScheduled'])
  assert.deepEqual(jobs[0].due, { table: 'social_posts', field: 'scheduled_at', where: { status: 'scheduled' } })
})
