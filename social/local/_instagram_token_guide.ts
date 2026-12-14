import { L } from './_i18n'
import { request } from './_instagram_api'

async function whoIs(ctx: any, token: string) {
  const me = await request(ctx, '/me', token, { fields: 'user_id,username' })
  if (typeof me?.user_id !== 'string' || !/^\d{1,32}$/.test(me.user_id) || typeof me.username !== 'string') throw new Error(L(ctx, 'Instagram 没有返回账号信息，请重新生成口令。', 'Instagram did not return the account; generate the token again.'))
  return { account_id: me.user_id, username: me.username.toLowerCase() }
}

/**
 * 读页面刚写进的临时密钥（只认 INSTAGRAM_USER_TOKEN_ 开头），向 Instagram 问它是哪个账号。
 * 页面拿到账号 ID 后再把口令写进 INSTAGRAM_USER_TOKEN_<账号 ID>。不返回口令。
 */
export async function identifyToken(input: { secret: string }, ctx: any) {
  const name = String(input?.secret || '')
  if (!/^INSTAGRAM_USER_TOKEN_[A-Z0-9_]{1,40}$/.test(name)) throw new Error('Invalid secret name')
  const token = String(ctx.secrets.get(name) || '').trim()
  if (!token) throw new Error(L(ctx, '没有读到口令，请重新粘贴。', 'No token found; paste it again.'))
  if (!/^[A-Za-z0-9._~-]+$/.test(token)) throw new Error(L(ctx, '口令格式不对：请只复制口令本身，不要带空格或别的文字。', 'Invalid token format: copy only the token, without spaces or other text.'))
  if (/^EA/.test(token)) throw new Error(L(ctx, '这是 Facebook 的口令（EA 开头），要用「API setup with Instagram login」页面生成的 Instagram 口令（IG 开头）。', 'This is a Facebook token (starts with EA). Use the Instagram token (starts with IG) from "API setup with Instagram login".'))
  return whoIs(ctx, token)
}
