export type AccountFact = { riotId: string; platform: string; enabled: boolean; checkedMinutesAgo: number | null }

export type GameFact = { ageMinutes: number; secondsAfterEnd: number | null }

export type SoloRankFacts = {
  playerName: string
  accounts: AccountFact[]
  games: GameFact[]
  startSent: number
  endSent: number
}

export const PLAYED_WITHIN = { '1h': 60, today: 24 * 60, '3d': 3 * 24 * 60 } as const

export type PlayedWithin = keyof typeof PLAYED_WITHIN

export type Verdict =
  | 'no_account'
  | 'no_record'
  | 'streamer_likely'
  | 'recorded'
  | 'quiet_hours'
  | 'late_detected'
  | 'push_failed'
  | 'no_delivery'

export type Diagnosis = { verdict: Verdict; message: string; escalate: boolean }

const AFTER_END_TOLERANCE_SECONDS = -60
const STREAMER_RATIO = 0.8

export function isFoundAfterEnd(game: GameFact) {
  return game.secondsAfterEnd !== null && game.secondsAfterEnd >= AFTER_END_TOLERANCE_SECONDS
}

export function diagnose(facts: SoloRankFacts, playedWithin: PlayedWithin): Diagnosis {
  const active = facts.accounts.filter((account) => account.enabled)
  if (active.length === 0) {
    return {
      verdict: 'no_account',
      message: `${facts.playerName} 선수의 활성화된 솔랭 계정이 서비스에 등록되어 있지 않아요. 계정을 추가하고 싶으시면 "선수 계정을 추가하고 싶어요"를 이용해 주세요.`,
      escalate: false,
    }
  }
  const windowMinutes = PLAYED_WITHIN[playedWithin]
  const inWindow = facts.games.filter((game) => game.ageMinutes <= windowMinutes)
  if (inWindow.length === 0) {
    return {
      verdict: 'no_record',
      message: `서버에 ${facts.playerName} 선수의 해당 시간대 솔랭 기록이 없어요. 계정이 등록돼 있는데도 감지하지 못한 경우라서, 서버 지연이나 다른 계정 사용일 수 있어요. 아래 문의 양식으로 선수 이름과 솔랭을 한 시간을 남겨 주시면 확인해 드릴게요.`,
      escalate: true,
    }
  }
  const dated = facts.games.filter((game) => game.secondsAfterEnd !== null)
  const lateCount = dated.filter(isFoundAfterEnd).length
  if (dated.length > 0 && lateCount / dated.length >= STREAMER_RATIO) {
    return {
      verdict: 'streamer_likely',
      message: `${facts.playerName} 선수는 스트리머 모드로 솔랭을 하는 것으로 보여요(추정). 이 경우 게임 중에는 감지할 수 없어서 "솔랭 시작" 알림이 가지 않고, 끝난 뒤에만 알 수 있어요. 마이페이지 또는 선수 알림 설정에서 "솔랭 종료 알림"을 켜 두시면 게임이 끝난 뒤 알림을 받으실 수 있어요.`,
      escalate: false,
    }
  }
  return {
    verdict: 'recorded',
    message: `서버는 ${facts.playerName} 선수의 솔랭을 정상적으로 기록했어요. 알림이 오지 않았다면 기기 쪽 설정일 가능성이 커요. 선수 알림의 "솔랭 시작"이 켜져 있는지, 앱 알림 권한이 허용돼 있는지, 방해 금지 시간이 아닌지 확인해 주세요. 그래도 안 되면 아래 문의 양식으로 알려 주세요.`,
    escalate: true,
  }
}

// ---- 날짜·계정을 정해서 보는 진단 ----

/** 고른 날짜에 서버가 기록한 게임 하나. `delayMinutes` 는 게임이 끝난 뒤 서버가 발견하기까지(끝난 시각을 모르면 null). */
export type DayGame = { gameId: string; delayMinutes: number | null }

/** 그 날짜 게임들의 발송 기록을 이벤트·상태별로 센 것. 회원별 구분은 이 DB 에 없어 선수·게임 단위다. */
export type DayDelivery = { eventType: 'START' | 'END'; status: string; total: number }

export type DayFacts = {
  playerName: string
  /** 사용자가 고른 계정의 서버(KR·NA1…). 고르지 않았으면 null. 게임 표에는 계정이 아니라 서버만 있다. */
  platform: string | null
  accounts: AccountFact[]
  games: DayGame[]
  deliveries: DayDelivery[]
}

