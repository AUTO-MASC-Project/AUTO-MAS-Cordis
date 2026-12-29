<script setup lang="ts">
import { ArrowLeft, ArrowRight, Bell, Close, Connection, Expand, Fold, Lock, Menu, Refresh, SwitchButton, TopRight, Warning } from '@element-plus/icons-vue'
import { ElBadge, ElMessage } from 'element-plus'
import 'element-plus/es/components/badge/style/css'
import { computed, defineAsyncComponent, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { shortBuiltinPackageName } from '../server/builtin-sources'
import { ApiError, authenticate, authStatus, errorMessage, eventsUrl, getPage, getPages, query, signOut } from './api'
import type { AuthStatus, Page } from './api'
import { endPreview, session } from './session'
import SettingsTabs from './SettingsTabs.vue'
import AdminRegistration from './plugin-pages/AdminRegistration.vue'
import ConsoleLanguage from './ConsoleLanguage.vue'
import { consoleLocale, loadDesktopLocale, tr, trf } from './locale'
import { desktop } from './desktop'
import ThemeIcon from './ThemeIcon.vue'
import WorkspaceWallpaper from './WorkspaceWallpaper.vue'
import WidgetSection from './WidgetSection.vue'
import { pageIcon } from './icons'
import { internalHref, internalUrl, mayLeavePage, pageHref } from './navigation'
import { pluginViews } from './plugin-views'
import { applyTheme, isAppearanceSnapshot, resolveTheme, themeAsset, wallpaperLayer, type AppearanceSnapshot, type ThemePreview } from './theme'

const PluginManager = defineAsyncComponent(() => import('./PluginManager.vue'))
const PluginClientPage = defineAsyncComponent(() => import('./PluginClientPage.vue'))
const pages = ref<Page[]>([])
const principal = shallowRef<AuthStatus['principal']>()
const registration = ref<AuthStatus['registration']>()
const guestAvailable = ref(false)
const guest = computed(() => principal.value?.role === 'user' && !principal.value.userId)
const delegated = computed(() => principal.value?.role === 'user')
// Guests and previews are not sent events, their pages only refresh on a timer.
const receivesEvents = computed(() => !session.preview && (principal.value?.level ?? 5) >= 2)
const currentPage = ref<Page>()
const pageView = computed(() => currentPage.value?.view ? pluginViews.get(currentPage.value.view) : undefined)
const parentRoute = ref<Page>()
const location = ref(new URL(window.location.href))
const selectedPlugin = computed(() => location.value.searchParams.get('plugin') ?? undefined)
const navigationPages = computed(() => pages.value.filter(page =>
  // Older settings packages registered the same root as a hidden page.
  (page.nav !== false || page.id === 'settings') && (page.id !== 'my-hosted' || session.level < 3)
  // The notification center already lists what「我的通知」would.
  && (page.id !== 'my-notifications' || !pages.value.some(other => other.id === 'notification-inbox'))))
const dashboard = computed(() => currentPage.value?.id === 'dashboard')
const homePage = computed(() => navigationPages.value.find(page => page.id === (session.level < 3 ? 'my-hosted' : 'dashboard')) ?? navigationPages.value[0])
const legacyPluginForms = new Set(['plugins.workspace-register', 'plugins.install', 'plugins.uninstall'])
const pageWidgets = computed(() => currentPage.value?.components.filter(widget =>
  currentPage.value?.id !== 'plugins' || !widget.action || !legacyPluginForms.has(widget.action)) ?? [])
const parentPage = computed(() => {
  const parent = currentPage.value?.parent
  return parent && (pages.value.find(page => matchesPage(page, parent)) ?? parentRoute.value)
})
const activeNav = computed(() => {
  const active = currentPage.value
  if (!active) return undefined
  if (navigationPages.value.some(page => page.id === active.id)) return active.id
  const parent = parentPage.value
  if (parent && navigationPages.value.some(page => page.id === parent.id)) return parent.id
  const ancestorPath = parentRoute.value?.parent
  if (ancestorPath) {
    const ancestor = navigationPages.value.find(page => matchesPage(page, ancestorPath))
    if (ancestor) return ancestor.id
  }
  const branch = navigationPages.value.filter(page => {
    const path = pageHref(page).replace(/\/$/, '')
    return path && location.value.pathname.startsWith(`${path}/`)
  }).sort((a, b) => pageHref(b).length - pageHref(a).length)
  return branch[0]?.id
})
const pageLinks = computed(() => (currentPage.value?.links ?? []).flatMap(link => {
  const external = link.external === true
  const href = external ? externalHttps(link.href) : internalHref(link.href)
  return href ? [{ ...link, href, external }] : []
}))
function externalHttps(href: string) {
  try {
    const url = new URL(href)
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href
  } catch {
    return undefined
  }
}
const groups = computed(() => {
  const workbench = ['my-hosted', 'my-notifications', 'dashboard', 'scripts', 'environment', 'queues', 'scheduler', 'workflows', 'plans', 'history']
  const system = ['plugins', 'market', 'logger', 'settings', 'access']
  return [
    { title: '工作区', pages: workbench.flatMap(id => navigationPages.value.filter(page => page.id === id)) },
    { title: '系统', pages: system.flatMap(id => navigationPages.value.filter(page => page.id === id)) },
    { title: '扩展', pages: navigationPages.value.filter(page => ![...workbench, ...system].includes(page.id)) },
  ].filter(group => group.pages.length)
})

const pending = ref(true)
const navigating = ref(false)
const notFound = ref(false)
const pageTitle = ref<HTMLElement>()
const tableLayout = window.matchMedia('(max-width: 800px)')
const compactTables = ref(tableLayout.matches)
const needsLogin = ref(false)
const authReady = ref(false)
const catalogReady = ref(false)
const authRequired = ref(false)
const passwordMode = ref(false)
const mobileNav = ref(false)
const railOverride = ref(savedRailState())
const shellError = ref('')
const token = ref('')
const username = ref('')
const password = ref('')
const canSignIn = computed(() => passwordMode.value ? Boolean(username.value.trim() && password.value) : Boolean(token.value))
const signingIn = ref(false)
const signingOut = ref(false)
const refreshing = ref(false)
const refreshVersion = ref(0)
const loggerVersion = ref(0)
const connected = ref(false)
const serviceAvailable = ref(false)
const appearance = shallowRef<AppearanceSnapshot>()
// Collapsed rails expand while hovered, so that is the default desktop layout.
const railCollapsed = computed(() => railOverride.value ?? appearance.value?.preference.railCollapsed ?? true)
// Collapsing from the rail itself leaves the pointer on it; wait for it to leave before hover expands again.
const railHoverSuppressed = ref(false)
const themePreview = ref<ThemePreview>()
const systemColor = window.matchMedia('(prefers-color-scheme: dark)')
const systemDark = ref(systemColor.matches)
const appearanceScreen = computed(() => {
  if (needsLogin.value) return false
  return (currentPage.value?.id === 'settings' && currentPage.value.activeTab === 'appearance') ||
    location.value.pathname === '/settings/appearance' ||
    (location.value.pathname === '/plugins' && shortBuiltinPackageName(selectedPlugin.value ?? '') === 'appearance')
})
const theme = computed(() => resolveTheme(appearance.value, appearanceScreen.value ? themePreview.value : undefined, systemDark.value))
const wallpaper = computed(() => wallpaperLayer(theme.value))
const themeIconLink = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
const defaultFavicon = themeIconLink?.getAttribute('href') ?? '/masc-avatar.jpg'
const defaultFaviconType = themeIconLink?.getAttribute('type')
const headerThemeIcons = computed(() => {
  const selectedPage = currentPage.value
  if (!selectedPage) return {}
  const navPage = selectedPage.id === 'settings' || selectedPage.parent === '/settings'
    ? parentPage.value || selectedPage : navigationPages.value.find(page => page.id === activeNav.value) ?? selectedPage
  return { page: pageIconAsset(selectedPage, 'page') ?? pageIconAsset(navPage, 'page'), nav: pageIconAsset(navPage, 'nav') }
})
const online = computed(() => delegated.value ? serviceAvailable.value : connected.value)
const connectionText = computed(() => tr(online.value ? '服务已连接' : '服务未连接'))
/** The bell opens the notification center, or「我的通知」for users without it. It refreshes with every page refresh. */
const inboxPage = computed(() => pages.value.find(page => page.id === 'notification-inbox') ?? pages.value.find(page => page.id === 'my-notifications'))
const unreadNotices = ref(0)
const bellText = computed(() => {
  const title = tr(inboxPage.value?.title ?? '通知中心')
  return unreadNotices.value ? trf('{title}（{count} 条未读）', { title, count: String(unreadNotices.value) }) : title
})
let unreadRequest = 0
async function loadUnread() {
  const current = ++unreadRequest
  const inbox = inboxPage.value
  if (!inbox) {
    unreadNotices.value = 0
    return
  }
  try {
    const counts = await query(inbox.id === 'my-notifications' ? 'my-notifications.unread' : 'notification-center.unread') as { unread?: number } | null
    if (current === unreadRequest) unreadNotices.value = typeof counts?.unread === 'number' ? counts.unread : 0
  } catch { /* Keep the last count; the next refresh tries again. */ }
}

let pageRequest: AbortController | undefined
let socket: WebSocket | undefined
let reconnectTimer: number | undefined
let refreshTimer: number | undefined
let pollTimer: number | undefined
let reconnectDelay = 1000
let heartbeatTimer: number | undefined
let appearanceWriteVersion = 0
let desktopLocaleLoaded = false
let authVersion = 0
let disposed = false

function pageIconAsset(page: Page, kind: 'nav' | 'page') {
  const key = page.themeIcon ?? (page.id === 'queues' ? 'scheduler' : page.id)
  return asset(`${kind}.${key}`) ?? (key !== page.id ? asset(`${kind}.${page.id}`) : undefined)
}

function asset(key: string) {
  return themeAsset(theme.value.assets, key)
}

function restoreFavicon() {
  if (!themeIconLink) return
  themeIconLink.setAttribute('href', defaultFavicon)
  if (defaultFaviconType) themeIconLink.setAttribute('type', defaultFaviconType)
  else themeIconLink.removeAttribute('type')
}

function updateAppearance(snapshot?: AppearanceSnapshot) {
  const selected = themePreview.value?.themeId
  if (!snapshot || (selected && selected !== 'default' && !snapshot.themes.some(theme => theme.id === selected))) themePreview.value = undefined
  const previous = appearance.value
  if (snapshot && previous?.revision === snapshot.revision && previous.preference.themeId === snapshot.preference.themeId &&
      previous.preference.mode === snapshot.preference.mode && previous.preference.railCollapsed === snapshot.preference.railCollapsed) return
  appearance.value = snapshot
}

function previewTheme(preview?: ThemePreview) {
  if (appearanceScreen.value && appearance.value) themePreview.value = preview
}

function saveTheme(snapshot: AppearanceSnapshot) {
  if (!appearanceScreen.value) return
  appearanceWriteVersion++
  updateAppearance(snapshot)
  themePreview.value = undefined
}

function savedRailState() {
  try {
    const saved = window.localStorage.getItem('masc.rail-collapsed')
    if (saved === 'true' || saved === 'false') return saved === 'true'
  } catch {
    // Browsers can disable storage for a session.
  }
}

function setRailCollapsed(collapsed: boolean) {
  railOverride.value = collapsed
  try {
    window.localStorage.setItem('masc.rail-collapsed', String(collapsed))
  } catch {
    // Browsers can disable storage for a session.
  }
}

function toggleRail() {
  const collapsing = !railCollapsed.value
  railHoverSuppressed.value = collapsing
  setRailCollapsed(collapsing)
}

function legacyPage(url: URL, entries: Page[]) {
  if (url.pathname !== '/' || !url.hash) return undefined
  try {
    const id = decodeURIComponent(url.hash.slice(1))
    return entries.find(page => page.id === id || page.path === id)
      ?? (id === 'queues' ? entries.find(page => page.id === 'scheduler' || page.path === '/scheduler') : undefined)
  } catch {
    return undefined
  }
}

function matchesPage(page: Page, idOrPath: string) {
  return page.id === idOrPath || pageHref(page) === idOrPath
}

const movedPages = new Map([
  ['devices', 'devices'], ['maafw', 'maafw-projects'], ['updates', 'updates'],
])
function canonicalPluginRoute(url: URL) {
  const old = url.pathname === '/' ? url.hash.slice(1) : url.pathname.replace(/^\/|\/$/g, '')
  const plugin = movedPages.get(old)
  if (plugin) return `/plugins?plugin=${encodeURIComponent(plugin)}`
  if (url.pathname === '/' && old === 'notifications') return '/settings/notifications'
}

function replaceLocation(href: string) {
  const target = internalUrl(href)
  if (!target) return
  window.history.replaceState(window.history.state, '', target.href)
  location.value = target
}

function closeMenu(event: KeyboardEvent) {
  if (event.key === 'Escape') mobileNav.value = false
}

function changeTableLayout(event: MediaQueryListEvent) {
  compactTables.value = event.matches
}

function changeSystemColor(event: MediaQueryListEvent) {
  systemDark.value = event.matches
}

// Entries pushed by the console carry their depth, so the back button knows whether browser history can take it back.
function entryDepth() {
  const depth = (window.history.state as { masDepth?: unknown } | null)?.masDepth
  return typeof depth === 'number' ? depth : 0
}
const historyDepth = ref(entryDepth())

function goBack() {
  if (historyDepth.value > 0) {
    if (mayLeavePage()) window.history.back()
  }
  else if (parentPage.value) navigate(pageHref(parentPage.value))
}

/** Browser back / forward: a page with unsaved changes may keep the user, which puts the left entry back. */
function changeHistory() {
  const updated = new URL(window.location.href)
  if (updated.pathname !== location.value.pathname && !mayLeavePage()) {
    window.history.pushState({ masDepth: historyDepth.value }, '', location.value.href)
    return
  }
  changeLocation()
}

function changeLocation() {
  historyDepth.value = entryDepth()
  const updated = new URL(window.location.href)
  if (location.value.href === updated.href) return
  const last = location.value
  location.value = updated
  if (needsLogin.value) {
    routeToLogin()
    return
  }
  if (updated.pathname === '/login' && authReady.value) {
    if (guest.value) { lockConsole(); return }
    leaveLogin()
  }
  mobileNav.value = false
  if (last.pathname === '/plugins' && updated.pathname === '/plugins' && last.hash === updated.hash) return
  window.scrollTo({ top: 0 })
  const changingTab = currentPage.value?.id === 'settings' && last.pathname === '/settings' && updated.pathname === '/settings'
  if (!pending.value || pageRequest) void loadPages(!changingTab)
}

function navigate(href: string) {
  const target = internalUrl(href)
  if (!target) return
  mobileNav.value = false
  if (target.href === location.value.href) return
  if (target.pathname !== location.value.pathname && !mayLeavePage()) return
  window.history.pushState({ masDepth: historyDepth.value + 1 }, '', target.href)
  changeLocation()
}

function followLink(event: MouseEvent) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  const anchor = (event.target as Element | null)?.closest('a[href]') as HTMLAnchorElement | null
  // A preview starts with a page load, so nothing of the administrator's own view stays behind.
  if (anchor && internalUrl(anchor.href)?.searchParams.has('preview')) return
  if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self') || !internalUrl(anchor.href)) return
  event.preventDefault()
  navigate(anchor.href)
}

