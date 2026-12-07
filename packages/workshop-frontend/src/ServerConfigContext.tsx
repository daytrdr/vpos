import { createContext, useContext } from 'react'
import { ServerConfig, AuthVendorInfo, resolveSiteName } from '@gadgets/workshop-shared/api'

/**
 * Deployment-level configuration fetched once at boot via PublicApi.getServerConfig().
 * `null` while still loading.
 */
export const ServerConfigContext = createContext<ServerConfig | null>(null)
export const ServerConfigErrorContext = createContext(false)

/** Returns the server config, or null while it is still loading. */
export function useServerConfig(): ServerConfig | null {
  return useContext(ServerConfigContext)
}

/** Returns whether the latest deployment-config request failed. */
export function useServerConfigError(): boolean {
  return useContext(ServerConfigErrorContext)
}

/**
 * Convenience: the admin-configured site name, falling back to the default while config is still
 * loading or when the admin hasn't set one.
 */
export function useSiteName(): string {
  return resolveSiteName(useContext(ServerConfigContext)?.siteName)
}

/** Convenience: the gatekeeper vendors offered as sign-in methods (empty until config loads / none). */
export function useAuthVendors(): AuthVendorInfo[] {
  return useContext(ServerConfigContext)?.authVendors ?? []
}

/** A link to a sign-in vendor's own page for managing the account a user signs in with. */
export type AccountLink = { vendorId: string; label: string; url: string }

/**
 * Convenience: the account pages of the deployment's sign-in vendors, for the user menu. A lone
 * link needs no vendor's name; several are told apart by it.
 */
export function useAccountLinks(): AccountLink[] {
  const vendors = useAuthVendors().filter((vendor) => vendor.accountUrl !== undefined)
  return vendors.map((vendor) => ({
    vendorId: vendor.vendorId,
    label: vendors.length === 1 ? 'Manage account' : `${vendor.displayName} account`,
    url: vendor.accountUrl!,
  }))
}

/** Convenience: whether the Cloudflare limits / top-up flow is enabled. */
export function useCloudflareLimitsEnabled(): boolean {
  return useContext(ServerConfigContext)?.cloudflareLimitsEnabled ?? false
}
