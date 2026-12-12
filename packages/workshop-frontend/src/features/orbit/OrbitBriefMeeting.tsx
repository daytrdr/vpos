import type { RpcStub } from 'capnweb'
import type { AiChatMessage, Overseer } from '@gadgets/workshop-shared/api'
import { useOrbitActions } from './orbitActionContext'
import { OrbitMeetingCard } from './OrbitMeetingCard'

export const OrbitBriefMeeting = ({ overseer, message }: {
  overseer: RpcStub<Overseer>
  message: Extract<AiChatMessage, { type: 'agentNudge' }>
}) => {
  const { state } = useOrbitActions()
  const calendar = state.meetingPrep
  if (!calendar || message.chatId !== state.mainChatId || calendar.briefSequence !== message.sequence ||
      !state.settings.dailyBrief) return null
  return <OrbitMeetingCard key={calendar.id} overseer={overseer} calendar={calendar}
    timeZone={state.settings.dailyBrief.timeZone} expires={message.timestamp.getTime() + 86400000} />
}