function canonicalLocation(page: Page, requested: URL, legacy?: Page) {
  const canonical = internalUrl(pageHref(page))
  if (!canonical) return
  const tabbedSettings = page.id === 'settings' && page.tabs !== undefined
  if (!legacy && canonical.pathname === requested.pathname &&
    (!tabbedSettings || canonical.searchParams.get('tab') === requested.searchParams.get('tab'))) return
  if (tabbedSettings) {
    for (const [key, value] of requested.searchParams) {
      if (key !== 'tab') canonical.searchParams.append(key, value)
    }
  } else canonical.search ||= requested.search
  if (!legacy) canonical.hash ||= requested.hash
  window.history.replaceState(window.history.state, '', canonical.href)
  location.value = canonical
}

async function loadPages(navigation = false) {
  if (needsLogin.value) return
  const replacement = !delegated.value && canonicalPluginRoute(location.value)
  if (replacement) replaceLocation(replacement)
  pageRequest?.abort()
  const controller = new AbortController()
  pageRequest = controller
  const appearanceVersion = appearanceWriteVersion
  refreshing.value = true
  if (navigation) {
    navigating.value = true
    currentPage.value = undefined
    parentRoute.value = undefined
  }
  try {
    const { pages: loaded, appearance: snapshot } = await getPages(controller.signal)
    if (controller.signal.aborted) return
    pages.value = loaded
    if (desktop && !desktopLocaleLoaded && loaded.some(page => page.id === 'settings')) {
      desktopLocaleLoaded = true
      void loadDesktopLocale().catch(() => { desktopLocaleLoaded = false })
    }
    catalogReady.value = true
    if (appearanceVersion === appearanceWriteVersion) updateAppearance(isAppearanceSnapshot(snapshot) ? snapshot : undefined)
    shellError.value = ''
    serviceAvailable.value = true
    const home = homePage.value && pageHref(homePage.value)
    const delegatedHome = delegated.value && home ? home : undefined
    const legacy = legacyPage(location.value, loaded)
    if (delegatedHome && !legacy && location.value.pathname === '/') replaceLocation(delegatedHome)
    const requested = location.value
    let path = legacy ? pageHref(legacy) : requested.pathname
    const tab = requested.searchParams.get('tab')
    if ((path === '/settings' || path === '/settings/') && tab !== null) {
      path = `/settings?${new URLSearchParams({ tab })}`
    }
    try {
      const page = await getPage(path, controller.signal)
      if (controller.signal.aborted) return
      currentPage.value = page
      canonicalLocation(page, requested, legacy)
      const parent = page.parent && internalUrl(page.parent)
      if (parent && !loaded.some(entry => matchesPage(entry, page.parent!))) {
        const resolved = await getPage(parent.pathname, controller.signal).catch(() => undefined)
        if (controller.signal.aborted) return
        parentRoute.value = resolved
      } else parentRoute.value = undefined
    } catch (error) {
      if (controller.signal.aborted) return
      if (!(error instanceof ApiError) || error.status !== 404 && !(delegated.value && error.status === 403)) throw error
      if (delegated.value) {
        currentPage.value = undefined
        parentRoute.value = undefined
        if (delegatedHome && path !== delegatedHome) {
          const fallback = await getPage(delegatedHome, controller.signal)
          if (controller.signal.aborted) return
          currentPage.value = fallback
          replaceLocation(pageHref(fallback))
        }
      } else if (path === '/notifications' || path === '/settings/notifications') {
        currentPage.value = await getPage('/plugins', controller.signal)
        if (controller.signal.aborted) return
        replaceLocation('/plugins?plugin=notifications')
        parentRoute.value = undefined
      } else currentPage.value = loaded.every(page => !page.path) ? loaded.find(page => matchesPage(page, path)) : undefined
    }
    notFound.value = !currentPage.value
    refreshVersion.value++
  } catch (error) {
    if (controller.signal.aborted || needsLogin.value) return
    shellError.value = errorMessage(error)
    serviceAvailable.value = false
  } finally {
    if (pageRequest === controller) {
      pageRequest = undefined
      refreshing.value = false
      navigating.value = false
      if (navigation && currentPage.value) void nextTick(() => pageTitle.value?.focus({ preventScroll: true }))
    }
  }
}

