import { useEffect, useRef, useSyncExternalStore } from 'react'
import {
  beginPendingOidcLogin,
  consumePendingOidcLogin,
  exchangeOidcCode,
  launchOidcBrowserFlow,
  logoutCloudSession,
  parseOidcCallbackUrl,
  peekPendingOidcLogin,
  validateOidcCallback,
} from '@/lib/api/cloudAuth'
import { completeAttachedOidcCallback, refreshCloudAccountStatus, resetCloudAccountState } from '@/lib/cloudAccount'
import { persistRotatedCredential, runActiveCloudRefresh, tryStartupCloudRefresh } from '@/lib/cloudSessionRefresh'
import type {
  CloudUser,
  ServerAuthMethod,
  ServerCapabilities,
  ServerMode,
} from '@/lib/api/serverTypes'
import {
  apiBaseUrl,
  apiRefreshGeneration,
  apiUsesDeviceKey,
  cachedApiAuthToken,
  cachedApiRefreshToken,
  clearApiSession,
  CLIENT_PLATFORM,
  CLIENT_PLATFORM_HEADER,
  forgetApiAuthToken,
  isLocalBackendUrl,
  localBaseUrl,
  normalizeBaseUrl,
  onApiAuthRejected,
  parseBackendConnectUrl,
  refreshActiveApiSession,
  rememberApiAuthToken,
  restoreApiCredential,
  secureBackendConnection,
  setApiAuthToken,
  setApiBaseUrl,
  setApiServerMode,
  setApiSessionRefresher,
  setResourceTicket,
} from '@/lib/api/client'
import { rememberBackend, removeKnownBackend, updateBackendMetadata } from '@/lib/backends'
import { backendFetch, clientRuntime } from '@/lib/clientRuntime'
import { loadBrowserCredential, saveBrowserCredential, forgetBrowserCredential } from '@/lib/browserCredentials'
import { deviceProof, getDeviceIdentity, getDeviceProfile } from '@/lib/deviceIdentity'
import { queryClient } from '@/lib/query/queryClient'
import { fetchHostedCloudConfig, fetchServerDiscovery, readAccess, readCloudAccess, readJSON, readKeyAccess, type Access, type ServerDiscovery } from '@/lib/connectionProbe'
import type { ResourceTicket, SessionSnapshot, VerifiedSession } from '@shared/connectionSession'
import { LOCAL_BACKEND_URL as LOCAL_URL } from '@shared/localBackend'

export { isLocalBackendUrl } from '@/lib/api/client'
export { fetchServerDiscovery, type ServerDiscovery } from '@/lib/connectionProbe'
export type ConnectionStatus = 'checking' | 'connected' | 'reconnecting' | 'disconnected' | 'pending_approval'
export type PendingPairing = { url: string; id: string; secret: string; deviceName: string; expiresAt: string }
export type ConnectionState = {
  status: ConnectionStatus
  url: string
  pairing: PendingPairing | null
  error: string | null
  mode: ServerMode
  auth: ServerAuthMethod
  oidcLoginUrl: string
  capabilities: ServerCapabilities
  user: CloudUser | null
}
export type ConnectionMode = 'local' | 'remote'
type ConnectionPreference = { mode: ConnectionMode; remoteUrl?: string }
type Attempt = { url: string; revision: number; controller: AbortController }
type ServerMeta = {
  mode: ServerMode
  auth: ServerAuthMethod
  oidcLoginUrl: string
  capabilities: ServerCapabilities
}
type Candidate = Omit<VerifiedSession, 'deviceId'> & {
  deviceId?: string
  refreshToken?: string
  ticket?: ResourceTicket
  user?: CloudUser
  meta?: ServerMeta
  persistRotated?: boolean
}
type SavedCredential = { token: string; refreshToken?: string; deviceId?: string }
type DiscoverySuccess = Extract<ServerDiscovery, { ok: true }>
type ProbeOptions = {
  explicitToken?: string
  explicitRefreshToken?: string
  resolveSaved?: () => Promise<SavedCredential>
  onSavedError?: () => string
  remembered: boolean
  allowWebCookie?: boolean
  retryOnRecoverable?: boolean
  useCachedDiscovery?: boolean
  fallbackMeta?: ServerMeta
  missingCredentialError?: (meta: ServerMeta) => string
  // Present when this attempt may enroll the device: an invite or root key, or empty to request approval.
  enroll?: { key: string }
}

const DEFAULT_META: ServerMeta = { mode: 'local', auth: 'none', oidcLoginUrl: '', capabilities: {} }
const CLOUD_FALLBACK_META: ServerMeta = { mode: 'cloud', auth: 'oidc', oidcLoginUrl: '/v1/auth/login', capabilities: {} }
const PREFERENCE_KEY = 'jaz.connection'
const desktop = clientRuntime.connectionSession?.read() ?? undefined
const bridge = desktop ? clientRuntime.connectionSession : undefined
export const ownsConnection = desktop?.owner ?? clientRuntime.windowKind === 'main'
let authoritative = desktop?.snapshot
let attempt: Attempt | null = null
let pollTimer: ReturnType<typeof setTimeout> | undefined
let pairingTimer: ReturnType<typeof setTimeout> | undefined
let issuance: Promise<unknown> = Promise.resolve()
const discoveryCache = new Map<string, DiscoverySuccess>()
let state: ConnectionState = {
  status: 'checking',
  url: apiBaseUrl(),
  pairing: null,
  error: null,
  ...DEFAULT_META,
  user: null,
}
const listeners = new Set<() => void>()

