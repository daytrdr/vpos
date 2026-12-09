import { createFileRoute, useNavigate, useRouter } from '@tanstack/react-router'
import { itemPage } from '@/aside/asideItems'
import { TemplatePane } from '@/library/TemplatePane'

/** One template's own page, opened from where the templates are listed. Using it shows what it made. */
export const Route = createFileRoute('/_app/library/templates/$templateId')({
  component: TemplatePage,
})

function TemplatePage() {
  const { templateId } = Route.useParams()
  const navigate = useNavigate()
  const router = useRouter()
  return (
    <TemplatePane
      // Another template starts over: what was chosen to set one up is not another's.
      key={templateId}
      templateId={templateId}
      onOpenTemplate={({ id }) => navigate({ to: '/library/templates/$templateId', params: { templateId: id } })}
      templateHref={({ id }) => router.buildLocation({ to: '/library/templates/$templateId', params: { templateId: id } }).href}
      onBack={() => navigate({ to: '/library/templates' })}
      onMade={({ workspaceId, gadgetId, app }) => navigate(itemPage(workspaceId, { kind: 'output', workpieceId: gadgetId }, app))}
    />
  )
}