function refreshSoon() {
  if (refreshTimer !== undefined) return
  refreshTimer = window.setTimeout(() => {
    refreshTimer = undefined
    if (pageRequest) {
      refreshSoon()
      return
    }
    void loadPages()
  }, 350)
}

function connectEvents() {
  if (disposed || needsLogin.value || !receivesEvents.value || socket) return
  window.clearTimeout(reconnectTimer)
  reconnectTimer = undefined
  const stream = new WebSocket(eventsUrl())
  socket = stream
  // A ping left unanswered for a whole interval means the link is dead even though no close event arrived.
  let awaitingReply = false
  const lost = (code?: number) => {
    if (socket !== stream) return
    window.clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
    connected.value = false
    socket = undefined
    if (code === 4001 || code === 1006) void refreshAuth(false)
    schedulePoll(true)
    reconnectTimer = window.setTimeout(connectEvents, reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 5000)
  }
  stream.addEventListener('message', (event) => {
    if (socket !== stream) return
    awaitingReply = false
    try {
      const message = JSON.parse(event.data)
      const type = message?.type
      if (type === 'pong') return
      if (type === 'snapshot') {
        connected.value = true
        reconnectDelay = 1000
        schedulePoll(true)
        // Older backends do not answer pings, so only watch the link when the backend announces support.
        if (message.heartbeat === true && heartbeatTimer === undefined) {
          heartbeatTimer = window.setInterval(() => {
            if (awaitingReply) {
              lost()
              stream.close()
              return
            }
            awaitingReply = true
            if (stream.readyState === WebSocket.OPEN) stream.send('ping')
          }, 10000)
        }
      }
      if (type === 'auth-changed') {
        void refreshAuth()
        return
      }
      if (type === 'logger-changed') {
        if (currentPage.value?.view === 'builtin:logger') loggerVersion.value++
        return
      }
    } catch { /* Other messages simply trigger a refresh. */ }
    refreshSoon()
  })
  stream.addEventListener('close', event => lost(event.code))
}