function setState(next: Partial<ConnectionState>): void {
  state = { ...state, ...next }
  for (const listener of listeners) {
    listener()
  }
}

export function useConnection(): ConnectionState {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }, () => state, () => state)
}

export function useIsCloud(): boolean {
  return useConnection().mode === 'cloud'
}

export function isCloudConnection(): boolean {
  return state.mode === 'cloud'
}

export function currentConnection(): ConnectionState {
  return state
}

export function useBackendChange(onChange: (url: string) => void): void {
  const { url, status } = useConnection()
  const previous = useRef<string | null>(null)
  const handler = useRef(onChange)
  handler.current = onChange
  useEffect(() => {
    if (status !== 'connected' || previous.current === url) {
      return
    }
    const changed = previous.current !== null
    previous.current = url
    if (changed) {
      handler.current(url)
    }
  }, [url, status])
}

export function connectionPreference(): ConnectionPreference | null {
  try {
    const value = JSON.parse(localStorage.getItem(PREFERENCE_KEY) || 'null') as ConnectionPreference | null
    if (value?.mode === 'local') {
      return { mode: 'local' }
    }
    if (value?.mode === 'remote' && value.remoteUrl) {
      return { mode: 'remote', remoteUrl: normalizeBaseUrl(value.remoteUrl) }
    }
  } catch {
    return null
  }
  return null
}

function savePreference(value: ConnectionPreference): void {
  try {
    localStorage.setItem(PREFERENCE_KEY, JSON.stringify(value))
  } catch {
    // Launch intent is independent of current authentication.
  }
}

export function clearConnectionPreference(): void {
  localStorage.removeItem(PREFERENCE_KEY)
}

function invalidate(): void {
  attempt?.controller.abort()
  attempt = null
  clearTimeout(pollTimer)
  clearTimeout(pairingTimer)
  clearApiSession()
  void queryClient.cancelQueries()
  queryClient.clear()
}

function current(value: Attempt): boolean {
  return attempt === value && !value.controller.signal.aborted && (!authoritative || authoritative.revision === value.revision)
}

function discoveryMeta(discovery: DiscoverySuccess): ServerMeta {
  return {
    mode: discovery.mode,
    auth: discovery.auth,
    oidcLoginUrl: discovery.oidcLoginUrl,
    capabilities: discovery.capabilities,
  }
}

async function discoverServer(
  url: string,
  signal?: AbortSignal,
  options: { useCache?: boolean } = {},
): Promise<ServerDiscovery> {
  const origin = normalizeBaseUrl(url)
  if (options.useCache) {
    const cached = discoveryCache.get(origin)
    if (cached) return cached
  }
  const result = await fetchServerDiscovery(origin, signal)
  if (result.ok) {
    discoveryCache.set(origin, result)
    updateBackendMetadata(origin, {
      mode: result.mode,
      auth: result.auth,
      oidcLoginUrl: result.oidcLoginUrl,
    })
  }
  return result
}

function begin(url: string, announce = true): Attempt {
  if (!ownsConnection && announce) {
    throw new Error('Use the main Jaz window to connect')
  }
  invalidate()
  if (announce && bridge && desktop) {
    authoritative = bridge.update({ operation: 'begin', document: desktop.document, url })
  }
  const value = { url, revision: authoritative?.revision ?? 0, controller: new AbortController() }
  attempt = value
  setApiBaseUrl(url)
  setState({ status: 'checking', url, pairing: null, error: null, ...DEFAULT_META, user: null })
  return value
}

function block(error: string | null, keepPreference = false, meta?: Partial<ServerMeta>): void {
  invalidate()
  resetCloudAccountState()
  if (ownsConnection) {
    if (!keepPreference) clearConnectionPreference()
    if (bridge && desktop) {
      authoritative = bridge.update({ operation: 'clear', document: desktop.document, error })
    }
    void clientRuntime.configureNotifications?.({ mode: 'off' })
  } else if (bridge && desktop && authoritative?.phase === 'connected') {
    authoritative = bridge.update({ operation: 'reject', document: desktop.document, revision: authoritative.revision })
  }
  setState({
    status: 'disconnected',
    pairing: null,
    error,
    ...(meta ? {
      mode: meta.mode ?? state.mode,
      auth: meta.auth ?? state.auth,
      oidcLoginUrl: meta.oidcLoginUrl ?? state.oidcLoginUrl,
      capabilities: meta.capabilities ?? state.capabilities,
    } : DEFAULT_META),
    user: null,
  })
}

