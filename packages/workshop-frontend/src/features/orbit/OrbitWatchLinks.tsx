import { ArrowUpRight } from '@phosphor-icons/react'
import type { OrbitWatchLink } from '@gadgets/workshop-shared/api'

export const OrbitWatchLinks = ({ links, checkedAt, onOpen }: {
  links: OrbitWatchLink[]
  checkedAt: number
  onOpen: () => void
}) => (
  <ul className="space-y-3">
    {links.map(link => {
      const url = URL.parse(link.url)
      if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
      return (
        <li key={link.url} className="space-y-1 break-words">
          <a href={url.href} target="_blank" rel="noopener noreferrer" className="text-sm font-medium text-kumo-link hover:underline"
            onClick={onOpen}><bdi>{link.title}</bdi> <ArrowUpRight className="inline" /></a>
          <p className="text-xs text-kumo-subtle">
            {url.hostname} · {link.modifiedAt ? 'Updated' : 'Checked'} {new Date(link.modifiedAt ?? checkedAt).toLocaleDateString()}
          </p>
          {link.excerpt && <p className="line-clamp-3 text-xs leading-5 text-kumo-subtle"><bdi>{link.excerpt}</bdi></p>}
        </li>
      )
    })}
  </ul>
)