// Coming back to the window or regaining the network is a good moment to retry without waiting out the backoff.
function retryEvents() {
  if (document.visibilityState === 'hidden' || socket || reconnectTimer === undefined) return
  reconnectDelay = 1000
  connectEvents()
}

function connectUpdates() {
  connectEvents()
  schedulePoll()
}

/** Below level 4 not every change is announced, so the page also refreshes on a timer, slowly while events arrive. */
function schedulePoll(restart = false) {
  if (restart) {
    window.clearTimeout(pollTimer)
    pollTimer = undefined
  }
  if (disposed || needsLogin.value || !delegated.value || pollTimer !== undefined) return
  pollTimer = window.setTimeout(async () => {
    pollTimer = undefined
    await refreshAuth(false, true)
    schedulePoll()
  }, connected.value ? 30000 : 5000)
}

function stopUpdates() {
  window.clearTimeout(reconnectTimer)
  window.clearTimeout(refreshTimer)
  window.clearTimeout(pollTimer)
  window.clearInterval(heartbeatTimer)
  heartbeatTimer = undefined
  reconnectTimer = undefined
  refreshTimer = undefined
  pollTimer = undefined
  const stream = socket
  socket = undefined
  stream?.close()
  connected.value = false
}

function routeToLogin() {
  if (location.value.pathname === '/login') return
  const current = location.value
  const destination = `${current.pathname}${current.search}${current.hash}`
  replaceLocation(`/login?${new URLSearchParams({ next: destination })}`)
}