function activate(value: Attempt, candidate: Candidate): void {
  if (!current(value)) {
    return
  }
  const meta = candidate.meta ?? DEFAULT_META
  if (ownsConnection && bridge && desktop) {
    authoritative = bridge.update({
      operation: 'commit',
      document: desktop.document,
      revision: value.revision,
      session: { url: candidate.url, token: candidate.token, deviceId: candidate.deviceId ?? '', ...(candidate.deviceKey && { deviceKey: true }), remembered: candidate.remembered },
    })
    value.revision = authoritative.revision
  }
  setApiServerMode(meta.mode, meta.capabilities)
  setApiAuthToken(candidate.url, candidate.token, candidate.ticket, candidate.refreshToken, candidate.deviceKey)
  resetCloudAccountState()
  if (meta.mode === 'local') {
    void refreshCloudAccountStatus()
  }
  setState({
    status: 'connected',
    url: candidate.url,
    pairing: null,
    error: null,
    mode: meta.mode,
    auth: meta.auth,
    oidcLoginUrl: meta.oidcLoginUrl,
    capabilities: meta.capabilities,
    user: candidate.user ?? null,
  })
  if (ownsConnection) {
    if (candidate.url === LOCAL_URL && clientRuntime.kind === 'electron') {
      savePreference({ mode: 'local' })
    } else {
      clearConnectionPreference()
      rememberBackend(candidate.url, new Date().toISOString(), {
        mode: meta.mode,
        auth: meta.auth,
        oidcLoginUrl: meta.oidcLoginUrl,
      })
      if (candidate.remembered) {
        savePreference({ mode: 'remote', remoteUrl: candidate.url })
        if (candidate.persistRotated) {
          persistRotatedCredential(candidate.url, candidate.token, candidate.refreshToken, true, () => current(value))
        }
      } else if (clientRuntime.kind === 'web' && candidate.token) {
        void saveBrowserCredential(candidate.url, candidate.token, candidate.deviceId ?? '', () => current(value), candidate.refreshToken).then(() => {
          if (current(value)) savePreference({ mode: 'remote', remoteUrl: candidate.url })
        }, () => {
          if (current(value)) setState({ error: 'Connected for this session. Could not save the login in this browser. Check site storage access.' })
        })
      }
    }
    schedulePoll(value, { ...candidate, meta })
  }
}

async function verifyCandidate(
  url: string,
  token: string,
  meta: ServerMeta,
  signal: AbortSignal,
  device: { deviceId?: string; deviceKey?: boolean } = {},
): Promise<Access> {
  if (meta.auth === 'oidc') {
    return readCloudAccess(url, token, signal)
  }
  return device.deviceKey ? readKeyAccess(url, device.deviceId ?? '', signal) : readAccess(url, token, signal, device.deviceId || undefined)
}

async function savedCredential(url: string, allowLegacy = false): Promise<SavedCredential> {
  if (clientRuntime.kind === 'web') {
    return await loadBrowserCredential(url) || { token: '' }
  }
  return restoreApiCredential(url, { allowLegacy })
}

