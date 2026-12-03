import { L } from './_i18n'
import { imageInput, videoInput } from './_instagram_api'

export type RememberShare = (id: string) => void

export function mediaPath(ctx: any, source: string, kind: 'image' | 'video') {
  if (/^(folder:|work:)/.test(source)) {
    const r = ctx.fs.resolve(source)
    if (!r.path || r.missing || r.changed) throw mediaGone(ctx, kind)
    return r.path as string
  }
  if (!/^(?:local:|\/_(?:annulo|shuttle)\/uploaded\/)[a-f0-9]{32}(?:\.[a-z0-9]{1,8})?$/.test(source)) throw mediaGone(ctx, kind)
  return source
}

function mediaGone(ctx: any, kind: 'image' | 'video') {
  return new Error(kind === 'image'
    ? L(ctx, '配图已变动或找不到，请重新选择后发布。', 'The image changed or is missing; select it again.')
    : L(ctx, '视频找不到或改过了，请重新选择后发布。', 'The video is missing or has changed; select it again.'))
}

export function storedMedia(ctx: any, source: string, kind: 'image' | 'video') {
  const path = mediaPath(ctx, source, kind)
  const stat = ctx.fs.stat(path)
  if (!stat || stat.dir) throw mediaGone(ctx, kind)
  return { path, size: Number(stat.size) }
}

export async function shareMedia(ctx: any, path: string, kind: 'image' | 'video', remember?: RememberShare) {
  let share: { id: string; url: string }
  try { share = await ctx.fs.share(path) }
  catch (e: any) {
    if (e?.code === 'SHARE_UNAVAILABLE') return null
    throw e
  }
  const url = kind === 'image' ? imageInput(ctx, share.url, 'image validation').image_url : videoInput(ctx, share.url, 'video validation').video_url
  remember?.(share.id)
  return url
}

export async function shareVideo(ctx: any, src: string, platform: string, maxMB: number, remember?: RememberShare) {
  if (typeof ctx.fs?.share !== 'function') return null
  const { path, size } = storedMedia(ctx, src, 'video')
  if (!/\.(mp4|mov|m4v)$/i.test(path)) throw new Error(L(ctx, `${platform} 视频要是 MP4 或 MOV`, `${platform} videos must be MP4 or MOV`))
  if (size > maxMB * 1048576) throw new Error(L(ctx, `视频 ${Math.round(size / 1048576)} MB，${platform} 最大 ${maxMB} MB`, `The video is ${Math.round(size / 1048576)} MB; ${platform} allows up to ${maxMB} MB`))
  return shareMedia(ctx, path, 'video', remember)
}

export function releaseMedia(ctx: any, ids?: string[]) {
  for (const id of new Set(ids || [])) {
    try { ctx.fs.unshare(id) }
    catch { ctx.log?.(L(ctx, '媒体分享会在保留期到期后自动清理。', 'The shared media will be cleaned up when its retention period ends.')) }
  }
}
