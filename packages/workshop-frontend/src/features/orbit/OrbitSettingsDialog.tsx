import { useState } from 'react'
import { Button, Dialog, Input, InputArea, Select, Switch } from '@cloudflare/kumo'
import { Link } from '@tanstack/react-router'
import { BellRinging, X } from '@phosphor-icons/react'
import type { AiChatAuthorInfo, OrbitSettings, OrbitState } from '@gadgets/workshop-shared/api'
import { OrbitWatchEditor } from './OrbitWatchEditor'
import { rpcFailureDescription } from '../../rpcErrors'

export const OrbitSettingsDialog = ({ state, models, onSave, onClose }: {
  state: OrbitState
  models: AiChatAuthorInfo[]
  onSave: (settings: OrbitSettings) => Promise<void>
  onClose: () => void
}) => {
  const { settings } = state
  const [name, setName] = useState(settings.name)
  const [instructions, setInstructions] = useState(settings.instructions)
  const [enabled, setEnabled] = useState(state.nextBriefAt !== undefined)
  const [time, setTime] = useState(settings.dailyBrief?.time ?? '08:00')
  const [zone, setZone] = useState(settings.timeZone ?? settings.dailyBrief?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [topics, setTopics] = useState(settings.watchlist ?? [])
  const [quiet, setQuiet] = useState(!!settings.quietHours)
  const [start, setStart] = useState(settings.quietHours?.start ?? '22:00')
  const [end, setEnd] = useState(settings.quietHours?.end ?? '07:00')
  const [modelId, setModelId] = useState(models.find(m => m.id === settings.modelId)?.id
    ?? (models.length === 1 ? models[0].id : null))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const save = async () => {
    setSaving(true)
    try {
      const timeZone = zone.trim()
      await onSave({ name, instructions, modelId, timeZone, watchlist: topics, quietHours: quiet ? { start, end } : undefined,
        dailyBrief: enabled ? { time, timeZone } : undefined })
      onClose()
    } catch (err) {
      setError(rpcFailureDescription(err) ?? 'Please try again.')
      setSaving(false)
    }
  }
  return (
    <Dialog.Root open onOpenChange={open => { if (!open && !saving) onClose() }}>
      <Dialog size="lg" className="responsive-dialog max-h-[90dvh] overflow-auto p-6">
        <div className="flex items-center justify-between">
          <Dialog.Title className="text-lg font-semibold">Personalize Orbit</Dialog.Title>
          <Button variant="ghost" shape="square" icon={X} aria-label="Close" onClick={onClose} disabled={saving} />
        </div>
        <Dialog.Description className="mb-5 mt-1 text-sm text-kumo-subtle">
          These preferences apply across your private conversations.
        </Dialog.Description>
        <form className="flex flex-col gap-4" onSubmit={e => { e.preventDefault(); void save() }}>
          <Input label="Assistant name" value={name} required maxLength={48} onChange={e => setName(e.target.value)} />
          <InputArea label="What should I remember?" rows={3} maxLength={2000} value={instructions}
            placeholder="My working hours, priorities, and how I like to get updates…"
            onChange={e => setInstructions(e.target.value)} />
          {models.length ? (
            <Select label="Opus 5.5 · High" value={modelId ?? ''} placeholder="Choose a model profile"
              className="w-full" onValueChange={value => setModelId(value || null)}
              renderValue={value => models.find(m => m.id === value)?.name ?? 'Choose a model profile'}>
              {models.map(m => <Select.Option value={m.id} key={m.id}>{m.name} · {m.id}</Select.Option>)}
            </Select>
          ) : (
            <p className="text-sm text-kumo-subtle">
              <Link className="text-kumo-link underline" to="/providers">Configure Opus 5.5</Link> through
              Anthropic, Bedrock Mantle or Azure Foundry, or ask your admin to enable high effort.
            </p>
          )}
          <Input label="Time zone" value={zone} required placeholder="America/Chicago" onChange={e => setZone(e.target.value)} />
          <div className="space-y-3 rounded-xl border border-kumo-line p-4">
            <div className="flex items-center gap-2">
              <span className="flex-1 text-sm font-medium">Quiet hours</span>
              <Switch aria-label="Quiet hours" checked={quiet} onCheckedChange={setQuiet} />
            </div>
            <p className="text-xs leading-5 text-kumo-subtle">
              Hold follow-up reminders until quiet hours end. Your daily brief keeps its own schedule.
            </p>
            {quiet && <div className="grid gap-3 sm:grid-cols-2">
              <Input label="From" type="time" value={start} onChange={e => setStart(e.target.value)} required />
              <Input label="Until" type="time" value={end} onChange={e => setEnd(e.target.value)} required />
            </div>}
          </div>
          <div className="space-y-3 rounded-xl border border-kumo-line bg-kumo-elevated p-4">
            <div className="flex items-center gap-2">
              <BellRinging size={17} />
              <span className="flex-1 text-sm font-medium">Daily brief</span>
              <Switch aria-label="Daily brief" checked={enabled} onCheckedChange={setEnabled} />
            </div>
            <p className="text-xs leading-5 text-kumo-subtle">
              Get a message in your main conversation about commitments and priorities, even when
              Orbit is closed. Each brief uses model credits. A busy chat skips that day. Three
              unanswered briefs pause delivery.
            </p>
            {enabled && <Input label="Time" type="time" value={time} onChange={e => setTime(e.target.value)} required />}
            {(enabled || topics.length > 0) && <OrbitWatchEditor topics={topics} onChange={setTopics} />}
          </div>
          {error && <p role="alert" className="text-sm text-kumo-danger">{error}</p>}
          <Button type="submit" variant="primary" loading={saving}
            disabled={saving || !name.trim() || (enabled && !modelId) || topics.some(t => !t.trim())}>Save preferences</Button>
        </form>
      </Dialog>
    </Dialog.Root>
  )
}
