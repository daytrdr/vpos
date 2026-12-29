import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@cloudflare/kumo'
import { BookOpen, ChatCircleDots, Desktop, ListChecks, Planet, SlidersHorizontal } from '@phosphor-icons/react'
import { useNavigate } from '@tanstack/react-router'
import type { AiChatAuthorInfo, AiChatMetadata, WorkpieceId } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import ChatInterface from '../../ChatInterface'
import { reportVisibleChat } from '../../features/notifications/visibleChat'
import { OrbitSettingsDialog } from '../../features/orbit/OrbitSettingsDialog'
import { OrbitWelcome } from '../../features/orbit/OrbitWelcome'
import { OrbitActions } from '../../features/orbit/OrbitActions'
import { OrbitMemories } from '../../features/orbit/OrbitMemories'
import { OrbitTasks } from '../../features/orbit/OrbitTasks'
import { OrbitComputer } from '../../features/orbit/OrbitComputer'
import { useWorkpieces } from '../../hooks/useWorkpieces'
import { useWorkspaceOpen } from '../../useWorkspaceOpen'

export type OrbitWorkspaceProps = {
  id: string
  /** The models Orbit can run on, newest first. */
  models: AiChatAuthorInfo[]
  /** The name of the model family the deployment runs Orbit on. */
  family: string
}

const panels = [
  ['chat', ChatCircleDots, 'Chat'], ['tasks', ListChecks, 'Tasks'],
  ['memory', BookOpen, 'Memory'], ['computer', Desktop, 'Computer'],
] as const

