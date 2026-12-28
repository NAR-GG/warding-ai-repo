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

export type Verdict = 'no_account' | 'no_record' | 'streamer_likely' | 'recorded'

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
