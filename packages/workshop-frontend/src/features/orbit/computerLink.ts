import type { OrbitComputerStep } from '@gadgets/workshop-shared/api'

export type ComputerFrame = { id: string; jpeg: string }
export const viewerUrl = 'http://127.0.0.1:6080/'

// The pairing code and its replacement are confined to loopback. In particular,
// neither value belongs in URLs, model requests, logs, browser storage or chat.
const local = (path: string, token: string, body: object = {}) =>
  fetch('http://127.0.0.1:6081/' + path, {
    method: 'POST', redirect: 'error', referrerPolicy: 'no-referrer', credentials: 'omit',
    cache: 'no-store', signal: AbortSignal.timeout(16000), keepalive: path === 'close',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })

const encode = async (blob: Blob) => {
  const bitmap = await createImageBitmap(blob)
  try {
    if (bitmap.width !== 1440 || bitmap.height !== 900) throw new Error('Unexpected display size')
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
    // The exact same JPEG is shown for review and submitted to the selected model.
    for (const quality of [0.9, 0.7, 0.5]) {
      const jpeg = canvas.toDataURL('image/jpeg', quality).split(',')[1]
      if (jpeg && jpeg.length <= 900000) return jpeg
    }
    throw new Error('Frame too large')
  } finally {
    bitmap.close()
  }
}

export const pairComputer = async (code: string) => acceptComputerPairing(await local('pair', code.trim()))

/** Adopt a successful loopback pairing. A local viewer can complete the handshake on the owner's behalf. */
export const acceptComputerPairing = async (response: Response) => {
  if (!response.ok) return null
  const token = await response.text()
  if (!/^[\w-]{43}$/.test(token)) return null
  let closed = false
  const check = async (path: string, body?: object) => {
    if (closed) throw new Error('Disconnected')
    const reply = await local(path, token, body)
    if (closed || (!reply.ok && !(path === 'apply' && [409, 422].includes(reply.status)))) throw new Error('Disconnected')
    return reply
  }
  const workspaceActions = response.headers.get('X-Orbit-Workspace') === '1'
  return {
    workspaceActions,
    publicResearch: workspaceActions && response.headers.get('X-Orbit-Research') === '1',
    async close() {
      if (closed) return
      closed = true
      await local('close', token).catch(() => {})
    },
    active: async () => { await check('status') },
    preview: response.headers.has('X-Orbit-Preview') ? async () => encode(await (await check('preview')).blob()) : undefined,
    async capture(): Promise<ComputerFrame> {
      const result = await check('frame')
      const id = result.headers.get('X-Orbit-Frame')
      if (!id || result.headers.get('Content-Type') !== 'image/png') throw new Error('Invalid frame')
      return { id, jpeg: await encode(await result.blob()) }
    },
    async apply(frame: string, step: OrbitComputerStep, guided = false) {
      const result = await check('apply', { frame, step, ...(guided && { guided: true }) })
      if (result.status === 422) return { declined: await result.text() }
      return result.ok ? { receipt: await result.text() } : null
    },
  }
}
export type ComputerLink = NonNullable<Awaited<ReturnType<typeof pairComputer>>>
