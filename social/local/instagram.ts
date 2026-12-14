import { requireMetaAccess } from './_meta_access'
import { isManagedInstagram, connectManaged, checkManagedLogin } from './_instagram_managed'
import { isInstagramApi, connectApi, checkApiLogin, authorizationError } from './_instagram_account'
import { readApi, readManaged, shortcode } from './_instagram_collect'
import { apiProblems, publishApi } from './_instagram_publish'
import { identifyToken as identify } from './_instagram_token_guide'
import { L } from './_i18n'
import { pickImages, sourceOf, planPatch } from './_source'
import { localDay, collectPages, recordDay, todayRows, unlinkedPosts, matchUnlinked, linkPatch } from './_snapshot'
import { IG, postText, problems } from './_instagram_spec'

export { problems as draftProblems }

function apiRequired(ctx: any) { return new Error(L(ctx, '请通过官方 API 连接 Instagram 专业账号。', 'Connect an Instagram professional account using the official API.')) }

type Post = {
  id: string
  channel_id: string
  article_id?: string
  title: string
  body: string
  tags?: string
  images?: string
  cover_text?: string
  video?: string
  status: string
  scheduled_at?: string
  claimed_at?: string
  post_id?: string
  post_url?: string
  published_at?: string
}

const parse = <T>(s: string | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d
  } catch {
    return d
  }
}
const now = () => new Date().toISOString()

const SITE = 'https://www.instagram.com'
function igChannel(ctx: any, id: string) {
  const ch = ctx.db.get('social_accounts', id)
  if (!ch || ch.type !== 'instagram') throw new Error(L(ctx, '要选一个 Instagram 账号', 'Pick an Instagram account'))
  return ch
}

const post_url = (code: string) => `${SITE}/p/${code}/`

// ---- 写帖子 ----

function articleImages(images: string[]): string[] {
  return images
    .slice(0, IG.imagesMax)
}

// 这篇文章在这个账号还没发出去的一版（已发布的不算：发过的可以再写一条新的）
function existing(ctx: any, articleId: string, channelId: string) {
  return ctx.db.query('social_posts', { where: { article_id: articleId, channel_id: channelId }, limit: 50 }).list.find((p: any) => !['rejected', 'removed', 'published', 'publishing'].includes(p.status))
}

/**
 * 存一条写好的帖子（待审）。帖子由助手按任务 tasks/write-instagram.md 写，这里校验再存：正文为空报错；
 * 配图用文章正文里的图片，没有图时提示补充素材；超字数这类问题存下来并在 problems 里返回，让助手改了带 post_id 再存。
 */
export function save(input: { article_id: string; article_title?: string; url?: string; images?: string[]; post_images?: string[]; channel_id: string; title?: string; body: string; tags?: string[]; cover_text?: string; post_id?: string; plan_item_id?: string }, ctx: any) {
  const a = sourceOf(input)
  if ((input.post_images?.length ?? 0) > IG.imagesMax) throw new Error(L(ctx, '请为 Instagram 只选一张图片。', 'Select one image for Instagram.'))
  const picked = pickImages(input, IG.imagesMax)
  if (!a) throw new Error(L(ctx, '要给出 article_id：这条出自哪篇内容', 'article_id is required: which content this post comes from'))
  const ch = igChannel(ctx, input?.channel_id)
  const body = String(input.body ?? '').trim()
  if (!body) throw new Error(L(ctx, '正文要写', 'The body is required'))
  const post: Partial<Post> = {
    ...planPatch(input),
    title: String(input.title ?? '').trim() || String(a.title ?? '').slice(0, 30),
    body,
    tags: JSON.stringify((input.tags ?? []).map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)),
    cover_text: String(input.cover_text ?? '').trim(),
  }
  let id = input.post_id
  if (id) {
    const old = ctx.db.get('social_posts', id)
    if (!old || old.channel_id !== ch.id || old.article_id !== a.id) throw new Error(L(ctx, 'post_id 不对', 'Bad post_id'))
    ctx.db.update('social_posts', id, { ...post, ...(picked ? { images: JSON.stringify(picked) } : {}), updated_at: now() })
  } else {
    { const dup = existing(ctx, a.id, ch.id); if (dup) throw new Error(L(ctx, `「${ch.name}」已经有这篇文章还没发出去的帖子了（post_id ${dup.id}），带上这个 post_id 改写它`, `"${ch.name}" already has an unpublished post for this article (post_id ${dup.id}); pass that post_id to rewrite it`)) }
    id = ctx.db.insert('social_posts', { ...post, channel_id: ch.id, article_id: a.id, images: JSON.stringify(picked ?? articleImages(a.images)), status: 'pending_review', source: 'shuttle', created_at: now(), updated_at: now() }).id
  }
  const saved = ctx.db.get('social_posts', id)
  return { post_id: id, channel: ch.name, problems: apiProblems(saved, ctx) }
}

