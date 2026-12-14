import { requireMetaAccess } from './_meta_access'
import { L } from './_i18n'
import { pickImages, sourceOf, planPatch, linkInBody } from './_source'
import { localDay, recordDay, todayRows, unlinkedPosts, matchUnlinked, linkPatch } from './_snapshot'
import { FB, postText, problems } from './_facebook_spec'
import { Expired } from './_health'
import * as pageApi from './_facebook_api'

export { problems as draftProblems }

function apiRequired(ctx: any) { return new Error(L(ctx, 'Facebook 仅支持官方 API，请授权公共主页。', 'Connect a Facebook Page using the official API.')) }

type Post = {
  id: string
  channel_id: string
  article_id?: string
  title: string
  body: string
  tags?: string
  images?: string
  video?: string
  status: string
  scheduled_at?: string
  claimed_at?: string
  post_id?: string
  post_url?: string
  published_at?: string
  facebook_api_state?: string
}

const parse = <T>(s: string | undefined, d: T): T => {
  try {
    return s ? (JSON.parse(s) as T) : d
  } catch {
    return d
  }
}
const now = () => new Date().toISOString()

const SITE = 'https://www.facebook.com'
function fbChannel(ctx: any, id: string) {
  const ch = ctx.db.get('social_accounts', id)
  if (!ch || ch.type !== 'facebook') throw new Error(L(ctx, '要选一个 Facebook 账号', 'Pick a Facebook account'))
  return ch
}

const isPage = (ch: any) => ch?.fb_kind === 'page'
const isApi = (ch: any) => ch?.auth_mode === 'api'
const postUrl = (ch: any, id: string) => `${SITE}/${ch.page_id || ch.platform_uid}/posts/${id}`

function articleImages(images: string[]): string[] {
  return images
    .slice(0, 1) // 带文章链接时 Facebook 会自动生成链接卡片；配一张图就够
}

// 这篇文章在这个账号还没发出去的一版（已发布的不算：发过的可以再写一条新的）
function existing(ctx: any, articleId: string, channelId: string) {
  return ctx.db.query('social_posts', { where: { article_id: articleId, channel_id: channelId }, limit: 50 }).list.find((p: any) => !['rejected', 'removed', 'published', 'publishing'].includes(p.status))
}

/**
 * 存一条写好的帖子（待审）。帖子由助手按任务 tasks/write-facebook.md 写，这里校验再存：正文为空报错；
 * 文章有链接（articles.url）时接在正文最后；超字数这类问题存下来并在 problems 里返回，让助手改了带 post_id 再存。
 */
