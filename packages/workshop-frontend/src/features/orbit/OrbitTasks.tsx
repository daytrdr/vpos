import { Button } from '@cloudflare/kumo'
import { ArrowUpRight, BellRinging, ChatCircle, Plus } from '@phosphor-icons/react'
import { Link } from '@tanstack/react-router'
import type { RpcStub } from 'capnweb'
import type { AiChatMetadata, OrbitState, Overseer } from '@gadgets/workshop-shared/api'
import { unreadCountOf, useUnreadState } from '../notifications/UnreadStateBridge'
import { OrbitWatchHistory } from './OrbitWatchHistory'
import { OrbitCommitments } from './OrbitCommitments'
import { OrbitRoutines } from './OrbitRoutines'
import { OrbitCalendar } from './OrbitCalendar'
import { OrbitDraftMailbox } from './OrbitDraftMailbox'

const status = (chat: AiChatMetadata) => {
  if (chat.awaitingDecision) return 'Needs you'
  if (chat.activeAgent) return 'Working'
  if (chat.pendingActions || chat.proposedChangeWorkpieces?.length) return 'Review changes'
  if (chat.lastTurnFailed) return 'Interrupted'
  return chat.lastActive.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

export const OrbitTasks = ({ workspaceId, state, chats, chatId, overseer, onOpen, onPersonalize }: {
  workspaceId: string
  state: OrbitState
  chats: readonly AiChatMetadata[]
  chatId: number | null
  overseer: RpcStub<Overseer>
  onOpen: (chat: number | null) => void
  onPersonalize: () => void
}) => {
  const unread = useUnreadState()
  const brief = state.settings.dailyBrief
  const next = brief && state.nextBriefAt && new Date(state.nextBriefAt).toLocaleString(undefined, {
    timeZone: brief.timeZone, weekday: 'short', hour: 'numeric', minute: '2-digit',
  })
  const tasks = chats.filter(chat => !chat.spawnerName).toSorted((a, b) =>
    Number(b.id === state.mainChatId) - Number(a.id === state.mainChatId) ||
    b.lastActive.getTime() - a.lastActive.getTime())
  return (
    <div className="mx-auto max-w-2xl space-y-6 p-5 text-sm">
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold tracking-tight">Tasks</h2>
        <Button icon={Plus} size="sm" variant="primary" onClick={() => onOpen(null)}>New task</Button>
      </div>
      <div className="space-y-1">
        {tasks.map(chat => {
          const count = unreadCountOf(unread, workspaceId, chat.id)
          return (
            <button type="button" key={chat.id} onClick={() => onOpen(chat.id)} aria-current={chat.id === chatId}
              className="flex w-full items-center gap-3 rounded-xl px-3 py-3 text-left transition-colors hover:bg-kumo-tint aria-current:bg-kumo-tint">
              <ChatCircle size={18} />
              <span className="flex-1 truncate">{chat.id === state.mainChatId ? 'Main conversation' : chat.title || 'New task'}</span>
              {count > 0 && <span className="rounded-full bg-kumo-brand px-2 text-xs text-kumo-inverse">{count}</span>}
              <span className="text-xs text-kumo-subtle">{status(chat)}</span>
            </button>
          )
        })}
      </div>
      <OrbitCommitments />
      <div className="flex items-center gap-3 rounded-xl border border-kumo-line p-4">
        <BellRinging className="shrink-0 text-kumo-brand" size={22} weight="duotone" />
        <div className="flex-1">
          <h3 className="font-medium">Daily brief</h3>
          <p className="mt-1 text-xs text-kumo-subtle">
            {next ? `Next · ${next} · ${brief?.timeZone}` : state.paused ? 'Paused' : 'Get a daily message in your main conversation.'}
          </p>
        </div>
        <Button size="sm" onClick={onPersonalize}>{brief ? 'Manage' : 'Set up'}</Button>
      </div>
      <OrbitCalendar overseer={overseer} state={state} />
      <OrbitDraftMailbox overseer={overseer} mailbox={state.draftMailbox} />
      <OrbitWatchHistory state={state} workspaceId={workspaceId} />
      <OrbitRoutines overseer={overseer} />
      <div className="flex flex-wrap gap-5 border-t border-kumo-line pt-5 text-xs font-medium text-kumo-link">
        <Link to="/gatekeepers">Connections <ArrowUpRight className="inline" /></Link>
        <Link to="/workspace/$id" params={{ id: workspaceId }} search={{ chat: chatId ?? undefined }}>
          Workspace and files <ArrowUpRight className="inline" />
        </Link>
      </div>
    </div>
  )
}
