import { L } from './_i18n'

// A project may use a Threads sub-app and an Instagram broker without the parent
// app ID. Pause Meta operations in this project together. Never infer a block
// from an expired credential, a missing permission or an HTTP status alone.
const TABLE = 'social_meta_access'
export const isMeta = (type: string) => ['facebook', 'instagram', 'threads'].includes(type)

function signal(message: unknown, code = 0, subcode = 0) {
  if ((code === 200 && subcode === 5258006) || /API access deactivated.*200\/5258006/i.test(String(message))) return '200/5258006'
  if (!/\bAPI access (?:has been |is )?deactivated\b|\bError validating application\.\s*Application has been deleted\b/i.test(String(message))) return ''
  return code ? String(code) + (subcode ? '/' + subcode : '') : 'application'
}

function paused(ctx: any, reason: string) {
  const message = L(ctx,
    'Meta 应用访问受限，本项目已暂停 Facebook、Instagram 和 Threads。请先在 Meta 后台核实，恢复后确认排期，再调用 social/social.resumeMeta。',
    'Meta app access is restricted. Facebook, Instagram and Threads are paused in this project. Verify access in Meta, review scheduled posts, then run social/social.resumeMeta.')
  return Object.assign(new Error(message + ' (' + reason + ')'), { kind: 'restricted', metaPaused: true })
}

function stop(ctx: any, platform: string, reason: string): never {
  ctx.db.insert(TABLE, { platform, reason, paused: true, created_at: new Date().toISOString() })
  throw paused(ctx, reason)
}

export function checkMetaError(ctx: any, platform: string, message: unknown, code = 0, subcode = 0) {
  const reason = signal(message, code, subcode)
  if (reason) stop(ctx, platform, reason)
}

function active(ctx: any) {
  return ctx.db.query(TABLE, { where: { paused: true }, limit: 100 }).list.filter((r: any) => r.paused === true)
}

export function checkPause(ctx: any) {
  const block = active(ctx)[0]
  if (block) throw paused(ctx, block.reason)
}

export function requireMetaAccess(ctx: any) {
  checkPause(ctx)
  // Upgrades: catch pre-existing deactivation errors before sending a first request.
  // A confirmed recovery supersedes the old health rows.
  if (ctx.db.query(TABLE, { where: { paused: false }, limit: 1 }).list.length) return
  const failed = ctx.db.query('social_health', { where: { ok: false }, limit: 1000 }).list
  for (const row of failed) {
    if (!isMeta(row.platform)) continue
    const reason = signal(row.error)
    if (reason) stop(ctx, row.platform, reason)
  }
}

// Explicit administrative action only. Do not send a probe, publish missed
// posts, change schedule switches or re-submit an uncertain write.
export function resume(ctx: any, confirmed: boolean) {
  if (confirmed !== true) throw new Error(L(ctx, '请先确认 Meta 已恢复访问且已检查待发排期。', 'Confirm restored Meta access and review scheduled posts first.'))
  const rows = active(ctx)
  for (const row of rows) ctx.db.update(TABLE, row.id, { paused: false, resolved_at: new Date().toISOString() })
  return { cleared: rows.length }
}

export async function managedRequest(ctx: any, input: any) {
  checkPause(ctx)
  try { return await ctx.connections.request('instagram', input) }
  catch (e: any) {
    checkMetaError(ctx, 'instagram', e?.message, Number(e?.code), Number(e?.error_subcode))
    throw e
  }
}