/** 게임이 끝나고 이 시간(분)을 넘겨서 기록했다면 실시간으로 감지한 게 아니라 나중에 몰아 기록한 것으로 본다. */
export const LATE_DETECTION_MINUTES = 120

const FORM = '아래 문의 양식으로 선수 이름과 솔랭을 한 날짜를 남겨 주시면 확인해 드릴게요.'

export function diagnoseDay(facts: DayFacts): Diagnosis {
  const name = facts.playerName
  const active = facts.accounts.filter((account) => account.enabled)
  if (active.length === 0) {
    return {
      verdict: 'no_account',
      message: `${name} 선수의 활성화된 솔랭 계정이 서비스에 등록되어 있지 않아요. 계정을 추가하고 싶으시면 "선수 계정을 추가하고 싶어요"를 이용해 주세요.`,
      escalate: false,
    }
  }
  if (facts.games.length === 0) {
    return {
      verdict: 'no_record',
      message: `서버에는 그날 ${name} 선수의 솔랭 기록이 없어요. 등록된 계정이 아닌 다른 계정으로 한 솔랭이거나, 서버가 그 게임을 아직 발견하지 못했을 수 있어요. ${FORM}`,
      escalate: true,
    }
  }

  const count = (type: 'START' | 'END', status?: string) =>
    facts.deliveries
      .filter((row) => row.eventType === type && (status === undefined || row.status === status))
      .reduce((sum, row) => sum + row.total, 0)
  const startSent = count('START', 'SENT')
  const startAny = count('START')
  const endSent = count('END', 'SENT')

  // 시작 알림을 실제로 보냈다 → 서버는 제대로 기록하고 보냈다. 안 왔다면 기기·설정 쪽이다.
  if (startSent > 0) {
    return {
      verdict: 'recorded',
      message: `서버는 그날 ${name} 선수의 솔랭을 제대로 기록했고 "솔랭 시작" 알림도 보냈어요. 알림이 오지 않았다면 기기 쪽일 가능성이 커요. 선수 알림의 "솔랭 시작"이 켜져 있는지, 앱 알림 권한이 허용돼 있는지, 방해 금지 시간이 아닌지 확인해 주세요. 그래도 안 되면 ${FORM}`,
      escalate: true,
    }
  }
  // 시작 알림 기록은 있는데 보내진 건 없다.
  if (startAny > 0) {
    if (count('START', 'FAILED') > 0) {
      return {
        verdict: 'push_failed',
        message: `서버는 그날 ${name} 선수의 솔랭을 기록했지만 "솔랭 시작" 알림 발송이 실패한 기록이 있어요. 서버 쪽 문제일 수 있어요. ${FORM}`,
        escalate: true,
      }
    }
    return {
      verdict: 'quiet_hours',
      message: `서버는 그날 ${name} 선수의 솔랭을 기록했지만 "솔랭 시작" 알림이 방해 금지 시간에 걸려 보내지지 않았어요. 마이페이지의 방해 금지 시간 설정을 확인해 주세요.`,
      escalate: false,
    }
  }
  // 시작 기록은 없고 종료 알림만 있다 → 게임 중에는 감지하지 못한 것(스트리머 모드).
  if (endSent > 0) {
    return {
      verdict: 'streamer_likely',
      message: `서버에는 그날 ${name} 선수의 "솔랭 종료" 알림만 기록돼 있어요. 스트리머 모드로 게임해서 게임 중에는 감지하지 못하고 끝난 뒤에야 알 수 있었던 것으로 보여요. 이 경우 "솔랭 시작" 알림은 갈 수 없어요. 선수 알림 설정에서 "솔랭 종료 알림"을 켜 두시면 게임이 끝난 뒤 알림을 받으실 수 있어요.`,
      escalate: false,
    }
  }
  // 게임은 기록됐는데 발송 기록이 전혀 없다.
  const delayed = facts.games.filter((game) => game.delayMinutes !== null && game.delayMinutes > LATE_DETECTION_MINUTES)
  if (delayed.length === facts.games.length) {
    return {
      verdict: 'late_detected',
      message: `서버가 그날 ${name} 선수의 솔랭을 게임이 끝나고 한참 뒤에야 발견해서 알림이 보내지지 않았어요. 서버 쪽 감지가 늦어진 경우라 설정 문제가 아니에요. ${FORM}`,
      escalate: true,
    }
  }
  return {
    verdict: 'no_delivery',
    message: `서버는 그날 ${name} 선수의 솔랭을 기록했지만 알림 발송 기록이 없어요. 서버 쪽 확인이 필요해요. ${FORM}`,
    escalate: true,
  }
}
