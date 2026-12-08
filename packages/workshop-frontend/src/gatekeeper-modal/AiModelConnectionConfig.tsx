import { Fragment } from 'react'
import { Select, type PortalContainer } from '@cloudflare/kumo'
import type { AiChatAuthorInfo, ModelKind } from '@gadgets/workshop-shared/api'
import { ConnectionConfigField } from './ConnectionConfigField'

const GROUP_LABELS: Record<ModelKind, string> = {
  language: 'Language models',
  decision: 'Decision models',
  image: 'Image models',
}

export interface AiModelConnectionConfigProps {
  /** The user's models of each kind, as `listModels(kind)` lists them. */
  models: Record<ModelKind, AiChatAuthorInfo[]>
  selectedModelId: string | undefined
  onSelectedModelIdChange: (id: string | undefined) => void
  selectContainer?: PortalContainer
}

export function AiModelConnectionConfig({
  models,
  selectedModelId,
  onSelectedModelIdChange,
  selectContainer,
}: AiModelConnectionConfigProps) {
  const groups = (Object.keys(GROUP_LABELS) as ModelKind[])
    .map(kind => ({ label: GROUP_LABELS[kind], models: models[kind] }))
    .filter(group => group.models.length > 0)

  return (
    <section className="grid gap-3">
      <ConnectionConfigField
        label="Model"
        description="Language models write text. Decision models answer questions with probabilities. Image models make images from a description."
      >
        <Select
          aria-label="Select an AI model"
          className="w-full text-sm [&_button]:!h-9"
          container={selectContainer}
          placeholder="Select an AI model"
          value={selectedModelId}
          onValueChange={(v) => onSelectedModelIdChange(v as string | undefined)}
          renderValue={(id) => groups.flatMap(group => group.models).find((m) => m.id === id)?.name ?? id}
        >
          {groups.map((group, index) => (
            <Fragment key={group.label}>
              {index > 0 && <Select.Separator />}
              <Select.Group>
                <Select.GroupLabel>{group.label}</Select.GroupLabel>
                {group.models.map(model => (
                  <Select.Option key={model.id} value={model.id}>
                    {model.name}
                  </Select.Option>
                ))}
              </Select.Group>
            </Fragment>
          ))}
        </Select>
      </ConnectionConfigField>
    </section>
  )
}
