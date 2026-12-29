import { createPool, type Pool, type RowDataPacket } from 'mysql2/promise'
import type { AccountFact, DayFacts, GameFact, SoloRankFacts } from './diagnose.ts'

export type PlayerMatch = { id: number; name: string; accounts: { riotId: string; platform: string; enabled: boolean }[] }

export type AccountCheck = { status: 'exists_same' | 'exists_other' | 'missing'; playerName?: string }

export type SupportDb = {
  searchPlayers(name: string): Promise<PlayerMatch[]>
  playersByIds(ids: number[]): Promise<PlayerMatch[]>
  soloRankFacts(playerId: number): Promise<SoloRankFacts | null>
  /** 고른 날짜(YYYY-MM-DD, DB 시간대 기준)에 한 솔랭만 본다. `platform` 을 주면 그 서버 계정의 게임만 본다. */
  soloRankDayFacts(playerId: number, date: string, platform: string | null): Promise<DayFacts | null>
  checkAccount(playerId: number, riotId: string): Promise<AccountCheck>
}

const FACT_WINDOW_DAYS = 30
const MAX_PLAYERS = 5
const MAX_DAY_GAMES = 30

function escapeLike(value: string) {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`)
}

type Row = RowDataPacket

/** BIT(1) 컬럼은 mysql2 가 Buffer 로 준다. `Boolean(Buffer)` 는 0 이어도 true 라서 첫 바이트로 읽는다. */
export function bit(value: unknown): boolean {
  if (Buffer.isBuffer(value)) return value[0] === 1
  return Boolean(value)
}

export function mysqlDb(pool: Pool): SupportDb {
  async function withAccounts(players: Row[]): Promise<PlayerMatch[]> {
    if (players.length === 0) return []
    const [accounts] = await pool.query<Row[]>(
      'SELECT player_id, riot_id, platform, enabled FROM player_riot_account WHERE player_id IN (?) ORDER BY primary_account DESC, id',
      [players.map((player) => player.id)],
    )
    return players.map((player) => ({
      id: Number(player.id),
      name: String(player.name),
      accounts: accounts
        .filter((account) => account.player_id === player.id)
        .map((account) => ({ riotId: String(account.riot_id), platform: String(account.platform), enabled: bit(account.enabled) })),
    }))
  }

  return {
    async searchPlayers(name) {
      const [players] = await pool.query<Row[]>(
        'SELECT player_id AS id, player_name AS name FROM players WHERE player_name LIKE ? ORDER BY (player_name = ?) DESC, player_name LIMIT ?',
        [`%${escapeLike(name)}%`, name, MAX_PLAYERS],
      )
      return withAccounts(players)
    },

    async playersByIds(ids) {
      const [players] = await pool.query<Row[]>('SELECT player_id AS id, player_name AS name FROM players WHERE player_id IN (?) ORDER BY player_name', [ids])
      return withAccounts(players)
    },

    async soloRankFacts(playerId) {
      const [players] = await pool.query<Row[]>('SELECT player_name AS name FROM players WHERE player_id = ?', [playerId])
      if (players.length === 0) return null
      const [accountRows] = await pool.query<Row[]>(
        'SELECT riot_id, platform, enabled, TIMESTAMPDIFF(MINUTE, last_match_checked_at, NOW()) AS checked_minutes_ago FROM player_riot_account WHERE player_id = ? ORDER BY primary_account DESC, id',
        [playerId],
      )
      const [gameRows] = await pool.query<Row[]>(
        `SELECT TIMESTAMPDIFF(MINUTE, detected_at, NOW()) AS age_minutes,
                TIMESTAMPDIFF(SECOND, game_ended_at, detected_at) AS seconds_after_end
           FROM player_solo_rank_game
          WHERE player_id = ? AND detected_at > NOW() - INTERVAL ${FACT_WINDOW_DAYS} DAY
          ORDER BY detected_at DESC LIMIT 100`,
        [playerId],
      )
      const [deliveryRows] = await pool.query<Row[]>(
        `SELECT event_type, COUNT(*) AS total
           FROM player_solo_rank_push_delivery
          WHERE player_id = ? AND status = 'SENT' AND created_at > NOW() - INTERVAL ${FACT_WINDOW_DAYS} DAY
          GROUP BY event_type`,
        [playerId],
      )
      const sent = (type: string) => Number(deliveryRows.find((row) => row.event_type === type)?.total ?? 0)
      const accounts: AccountFact[] = accountRows.map((row) => ({
        riotId: String(row.riot_id),
        platform: String(row.platform),
        enabled: bit(row.enabled),
        checkedMinutesAgo: row.checked_minutes_ago === null ? null : Number(row.checked_minutes_ago),
      }))
      const games: GameFact[] = gameRows.map((row) => ({
        ageMinutes: Number(row.age_minutes),
        secondsAfterEnd: row.seconds_after_end === null ? null : Number(row.seconds_after_end),
      }))
      return { playerName: String(players[0].name), accounts, games, startSent: sent('START'), endSent: sent('END') }
    },

    async soloRankDayFacts(playerId, date, platform) {
      const [players] = await pool.query<Row[]>('SELECT player_name AS name FROM players WHERE player_id = ?', [playerId])
      if (players.length === 0) return null
      const [accountRows] = await pool.query<Row[]>(
        `SELECT riot_id, platform, enabled, TIMESTAMPDIFF(MINUTE, last_match_checked_at, NOW()) AS checked_minutes_ago
           FROM player_riot_account WHERE player_id = ? ${platform ? 'AND platform = ?' : ''} ORDER BY primary_account DESC, id`,
        platform ? [playerId, platform] : [playerId],
      )
      // 플레이한 날짜는 시작·종료 시각을 우선하고 없으면 감지 시각을 쓴다(약 45% 가 시각이 비어 있다).
      // detected_at 은 플레이 시각 이후라서 날짜 이상으로 좁혀 두면 큰 표를 다 훑지 않는다.
      const [gameRows] = await pool.query<Row[]>(
        `SELECT game_id, TIMESTAMPDIFF(MINUTE, game_ended_at, detected_at) AS delay_minutes
           FROM player_solo_rank_game
          WHERE player_id = ? AND detected_at >= ? AND DATE(COALESCE(game_started_at, game_ended_at, detected_at)) = ?
            ${platform ? 'AND platform = ?' : ''}
          ORDER BY detected_at LIMIT ${MAX_DAY_GAMES}`,
        platform ? [playerId, date, date, platform] : [playerId, date, date],
      )
      const games = gameRows.map((row) => ({ gameId: String(row.game_id), delayMinutes: row.delay_minutes === null ? null : Number(row.delay_minutes) }))
      const [deliveryRows] =
        games.length === 0
          ? [[] as Row[]]
          : await pool.query<Row[]>(
              `SELECT event_type, status, COUNT(*) AS total FROM player_solo_rank_push_delivery
                WHERE player_id = ? AND game_id IN (?) GROUP BY event_type, status`,
              [playerId, games.map((game) => game.gameId)],
            )
      return {
        playerName: String(players[0].name),
        platform,
        accounts: accountRows.map((row) => ({
          riotId: String(row.riot_id),
          platform: String(row.platform),
          enabled: bit(row.enabled),
          checkedMinutesAgo: row.checked_minutes_ago === null ? null : Number(row.checked_minutes_ago),
        })),
        games,
        deliveries: deliveryRows.map((row) => ({
          eventType: row.event_type === 'END' ? 'END' : 'START',
          status: String(row.status),
          total: Number(row.total),
        })),
      }
    },

    async checkAccount(playerId, riotId) {
      const [rows] = await pool.query<Row[]>(
        'SELECT a.player_id, p.player_name FROM player_riot_account a JOIN players p ON p.player_id = a.player_id WHERE LOWER(a.riot_id) = LOWER(?) LIMIT 1',
        [riotId],
      )
      if (rows.length === 0) return { status: 'missing' }
      const row = rows[0]
      return { status: Number(row.player_id) === playerId ? 'exists_same' : 'exists_other', playerName: String(row.player_name) }
    },
  }
}

export function mysqlPoolFromEnv(env: NodeJS.ProcessEnv = process.env): Pool | null {
  const { SUPPORT_DB_HOST: host, SUPPORT_DB_USER: user, SUPPORT_DB_PASSWORD: password, SUPPORT_DB_NAME: database } = env
  if (!host || !user || !database) return null
  return createPool({
    host,
    user,
    password,
    database,
    port: Number(env.SUPPORT_DB_PORT || 3306),
    connectionLimit: 3,
    connectTimeout: 5000,
    waitForConnections: true,
    queueLimit: 20,
    ssl: env.SUPPORT_DB_SSL === 'true' ? { minVersion: 'TLSv1.2' } : env.SUPPORT_DB_SSL === 'insecure' ? { rejectUnauthorized: false } : undefined,
  })
}
