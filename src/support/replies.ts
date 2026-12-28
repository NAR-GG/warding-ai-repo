import type { Answer } from './answer.ts'
import type { AccountCheck, PlayerMatch } from './db.ts'

export type Reply = { messages: string[]; escalate: boolean }

const FORM_FOLLOW_UP = '추가로 원하시는 기능이 있다면 아래 양식에 남겨 주세요.'

export function playersReply(players: PlayerMatch[]): Reply {
  if (players.length > 0) return { messages: [], escalate: false }
  return {
    messages: ['해당 이름의 선수를 찾지 못했어요. 이름을 다시 입력하시거나, 새 선수라면 아래 양식으로 알려 주세요.'],
    escalate: true,
  }
}

export function playerSummary(player: PlayerMatch) {
  const active = player.accounts.filter((account) => account.enabled)
  return active.length === 0
    ? `${player.name} 선수에게 등록된 계정이 아직 없어요.`
    : `${player.name} 선수에게 등록된 계정이에요: ${active.map((account) => `${account.riotId} (${account.platform})`).join(', ')}`
}

export function accountReply(check: AccountCheck): Reply {
  if (check.status === 'exists_same') {
    return { messages: [`이미 ${check.playerName ?? '이'} 선수에게 등록되어 있는 계정이에요.`], escalate: false }
  }
  if (check.status === 'exists_other') {
    return {
      messages: [`이 계정은 이미 ${check.playerName ?? '다른'} 선수에게 등록되어 있어요. 선수가 맞는지 확인해 주세요.`],
      escalate: true,
    }
  }
  return {
    messages: ['아직 등록되지 않은 계정이에요. 아래 양식에 선수 이름과 계정(이름#태그)을 남겨 주시면 확인 후 등록해 드릴게요.'],
    escalate: true,
  }
}

export function questionReply(answer: Answer): Reply {
  if (answer.found) return { messages: [answer.answer, FORM_FOLLOW_UP], escalate: true }
  return { messages: ['문서에서 알맞은 답을 찾지 못했어요. 아래 양식으로 남겨 주시면 확인해 드릴게요.'], escalate: true }
}