export function save(input: { article_id: string; article_title?: string; url?: string; images?: string[]; post_images?: string[]; channel_id: string; title?: string; body: string; tags?: string[]; post_id?: string; plan_item_id?: string }, ctx: any) {
  const a = sourceOf(input)
  const picked = pickImages(input, FB.imagesMax)
  if (!a) throw new Error(L(ctx, '要给出 article_id：这条出自哪篇内容', 'article_id is required: which content this post comes from'))
  const ch = fbChannel(ctx, input?.channel_id)
  let body = String(input.body ?? '').trim()
  if (!body) throw new Error(L(ctx, '正文要写', 'The body is required'))
  const link = /^https?:\/\//.test(a.url ?? '') ? String(a.url) : ''
  if (link) body = linkInBody(body, link, ch.type, input.plan_item_id)
  const post: Partial<Post> = {
    ...planPatch(input),
    title: String(input.title ?? '').trim() || String(a.title ?? '').slice(0, 30),
    body,
    tags: JSON.stringify((input.tags ?? []).map((t) => String(t).replace(/^#/, '').trim()).filter(Boolean)),
  }
  let id = input.post_id
  if (id) {
    const old = ctx.db.get('social_posts', id)
    if (!old || old.channel_id !== ch.id || old.article_id !== a.id) throw new Error(L(ctx, 'post_id 不对', 'Bad post_id'))
    if (['published', 'publishing', 'removed'].includes(old.status)) throw new Error(L(ctx, '不能用草稿保存修改已发布记录；修改 Facebook 原帖请用 social/social.edit。', 'Draft saving cannot modify published records; use social/social.edit to update the Facebook post.'))
    ctx.db.update('social_posts', id, { ...post, ...(picked ? { images: JSON.stringify(picked) } : {}), updated_at: now() })
  } else {
    { const dup = existing(ctx, a.id, ch.id); if (dup) throw new Error(L(ctx, `「${ch.name}」已经有这篇文章还没发出去的帖子了（post_id ${dup.id}），带上这个 post_id 改写它`, `"${ch.name}" already has an unpublished post for this article (post_id ${dup.id}); pass that post_id to rewrite it`)) }
    id = ctx.db.insert('social_posts', { ...post, channel_id: ch.id, article_id: a.id, images: JSON.stringify(picked ?? articleImages(a.images)), status: 'pending_review', source: 'shuttle', created_at: now(), updated_at: now() }).id
  }
  const saved = ctx.db.get('social_posts', id)
  return { post_id: id, channel: ch.name, problems: problems({ body: saved.body, tags: parse(saved.tags, []), images: parse(saved.images, []), video: saved.video }, ctx) }
}

export function check(input: { post_id: string }, ctx: any) {
  const p: Post | null = ctx.db.get('social_posts', input?.post_id)
  if (!p) throw new Error(L(ctx, '没有这条帖子：', 'No such post: ') + input?.post_id)
  const tags: string[] = parse(p.tags, [])
  return { problems: problems({ body: p.body, tags, images: parse(p.images, []), video: p.video }, ctx), length: [...postText(p.body, tags)].length, max: FB.textMax }
}

// ---- 账号 ----
export async function login(input: { channel_id?: string; mode?: 'api' | 'browser'; account?: string }, ctx: any) {
  requireMetaAccess(ctx)
  const old = input?.channel_id ? fbChannel(ctx, input.channel_id) : null
  if (input?.mode !== 'api' && (input?.mode || !isApi(old))) throw apiRequired(ctx)
  if (old && isApi(old) && input?.mode !== 'api' && !input?.account) {
    await checkLogin({ channel_id: old.id }, ctx)
    return { id: old.id, name: old.name, added: false }
  }
  if (old && !isPage(old)) throw apiRequired(ctx)
  if (!ctx.oauth?.accounts) throw new Error(L(ctx, '当前 Annulo 尚未提供 Facebook 授权连接；测试 API 请先用 facebook.connectPageToken', 'This Annulo build has no Facebook OAuth connection yet; use facebook.connectPageToken for API testing'))
  const accounts: string[] = ctx.oauth.accounts('facebook')
  const account = input?.account || old?.oauth_account || accounts[0]
  if (!account) throw new Error(L(ctx, '先到 Annulo 设置 → 连接中授权 Facebook', 'Connect Facebook in Annulo → Settings → Connections first'))
  if (!accounts.includes(account)) throw new Error(L(ctx, '指定的 Facebook 授权账号未连接', 'The selected Facebook account is not connected'))
  const pages = await pageApi.oauthPages(ctx, account)
  const eligible = pages.filter((p) => pageApi.canPublish(p) && (!old || p.id === (old.page_id || old.platform_uid)))
  if (old && !eligible.length) throw new Error(L(ctx, '这个授权账号不能向目标公共主页发布，请重新授权目标主页或选择其他账号', 'This account cannot publish to the selected Page. Authorize that Page or choose another account.'))
  return { choose: {
    type: 'facebook', profile: 'api', uid: account,
    desc: L(ctx, '选择要在这个项目中使用的 Facebook 公共主页。只有有发布权限的主页可以添加。', 'Choose the Facebook Pages to use in this project. Only Pages you can publish to can be added.'),
    pages: eligible.map((p) => ({
      id: p.id, name: p.name, label: L(ctx, '公共主页 · 官方 API', 'Page · official API'),
      added: !!ctx.db.query('social_accounts', { where: { type: 'facebook', platform_uid: p.id }, limit: 1 }).list[0],
    })),
  } }
}

/** 测试阶段：Page token 由用户在本机「设置 → 密钥」填写，项目和表里只存密钥名。 */
export async function connectPageToken(input: { page_id: string }, ctx: any) {
  requireMetaAccess(ctx)
  const id = String(input?.page_id ?? '').trim()
  const page = await pageApi.testPage(ctx, id)
  const t = now()
  const existing = ctx.db.query('social_accounts', { where: { type: 'facebook', platform_uid: id }, limit: 1 }).list[0]
  const fields = { fb_kind: 'page', page_id: id, platform_uid: id, name: page.name, handle: id, auth_mode: 'api', api_credential: 'page_token', oauth_account: '', login_status: 'ok', last_checked_at: t }
  if (existing) {
    ctx.db.update('social_accounts', existing.id, fields)
    return { id: existing.id, name: page.name, added: false, secret_name: pageApi.testSecretName(id) }
  }
  const row = ctx.db.insert('social_accounts', { type: 'facebook', ...fields, created_at: t })
  return { id: row.id, name: page.name, added: true, secret_name: pageApi.testSecretName(id) }
}

/** OAuth 登录完成后的主页选择；重新从 Meta 读取主页，绝不信任页面传来的名称或权限。 */
async function addChosenApi(input: { choose: { profile: string; uid: string }; page_ids: string[] }, ctx: any) {
  if (input?.choose?.profile !== 'api') throw new Error(L(ctx, '这次选择不是 Facebook API 授权', 'This is not a Facebook API selection'))
  const account = String(input.choose.uid ?? '')
  if (!ctx.oauth?.accounts?.('facebook')?.includes(account)) throw new Expired(L(ctx, 'Facebook 授权账号已断开，请重新连接', 'The Facebook account is disconnected; reconnect it'))
  const ids = [...new Set((input.page_ids ?? []).map(String))]
  if (!ids.length) throw new Error(L(ctx, '请至少选择一个公共主页', 'Choose at least one Page'))
  const pages = await pageApi.oauthPages(ctx, account)
  const selected = ids.map((id) => pages.find((p) => p.id === id))
  if (selected.some((p) => !p?.access_token || !pageApi.canPublish(p))) {
    throw new Error(L(ctx, '有主页已不在授权范围内，或没有发布权限，请重新授权后再选', 'A selected Page is no longer authorized or cannot publish; reconnect and choose again'))
  }
  const t = now()
  const added: { id: string; name: string }[] = []
  for (const page of selected as pageApi.ApiPage[]) {
    const existing = ctx.db.query('social_accounts', { where: { type: 'facebook', platform_uid: page.id }, limit: 1 }).list[0]
    const fields = { fb_kind: 'page', page_id: page.id, platform_uid: page.id, name: page.name, handle: page.id, auth_mode: 'api', api_credential: 'oauth', oauth_account: account, login_status: 'ok', last_checked_at: t }
    if (existing) {
      ctx.db.update('social_accounts', existing.id, fields)
      added.push({ id: existing.id, name: page.name })
    } else {
      const row = ctx.db.insert('social_accounts', { type: 'facebook', ...fields, created_at: t })
      added.push({ id: row.id, name: page.name })
    }
  }
  return { ids: added.map((p) => p.id), added }
}

export function setMode(input: { channel_id: string; mode: 'api' | 'browser' }, ctx: any) {
  const ch = fbChannel(ctx, input?.channel_id)
  if (!isPage(ch)) throw new Error(L(ctx, '官方 API 只支持 Facebook 公共主页', 'The official API supports Facebook Pages only'))
  if (input.mode !== 'api') throw apiRequired(ctx)
  if (!ch.api_credential) throw new Error(L(ctx, '这个主页还没有 API 授权', 'This Page has no API authorization yet'))
  ctx.db.update('social_accounts', ch.id, { auth_mode: input.mode, updated_at: now() })
  return { id: ch.id, mode: input.mode }
}

export async function addChosen(input: any, ctx: any) {
  requireMetaAccess(ctx)
  if (input?.choose?.profile === 'api') return addChosenApi(input, ctx)
  throw apiRequired(ctx)
}

export async function checkLogin(input: { channel_id: string }, ctx: any) {
  requireMetaAccess(ctx)
  const ch = fbChannel(ctx, input?.channel_id)
  if (!isApi(ch)) throw apiRequired(ctx)
  try {
    const page = await pageApi.pageInfo(ctx, ch, false)
    ctx.db.update('social_accounts', ch.id, { login_status: 'ok', last_checked_at: now(), name: page.name || ch.name })
    return { ok: true }
  } catch (e) {
    if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
    throw e
  }
}

/** Comments are fetched on demand, never saved to project tables. */
export async function comments(input: { post_id: string; after?: string }, ctx: any) {
  requireMetaAccess(ctx)
  const post = ctx.db.get('social_posts', input?.post_id)
  if (!post) throw new Error(L(ctx, '帖子不存在，请重新打开帖子。', 'Post not found. Open the post again.'))
  const ch = fbChannel(ctx, post.channel_id)
  if (!isApi(ch) || !isPage(ch)) throw new Error(L(ctx, '查看评论需要通过官方 API 连接 Facebook 公共主页。', 'Connect a Facebook Page through the official API to view comments.'))
  if (post.status !== 'published' || !post.post_id) throw new Error(L(ctx, '这条帖子尚无已发布记录，请先采集主页帖子。', 'This post has no published record. Collect the Page posts first.'))
  try {
    return await pageApi.postComments(ctx, ch, post.post_id, input.after ?? '')
  } catch (e) {
    if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
    throw e
  }
}

// ---- 帖子列表（采集、查重共用）----

type FbPost = { id: string; text: string; created: string; url: string; actor: string; views?: number; likes?: number; comments?: number; shares?: number; collects?: number }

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

export async function publish(input: { post_id: string; force_interval?: boolean; confirm_unpublished?: boolean; check_only?: boolean }, ctx: any) {
  requireMetaAccess(ctx)
  const p: Post | null = ctx.db.get('social_posts', input?.post_id)
  if (!p) throw new Error(L(ctx, '没有这条帖子：', 'No such post: ') + input?.post_id)
  if (p.status === 'published') throw new Error(L(ctx, `「${p.title}」已经发布过了`, `"${p.title}" is already published`))
  if (p.status === 'publishing' && p.claimed_at && Date.now() - Date.parse(p.claimed_at) < (p.video ? 60 : 10) * 60_000) throw new Error(L(ctx, `「${p.title}」正在发布`, `"${p.title}" is being published`))
  if (!['approved', 'scheduled', 'failed', 'publishing'].includes(p.status)) throw new Error(L(ctx, `「${p.title}」还没审核通过，不能发布`, `"${p.title}" isn't approved yet, so it can't be published`))
  const ch = fbChannel(ctx, p.channel_id)
  if (isApi(ch)) return publishApi(input, ctx, p, ch)
  throw apiRequired(ctx)
}

type ApiPublishState = { content: string; photo_ids: string[]; uploaded_at: string; attempted_at?: string }

/** 官方 Page API 发文字及图文；每张图片先上传，最后只创建一条帖子。 */
async function publishApi(input: { post_id: string; force_interval?: boolean; confirm_unpublished?: boolean; check_only?: boolean }, ctx: any, p: Post, ch: any) {
  if (!isPage(ch)) throw new Error(L(ctx, 'Facebook 官方 API 只能发布到公共主页', 'The Facebook API can publish to Pages only'))
  const tags: string[] = parse(p.tags, [])
  const images: string[] = parse(p.images, [])
  if (p.video) throw new Error(L(ctx, '当前 API 通道支持文字和图片，请移除视频', 'The API channel supports text and images; remove the video'))
  pageApi.validatePhotos(ctx, images)
  const bad = problems({ body: p.body, tags, images }, ctx)
  if (bad.length) throw new Error(bad.join('; '))
  const text = postText(p.body, tags)
  const interrupted = p.status === 'publishing' || p.status === 'failed'
  const priorClaim = Date.parse(p.claimed_at || '') || 0
  const sameText = (value: string) => String(value ?? '').trim().replace(/\s+/g, ' ')
  const content = JSON.stringify([ch.page_id || ch.platform_uid, text, images])
  const saved = parse<ApiPublishState | null>(p.facebook_api_state, null)
  const reuse = saved?.content === content && Array.isArray(saved.photo_ids) && saved.photo_ids.length <= images.length && saved.photo_ids.every((id) => /^\d+$/.test(id)) && !!Date.parse(saved.uploaded_at)
  // An unresolved feed attempt belongs to the previous content. Editing a draft
  // must not erase it or silently allow a second post with the edited caption.
  const unresolved = !!Date.parse(saved?.attempted_at || '')
  const previous = unresolved ? parse<any>(saved?.content, null) : null
  const previousValid = Array.isArray(previous) && previous.length === 3 && typeof previous[0] === 'string' && typeof previous[1] === 'string' && Array.isArray(previous[2]) && previous[2].every((url: any) => typeof url === 'string')
  if (input.check_only && !unresolved && !(!saved && !images.length && interrupted && priorClaim)) throw new Error(L(ctx, '没有待核对的 Facebook 发布记录', 'There is no unresolved Facebook publishing attempt'))
  let state: ApiPublishState = unresolved || reuse ? saved! : { content, photo_ids: [], uploaded_at: now() }
  const persist = () => ctx.db.update('social_posts', p.id, { facebook_api_state: JSON.stringify(state), updated_at: now() })
  ctx.db.update('social_posts', p.id, { status: 'publishing', claimed_at: now(), error: null, facebook_api_state: JSON.stringify(state) })
  let sendingFeed = false
  try {
    // Partial uploads have not sent a feed request, so resume them directly.
    // Legacy failed text posts have no saved API state; retain their recovery.
    const attempted = Date.parse(state.attempted_at || '') || (!saved && !images.length && interrupted ? priorClaim : 0)
    if (attempted) {
      const checkText = previousValid ? previous[1] : text
      const checkImages: string[] = previousValid ? previous[2] : images
      const samePage = !unresolved || (previousValid && previous[0] === String(ch.page_id || ch.platform_uid))
      const recent = samePage ? await pageApi.recentPosts(ctx, ch, 100, false, checkImages.length > 0) : []
      const hit = recent.find((item) => sameText(item.message) === sameText(checkText) && Date.parse(item.created_time) >= attempted - 60_000 && (!checkImages.length || (Array.isArray(state.photo_ids) && state.photo_ids.length === checkImages.length && item.photo_ids.length === state.photo_ids.length && state.photo_ids.every((id) => item.photo_ids.includes(id)))))
      if (hit) {
        ctx.db.update('social_posts', p.id, { status: 'published', post_id: hit.id, post_url: hit.permalink_url || `https://www.facebook.com/${hit.id}`, published_at: hit.created_time || now(), updated_at: now(), error: null, facebook_api_state: null, ...(saved?.content !== content && previousValid ? { body: hit.message, tags: '[]', images: JSON.stringify(checkImages) } : {}) })
        return { id: p.id, post_id: hit.id, already: true }
      }
      if (input.check_only || (unresolved && input.confirm_unpublished !== true)) throw new Error(L(ctx, '上次 Facebook 发布结果尚未确认。请打开公共主页核对上次尝试的内容，确认未发布后再重试。', 'The previous Facebook publishing result is still uncertain. Open the Page and check the previous content, then confirm it was not published before retrying.'))
      if (unresolved && !reuse) { state = { content, photo_ids: [], uploaded_at: now() }; persist() }
    }
    // Meta retains unpublished photos for about 24 hours. Keep a margin so old
    // uploads are replaced rather than attached after their expiry.
    if (images.length && Date.now() - Date.parse(state.uploaded_at) > 23 * 3600_000) {
      state = { content, photo_ids: [], uploaded_at: now() }
      persist()
    }
    for (let i = state.photo_ids.length; i < images.length; i++) {
      ctx.progress({ done: i, total: images.length, message: L(ctx, `正在上传 Facebook 图片 ${i + 1}/${images.length}…`, `Uploading Facebook image ${i + 1}/${images.length}…`) })
      const id = await pageApi.uploadPhoto(ctx, ch, images[i])
      state.photo_ids.push(id)
      persist()
    }
    ctx.progress({ message: L(ctx, `正在通过 Facebook 官方 API 发布到「${ch.name}」…`, `Publishing to "${ch.name}" through the Facebook API…`) })
    state.attempted_at = now()
    persist()
    sendingFeed = true
    const id = images.length ? await pageApi.publishPhotos(ctx, ch, text, state.photo_ids) : await pageApi.publishText(ctx, ch, text)
    ctx.db.update('social_posts', p.id, { status: 'published', post_id: id, post_url: `https://www.facebook.com/${id}`, published_at: now(), updated_at: now(), error: null, facebook_api_state: null })
    return { id: p.id, post_id: id }
  } catch (e: any) {
    if (sendingFeed && e?.graphRejected) { state.attempted_at = ''; persist() }
    ctx.db.update('social_posts', p.id, { status: 'failed', error: String(e?.message ?? e).slice(0, 1000), updated_at: now() })
    if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
    throw e
  }
}

/** 修改已发布的 Facebook 公共主页帖子正文和话题。远端确认成功后才回写发布记录；不修改原文章或媒体。 */
export async function edit(input: { post_id: string; body: string; tags?: string[] }, ctx: any) {
  requireMetaAccess(ctx)
  const p: Post | null = ctx.db.get('social_posts', input?.post_id)
  if (!p) throw new Error(L(ctx, '帖子不存在，请重新打开帖子。', 'Post not found. Open the post again.'))
  const ch = fbChannel(ctx, p.channel_id)
  if (!isApi(ch) || !isPage(ch)) throw new Error(L(ctx, '编辑已发布帖子需要通过官方 API 连接 Facebook 公共主页。', 'Connect a Facebook Page through the official API to edit published posts.'))
  if (p.status !== 'published' || !p.post_id) throw new Error(L(ctx, '只能编辑有平台 ID 的已发布帖子。', 'Only published posts with a platform ID can be edited.'))
  const tags = input.tags === undefined ? parse<unknown>(p.tags, []) : input.tags
  if (typeof input.body !== 'string' || !Array.isArray(tags) || tags.some((t) => typeof t !== 'string' || !t.trim())) throw new Error(L(ctx, '正文和话题格式无效。', 'Invalid text or hashtags.'))
  const issues = problems({ body: input.body, tags }, ctx)
  if (issues.length) throw new Error(issues.join('; '))
  try {
    await pageApi.updatePost(ctx, ch, p.post_id, postText(input.body, tags))
    ctx.db.update('social_posts', p.id, { body: input.body, tags: JSON.stringify(tags), updated_at: now() })
    return { updated: p.post_id, post_url: p.post_url }
  } catch (e) {
    if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
    throw e
  }
}

/**
 * 从 Facebook 上删除一条已发布的帖子，表里记成 removed 并清掉 post_id。
 * 个人号的「删除」是「移至回收站」（30 天内能在 Facebook 上恢复）；主页的帖子先切到主页身份再删。
 */
export async function remove(input: { post_id?: string; urn?: string; channel_id?: string }, ctx: any) {
  const p: Post | null = input?.post_id ? ctx.db.get('social_posts', input.post_id) : null
  if (input?.post_id && !p) throw new Error(L(ctx, '帖子不存在，请重新打开帖子。', 'Post not found. Open the post again.'))
  requireMetaAccess(ctx)
  const id = p?.post_id || input?.urn
  const ch = fbChannel(ctx, p?.channel_id || input?.channel_id || '')
  if (!isApi(ch)) throw apiRequired(ctx)
  if (!isPage(ch)) throw new Error(L(ctx, '请选择通过官方 API 连接的公共主页。', 'Choose a Page connected through the official API.'))
  if (p && p.status !== 'published') throw new Error(L(ctx, '只能从平台删除已发布的帖子。', 'Only published posts can be deleted from the platform.'))
  if (!id) throw new Error(L(ctx, '要给出已发布帖子的 ID', 'Provide a published post ID'))
  try {
    await pageApi.deletePost(ctx, ch, id)
  } catch (e) {
    if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
    throw e
  }
  if (p) ctx.db.update('social_posts', p.id, { status: 'removed', post_id: null, post_url: null, review_note: null, removed_at: now(), updated_at: now() })
  return { removed: id }
}

export async function collect(input: { channel_id?: string; pages?: number }, ctx: any) {
  requireMetaAccess(ctx)
  const chs = input?.channel_id ? [fbChannel(ctx, input.channel_id)] : ctx.db.query('social_accounts', { where: { type: 'facebook' }, limit: 100 }).list
  const out: any[] = []
  for (const ch of chs) {
    if (!isApi(ch)) throw apiRequired(ctx)
    if (!ch.platform_uid) {
      out.push({ channel: ch.name, skipped: L(ctx, '没登录', 'Not logged in') })
      continue
    }
    let posts: FbPost[]
    let followers: number | undefined
    let apiMetrics: pageApi.MetricState
    try {
      const data = await pageApi.collectData(ctx, ch)
      followers = data.followers
      apiMetrics = data.state
      posts = data.posts.map((p) => ({ id: p.id, text: p.message, created: p.created_time, url: p.permalink_url, actor: ch.page_id, likes: p.likes, comments: p.comments, shares: p.shares }))
    } catch (e) {
      if (e instanceof Expired) ctx.db.update('social_accounts', ch.id, { login_status: 'expired', last_checked_at: now() })
      throw e
    }
    const t = now()
    const day = localDay()
    const today = todayRows(ctx, ch.id, day)
    const totals = channelTotals(ctx, ch)
    const urlOf = (fp: FbPost) => fp.url || postUrl(ch, fp.id)
    // Annulo 发出去、没记上 id 的（含显示失败、卡在发布中其实发出去了的）：按文字和时间对上（_snapshot.ts 的 matchUnlinked）
    const unlinked: Post[] = unlinkedPosts(ctx, ch.id)
    let updated = 0
    let added = 0
    for (const fp of posts) {
      const values = Object.fromEntries(METRIC_KEYS.filter((k) => fp[k] != null).map((k) => [k, fp[k]]))
      const available = Object.keys(values)
      const metrics = { ...values, ...(available.length ? { metrics_at: t } : {}), facebook_api_metrics: JSON.stringify({ ...apiMetrics, available }) }
      let hit: any = ctx.db.query('social_posts', { where: { channel_id: ch.id, post_id: fp.id }, limit: 1 }).list[0]
      if (!hit) {
        const u: any = matchUnlinked(unlinked, fp.text, fp.created, (x: any) => postText(x.body, parse(x.tags, [])))
        if (u) {
          const patch = linkPatch(u, fp.id, urlOf(fp), fp.created)
          ctx.db.update('social_posts', u.id, patch)
          if (u.status !== 'published') totals.posts++
          hit = { ...u, ...patch }; unlinked.splice(unlinked.indexOf(u), 1)
        }
      }
      if (!hit || hit.status === 'published') {
        for (const k of METRIC_KEYS) if (fp[k] != null) totals[k] += fp[k]! - (hit ? Number(hit[k]) || 0 : 0)
        if (!hit) totals.posts++
      }
      if (hit) {
        const moved = available.length ? recordDay(ctx, ch.id, hit as any, day, values, today) : false
        ctx.db.update('social_posts', hit.id, moved ? { ...metrics, history: null } : metrics)
        updated++
      } else {
        const plain = fp.text.trim()
        const saved = ctx.db.insert('social_posts', {
          channel_id: ch.id, title: [...(plain.split('\n')[0] || '')].slice(0, 30).join(''), body: fp.text, status: 'published', source: 'platform',
          post_id: fp.id, post_url: urlOf(fp), images: '[]', published_at: fp.created || t, created_at: t, ...metrics,
        })
        if (available.length) recordDay(ctx, ch.id, saved, day, values, today)
        added++
      }
    }
    const patch: any = { collected_at: t, login_status: 'ok', last_checked_at: t, metric_totals: JSON.stringify(totals) }
    patch.facebook_api_metrics = JSON.stringify(apiMetrics)
    if (followers != null) patch.followers = followers
    ctx.db.update('social_accounts', ch.id, patch)
    const daily = {
      channel_id: ch.id, date: day,
      posts: totals.posts,
      ...(followers != null ? { followers } : {}),
      ...Object.fromEntries(METRIC_KEYS.filter((k) => apiMetrics.available.includes(k)).map((k) => [k, totals[k]])),
      updated_at: t,
    }
    const todayRow = ctx.db.query('social_daily', { where: { channel_id: ch.id, date: day }, limit: 1 }).list[0]
    if (todayRow) ctx.db.update('social_daily', todayRow.id, daily)
    else ctx.db.insert('social_daily', daily)
    out.push({ channel: ch.name, posts: posts.length, updated, added, followers: patch.followers, available_metrics: apiMetrics.available, warnings: apiMetrics.warnings })
  }
  return { channels: out }
}