function leaveLogin() {
  if (location.value.pathname !== '/login') return
  const next = location.value.searchParams.get('next')
  const target = next && internalUrl(next)
  replaceLocation(target && target.pathname !== '/login' ? target.href : '/')
}

function clearPageState() {
  pageRequest?.abort()
  updateAppearance()
  pages.value = []
  catalogReady.value = false
  currentPage.value = undefined
  parentRoute.value = undefined
  notFound.value = false
  serviceAvailable.value = false
}

function lockConsole() {
  if (!needsLogin.value) {
    shellError.value = ''
    ElMessage.closeAll()
  }
  stopUpdates()
  clearPageState()
  endPreview()
  principal.value = undefined
  needsLogin.value = true
  mobileNav.value = false
  routeToLogin()
}

function applyAuth(status: AuthStatus) {
  registration.value = status.registration
  guestAvailable.value = !status.authenticated && status.principal?.role === 'user' && !status.principal.userId
  passwordMode.value = status.methods?.password === true
  authRequired.value = status.required
  if (status.registration || (status.required && !status.authenticated && (!guestAvailable.value || location.value.pathname === '/login'))) {
    lockConsole()
    return false
  }
  if (session.preview && !status.preview) endPreview()
  const next = status.preview ?? status.principal
  const previous = principal.value
  const changed = previous?.role !== next?.role || previous?.userId !== next?.userId || previous?.level !== next?.level
  if (changed) {
    stopUpdates()
    clearPageState()
  }
  principal.value = next
  session.level = next?.level ?? 5
  needsLogin.value = false
  leaveLogin()
  return changed
}

async function refreshAuth(reconnect = true, refreshPage = false) {
  if (signingIn.value || signingOut.value) return
  const request = ++authVersion
  try {
    const before = needsLogin.value
    const status = await authStatus()
    if (request !== authVersion || disposed) return
    const changed = applyAuth(status)
    if (!needsLogin.value && (before || changed || refreshPage && !pageRequest)) await loadPages()
    if (reconnect || changed) connectUpdates()
  } catch (error) {
    if (request !== authVersion || disposed) return
    if (needsLogin.value || refreshPage) shellError.value = errorMessage(error)
    if (refreshPage) serviceAvailable.value = false
  }
}

function requireLogin() {
  lockConsole()
  void refreshAuth()
}

async function initialize() {
  const request = ++authVersion
  pending.value = true
  shellError.value = ''
  try {
    const status = await authStatus()
    if (request !== authVersion || disposed) return
    applyAuth(status)
    if (needsLogin.value) return
    await loadPages()
    connectUpdates()
  } catch (error) {
    shellError.value = errorMessage(error)
  } finally {
    authReady.value = true
    pending.value = false
  }
}

async function signIn() {
  if (!canSignIn.value || signingIn.value) return
  signingIn.value = true
  authVersion++
  shellError.value = ''
  try {
    const result = await authenticate(passwordMode.value ? { username: username.value.trim(), password: password.value } : { token: token.value })
    token.value = ''
    password.value = ''
    applyAuth(result)
    if (needsLogin.value) return
    await loadPages()
    connectUpdates()
  } catch (error) {
    shellError.value = errorMessage(error)
  } finally {
    signingIn.value = false
  }
}

async function handleSignOut() {
  if (signingOut.value) return
  signingOut.value = true
  authVersion++
  endPreview()
  try {
    applyAuth(await signOut())
    if (!needsLogin.value) { await loadPages(true); connectUpdates() }
  } catch (error) {
    shellError.value = errorMessage(error)
  } finally {
    signingOut.value = false
  }
}

function leavePreview() {
  endPreview()
  window.location.assign('/access')
}

async function registered(status: AuthStatus) {
  applyAuth(status)
  await loadPages(true)
  connectUpdates()
}

