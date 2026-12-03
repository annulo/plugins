import { L } from './_i18n'
import { localTool } from './_instagram_assets'

// Annulo gives page and scheduled runs at most one hour. Leave another hour
// for a slow shutdown or clock skew, and renew before asking Meta to publish.
const leaseMs = 2 * 60 * 60_000
const conditionalCreateVersion = 75

export function publicationPaths(ctx: any, dir: string, id: string, minimum = 59) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error(L(ctx, '帖子 ID 无效。', 'Invalid post ID.'))
  if (!(ctx.workspace?.annulo_api >= minimum)) {
    throw new Error(L(ctx, `API 发布需要 Annulo 能力版本 ${minimum} 或以上，请先更新 Annulo。`, `API publishing requires Annulo API ${minimum} or later. Update Annulo first.`))
  }
  if (!ctx.fs?.root) throw new Error(L(ctx, '项目没有可用的工作目录，无法保存发布记录。', 'This project has no work folder for publication receipts.'))
  // Older implementations also have fs.write, but ignore its create option.
  const conditional = ctx.workspace.annulo_api >= conditionalCreateVersion && typeof ctx.fs.write === 'function'
  if (!conditional) {
    if (ctx.fs.kind === 's3' || typeof ctx.exec !== 'function') {
      throw new Error(L(ctx, '这个工作目录不能使用本机发布锁。请把服务端更新到支持条件创建的 Annulo（能力版本 75 或以上）。', 'This work folder cannot use local publishing locks. Update the server to Annulo API 75 or later for conditional file creation.'))
    }
    ctx.fs.mkdir(dir)
  }
  return { receipt: `${dir}/${id}.json`, lock: `${dir}/${id}.lock`, conditional }
}

export async function claimPublication(ctx: any, path: string, conditional: boolean) {
  const busy = () => new Error(L(ctx, '这条正在发布，请等它结束再核对结果。', 'This post is being published. Wait for it to finish before checking the result.'))
  if (!conditional) {
    const target = `${ctx.fs.root}/${path}`
    if (await localTool(ctx, 'claim', target) !== 'created') throw busy()
    return { renew() {}, async release() { await localTool(ctx, 'release', target) } }
  }
  const old = ctx.fs.stat(path)
  if (old) {
    let record: any
    if (!old.dir) {
      try { record = JSON.parse(ctx.fs.read(path)) } catch {}
    }
    if (!old.etag || typeof record?.id !== 'string' || !Number.isFinite(record.expires)) {
      throw new Error(L(ctx, `发现旧的发布锁（${path}）。请先核对平台上的帖子，确认原任务已结束再清理锁。`, `There is an older publishing lock (${path}). Check the post on the platform and confirm the original run has stopped before clearing it.`))
    }
    if (record.expires > Date.now()) throw busy()
  }
  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`
  const write = (expires: number, cond: { etag: string } | { create: true }) => {
    try {
      const result = ctx.fs.write(path, JSON.stringify({ id, expires }), cond)
      if (!result?.etag) throw new Error(L(ctx, '存储未返回发布锁的版本。', 'Storage returned no version for the publishing lock.'))
      return result.etag as string
    } catch (e: any) {
      if (e?.code === 'PRECONDITION') throw busy()
      throw e
    }
  }
  let etag = write(Date.now() + leaseMs, old ? { etag: old.etag } : { create: true })
  return {
    renew() { etag = write(Date.now() + leaseMs, { etag }) },
    async release() {
      // Conditional writes prevent an expired runner from releasing a newer
      // claim. Keep a reusable marker instead of a racy delete on S3.
      try { write(0, { etag }) }
      catch { ctx.log?.(L(ctx, '发布锁未能释放，过期后会自动恢复。', 'The publishing lock could not be released and will recover when it expires.')) }
    },
  }
}
