import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Badge, Button, Input, Loader, Table, useKumoToastManager } from '@cloudflare/kumo'
import { ArrowsClockwise, MagnifyingGlass, SignOut } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { AdminApi, AdminUserRecord } from '@gadgets/workshop-shared/api'
import { formatFullTimestamp } from '../../utils/formatTimestamp'
import { classifyRpcError, logRpcFailure, rpcFailureDescription } from '../../rpcErrors'
import { UserActionDialog, userName, type UserAction, type UserActionTarget } from './UserActionDialog'

const CARD = 'bg-kumo-elevated border border-kumo-line rounded-xl p-6'

// The longest query AdminApi.listUsers() takes (see AdminUserQuery.query).
const MAX_QUERY_LENGTH = 1000

// The answer to one load of the first page, for the request it answered (see `request` below),
// with the pages loaded after it appended.
type Answer = { request: string } & ({ users: AdminUserRecord[]; nextCursor?: string } | { failed: true })

const queryOf = (search: string) => (search === '' ? {} : { query: search })

const withBlocked = (user: AdminUserRecord, blocked: boolean): AdminUserRecord => {
  const patched = { ...user }
  if (blocked) patched.blocked = true
  else delete patched.blocked
  return patched
}

// `stale` is set while the list is being loaded again: an action taken on what was shown before
// could be answered first, and the load would then put the user back as they were.
const UserRow = ({ user, stale, onAction }: {
  user: AdminUserRecord
  stale: boolean
  onAction: (action: UserAction) => void
}) => {
  const name = userName(user)
  return (
    <Table.Row>
      <Table.Cell className="min-w-48">
        <span className="block text-sm text-kumo-default break-words">{name}</span>
        {user.name && <span className="block font-mono text-xs text-kumo-subtle break-all">{user.id}</span>}
      </Table.Cell>
      <Table.Cell className="whitespace-nowrap text-sm text-kumo-subtle">
        {user.lastLogin
          ? (
            <time dateTime={user.lastLogin.toISOString()} title={user.lastLogin.toISOString()}>
              {formatFullTimestamp(user.lastLogin)}
            </time>
          )
          : (
            <span title="Not recorded">
              <span aria-hidden="true">—</span>
              <span className="sr-only">Not recorded</span>
            </span>
          )}
      </Table.Cell>
      <Table.Cell>
        <span className="flex flex-wrap items-center gap-1.5">
          {user.isAdmin && <Badge variant="info">Admin</Badge>}
          {user.blocked && <Badge variant="error">Blocked</Badge>}
        </span>
      </Table.Cell>
      <Table.Cell>
        <span className="flex flex-wrap items-center justify-end gap-2">
          <Button
            variant="secondary"
            size="sm"
            icon={SignOut}
            aria-label={`Sign out everywhere: ${name}`}
            disabled={stale}
            onClick={() => onAction('signOut')}
          >
            Sign out everywhere
          </Button>
          {user.blocked
            ? (
              <Button variant="secondary" size="sm" aria-label={`Unblock ${name}`} disabled={stale} onClick={() => onAction('unblock')}>
                Unblock
              </Button>
            )
            : user.isAdmin
              ? <span className="text-xs text-kumo-subtle">Admins can’t be blocked</span>
              : (
                <Button
                  variant="secondary-destructive"
                  size="sm"
                  aria-label={`Block ${name}`}
                  disabled={stale}
                  onClick={() => onAction('block')}
                >
                  Block
                </Button>
              )}
        </span>
      </Table.Cell>
    </Table.Row>
  )
}

/**
 * The admin Users tab: the deployment's users, searched by id or name and a page at a time, each
 * of whom an admin can sign out everywhere, block or unblock, giving a reason the admin audit log
 * records. `selfId` is the id of the admin looking, once known.
 */
