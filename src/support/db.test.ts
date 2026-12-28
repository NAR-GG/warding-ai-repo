import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Pool } from 'mysql2/promise'
import { bit, mysqlDb } from './db.ts'

test('BIT 컬럼의 Buffer 는 첫 바이트로 읽는다 (0 이면 false)', () => {
  assert.equal(bit(Buffer.from([1])), true)
  assert.equal(bit(Buffer.from([0])), false)
  assert.equal(bit(1), true)
  assert.equal(bit(0), false)
  assert.equal(bit(null), false)
})

test('추적을 끈 계정(enabled=Buffer 0)이 enabled 로 읽히지 않는다', async () => {
  const pool = {
    async query(sql: string) {
      if (sql.includes('FROM players')) return [[{ id: 1, name: 'Faker' }]]
      return [[
        { player_id: 1, riot_id: 'A#KR1', platform: 'KR', enabled: Buffer.from([1]) },
        { player_id: 1, riot_id: 'B#KR1', platform: 'KR', enabled: Buffer.from([0]) },
      ]]
    },
  } as unknown as Pool
  const [player] = await mysqlDb(pool).searchPlayers('Faker')
  assert.deepEqual(player.accounts.map((account) => account.enabled), [true, false])
})