async function probeAndVerify(value: Attempt, options: ProbeOptions): Promise<string | null> {
  let cachedSaved: SavedCredential | undefined

  const run = async (useCache: boolean): Promise<string | null> => {
    const discovery = await discoverServer(value.url, value.controller.signal, { useCache })
    if (!current(value)) {
      return null
    }
    if (!discovery.ok) {
      if (discovery.code === 'browser_session_required' && signInThroughBrowser(value.url)) {
        return null
      }
      if (options.retryOnRecoverable && discovery.recoverable) {
        setState({ status: 'disconnected', error: discovery.error })
        pollTimer = setTimeout(() => void run(false), 5000)
        return discovery.error
      }
      if (!options.fallbackMeta) {
        block(discovery.error)
        return discovery.error
      }
    }

    const meta = discovery.ok ? discoveryMeta(discovery) : (options.fallbackMeta ?? DEFAULT_META)
    if (discovery.ok && !discovery.authRequired) {
      activate(value, { url: value.url, token: '', remembered: false, meta })
      return null
    }
    if (meta.capabilities.device_proof) {
      return connectWithKey(value, meta, options, () => run(false))
    }

    let token = options.explicitToken ?? ''
    let refreshToken = options.explicitRefreshToken ?? ''
    let deviceId: string | undefined
    let remembered = options.remembered
    if (!token && options.resolveSaved) {
      try {
        if (cachedSaved === undefined) {
          cachedSaved = await options.resolveSaved()
        }
        token = cachedSaved.token
        refreshToken = cachedSaved.refreshToken ?? ''
        deviceId = cachedSaved.deviceId || undefined
        remembered = remembered || Boolean(token)
      } catch (error) {
        if (!current(value)) return null
        if (options.onSavedError) {
          const message = options.onSavedError()
          block(message, false, meta)
          return message
        }
        if (clientRuntime.kind !== 'web') {
          const message = error instanceof Error ? error.message : 'Could not unlock the saved connection.'
          block(message, false, meta)
          return message
        }
        cachedSaved = { token: '' }
        token = ''
        refreshToken = ''
      }
      if (!current(value)) return null
    }

    if (!token && options.enroll && meta.auth !== 'oidc') {
      return pair(value, meta, false)
    }
    if (options.enroll && token.startsWith('invite_')) {
      return register(value, token, meta, false)
    }
    if (!token) {
      if (options.allowWebCookie && meta.auth === 'oidc' && clientRuntime.kind === 'web') {
        const cookieAccess = await readCloudAccess(value.url, '', value.controller.signal)
        if (!current(value)) return null
        if (cookieAccess.ok) {
          activate(value, {
            url: value.url,
            token: '',
            ticket: cookieAccess.ticket,
            user: cookieAccess.user,
            remembered,
            meta,
          })
          return null
        }
        if (!cookieAccess.recoverable && cookieAccess.code === 'oidc_required') {
          const refreshed = await tryStartupCloudRefresh(value.url, { signal: value.controller.signal })
          if (!current(value)) return null
          if (refreshed.ok) {
            activate(value, {
              url: value.url,
              token: '',
              ticket: refreshed.refreshed.ticket,
              user: refreshed.refreshed.user,
              remembered,
              meta,
            })
            return null
          }
          if (options.retryOnRecoverable && refreshed.recoverable) {
            setState({ status: 'disconnected', error: refreshed.error })
            pollTimer = setTimeout(() => void run(false), 5000)
            return refreshed.error
          }
        }
      }
      const error = options.missingCredentialError
        ? options.missingCredentialError(meta)
        : meta.auth === 'oidc'
          ? 'Sign in to connect to this server'
          : 'Authentication required to connect to this server'
      block(error, false, meta)
      return error
    }

    const access = await verifyCandidate(value.url, token, meta, value.controller.signal, { deviceId })
    if (!current(value)) {
      return null
    }
    if (!access.ok) {
      if (options.enroll?.key && access.code === 'device_approval_required') {
        return register(value, token, meta, false)
      }
      if (!access.recoverable && meta.auth === 'oidc' && access.code === 'oidc_required' && refreshToken) {
        const refreshed = await tryStartupCloudRefresh(value.url, { refreshToken, signal: value.controller.signal })
        if (!current(value)) return null
        if (refreshed.ok) {
          const nextRefresh = refreshed.refreshed.refreshToken ?? refreshToken
          cachedSaved = { token: refreshed.refreshed.token, refreshToken: nextRefresh }
          activate(value, {
            url: value.url,
            token: refreshed.refreshed.token,
            refreshToken: nextRefresh,
            ticket: refreshed.refreshed.ticket,
            user: refreshed.refreshed.user,
            remembered,
            persistRotated: true,
            meta,
          })
          return null
        }
        if (options.retryOnRecoverable && refreshed.recoverable) {
          setState({ status: 'disconnected', error: refreshed.error })
          pollTimer = setTimeout(() => void run(false), 5000)
          return refreshed.error
        }
        block(refreshed.error, false, meta)
        return refreshed.error
      }
      if (options.retryOnRecoverable && access.recoverable) {
        setState({ status: 'disconnected', error: access.error })
        pollTimer = setTimeout(() => void run(false), 5000)
        return access.error
      }
      block(access.error, false, meta)
      return access.error
    }
    if (access.kind === 'root') {
      if (options.enroll) {
        return register(value, token, meta, false)
      }
      block('A device credential is required', false, meta)
      return 'A device credential is required'
    }
    activate(value, {
      url: value.url,
      token,
      deviceId: access.deviceId,
      refreshToken: refreshToken || undefined,
      ticket: access.ticket,
      user: access.user,
      remembered,
      meta,
    })
    return null
  }

  return run(Boolean(options.useCachedDiscovery))
}

// In proof mode the device key is the credential, so nothing is saved and a
// token kept from token mode is dropped.
async function connectWithKey(value: Attempt, meta: ServerMeta, options: ProbeOptions, retry: () => Promise<string | null>): Promise<string | null> {
  const access = await readKeyAccess(value.url, (await getDeviceIdentity(true)).device_id, value.controller.signal)
  if (!current(value)) {
    return null
  }
  if (access.ok) {
    forgetApiAuthToken(value.url)
    activate(value, { url: value.url, token: '', deviceId: access.deviceId, deviceKey: true, ticket: access.ticket, remembered: options.remembered, meta })
    return null
  }
  if (access.code === 'invalid_client' && options.enroll) {
    return options.enroll.key ? register(value, options.enroll.key, meta, true) : pair(value, meta, true)
  }
  if (options.retryOnRecoverable && access.recoverable) {
    setState({ status: 'disconnected', error: access.error })
    pollTimer = setTimeout(() => void retry(), 5000)
    return access.error
  }
  const error = access.code === 'invalid_client' ? 'Connect again with an authorized link or request approval' : access.error
  block(error, false, meta)
  return error
}

async function verifyDevice(value: Attempt, candidate: Candidate & { meta: ServerMeta }): Promise<string | null> {
  const access = await verifyCandidate(value.url, candidate.token, candidate.meta, value.controller.signal, candidate)
  if (!current(value)) {
    return null
  }
  if (!access.ok || access.kind !== 'device') {
    const error = access.ok ? 'A device credential is required' : access.error
    if (!access.ok && access.recoverable) {
      setState({ status: 'disconnected', error })
      pollTimer = setTimeout(() => void verifyDevice(value, candidate), 5000)
      return error
    }
    block(error, false, candidate.meta)
    return error
  }
  activate(value, { ...candidate, deviceId: access.deviceId, ticket: access.ticket })
  return null
}

async function serialized<T>(value: Attempt, issue: () => Promise<T>): Promise<T | undefined> {
  const next = issuance.catch(() => {}).then(() => current(value) ? issue() : undefined)
  issuance = next
  return next
}

// In proof mode registration proves the device holds the key it registers.
async function keyProof(url: string, proofRequired: boolean): Promise<Record<string, string>> {
  return proofRequired ? { DPoP: await deviceProof('POST', url) } : {}
}