export const AdminUsersPanel = ({ admin, selfId }: { admin: RpcStub<AdminApi>; selfId?: string }) => {
  const toasts = useKumoToastManager()
  const heading = useId()
  const [draft, setDraft] = useState('')
  // The search applied, and how many times the first page was asked for: every search, Refresh
  // and Retry loads it again.
  const [search, setSearch] = useState({ text: '', loads: 0 })
  // Everything the first page's load depends on, so that an answer to an earlier one is told apart.
  const request = JSON.stringify([search.text, search.loads])
  const [answer, setAnswer] = useState<Answer | null>(null)
  // The request whose next page is loading.
  const [loadingMoreFor, setLoadingMoreFor] = useState<string | null>(null)
  const [target, setTarget] = useState<UserActionTarget | null>(null)

  const { text } = search
  useEffect(() => {
    let current = true
    admin.listUsers(queryOf(text)).then(
      (page) => { if (current) setAnswer({ request, users: page.users, nextCursor: page.nextCursor }) },
      (err: unknown) => {
        if (!current) return
        logRpcFailure('Failed to load the users:', err)
        setAnswer({ request, failed: true })
      },
    )
    return () => { current = false }
  }, [admin, text, request])

  // Users shown stay, dimmed, until the load that replaces them answers.
  const listed = answer !== null && 'users' in answer ? answer : null
  const busy = answer?.request !== request
  const failed = answer !== null && 'failed' in answer && !busy
  const loadingMore = loadingMoreFor === request
  const reload = () => setSearch((applied) => ({ ...applied, loads: applied.loads + 1 }))

  const submitSearch = (event: FormEvent) => {
    event.preventDefault()
    setSearch((applied) => ({ text: draft.trim(), loads: applied.loads + 1 }))
  }

  // Load more is disabled while it loads, and is gone once the last page is in, and a browser
  // drops the focus of a control that is disabled or removed. So once the load settles, focus goes
  // back to Load more, or to the first user it added, unless it has gone elsewhere since.
  // Each Load more belongs to the request it was asked under: one that a search or reload has
  // replaced neither moves focus, reports its failure, nor ends the loading of a later one. Nor
  // does one report a failure once the panel is gone or has been given another API.
  const table = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const firstAdded = useRef<{ request: string; index: number } | null>(null)
  const live = useRef<{ admin: RpcStub<AdminApi>; request: string } | null>(null)
  useEffect(() => {
    live.current = { admin, request }
    return () => { live.current = null }
  }, [admin, request])
  useEffect(() => {
    if (loadingMore || firstAdded.current === null) return
    const added = firstAdded.current
    firstAdded.current = null
    if (added.request !== request) return
    const { index } = added
    const focused = document.activeElement
    if (focused !== document.body && !(focused instanceof HTMLButtonElement && focused.disabled)) return
    const more = moreButton.current
    const next = more && !more.disabled
      ? more
      : table.current?.querySelectorAll('tbody tr')[index]?.querySelector('button')
    next?.focus()
  }, [loadingMore, request])

  const loadMore = async () => {
    if (listed === null || listed.nextCursor === undefined || busy || loadingMore) return
    const cursor = listed.nextCursor
    firstAdded.current = { request, index: listed.users.length }
    setLoadingMoreFor(request)
    try {
      const page = await admin.listUsers({ ...queryOf(text), cursor })
      // Appended only to the page it follows: a search or reload since has replaced that.
      setAnswer((shown) => shown !== null && 'users' in shown && shown.request === request && shown.nextCursor === cursor
        ? { request, users: [...shown.users, ...page.users], nextCursor: page.nextCursor }
        : shown)
    } catch (err) {
      logRpcFailure('Failed to load more users:', err)
      if (live.current?.admin === admin && live.current.request === request) {
        toasts.add({ title: 'Couldn’t load more users', description: rpcFailureDescription(err), variant: 'error' })
      }
    } finally {
      setLoadingMoreFor((loading) => loading === request ? null : loading)
    }
  }

  const takeAction = async ({ action, user }: UserActionTarget, reason: string) => {
    if (action === 'signOut') {
      try {
        await admin.signOutUser(user.id, reason)
      } catch (err) {
        // Signing yourself out closes the connection the call was made on before it can answer,
        // which looks the same from here as a connection lost before the call arrived.
        if (user.id !== selfId || classifyRpcError(err) !== 'connection') throw err
        throw new Error('The connection closed before the server answered, as it does when your own '
          + 'sign-out goes through. The Audit tab shows whether it was recorded.', { cause: err })
      }
      return
    }
    const blocked = action === 'block'
    await admin.setUserBlocked(user.id, blocked, reason)
    setAnswer((shown) => shown !== null && 'users' in shown
      ? { ...shown, users: shown.users.map((listedUser) => listedUser.id === user.id ? withBlocked(listedUser, blocked) : listedUser) }
      : shown)
  }

  return (
    <section className={`${CARD} space-y-4`} aria-labelledby={heading}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h2 id={heading} className="text-lg font-semibold text-kumo-strong">Users</h2>
          <p className="text-sm text-kumo-subtle mt-0.5">
            Every account that has started a session since the deployment began listing accounts.
            Signing a user out or blocking them is recorded in the audit log with the reason you
            give. A deployment admin can&rsquo;t be blocked: remove them from the deployment&rsquo;s
            ADMINS variable first.
          </p>
        </div>
        <Button
          variant="secondary"
          size="sm"
          icon={ArrowsClockwise}
          loading={busy && listed !== null}
          disabled={busy}
          onClick={reload}
        >
          Refresh
        </Button>
      </div>

      <form role="search" aria-label="Search users" noValidate onSubmit={submitSearch} className="flex items-end gap-2">
        <div className="min-w-0 flex-1 sm:max-w-md">
          <Input
            label="Search by name or ID"
            placeholder="Everyone (press Enter)"
            value={draft}
            maxLength={MAX_QUERY_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
        <Button type="submit" variant="secondary" icon={MagnifyingGlass}>Search</Button>
      </form>

      {listed === null && !failed && (
        <div className="flex justify-center py-12">
          <Loader size="lg" />
        </div>
      )}
      {failed && (
        <div className="py-8 text-center">
          <p role="alert" className="text-sm text-kumo-danger">Couldn’t load the users.</p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={reload}>Retry</Button>
        </div>
      )}
      {listed !== null && !failed && (
        <>
          <div ref={table} className={`overflow-x-auto${busy ? ' opacity-60' : ''}`} aria-busy={busy}>
            <Table>
              <Table.Header>
                <Table.Row>
                  <Table.Head>User</Table.Head>
                  <Table.Head className="whitespace-nowrap">Last sign-in</Table.Head>
                  <Table.Head>Status</Table.Head>
                  <Table.Head><span className="sr-only">Actions</span></Table.Head>
                </Table.Row>
              </Table.Header>
              <Table.Body>
                {listed.users.length === 0
                  ? (
                    <Table.Row>
                      <Table.Cell colSpan={4} className="py-8 text-center text-kumo-subtle">
                        {search.text === '' ? 'No users are listed yet.' : `No user matches “${search.text}”.`}
                      </Table.Cell>
                    </Table.Row>
                  )
                  : listed.users.map((user) => (
                    <UserRow key={user.id} user={user} stale={busy} onAction={(action) => setTarget({ action, user })} />
                  ))}
              </Table.Body>
            </Table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-4">
            <span className="text-sm text-kumo-subtle" aria-live="polite">
              {listed.users.length === 1 ? '1 user' : `${listed.users.length} users`}
              {listed.nextCursor !== undefined ? ' shown, more to load' : ''}
            </span>
            {listed.nextCursor !== undefined && (
              <Button
                ref={moreButton}
                variant="secondary"
                size="sm"
                loading={loadingMore}
                disabled={busy}
                onClick={() => void loadMore()}
              >
                Load more
              </Button>
            )}
          </div>
        </>
      )}

      {target !== null && (
        <UserActionDialog
          target={target}
          onConfirm={(reason) => takeAction(target, reason)}
          onClose={() => setTarget(null)}
        />
      )}
    </section>
  )
}