export function check(input: { post_id: string }, ctx: any) {
  const p: Post | null = ctx.db.get('social_posts', input?.post_id)
  if (!p) throw new Error(L(ctx, '没有这条帖子：', 'No such post: ') + input?.post_id)
  const ch = igChannel(ctx, p.channel_id)
  const tags: string[] = parse(p.tags, [])
  return { problems: isInstagramApi(ch) ? apiProblems(p, ctx) : [apiRequired(ctx).message], length: [...postText(p.body, tags)].length, max: IG.textMax }
}

export async function login(input: { channel_id?: string; mode?: 'api' | 'browser' | 'managed'; connection_id?: string; asset_id?: string; account_id?: string; username?: string; media_host?: string }, ctx: any) {
  requireMetaAccess(ctx)
  const old = input?.channel_id ? igChannel(ctx, input.channel_id) : null
  if (input.mode === 'browser') throw apiRequired(ctx)
  if (input.mode === 'managed' || isManagedInstagram(old)) return connectManaged(input, ctx)
  if (input.mode === 'api' || isInstagramApi(old)) return connectApi(input, ctx)
  throw apiRequired(ctx)
}

/** 手动口令：页面先把口令写进临时密钥，这里问出它对应的账号 ID 和用户名 */
export async function identifyToken(input: { secret: string }, ctx: any) { requireMetaAccess(ctx); return identify(input, ctx) }

/** 检查登录是否还有效（后台打开，不弹窗），写回 login_status */
export async function checkLogin(input: { channel_id: string }, ctx: any) {
  requireMetaAccess(ctx)
  const ch = igChannel(ctx, input?.channel_id)
  if (isManagedInstagram(ch)) return checkManagedLogin(ch, ctx)
  if (isInstagramApi(ch)) return checkApiLogin(ch, ctx)
  throw apiRequired(ctx)
}

const METRIC_KEYS = ['views', 'likes', 'comments', 'collects', 'shares'] as const
type Totals = Record<(typeof METRIC_KEYS)[number] | 'posts', number>

/** 账号全部已发布帖子的互动合计（social_accounts.metric_totals），按增量更新，做法同 local/x.ts 的 channelTotals */
function channelTotals(ctx: any, ch: any): Totals {
  const saved = parse<Partial<Totals> | null>(ch.metric_totals, null)
  const t: Totals = { views: 0, likes: 0, comments: 0, collects: 0, shares: 0, posts: 0 }
  if (saved) {
    for (const k of Object.keys(t) as (keyof Totals)[]) t[k] = Number(saved[k]) || 0
    return t
  }
  let cursor = ''
  do {
    const r = ctx.db.query('social_posts', { where: { channel_id: ch.id, status: 'published' }, limit: 1000, cursor })
    for (const p of r.list) {
      for (const k of METRIC_KEYS) t[k] += Number(p[k]) || 0
      t.posts++
    }
    cursor = r.next_cursor
  } while (cursor)
  return t
}

export async function preparePublication(input: { post_id: string }, ctx: any) {
  requireMetaAccess(ctx)
  const p = ctx.db.get('social_posts', input.post_id)
  const ch = p && igChannel(ctx, p.channel_id)
  if (!isInstagramApi(ch)) throw new Error('Select an Instagram API post')
  return publishApi({ ...input, prepare_only: true }, ctx, ch)
}

export async function publish(input: { post_id: string; force_interval?: boolean; check_only?: boolean }, ctx: any) {
  requireMetaAccess(ctx)
  const p: Post | null = ctx.db.get('social_posts', input?.post_id)
  if (!p) throw new Error(L(ctx, '没有这条帖子：', 'No such post: ') + input?.post_id)
  const apiCh = igChannel(ctx, p.channel_id)
  if (isInstagramApi(apiCh)) return publishApi(input, ctx, apiCh)
  throw apiRequired(ctx)
}

export async function remove(input: { post_id?: string; code?: string; channel_id?: string }, ctx: any) {
  const apiPost = input.post_id ? ctx.db.get('social_posts', input.post_id) : null
  const apiCh = ctx.db.get('social_accounts', input.channel_id || apiPost?.channel_id || '')
  if (isInstagramApi(apiCh) || apiPost?.instagram_api_state) throw new Error(L(ctx, 'API 帖子请到 Instagram 主页手动删除；此处不自动切换到浏览器。', 'Delete API posts on your Instagram profile; this action does not switch to the browser.'))
  throw apiRequired(ctx)
}