export const OrbitWorkspace = ({ id, models, family }: OrbitWorkspaceProps) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const navigate = useNavigate()
  const { overseer, metadata, error, retry } = useWorkspaceOpen({
    target: { workspace: id }, authenticatedApi, onMetadata: () => {}, onShareKeyConsumed: () => {}, onInvalidShareKey: () => {},
  })
  const { workpieces } = useWorkpieces(id, overseer?.stub)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [panel, setPanel] = useState<Exclude<typeof panels[number][0], 'chat'>>('computer')
  const [showSide, setShowSide] = useState(false)
  const [wide, setWide] = useState(false)
  const container = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!container.current) return
    const observer = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= 896))
    observer.observe(container.current)
    return () => observer.disconnect()
  }, [overseer, metadata?.id])
  const [selection, select] = useState<number | null>()
  const [chats, setChats] = useState<readonly AiChatMetadata[]>([])
  const [seed, setSeed] = useState<{ text: string; nonce: number }>()
  const chatPane = useRef<HTMLDivElement>(null)
  const orbit = metadata?.orbit
  const chatId = selection === undefined ? orbit?.mainChatId ?? null : selection
  const openChat = useCallback((next: number | null) => {
    setSeed(undefined)
    select(next)
    setShowSide(false)
  }, [])
  useEffect(() => reportVisibleChat(() => chatId !== null && chatPane.current?.getClientRects().length
    ? { workspaceId: id, chatId } : null), [id, chatId, showSide, panel])
  const outputOfWorkpiece = useCallback((w: WorkpieceId) => {
    const piece = workpieces.get(w)
    return piece?.type === 'gadget' ? piece.output : undefined
  }, [workpieces])
  const openPiece = (w: WorkpieceId) => void navigate({
    to: '/workspace/$id', params: { id }, search: { w, chat: workpieces.get(w)?.chatId ?? chatId ?? undefined },
  })

  if (error || (metadata && !orbit)) return (
    <div role="alert" className="p-6 text-sm">
      {error?.kind === 'message' ? error.message : 'Could not open your private workspace.'}
      <Button onClick={retry}>Retry</Button>
    </div>
  )
  if (!overseer || !orbit) return <p role="status" className="p-6 text-sm text-kumo-subtle">Loading conversation…</p>
  // The server picks the same one: the newest unless the owner prefers another that is available.
  const model = models.find(m => m.id === orbit.settings.preferredModelId) ?? models.at(0)
  const modelId = model?.id ?? null
  const name = orbit.settings.name
  const personalize = () => setSettingsOpen(true)
  const notice = !modelId ? `Orbit needs an available ${family} model to start.`
    : orbit.paused === 'unanswered' ? 'Daily briefs paused after three unanswered messages.'
      : orbit.paused ? 'Daily briefs paused because no model was available. Send a message to start them again.' : undefined

  return (
    <div ref={container} className="@container flex h-full flex-col bg-kumo-base text-kumo-default">
      <header className="flex flex-wrap items-center gap-2 border-b border-kumo-line px-3 py-2.5">
        <Planet weight="duotone" size={26} className="shrink-0 text-kumo-brand" />
        <div className="min-w-0 flex-1">
          <h1 className="truncate text-sm font-semibold">Orbit <span className="font-normal text-kumo-subtle">/ {name}</span></h1>
          <p className="truncate text-xs text-kumo-subtle">{model ? `${model.name} · High` : 'No model available'}</p>
        </div>
        <nav aria-label="Orbit views" className="flex gap-0.5 rounded-xl bg-kumo-tint p-1">
          {panels.map(([key, Icon, label]) => (
            <Button key={key} size="sm" variant="ghost" aria-label={label} icon={Icon}
              className={`aria-pressed:bg-kumo-base aria-pressed:shadow-sm ${key === 'chat' ? '@4xl:hidden' : ''}`}
              aria-pressed={key === 'chat' ? !showSide : (wide || showSide) && panel === key}
              onClick={() => {
                if (key !== 'chat') setPanel(key)
                setShowSide(key !== 'chat')
              }}>
              <span className="hidden @lg:inline">{label}</span>
            </Button>
          ))}
        </nav>
        <Button variant="ghost" shape="square" aria-label="Personalize Orbit" icon={SlidersHorizontal} onClick={personalize} />
      </header>
      {notice && <div role="status" className="flex items-center justify-between gap-2 bg-kumo-warning-tint px-4 py-2 text-xs">
        {notice}<Button size="xs" onClick={personalize}>Settings</Button>
      </div>}
      <OrbitActions state={orbit} overseer={overseer.stub} onOpen={openChat}>
      <div className="flex min-h-0 flex-1">
        <div ref={chatPane} className={`min-w-0 flex-1 @4xl:block @4xl:flex-[4] @4xl:border-r @4xl:border-kumo-line ${showSide ? 'hidden' : ''}`}>
          <ChatInterface
            workspaceId={id} overseer={overseer.stub} ownsWorkspace modeReadOnly restricted={metadata.containsRestrictedData}
            selectedChatId={chatId} onNavigateToChat={openChat} onChatListChange={setChats}
            orbit={{ modelId, name, seed, welcome: <OrbitWelcome name={name} onPersonalize={personalize}
              onPick={text => setSeed({ text, nonce: Date.now() })} /> }}
            pendingConsoleLogCount={0} consoleLogPreview="" consoleLogSeverity="info"
            onConsumeConsoleLogs={() => ''} onDiscardConsoleLogs={() => {}}
            workpieceOf={w => workpieces.get(w)} outputOfWorkpiece={outputOfWorkpiece}
            onOpenGadget={openPiece} onOpenWorkpieceCode={openPiece} onOpenFocus={focus => openPiece(focus.gadgetId)}
          />
        </div>
        <div className={`min-w-0 flex-1 @4xl:block @4xl:flex-[5] ${!showSide ? 'hidden' : ''}`}>
          {panel !== 'computer' && <div key={panel} className="h-full overflow-auto">
            {panel === 'memory' ? <OrbitMemories /> :
              <OrbitTasks workspaceId={id} state={orbit} chats={chats} chatId={chatId}
                overseer={overseer.stub} onOpen={openChat} onPersonalize={personalize} />}
          </div>}
          <div className={panel === 'computer' ? 'h-full p-2 @lg:p-3' : 'hidden'}>
            <OrbitComputer name={name} control={panel === 'computer' && (wide || showSide)
                ? { modelId, suggest: request => overseer.stub.suggestOrbitComputerStep(request),
                  computer: () => overseer.stub.getOrbitComputer() } : undefined}
              workpieces={[...workpieces.values()].filter(w => w.chatId == null || w.chatId === chatId)}
              onOpen={openPiece} />
          </div>
        </div>
      </div>
      </OrbitActions>
      {settingsOpen && <OrbitSettingsDialog state={orbit} models={models} family={family} onClose={() => setSettingsOpen(false)}
        onSave={settings => overseer.stub.setOrbitSettings(settings)} />}
    </div>
  )
}