async function enterAsGuest() {
  leaveLogin()
  await initialize()
}

// Plugin pages place sticky toolbars below the top bar, which grows when its actions wrap.
const topbar = ref<HTMLElement>()
let topbarSize: ResizeObserver | undefined
watch(topbar, element => {
  topbarSize?.disconnect()
  topbarSize = undefined
  const root = document.documentElement.style
  if (!element) return root.removeProperty('--mas-topbar-height')
  topbarSize = new ResizeObserver(() => root.setProperty('--mas-topbar-height', `${element.offsetHeight}px`))
  topbarSize.observe(element)
})

let stopDesktopLinks: (() => void) | undefined
onMounted(() => {
  // A clicked desktop notification opens its page here, asking first when the current page has unsaved changes.
  stopDesktopLinks = desktop?.onNavigate?.(navigate)
  tableLayout.addEventListener('change', changeTableLayout)
  systemColor.addEventListener('change', changeSystemColor)
  window.addEventListener('hashchange', changeLocation)
  window.addEventListener('popstate', changeHistory)
  window.addEventListener('keydown', closeMenu)
  window.addEventListener('cordis-auth-required', requireLogin)
  window.addEventListener('focus', retryEvents)
  window.addEventListener('online', retryEvents)
  document.addEventListener('visibilitychange', retryEvents)
  void initialize()
})

onUnmounted(() => {
  disposed = true
  stopDesktopLinks?.()
  topbarSize?.disconnect()
  tableLayout.removeEventListener('change', changeTableLayout)
  systemColor.removeEventListener('change', changeSystemColor)
  window.removeEventListener('hashchange', changeLocation)
  window.removeEventListener('popstate', changeHistory)
  window.removeEventListener('keydown', closeMenu)
  window.removeEventListener('cordis-auth-required', requireLogin)
  window.removeEventListener('focus', retryEvents)
  window.removeEventListener('online', retryEvents)
  document.removeEventListener('visibilitychange', retryEvents)
  pageRequest?.abort()
  stopUpdates()
  applyTheme(resolveTheme(undefined, undefined, false))
  restoreFavicon()
})

watch(() => location.value.href, () => { themePreview.value = undefined }, { flush: 'sync' })
// Every 'changed' event reloads the pages through refreshSoon, which bumps refreshVersion.
watch([refreshVersion, () => inboxPage.value?.id], () => { void loadUnread() })
watch(theme, applyTheme, { immediate: true, flush: 'sync' })
watch(() => asset('brand.favicon'), (source, _, onCleanup) => {
  if (!source || !themeIconLink) {
    restoreFavicon()
    return
  }
  const image = new Image()
  image.onload = () => {
    themeIconLink.removeAttribute('type')
    themeIconLink.href = source
  }
  image.onerror = restoreFavicon
  onCleanup(() => {
    image.onload = null
    image.onerror = null
  })
  image.src = source
}, { immediate: true, flush: 'sync' })

watch([currentPage, needsLogin, consoleLocale], ([page, locked, locale]) => {
  document.documentElement.lang = locale
  document.title = locked ? `${tr('登录控制台')} · MASuzuran` : page ? `${tr(page.title)} · MASuzuran` : `MASuzuran · ${tr('自动化控制台')}`
}, { immediate: true })
</script>

