import { useNavigate } from '@tanstack/react-router'
import { DropdownMenu } from '@cloudflare/kumo'
import { ArrowSquareOut } from '@phosphor-icons/react'
import { useAuthenticatedApi } from '../AuthContext'
import { useServerConfig } from '../ServerConfigContext'
import { useAvatar } from '../useAvatar'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from './menuStyles'

/**
 * The account pages of the deployment's sign-in vendors: where a user manages the account they sign
 * in with. A vendor that is the only way to sign in needs no name, as on the sign-in page; beside
 * another way in, the link says whose page it is, since it is offered to everyone.
 */
function useAccountLinks() {
  const config = useServerConfig()
  const vendors = config?.authVendors ?? []
  const sole = vendors.length === 1 && !config?.passwordAuthEnabled
  return vendors.flatMap((vendor) => vendor.accountUrl === undefined ? [] : [{
    vendorId: vendor.vendorId,
    label: sole ? 'Manage account' : `Manage ${vendor.displayName} account`,
    url: vendor.accountUrl,
  }])
}

export default function UserMenu() {
  const { authenticatedApi, logout, currentUser, isAdmin } = useAuthenticatedApi()
  const navigate = useNavigate()
  const accountLinks = useAccountLinks()

  const avatarUrl = useAvatar(authenticatedApi, currentUser?.id)

  const initials = currentUser?.name
    ? currentUser.name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase()
    : 'U'

  return (
    <DropdownMenu>
      <DropdownMenu.Trigger
        render={
          <button
            className="flex h-11 w-11 cursor-pointer items-center justify-center overflow-hidden rounded-full bg-kumo-tint transition-colors hover:bg-kumo-fill md:h-7 md:w-7"
            title="Open profile menu"
            aria-label="Open profile menu"
          >
            {avatarUrl ? (
              <img src={avatarUrl} alt="" className="w-full h-full object-cover" />
            ) : (
              <span className="text-xs font-medium text-kumo-strong">{initials}</span>
            )}
          </button>
        }
      />
      <DropdownMenu.Content className={MENU_CONTENT} style={MENU_POSITIONER_STYLE}>
        <DropdownMenu.Item
          onClick={() => navigate({ to: '/profile' })}
          className={MENU_ITEM}
        >
          Profile
        </DropdownMenu.Item>
        <DropdownMenu.Item
          onClick={() => navigate({ to: '/providers' })}
          className={MENU_ITEM}
        >
          Providers
        </DropdownMenu.Item>
        {isAdmin && (
          <DropdownMenu.Item
            onClick={() => navigate({ to: '/admin' })}
            className={MENU_ITEM}
          >
            Admin
          </DropdownMenu.Item>
        )}
        {accountLinks.map((link) => (
          <DropdownMenu.LinkItem
            key={link.vendorId}
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            className={MENU_ITEM}
          >
            {link.label}
            <span className="sr-only"> (opens in a new tab)</span>
            <ArrowSquareOut aria-hidden className="ml-auto size-3.5 text-kumo-subtle" />
          </DropdownMenu.LinkItem>
        ))}
        <DropdownMenu.Separator />
        <DropdownMenu.Item
          variant="danger"
          onClick={logout}
          className={MENU_ITEM_DANGER}
        >
          Sign out
        </DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu>
  )
}
