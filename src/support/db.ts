import { createPool, type Pool, type RowDataPacket } from 'mysql2/promise'
import type { AccountFact, GameFact, SoloRankFacts } from './diagnose.ts'

export type PlayerMatch = { id: number; name: string; accounts: { riotId: string; platform: string; enabled: boolean }[] }

export type AccountCheck = { status: 'exists_same' | 'exists_other' | 'missing'; playerName?: string }

export type SupportDb = {
  searchPlayers(name: string): Promise<PlayerMatch[]>
  soloRankFacts(playerId: number): Promise<SoloRankFacts | null>
  checkAccount(playerId: number, riotId: string): Promise<AccountCheck>
}

const FACT_WINDOW_DAYS = 30
const MAX_PLAYERS = 5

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
  return {
    async searchPlayers(name) {
      const [players] = await pool.query<Row[]>(
        'SELECT player_id AS id, player_name AS name FROM players WHERE player_name LIKE ? ORDER BY (player_name = ?) DESC, player_name LIMIT ?',
        [`%${escapeLike(name)}%`, name, MAX_PLAYERS],
      )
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