<template>
  <AdminRegistration v-if="registration" :registration="registration" @registered="registered" />
  <div v-else-if="needsLogin" class="auth-shell">
    <div class="auth-panel">
      <div class="brand auth-brand">
        <img class="brand-icon" src="/masc-avatar.jpg" alt="" />
        <div class="brand-label"><strong>MASuzuran</strong><span>{{ tr('自动化控制台') }}</span></div>
      </div>
      <div class="auth-heading">
        <Lock aria-hidden="true" />
        <h1>登录控制台</h1>
        <p>{{ passwordMode ? '使用控制台账号登录 MASuzuran。' : '输入访问令牌以连接 MASuzuran。' }}</p>
      </div>
      <el-form label-position="top" @submit.prevent="signIn">
        <template v-if="passwordMode">
          <el-form-item label="账号">
            <el-input v-model="username" aria-label="账号" autocomplete="username" autocapitalize="none" />
          </el-form-item>
          <el-form-item label="密码">
            <el-input v-model="password" aria-label="密码" type="password" show-password autocomplete="current-password" />
          </el-form-item>
        </template>
        <el-form-item v-else label="访问令牌">
          <el-input v-model="token" aria-label="访问令牌" type="password" show-password autocomplete="current-password" />
        </el-form-item>
        <el-alert v-if="shellError" class="auth-error" :title="shellError" type="error" :closable="false" show-icon />
        <el-button type="primary" native-type="submit" :loading="signingIn" :disabled="!canSignIn">登录</el-button>
        <el-button v-if="guestAvailable" @click="enterAsGuest">以游客身份查看</el-button>
      </el-form>
    </div>
  </div>

  <div v-else-if="!authReady" class="auth-shell">
    <div class="load-state" role="status" aria-busy="true"><span class="loading-spinner" />正在连接服务…</div>
  </div>

  <div v-else-if="!catalogReady" class="auth-shell">
    <div v-if="refreshing" class="load-state" role="status" aria-busy="true"><span class="loading-spinner" />正在读取控制台…</div>
    <div v-else class="auth-panel">
      <el-alert v-if="shellError" :title="shellError" type="error" :closable="false" show-icon />
      <el-button type="primary" @click="initialize">重新连接</el-button>
    </div>
  </div>

  <div v-else class="app-shell" :class="{ 'app-rail-collapsed': railCollapsed }" @click="followLink">
    <button v-if="mobileNav" class="nav-scrim" type="button" aria-label="关闭导航" @click="mobileNav = false" />
    <aside id="main-navigation" class="side-rail" :class="{ 'side-rail-open': mobileNav, 'side-rail-hover-off': railHoverSuppressed }"
      @mouseleave="railHoverSuppressed = false">
      <div class="side-rail-header">
        <a class="brand" :href="homePage ? pageHref(homePage) : '/'" aria-label="MASuzuran 首页" title="MASuzuran 首页">
          <ThemeIcon class="brand-icon" :src="asset('brand.avatar')">
            <img class="brand-icon" src="/masc-avatar.jpg" alt="" />
          </ThemeIcon>
          <div class="brand-label"><strong>MASuzuran</strong><span>{{ tr('自动化控制台') }}</span></div>
        </a>
        <button class="mobile-close" type="button" :aria-label="tr('关闭导航')" @click="mobileNav = false"><Close /></button>
      </div>

      <nav class="nav-groups" :aria-label="tr('控制台页面')">
        <section v-for="group in groups" :key="group.title" class="nav-group" :aria-label="tr(group.title)">
          <p>{{ tr(group.title) }}</p>
          <a
            v-for="page in group.pages" :key="page.id" :href="pageHref(page)"
            class="nav-link" :class="{ 'nav-link-active': page.id === activeNav }"
            :aria-label="tr(page.title)" :title="tr(page.title)"
            :aria-current="page.id === currentPage?.id ? 'page' : page.id === activeNav ? 'location' : undefined"
            @click="mobileNav = false"
          >
            <ThemeIcon class="nav-icon theme-icon" :src="pageIconAsset(page, 'nav')">
              <component :is="pageIcon(page.id, page.icon)" class="nav-icon" aria-hidden="true" />
            </ThemeIcon>
            <span class="nav-link-label">{{ tr(page.title) }}</span>
            <ArrowRight v-if="page.id === activeNav" class="nav-arrow" aria-hidden="true" />
          </a>
        </section>
      </nav>

      <div class="rail-controls">
        <button class="rail-toggle" type="button" :aria-label="tr(railCollapsed ? '固定侧栏' : '收起侧栏')"
          :title="tr(railCollapsed ? '固定侧栏' : '收起侧栏')" @click="toggleRail">
          <Expand v-if="railCollapsed" aria-hidden="true" /><Fold v-else aria-hidden="true" />
          <span>{{ tr(railCollapsed ? '固定侧栏' : '收起侧栏') }}</span>
        </button>
      </div>
    </aside>

    <div class="main-shell">
      <WorkspaceWallpaper v-if="wallpaper" v-bind="wallpaper" />
      <header ref="topbar" class="topbar">
        <div class="page-heading">
          <button class="mobile-menu" type="button" :aria-label="tr('打开导航')" aria-controls="main-navigation" :aria-expanded="mobileNav" @click="mobileNav = true"><Menu /></button>
          <template v-if="currentPage && !dashboard">
            <button v-if="parentPage" class="page-back" type="button" :aria-label="tr('返回')" :title="tr('返回')" @click="goBack"><ArrowLeft aria-hidden="true" /></button>
            <span class="page-icon">
              <ThemeIcon class="theme-icon" :src="headerThemeIcons.page" :fallback-src="headerThemeIcons.nav">
                <component :is="pageIcon(currentPage.id === 'settings' ? currentPage.id : activeNav ?? currentPage.id, currentPage.icon || (parentPage && parentPage.icon))" aria-hidden="true" />
              </ThemeIcon>
            </span>
            <h1 ref="pageTitle" tabindex="-1">{{ tr(currentPage.title) }}</h1>
            <p v-if="currentPage.description" class="page-description" :title="tr(currentPage.description)">{{ tr(currentPage.description) }}</p>
          </template>
        </div>
        <div class="topbar-actions">
          <div v-if="session.preview" class="preview-state" role="status">
            <span>{{ trf('以 {name} 预览（只读）', { name: principal?.username ?? '' }) }}</span>
            <el-button size="small" @click="leavePreview">{{ tr('退出预览') }}</el-button>
          </div>
          <div v-if="!dashboard && pageLinks.length" class="page-links">
            <el-button v-for="link in pageLinks" :key="link.href" tag="a" :href="link.href" :type="link.primary ? 'primary' : undefined"
              :icon="link.external ? TopRight : link.primary ? ArrowRight : undefined"
              :target="link.external ? '_blank' : undefined" :rel="link.external ? 'noopener noreferrer' : undefined">
              {{ tr(link.label) }}
            </el-button>
          </div>
          <el-badge v-if="inboxPage" class="notice-bell" :value="unreadNotices" :max="99" :hidden="!unreadNotices">
            <el-button tag="a" :href="pageHref(inboxPage)" circle text :icon="Bell" :aria-label="bellText" :title="bellText" />
          </el-badge>
          <span class="status-dot" role="status" :class="{ online }" :aria-label="connectionText" :title="connectionText" />
          <el-button v-if="guest" class="logout-button" :icon="Lock" @click="lockConsole">{{ tr('登录') }}</el-button>
          <el-button v-else-if="authRequired && !session.preview" class="logout-button" :icon="SwitchButton" :loading="signingOut" :aria-label="tr('登出')" :title="tr('登出')"
            @click="handleSignOut"><span>{{ tr('登出') }}</span></el-button>
        </div>
      </header>

      <main class="main-content" :class="{
        'main-content-history': currentPage?.view === 'builtin:history' || currentPage?.view === 'builtin:history-run',
        'main-content-full': currentPage?.layout === 'full',
      }">
        <div v-if="pending || navigating" class="load-state" role="status" aria-busy="true">
          <span class="loading-spinner" />{{ tr(pending ? '正在连接服务…' : '正在加载页面…') }}
        </div>

        <template v-else-if="currentPage">
          <section v-if="dashboard" class="dashboard-hero">
            <div class="hero-content">
              <h1 ref="pageTitle" tabindex="-1">{{ tr(currentPage.title) }}</h1>
              <p v-if="currentPage.description">{{ currentPage.description }}</p>
              <div v-if="pageLinks.length" class="hero-links">
                <el-button v-for="link in pageLinks" :key="link.href" tag="a" class="console-action" :href="link.href"
                  :icon="link.external ? TopRight : ArrowRight"
                  :target="link.external ? '_blank' : undefined" :rel="link.external ? 'noopener noreferrer' : undefined">
                  {{ tr(link.label) }}
                </el-button>
              </div>
            </div>
            <div class="hero-graphic" aria-hidden="true">
              <div class="orbit orbit-outer" /><div class="orbit orbit-middle" /><div class="orbit orbit-inner" />
              <i class="orbit-dot orbit-dot-top" /><i class="orbit-dot orbit-dot-right" /><i class="orbit-dot orbit-dot-bottom" />
              <div class="orbit-core"><ThemeIcon class="theme-icon" :src="headerThemeIcons.page" :fallback-src="headerThemeIcons.nav"><Connection /></ThemeIcon></div>
            </div>
          </section>
          <SettingsTabs v-else-if="currentPage.tabs?.length" class="page-tabs" :tabs="currentPage.tabs" :active="currentPage.activeTab"
            :label="currentPage.id === 'settings' ? tr('设置分类') : `${currentPage.title}标签`" />

          <el-alert v-if="shellError" class="page-alert" :title="shellError" type="error" :closable="false" show-icon />

          <div :key="currentPage.activeTab ? `${currentPage.id}:${currentPage.activeTab}` : currentPage.path ?? currentPage.id"
            class="widget-list" :id="currentPage.activeTab ? 'settings-tabpanel' : undefined"
            :role="currentPage.activeTab ? 'tabpanel' : undefined"
            :tabindex="currentPage.activeTab ? 0 : undefined"
            :aria-labelledby="currentPage.activeTab ? `settings-tab-${currentPage.activeTab}` : undefined"
            :aria-busy="currentPage.activeTab && refreshing ? true : undefined">
            <PluginClientPage v-if="currentPage.viewModule" :key="currentPage.viewModule" :entry="currentPage.viewModule"
              :page="currentPage" :refresh="currentPage.view === 'builtin:logger' ? refreshVersion + loggerVersion : refreshVersion"
              @changed="refreshSoon" @navigate="navigate" />
            <component :is="pageView" v-else-if="pageView" :page="currentPage"
              :refresh="currentPage.view === 'builtin:logger' ? refreshVersion + loggerVersion : refreshVersion"
              @changed="refreshSoon" @navigate="navigate" />
            <el-alert v-else-if="currentPage.view && !currentPage.components.length" title="此插件尚未提供页面模块"
              type="error" :closable="false" show-icon />
            <template v-else>
              <ConsoleLanguage v-if="currentPage.id === 'settings' && currentPage.activeTab === 'appearance'"
                :collapsed="railCollapsed" @layout="setRailCollapsed" />
              <el-alert v-if="currentPage.id === 'settings' && currentPage.activeTab === 'notifications' && !pageWidgets.length"
                :title="tr('启用通知插件后，可在这里配置通知渠道。')" type="info" :closable="false" show-icon />
              <template v-for="(widget, index) in pageWidgets" :key="`${widget.type}:${widget.query ?? widget.action ?? widget.title}:${index}`">
                <PluginManager v-if="widget.type === 'plugin-manager'" :refresh="refreshVersion"
                  :selected-plugin="selectedPlugin" :compact-tables="compactTables"
                  :appearance-preference="appearanceScreen ? appearance?.preference : undefined"
                  @changed="refreshSoon" @navigate="navigate" @auth-changed="refreshAuth"
                  @theme-preview="previewTheme" @theme-saved="saveTheme" />
                <WidgetSection v-else
                  :widget="widget" :refresh="refreshVersion" :compact-tables="compactTables"
                  :appearance-preference="appearanceScreen ? appearance?.preference : undefined"
                  @changed="refreshSoon" @navigate="navigate" @theme-preview="previewTheme" @theme-saved="saveTheme" />
              </template>
            </template>
          </div>
        </template>

        <section v-else class="load-state load-error">
          <span class="error-icon"><Warning aria-hidden="true" /></span>
          <h1>{{ shellError ? '服务连接中断' : notFound ? '找不到页面' : '暂无可用页面' }}</h1>
          <p v-if="shellError">{{ shellError }}</p>
          <el-button v-if="notFound && !shellError && homePage" tag="a" type="primary" :href="pageHref(homePage)">返回控制台</el-button>
          <el-button v-else type="primary" :icon="Refresh" @click="initialize">重新连接</el-button>
        </section>
      </main>
    </div>
  </div>
</template>
