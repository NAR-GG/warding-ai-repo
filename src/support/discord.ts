type Fetch = typeof fetch

export type Speaker = 'user' | 'bot'

export type Account = { id: number; nickname: string; email: string | null }

export type Relay = { send(session: string, from: Speaker, text: string, account?: Account | null): void }

type Session = { threadId: string | null; failed: boolean; count: number; touched: number; tail: Promise<void> }

const NAMES: Record<Speaker, string> = { user: '사용자', bot: '문의봇' }
const MAX_SESSIONS = 500
const MAX_MESSAGES = 80
const TTL = 6 * 3_600_000
const SUPPRESS_EMBEDS = 4

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function header(account: Account | null | undefined) {
  if (!account) return '문의자: 비회원 또는 확인되지 않음\n\n'
  return `문의자: ${account.nickname} (회원 #${account.id})\n이메일: ${account.email ?? '소셜 계정에서 받지 못함'}\n(앱이 알려 준 정보라 검증되지 않았어요)\n\n`
}

function threadName(text: string, account: Account | null | undefined) {
  return `${text.replace(/\s+/g, ' ').trim().slice(0, 50)} · ${account ? account.nickname : '비회원'}`.slice(0, 100)
}

export function discordRelay(webhookUrl: string, fetchImpl: Fetch = fetch, sleep: (ms: number) => Promise<unknown> = wait): Relay {
  const sessions = new Map<string, Session>()

  function prune(now: number) {
    for (const [id, session] of sessions) if (now - session.touched > TTL) sessions.delete(id)
  }

  async function post(payload: Record<string, unknown>, threadId: string | null): Promise<{ channel_id?: string }> {
    const url = new URL(webhookUrl)
    url.searchParams.set('wait', 'true')
    if (threadId) url.searchParams.set('thread_id', threadId)
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      })
      if (response.status === 429 && attempt === 0) {
        const body = (await response.json().catch(() => ({}))) as { retry_after?: number }
        await sleep(Math.min(Number(body.retry_after) || 1, 5) * 1000)
        continue
      }
      if (!response.ok) {
        const detail = (await response.json().catch(() => ({}))) as { code?: number; message?: string }
        throw new Error(`discord ${response.status} code=${detail.code ?? '-'} ${String(detail.message ?? '').slice(0, 120)}`)
      }
      return (await response.json()) as { channel_id?: string }
    }
    throw new Error('discord 429')
  }

  return {
    send(sessionId, from, text, account) {
      const now = Date.now()
      prune(now)
      let session = sessions.get(sessionId)
      if (!session) {
        if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string)
        session = { threadId: null, failed: false, count: 0, touched: now, tail: Promise.resolve() }
        sessions.set(sessionId, session)
      }
      if (session.failed || session.count >= MAX_MESSAGES) return
      const current = session
      current.count++
      current.touched = now
      current.tail = current.tail.then(async () => {
        if (current.failed) return
        const payload = { content: text.slice(0, 1900), username: NAMES[from], allowed_mentions: { parse: [] }, flags: SUPPRESS_EMBEDS }
        try {
          if (current.threadId === null) {
            const created = await post(
              { ...payload, content: `${header(account)}${text}`.slice(0, 1900), thread_name: threadName(text, account) },
              null,
            )
            if (!created.channel_id) throw new Error('스레드 id 를 받지 못했습니다')
            current.threadId = created.channel_id
          } else {
            await post(payload, current.threadId)
          }
        } catch (error) {
          if (current.threadId === null) current.failed = true
          console.error('[support] 디스코드 전달 실패', error instanceof Error ? error.message : error)
        }
      })
    },
  }
}
