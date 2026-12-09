import { useNavigate } from '@tanstack/react-router'
import { DropdownMenu } from '@cloudflare/kumo'
import { ArrowSquareOut } from '@phosphor-icons/react'
import { useAuthenticatedApi } from '../AuthContext'
import { useAuthVendors } from '../ServerConfigContext'
import { useAvatar } from '../useAvatar'
import { useUiFeatureFlag } from '../FeatureFlagsContext'
import { switchToNextUi } from '../features/ui-variant/switchToNextUi'
import { MENU_CONTENT, MENU_ITEM, MENU_ITEM_DANGER, MENU_POSITIONER_STYLE } from './menuStyles'

/**
 * The account pages of the deployment's sign-in vendors: where a user manages the account they sign
 * in with. A lone link reads "Manage account"; several are told apart by their vendors' names.
 */
function useAccountLinks() {
  const vendors = useAuthVendors().flatMap((vendor) =>
    vendor.accountUrl === undefined ? [] : [{ ...vendor, accountUrl: vendor.accountUrl }])
  return vendors.map((vendor) => ({
    vendorId: vendor.vendorId,
    label: vendors.length === 1 ? 'Manage account' : `Manage ${vendor.displayName} account`,
    url: vendor.accountUrl,
  }))
}

export default function UserMenu() {
  const { authenticatedApi, logout, currentUser, isAdmin } = useAuthenticatedApi()
  const navigate = useNavigate()
  const accountLinks = useAccountLinks()
  // Users the `workshop-frontend-experimental` flag is on for stay in this UI until they choose the new one here.
  const nextUi = useUiFeatureFlag('workshop-frontend-experimental')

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
        {nextUi.enabled && (
          <DropdownMenu.Item onClick={() => switchToNextUi()} className={MENU_ITEM}>
            Try the new design
          </DropdownMenu.Item>
        )}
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