async function register(value: Attempt, credential: string, meta: ServerMeta, proofRequired: boolean): Promise<string | null> {
  const profile = await getDeviceProfile(proofRequired)
  if (!current(value)) {
    return null
  }
  const proof = await keyProof(value.url + '/v1/devices/register', proofRequired)
  const response = await serialized(value, () => backendFetch(value.url + '/v1/devices/register', {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${credential}`, ...proof, 'Content-Type': 'application/json', [CLIENT_PLATFORM_HEADER]: CLIENT_PLATFORM },
    body: JSON.stringify({ ...profile, kind: clientRuntime.deviceKind }), signal: AbortSignal.timeout(5000),
  }))
  if (!response || !current(value)) {
    return null
  }
  const body = await readJSON<{ token?: string; device?: unknown; error?: string; pairing?: { id: string; expires_at: string }; pairing_secret?: string }>(response)
  if (!current(value)) {
    return null
  }
  if (response.status === 200 && (proofRequired ? body?.device : body?.token)) {
    return verifyDevice(value, { url: value.url, token: body?.token ?? '', deviceId: profile.device_id, deviceKey: proofRequired, remembered: false, meta })
  }
  if (response.status === 202 && body?.pairing && body.pairing_secret) {
    pending(value, { url: value.url, id: body.pairing.id, secret: body.pairing_secret, expiresAt: body.pairing.expires_at, deviceName: profile.name }, profile.device_id, meta, proofRequired)
    return null
  }
  const error = body?.error || 'Device registration failed'
  block(error, false, meta)
  return error
}

function pending(value: Attempt, pairing: PendingPairing, deviceId: string, meta: ServerMeta, proofRequired: boolean): void {
  if (!current(value)) {
    return
  }
  setState({ status: 'pending_approval', pairing })
  const poll = async (): Promise<void> => {
    if (!current(value)) {
      return
    }
    try {
      const response = await backendFetch(value.url + '/v1/devices/pairing-requests/' + encodeURIComponent(pairing.id), {
        headers: { [CLIENT_PLATFORM_HEADER]: CLIENT_PLATFORM, 'X-Jaz-Pairing-Secret': pairing.secret },
        signal: AbortSignal.any([value.controller.signal, AbortSignal.timeout(5000)]),
      })
      const body = await readJSON<{ token?: string; error?: string; pairing?: { status: string } }>(response)
      if (!current(value)) {
        return
      }
      if (response.ok && body?.pairing?.status === 'approved' && (proofRequired || body.token)) {
        await verifyDevice(value, { url: value.url, token: body.token ?? '', deviceId, deviceKey: proofRequired, remembered: false, meta })
        return
      }
      if (!response.ok || body?.pairing?.status === 'rejected' || body?.pairing?.status === 'expired') {
        block(body?.error || 'Device approval is no longer available. Connect again.', false, meta)
        return
      }
    } catch {
      if (!current(value)) {
        return
      }
    }
    pairingTimer = setTimeout(() => void poll(), 2000)
  }
  pairingTimer = setTimeout(() => void poll(), 2000)
}

async function pair(value: Attempt, meta: ServerMeta, proofRequired: boolean): Promise<string | null> {
  const profile = await getDeviceProfile(proofRequired)
  if (!current(value)) {
    return null
  }
  const proof = await keyProof(value.url + '/v1/devices/pairing-requests', proofRequired)
  if (!current(value)) {
    return null
  }
  const response = await backendFetch(value.url + '/v1/devices/pairing-requests', {
    method: 'POST', redirect: 'error', headers: { ...proof, 'Content-Type': 'application/json', [CLIENT_PLATFORM_HEADER]: CLIENT_PLATFORM },
    body: JSON.stringify({ ...profile, kind: clientRuntime.deviceKind }), signal: AbortSignal.any([value.controller.signal, AbortSignal.timeout(5000)]),
  })
  const body = await readJSON<{ pairing?: { id: string; expires_at: string }; pairing_secret?: string; error?: string }>(response)
  if (!current(value)) {
    return null
  }
  if (!response.ok || !body?.pairing || !body.pairing_secret) {
    const error = body?.error || 'Could not request device approval'
    block(error, false, meta)
    return error
  }
  pending(value, { url: value.url, id: body.pairing.id, secret: body.pairing_secret, expiresAt: body.pairing.expires_at, deviceName: profile.name }, profile.device_id, meta, proofRequired)
  return null
}

// A web app served by the backend's own origin regains the proxy session only
// through a top-level navigation, which the proxy turns into its login page.
// reload() revalidates the document, so a cached app shell cannot short-circuit it.
function signInThroughBrowser(url: string): boolean {
  if (clientRuntime.kind !== 'web' || url !== window.location.origin) {
    return false
  }
  window.location.reload()
  return true
}

// A single missed probe is usually a busy client or backend, not an outage.
function schedulePoll(value: Attempt, candidate: Candidate, missed = false): void {
  clearTimeout(pollTimer)
  pollTimer = setTimeout(async () => {
    if (!current(value)) {
      return
    }
    const discovery = await discoverServer(value.url, value.controller.signal)
    if (!current(value)) {
      return
    }
    const meta = discovery.ok ? discoveryMeta(discovery) : (candidate.meta ?? DEFAULT_META)
    const activeToken = cachedApiAuthToken(value.url)
    const sentRefreshGen = apiRefreshGeneration(value.url)
    const needsAuthCheck = discovery.ok && (Boolean(activeToken) || candidate.deviceKey || meta.auth === 'oidc')
    const access = needsAuthCheck
      ? await verifyCandidate(value.url, activeToken, meta, value.controller.signal, candidate)
      : discovery
    if (!current(value)) {
      return
    }
    if (!access.ok) {
      if (!access.recoverable && meta.auth === 'oidc' && access.code === 'oidc_required') {
        const outcome = await refreshActiveApiSession(
          value.url,
          activeToken,
          sentRefreshGen,
          !activeToken && clientRuntime.kind === 'web',
        )
        if (!current(value)) {
          return
        }
        if (outcome === 'refreshed') {
          setState({ status: 'connected', error: null })
          schedulePoll(value, { ...candidate, token: cachedApiAuthToken(value.url), meta }, false)
          return
        }
        if (outcome === 'error') {
          if (missed) {
            setState({ status: 'reconnecting', error: 'Cloud auth refresh temporarily unavailable' })
          }
          schedulePoll(value, { ...candidate, token: cachedApiAuthToken(value.url), meta }, true)
          return
        }
        block('Session expired. Sign in again.', false, meta)
        return
      }
      if (!access.recoverable) {
        block(access.error, false, meta)
        return
      }
      if (missed) {
        setState({ status: 'reconnecting', error: access.error })
      }
    } else {
      if ('ticket' in access && access.ticket) {
        setResourceTicket(value.url, access.ticket)
      }
      const nextUser = 'user' in access && access.user ? access.user : state.user
      setState({ status: 'connected', error: null, user: nextUser })
    }
    schedulePoll(value, { ...candidate, token: cachedApiAuthToken(value.url), meta }, !access.ok)
  }, 5000)
}

function consumeWebOidcCallback(): string | null {
  if (clientRuntime.kind !== 'web') return null
  const hash = window.location.hash
  if (!hash) return null
  const parsed = parseOidcCallbackUrl(hash)
  if (!parsed.code && !parsed.token) return null
  try {
    const clean = new URL(window.location.href)
    clean.hash = ''
    window.history.replaceState(window.history.state, '', clean.toString())
  } catch {
    // Clearing the fragment is best-effort.
  }
  return hash
}

export async function startCloudSignIn(baseUrl: string, oidcLoginUrl?: string): Promise<string | null> {
  const origin = normalizeBaseUrl(baseUrl)
  if (!secureBackendConnection(origin)) {
    return 'Remote connections require HTTPS'
  }
  let loginPath = oidcLoginUrl?.trim() ?? ''
  if (!loginPath) {
    const discovery = await discoverServer(origin, undefined, { useCache: true })
    if (!discovery.ok) return discovery.error
    if (discovery.auth !== 'oidc') {
      return connectRemote(origin)
    }
    loginPath = discovery.oidcLoginUrl || '/v1/auth/login'
  }
  const pending = beginPendingOidcLogin(origin, Date.now, 'primary')
  await launchOidcBrowserFlow(origin, loginPath, pending)
  return null
}

export async function completeOidcCallback(
  rawCallbackUrl: string,
  options: { passive?: boolean } = {},
): Promise<string | null> {
  const parsed = parseOidcCallbackUrl(rawCallbackUrl)
  if (!parsed.code && !parsed.token) {
    return options.passive ? null : 'Callback did not include an authorization code or session token'
  }
  const peeked = peekPendingOidcLogin()
  if (peeked?.purpose === 'attached') {
    return completeAttachedOidcCallback(rawCallbackUrl, options)
  }
  const pending = consumePendingOidcLogin()
  if (!pending && options.passive) {
    return null
  }
  const validated = validateOidcCallback(rawCallbackUrl, pending)
  if (!validated.ok) {
    if (!options.passive) {
      block(validated.error)
    }
    return validated.error
  }

  const value = begin(validated.server)
  clearConnectionPreference()
  try {
    if (validated.code) {
      const exchanged = await exchangeOidcCode(validated.server, validated.code, value.controller.signal, validated.codeVerifier)
      if (!current(value)) return null
      const discovery = await discoverServer(validated.server, value.controller.signal, { useCache: true })
      if (!current(value)) return null
      const meta = discovery.ok ? discoveryMeta(discovery) : CLOUD_FALLBACK_META
      activate(value, {
        url: validated.server,
        token: exchanged.token,
        refreshToken: exchanged.refreshToken,
        ticket: exchanged.ticket,
        user: exchanged.user,
        remembered: false,
        meta,
      })
      return null
    }
    return await probeAndVerify(value, {
      explicitToken: validated.token,
      remembered: false,
      allowWebCookie: false,
      retryOnRecoverable: false,
      useCachedDiscovery: true,
      fallbackMeta: CLOUD_FALLBACK_META,
    })
  } catch (error) {
    if (!current(value)) return null
    const message = error instanceof Error ? error.message : 'Cloud sign-in failed'
    block(message)
    return message
  }
}

export async function connectRemote(input: string): Promise<string | null> {
  const parsed = parseBackendConnectUrl(input)
  const url = normalizeBaseUrl(parsed.url)
  if (!clientRuntime.capabilities.localBackend && isLocalBackendUrl(url)) {
    return 'Local backend is disabled for this build'
  }
  if (!secureBackendConnection(url)) {
    return 'Remote connections require HTTPS'
  }
  const cached = cachedApiAuthToken(url)
  const cachedRefresh = !parsed.key ? cachedApiRefreshToken(url) : ''
  const remembered = !parsed.key && authoritative?.session?.url === url && authoritative.session.token === cached && authoritative.session.remembered === true
  const value = begin(url)
  clearConnectionPreference()
  try {
    return await probeAndVerify(value, {
      explicitToken: parsed.key || cached,
      explicitRefreshToken: cachedRefresh || undefined,
      resolveSaved: () => savedCredential(url, true),
      remembered,
      allowWebCookie: true,
      retryOnRecoverable: false,
      enroll: { key: parsed.key },
    })
  } catch (error) {
    if (!current(value)) {
      return null
    }
    const message = error instanceof Error ? error.message : 'Could not connect'
    block(message)
    return message
  }
}

export async function startLocal(): Promise<string | null> {
  if (!clientRuntime.capabilities.localBackend) {
    return 'Local backend is disabled for this build'
  }
  const cached = cachedApiAuthToken(LOCAL_URL)
  const value = begin(LOCAL_URL)
  if (connectionPreference()?.mode !== 'local') clearConnectionPreference()
  try {
    if (cached) {
      const local = await clientRuntime.startLocalBackend?.()
      if (!current(value)) {
        return null
      }
      if (!local?.ok || local.url !== LOCAL_URL) {
        throw new Error('Local backend did not start at its trusted origin')
      }
      return await probeAndVerify(value, {
        explicitToken: cached,
        remembered: false,
        retryOnRecoverable: true,
        fallbackMeta: DEFAULT_META,
      })
    }
    if (!bridge || !desktop) {
      throw new Error('Local authenticated startup requires the desktop app')
    }
    const candidate = await bridge.local(desktop.document, value.revision)
    if (!current(value)) {
      return null
    }
    const discovery = await discoverServer(candidate.url, value.controller.signal)
    activate(value, { ...candidate, meta: discovery.ok ? discoveryMeta(discovery) : DEFAULT_META })
    return null
  } catch (error) {
    if (!current(value)) {
      return null
    }
    const message = error instanceof Error ? error.message : 'Could not start local Jaz'
    block(message, true)
    return message
  }
}

export function disconnectBackend(): void {
  if (state.status === 'connected' && state.mode === 'cloud' && state.auth === 'oidc' && state.url) {
    void logoutCloudSession(state.url, cachedApiAuthToken(state.url), cachedApiRefreshToken(state.url))
  }
  block(null)
}

export function cancelPendingApproval(): void {
  block(null)
}

export function forgetBackend(url: string): void {
  const origin = normalizeBaseUrl(url)
  discoveryCache.delete(origin)
  if (origin === state.url) {
    disconnectBackend()
  }
  if (clientRuntime.kind === 'web') {
    void forgetBrowserCredential(origin).catch(() => setState({ error: 'Could not remove the saved browser login. Check site storage access.' }))
  }
  removeKnownBackend(url)
  const preference = connectionPreference()
  if (preference?.mode === 'remote' && preference.remoteUrl === origin) {
    clearConnectionPreference()
  }
}

export function rememberConnection(): string | null {
  if (!ownsConnection || state.status !== 'connected' || isLocalBackendUrl(state.url)) {
    return 'Connect to a remote server first'
  }
  const value = attempt
  const token = cachedApiAuthToken(state.url)
  try {
    // A device key needs nothing saved; remembering only keeps the preference.
    if (!apiUsesDeviceKey(state.url)) rememberApiAuthToken(state.url, () => {
      if (!value || !current(value)) {
        return false
      }
      const active = bridge?.read()
      return !active || (active.document === desktop?.document && active.owner && active.snapshot.revision === value.revision)
    })
    if (!value || !current(value) || token !== cachedApiAuthToken(state.url)) {
      return 'Connection changed'
    }
    if (bridge && desktop) {
      authoritative = bridge.update({
        operation: 'commit',
        document: desktop.document,
        revision: value.revision,
        session: { url: state.url, token, deviceId: authoritative?.session?.deviceId || '', ...(apiUsesDeviceKey(state.url) && { deviceKey: true }), remembered: true },
      })
      value.revision = authoritative.revision
    }
    savePreference({ mode: 'remote', remoteUrl: state.url })
    return null
  } catch {
    return 'Connected for this session. Could not remember this connection.'
  }
}

export async function checkHealth(url: string): Promise<boolean> {
  return (await discoverServer(url)).ok
}

async function hydrate(snapshot: SessionSnapshot): Promise<void> {
  if (authoritative && snapshot.revision < authoritative.revision) {
    return
  }
  if (snapshot.phase === 'connected' && snapshot.session && state.status === 'connected' &&
    snapshot.url === state.url && snapshot.session.token === cachedApiAuthToken(state.url) && attempt) {
    authoritative = snapshot
    attempt.revision = snapshot.revision
    return
  }
  const wasConnected = authoritative?.phase === 'connected'
  authoritative = snapshot
  invalidate()
  if (snapshot.phase === 'connected' && snapshot.session) {
    const value = begin(snapshot.url, false)
    if (snapshot.session.token || snapshot.session.deviceKey) {
      await probeAndVerify(value, {
        explicitToken: snapshot.session.token,
        remembered: snapshot.session.remembered,
        retryOnRecoverable: true,
        useCachedDiscovery: true,
        fallbackMeta: DEFAULT_META,
      })
    } else {
      activate(value, snapshot.session)
    }
  } else if (ownsConnection && snapshot.phase === 'pending' && snapshot.localPending) {
    await startLocal()
  } else {
    if (ownsConnection && snapshot.phase === 'blocked' && (wasConnected || snapshot.url !== LOCAL_URL)) {
      clearConnectionPreference()
    }
    setState({
      status: snapshot.phase === 'pending' || snapshot.phase === 'initial' ? 'checking' : 'disconnected',
      url: snapshot.url || state.url,
      pairing: null,
      error: snapshot.error,
      ...DEFAULT_META,
      user: null,
    })
  }
}

async function init(): Promise<void> {
  if (desktop && desktop.snapshot.phase !== 'initial') {
    await hydrate(desktop.snapshot)
    return
  }
  if (!ownsConnection) {
    return
  }
  const webCallback = consumeWebOidcCallback()
  const pendingOidc = webCallback ? peekPendingOidcLogin() : null
  const deferredAttachedCallback = webCallback && pendingOidc?.purpose === 'attached' ? webCallback : null
  if (webCallback && pendingOidc && pendingOidc.purpose !== 'attached') {
    await completeOidcCallback(webCallback, { passive: true })
    return
  }
  const preference = connectionPreference()
  if (
    preference?.mode === 'remote' &&
    preference.remoteUrl &&
    (clientRuntime.capabilities.localBackend || !isLocalBackendUrl(preference.remoteUrl))
  ) {
    await restore(preference.remoteUrl)
  } else if (clientRuntime.capabilities.localBackend) {
    await startLocal()
  } else {
    const hostedConfig = clientRuntime.kind === 'web' ? await fetchHostedCloudConfig() : null
    if (attempt || state.status !== 'checking') {
      return
    }
    const hostedUrl = hostedConfig?.cloudUrl || clientRuntime.cloudUrl
    if (hostedUrl) {
      await connectRemote(hostedUrl)
    } else if (clientRuntime.kind === 'electron') {
      block(null)
    } else {
      await restore(normalizeBaseUrl(localBaseUrl()))
    }
  }
  if (deferredAttachedCallback && state.status === 'connected' && state.mode === 'local') {
    void completeAttachedOidcCallback(deferredAttachedCallback, { passive: true })
  }
}

async function restore(url: string): Promise<void> {
  const value = begin(url)
  await probeAndVerify(value, {
    resolveSaved: () => savedCredential(url),
    onSavedError: () => clientRuntime.kind === 'web'
      ? 'Could not restore the saved browser login. Check site storage access, then connect again.'
      : 'Could not unlock the saved connection. Allow Jaz access to your system keychain, then restart Jaz.',
    remembered: true,
    allowWebCookie: true,
    retryOnRecoverable: true,
    missingCredentialError: (meta) => meta.auth === 'oidc'
      ? 'Sign in to connect to this server'
      : 'Connect again with an authorized credential',
  })
}

if (clientRuntime.kind === 'web' && ownsConnection) {
  window.addEventListener('hashchange', () => {
    const incoming = consumeWebOidcCallback()
    if (incoming && peekPendingOidcLogin()) {
      void completeOidcCallback(incoming, { passive: true })
    }
  })
}

if (clientRuntime.kind === 'electron' && ownsConnection && clientRuntime.onOidcCallback) {
  clientRuntime.onOidcCallback((rawUrl) => {
    void completeOidcCallback(rawUrl)
  })
}

bridge?.subscribe((snapshot) => {
  void hydrate(snapshot)
})
setApiSessionRefresher(({ origin, mode, refreshToken, signal }) => {
  const value = attempt
  if (!value || !current(value) || state.url !== origin || state.mode !== 'cloud' || state.auth !== 'oidc') {
    return Promise.resolve('unavailable')
  }
  const wasRemembered = Boolean(
    authoritative?.session?.remembered ||
    (connectionPreference()?.mode === 'remote' && connectionPreference()?.remoteUrl === origin),
  )
  return runActiveCloudRefresh({
    origin,
    mode,
    refreshToken,
    signal,
    isCurrent: () => current(value) && state.url === origin,
    ownsConnection,
    wasRemembered,
    onUserUpdated: (user) => setState({ user, error: null }),
    onBearerRotated: (token) => {
      if (ownsConnection && bridge && desktop) {
        try {
          authoritative = bridge.update({
            operation: 'commit',
            document: desktop.document,
            revision: value.revision,
            session: { url: origin, token, deviceId: '', remembered: wasRemembered },
          })
          value.revision = authoritative.revision
        } catch {
          // Keep rotated tokens in memory even if secondary-window broadcast fails.
        }
      }
    },
  })
})
onApiAuthRejected(() => {
  if (state.mode === 'cloud' && state.auth === 'oidc') {
    block('Session expired. Sign in again.', false, {
      mode: state.mode,
      auth: state.auth,
      oidcLoginUrl: state.oidcLoginUrl,
      capabilities: state.capabilities,
    })
    return
  }
  block('Backend authentication was rejected')
})
void init().catch((error: unknown) => block(error instanceof Error ? error.message : 'Could not open the connection'))