export async function collect(input: { channel_id?: string; pages?: number }, ctx: any) {
  requireMetaAccess(ctx)
  const chs = input?.channel_id ? [igChannel(ctx, input.channel_id)] : ctx.db.query('social_accounts', { where: { type: 'instagram' }, limit: 100 }).list
  const out: any[] = []
  for (const ch of chs) {
    if (!isInstagramApi(ch)) throw apiRequired(ctx)
    let r: Awaited<ReturnType<typeof readApi>>
    try { r = await (isManagedInstagram(ch) ? readManaged : readApi)(ctx, ch, collectPages(input, 2)) } catch (e) { authorizationError(ctx, ch, e); throw e }
    const posts = r.posts.map((p) => ({ ...p, code: p.id }))
    const { insights_missing: insightsMissing, followers: apiFollowers } = r
    const t = now()
    const day = localDay()
    const today = todayRows(ctx, ch.id, day)
    const totals = channelTotals(ctx, ch)
    // 发布时没认出 id 的帖子：按文案对上
    const publishedRows: any[] = ctx.db.query('social_posts', { where: { channel_id: ch.id, status: 'published' }, limit: 500 }).list
    // Annulo 发出去、没记上 id 的（含显示失败、卡在发布中其实发出去了的）：按文字和时间对上（_snapshot.ts 的 matchUnlinked）
    const unlinked: Post[] = unlinkedPosts(ctx, ch.id)
    let updated = 0
    let added = 0
    for (const ip of posts) {
      const url = ip.url || post_url(ip.code)
      const metrics: Record<string, any> = { metrics_at: t }
      for (const k of METRIC_KEYS) if (ip[k] != null) metrics[k] = ip[k]
      let hit: any = ctx.db.query('social_posts', { where: { channel_id: ch.id, post_id: ip.code }, limit: 1 }).list[0]
      // 换成官方 API 以前用浏览器方式采到的帖子，post_id 是短码：按链接里的短码对上，改记媒体 id
      const code = shortcode(url)
      const byCode = !hit && code ? publishedRows.find((x) => x.post_id === code || shortcode(x.post_url) === code) : null
      if (byCode) { ctx.db.update('social_posts', byCode.id, { post_id: ip.code, post_url: url }); hit = { ...byCode, post_id: ip.code } }
      if (!hit) {
        const u: any = matchUnlinked(unlinked, ip.text, ip.created, (x: any) => postText(x.body, parse(x.tags, [])))
        if (u) {
          const patch = linkPatch(u, ip.code, url, ip.created)
          ctx.db.update('social_posts', u.id, patch)
          if (u.status !== 'published') totals.posts++
          hit = { ...u, ...patch }
          unlinked.splice(unlinked.indexOf(u), 1)
        }
      }
      if (!hit || hit.status === 'published') {
        for (const k of METRIC_KEYS) if (ip[k] != null) totals[k] += (ip[k] || 0) - (hit ? Number(hit[k]) || 0 : 0)
        if (!hit) totals.posts++
      }
      if (hit) {
        const moved = recordDay(ctx, ch.id, hit as any, day, metrics, today)
        ctx.db.update('social_posts', hit.id, moved ? { ...metrics, history: null } : metrics)
        updated++
      } else {
        const plain = ip.text.trim()
        const saved = ctx.db.insert('social_posts', {
          channel_id: ch.id, title: [...(plain.split('\n')[0] || L(ctx, '（无文案）', '(no caption)'))].slice(0, 30).join(''), body: ip.text, status: 'published', source: 'platform',
          post_id: ip.code, post_url: url, images: JSON.stringify(ip.image ? [ip.image] : []), published_at: ip.created || t, created_at: t, ...metrics,
        })
        recordDay(ctx, ch.id, saved, day, metrics, today)
        added++
      }
    }
    const patch: any = { collected_at: t, login_status: 'ok', last_checked_at: t, metric_totals: JSON.stringify(totals) }
    patch.instagram_auth_error = null
    if (apiFollowers != null) patch.followers = apiFollowers
    ctx.db.update('social_accounts', ch.id, patch)
    const daily = { channel_id: ch.id, date: day, followers: patch.followers ?? ch.followers ?? 0, ...totals, updated_at: t }
    const todayRow = ctx.db.query('social_daily', { where: { channel_id: ch.id, date: day }, limit: 1 }).list[0]
    if (todayRow) ctx.db.update('social_daily', todayRow.id, daily)
    else ctx.db.insert('social_daily', daily)
    out.push({ channel: patch.name ?? ch.name, posts: posts.length, updated, added, followers: patch.followers,
      ...(insightsMissing ? { insights_missing: true, note: L(ctx, '口令没有「数据洞察」权限（instagram_business_manage_insights），只采了点赞和评论；播放、收藏、分享要在「管理连接」里重新生成口令并勾上这个权限。', 'The token lacks the insights permission (instagram_business_manage_insights), so only likes and comments were collected. Regenerate the token in Manage connection with that permission for views, saves and shares.') } : {}) })
  }
  return { channels: out }
}
