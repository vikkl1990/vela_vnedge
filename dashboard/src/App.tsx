import { lazy, Suspense, useState, type ComponentType, type ReactNode } from 'react'
import {
  BrowserRouter,
  Link,
  Navigate,
  Outlet,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router-dom'
import { SSEProvider } from './sse/SSEProvider'
import { AuthGate, useAuth } from './auth/AuthGate'
import { useConfig, useHealth, useKill, useResume, useRisk } from './api/queries'
import { ConfirmDialog, Loading, Pill, QueryState, Time } from './components/kit'
import { Layout } from './components/Layout'
import { EthPriceAlertProvider } from './components/EthPriceAlerts'
import { RouteScroll } from './components/RouteScroll'
import './styles/pages/ethOnly.css'
import './styles/pages/ethStation.css'
import { BookProvider } from './lib/bookScope'
import { RouteErrorBoundary } from './components/ErrorBoundary'
import { QueryFreshness } from './components/QueryFreshness'
import { FEED_LABEL, feedState, streamNote } from './lib/connection'
import { useSSE } from './sse/SSEProvider'
import { canonicalPath, HUB_ROUTES } from './lib/routeHubs'

/**
 * Every page except the landing one (the trading workspace) loads on first visit, so the first paint ships the shell and the workspace instead of
 * the chart engine, the Pine runtime and twenty pages nobody opened. The Layout wraps the outlet in <Suspense>.
 */
function page<M extends Record<string, unknown>>(load: () => Promise<M>, name: keyof M & string) {
  return lazy(() => load().then((m) => ({ default: m[name] as ComponentType })))
}
function pageDefault(load: () => Promise<{ default: ComponentType }>) {
  return lazy(load)
}
const Terminal = page(() => import('./pages/Terminal'), 'Terminal')
const Platform = lazy(() => import('./pages/Platform'))
const MemeDesk = lazy(() => import('./pages/MemeDesk'))
const TrendDesk = lazy(() => import('./pages/TrendDesk'))
const PlatformBook = lazy(() => import('./pages/PlatformBook'))
const PaperDesks = lazy(() => import('./pages/PaperDesks'))
const EthScalping = pageDefault(() => import('./pages/EthScalping'))
const Profile = pageDefault(() => import('./pages/Profile'))
const Users = pageDefault(() => import('./pages/Users'))
const Incubator = pageDefault(() => import('./pages/Incubator'))
const Radar = pageDefault(() => import('./pages/Radar'))
const Overview = page(() => import('./pages/Overview'), 'Overview')
const Strategies = page(() => import('./pages/Strategies'), 'Strategies')
const Lab = page(() => import('./pages/Lab'), 'Lab')
const Live = page(() => import('./pages/Live'), 'Live')
const Decisions = page(() => import('./pages/Decisions'), 'Decisions')
const ChartPage = page(() => import('./pages/ChartPage'), 'ChartPage')
const Analytics = page(() => import('./pages/Analytics'), 'Analytics')
const Daily = page(() => import('./pages/Daily'), 'Daily')
const Trackers = page(() => import('./pages/Trackers'), 'Trackers')
const Library = page(() => import('./pages/Library'), 'Library')
const TradeReplay = page(() => import('./pages/TradeReplay'), 'TradeReplay')
const Learn = page(() => import('./pages/Learn'), 'Learn')
const Logs = page(() => import('./pages/Logs'), 'Logs')
const ScannerDetail = page(() => import('./pages/ScannerDetail'), 'ScannerDetail')
const Scanners = page(() => import('./pages/Scanners'), 'Scanners')
const Settings = page(() => import('./pages/Settings'), 'Settings')
const Signals = page(() => import('./pages/Signals'), 'Signals')
const Trades = page(() => import('./pages/Trades'), 'Trades')
const Exchange = page(() => import('./pages/Exchange'), 'Exchange')
const Gates = page(() => import('./pages/Gates'), 'Gates')
const TradeMonitor = page(() => import('./pages/TradeMonitor'), 'TradeMonitor')

export default function App() {
  return (
    <BrowserRouter>
      <RouteScroll />
      <BookProvider>
        <AuthGate>
          <SSEProvider>
            <RuntimeRoutes />
          </SSEProvider>
        </AuthGate>
      </BookProvider>
    </BrowserRouter>
  )
}

function RuntimeRoutes() {
  const config = useConfig()
  const { pathname } = useLocation()
  if (config.isLoading || config.isError)
    return (
      <main className="page">
        <QueryState
          isLoading={config.isLoading}
          isError={config.isError}
          error={config.error}
          data={config.data}
          onRetry={() => config.refetch()}
        >
          {() => null}
        </QueryState>
      </main>
    )
  if (
    config.data?.runtimeProfile === 'eth-scalping' &&
    [
      '/',
      '/platform',
      '/desks/solana',
      '/desks/meme',
      '/desks/trend',
      '/book/journal',
      '/book/performance',
    ].includes(pathname)
  )
    return (
      <EthPriceAlertProvider>
        <PaperHeader />
        <QueryFreshness />
        <RouteErrorBoundary>
          <Suspense fallback={<Loading kind="cards" rows={2} label="Loading Paper desks" />}>
            {pathname === '/' || pathname === '/platform' ? (
              <Platform />
            ) : pathname === '/book/journal' || pathname === '/book/performance' ? (
              <PlatformBook view={pathname === '/book/journal' ? 'journal' : 'performance'} />
            ) : pathname === '/desks/meme' ? (
              <MemeDesk />
            ) : pathname === '/desks/trend' ? (
              <TrendDesk />
            ) : (
              <PaperDesks />
            )}
          </Suspense>
        </RouteErrorBoundary>
      </EthPriceAlertProvider>
    )
  if (config.data?.runtimeProfile === 'eth-scalping')
    return (
      <EthPriceAlertProvider>
        <Routes>
          <Route element={<EthShell />}>
            <Route path="eth-scalping/:view?" element={<EthScalping />} />
            <Route path="live" element={<PaperShortcut view="operations" tool="diagnostics" />} />
            <Route path="settings" element={<PaperShortcut view="operations" tool="settings" />} />
            <Route path="settings/logs" element={<PaperShortcut view="operations" tool="logs" />} />
            <Route path="signals" element={<PaperShortcut view="decisions" />} />
            <Route path="signals/gates" element={<PaperShortcut view="decisions" />} />
            <Route path="trades" element={<PaperShortcut view="journal" />} />
            <Route path="trades/:id/replay" element={<PaperShortcut view="journal" />} />
            <Route path="chart" element={<PaperShortcut view="chart" />} />
            <Route path="scanners" element={<PaperShortcut view="scanners" />} />
            <Route path="strategies/scanners" element={<PaperShortcut view="scanners" />} />
            <Route path="analytics" element={<PaperShortcut view="performance" />} />
            <Route path="daily" element={<PaperShortcut view="performance" />} />
            <Route path="analytics/daily" element={<PaperShortcut view="performance" />} />
            <Route path="monitor" element={<PaperShortcut view="operations" />} />
            {/* The former standalone ETH Paper page is the workspace's Account view. */}
            <Route path="desks/eth" element={<PaperShortcut view="account" />} />
            <Route path="profile" element={<Profile />} />
            <Route
              path="users"
              element={
                <AdminOnly>
                  <Users />
                </AdminOnly>
              }
            />
            <Route path="*" element={<Navigate to="/eth-scalping" replace />} />
          </Route>
        </Routes>
      </EthPriceAlertProvider>
    )
  return (
    <Routes>
      <Route element={<Layout />}>
        <Route index element={<Terminal />} />
        <Route path="overview" element={<Overview />} />
        <Route path="strategies" element={<Strategies />} />
        <Route path="lab" element={<Lab />} />
        <Route path="live" element={<Live />} />
        <Route path="strategies/scanners" element={<Scanners />} />
        <Route path="strategies/scanners/:id" element={<ScannerDetail />} />
        <Route path="signals" element={<Signals />} />
        <Route path="signals/radar" element={<Radar />} />
        <Route path="monitor" element={<TradeMonitor />} />
        <Route path="trades" element={<Trades />} />
        <Route path="trades/:id/replay" element={<TradeReplay />} />
        <Route path="chart" element={<ChartPage />} />
        <Route path="eth-scalping/:view?" element={<EthScalping />} />
        <Route path="analytics" element={<Analytics />} />
        <Route path="analytics/daily" element={<Daily />} />
        <Route path="strategies/trackers" element={<Trackers />} />
        <Route path="strategies/library" element={<Library />} />
        <Route path="strategies/incubator" element={<Incubator />} />
        <Route path="strategies/decisions" element={<Decisions />} />
        <Route path="signals/gates" element={<Gates />} />
        <Route path="lab/learn" element={<Learn />} />
        <Route path="settings" element={<Settings />} />
        <Route path="exchange" element={<Exchange />} />
        <Route path="settings/logs" element={<Logs />} />
        <Route path="profile" element={<Profile />} />
        <Route
          path="users"
          element={
            <AdminOnly>
              <Users />
            </AdminOnly>
          }
        />
        {Object.keys(HUB_ROUTES).map((path) => (
          <Route key={path} path={`${path.slice(1)}/*`} element={<LegacyRedirect />} />
        ))}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  )
}

function PaperShortcut({ view, tool }: { view: string; tool?: string }) {
  const location = useLocation()
  const trade = useParams().id
  const params = new URLSearchParams(location.search)
  for (const key of ['symbol', 'book', 'bookScope']) params.delete(key)
  if (tool) params.set('tool', tool)
  if (location.pathname === '/signals/gates') params.set('mode', 'gates')
  if (trade) {
    params.set('trade', trade)
    params.set('status', 'all')
  }
  return <Navigate to={'/eth-scalping/' + view + (params.size ? '?' + params.toString() : '')} replace />
}

// Keep desk navigation available during loading and expired snapshots.
// Only the ETH workspace supplies the exchange feed badge and execution controls.
function PaperHeader({ status, children }: { status?: ReactNode; children?: ReactNode }) {
  const auth = useAuth()
  const { pathname, search, state } = useLocation()
  const inWorkspace = pathname === '/eth-scalping' || pathname.startsWith('/eth-scalping/')
  const isMeme = pathname === '/desks/meme'
  const isSolana = pathname === '/desks/solana'
  const isTrend = pathname === '/desks/trend'
  const workspace = inWorkspace
    ? pathname + search
    : typeof state?.workspace === 'string' && /^\/eth-scalping(?:[/?]|$)/.test(state.workspace)
      ? state.workspace
      : '/eth-scalping'
  return (
    <header className="eth-only-toolbar" aria-label="Paper workspace">
      <div className="eth-only-title">
        <Link to="/" className="station-brand" aria-label="VN Edge platform">
          <svg width="27" height="24" viewBox="0 0 27 24" aria-hidden="true">
            <path fill="currentColor" d="M0 2h6l7.5 13L21 2h6L14 24h-1z" />
            <path fill="currentColor" opacity=".60" d="M9.5 2h8l-4 7z" />
          </svg>
          VN EDGE
        </Link>
        <Link
          className="station-platform"
          to="/"
          aria-current={pathname === '/' || pathname === '/platform' ? 'page' : undefined}
        >
          Platform
        </Link>
        <Link
          className="station-platform"
          to="/book/journal"
          title="Closed trades across all three desks"
          aria-current={pathname === '/book/journal' ? 'page' : undefined}
        >
          Journal
        </Link>
        <Link
          className="station-platform"
          to="/book/performance"
          title="Daily and per-strategy results across all three desks"
          aria-current={pathname === '/book/performance' ? 'page' : undefined}
        >
          Performance
        </Link>
        <Pill tone="accent">Paper</Pill>
        {status}
      </div>
      <nav className="paper-desk-nav" aria-label="Trading desks">
        {/* One link per desk. Returning to ETH restores the view and timeframe that were left. */}
        <Link to={workspace} title="ETH scalping desk" aria-current={inWorkspace ? 'page' : undefined}>
          ETH Paper
        </Link>
        <Link to="/desks/meme" state={{ workspace }} aria-current={isMeme ? 'page' : undefined}>
          Meme Paper
        </Link>
        <Link to="/desks/solana" state={{ workspace }} aria-current={isSolana ? 'page' : undefined}>
          Solana Paper
        </Link>
        <Link to="/desks/trend" state={{ workspace }} aria-current={isTrend ? 'page' : undefined}>
          Trend Paper
        </Link>
      </nav>
      <div className="eth-only-actions">
        {children}
        <Link to="/profile">Profile</Link>
        {auth.isAdmin && <Link to="/users">Users</Link>}
        <button className="btn btn-sm" type="button" onClick={auth.signOut}>
          Sign out
        </button>
      </div>
    </header>
  )
}

function EthShell() {
  const auth = useAuth()
  const health = useHealth()
  const risk = useRisk()
  const kill = useKill()
  const resume = useResume(true)
  const [confirm, setConfirm] = useState<'pause' | 'resume' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const limited = risk.data?.day?.tripped || risk.data?.week?.tripped || !!risk.data?.drawdownLock?.locked
  const paused = risk.data?.halted === true
  const cooldown = risk.data?.ethCooldown
  const feed = feedState(health)
  const stream = streamNote(useSSE().status)
  return (
    <>
      <PaperHeader
        status={
          <>
            <Pill tone={feed === 'connected' ? 'ok' : feed === 'checking' ? 'muted' : 'warn'}>
              {FEED_LABEL[feed]}
            </Pill>
            {stream && <Pill tone="warn">{stream}</Pill>}
          </>
        }
      >
        {auth.canTrade && (
          <button
            className="btn btn-sm"
            type="button"
            disabled={!risk.isSuccess || kill.isPending || resume.isPending || limited}
            onClick={() => {
              setError(null)
              setConfirm(paused ? 'resume' : 'pause')
            }}
          >
            {limited ? 'Loss limit active' : paused ? 'Resume entries' : 'Pause entries'}
          </button>
        )}
      </PaperHeader>
      <main className="main eth-only-main">
        {paused && (
          <div className="banner banner-warn" role="status">
            Entries paused. {risk.data?.manualHalt?.reason}
            {risk.data?.day?.tripped && ' Daily loss limit active.'}
            {risk.data?.week?.tripped && ' Weekly loss limit active.'}
            {risk.data?.drawdownLock?.locked && ' Drawdown lock active: unlock it on Operations.'}
          </div>
        )}
        {cooldown && (
          <div className="banner banner-warn" role="status">
            ETH entry cooldown until <Time t={cooldown.until} mode="datetime" /> after the stop on #
            {cooldown.positionId}.
          </div>
        )}
        {error && (
          <div className="banner banner-warn" role="alert">
            {error}
          </div>
        )}
        <QueryFreshness />
        <RouteErrorBoundary>
          <Suspense fallback={<Loading kind="cards" rows={2} label="Loading ETH Paper" />}>
            <Outlet />
          </Suspense>
        </RouteErrorBoundary>
        <footer className="build-stamp muted small">
          Dashboard build <span className="mono">{__BUILD_COMMIT__}</span> · built{' '}
          <Time t={__BUILD_AT__} mode="datetime" /> IST · times shown in IST
        </footer>
      </main>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm === 'pause' ? 'Pause Paper entries?' : 'Resume Paper entries?'}
        confirmLabel={confirm === 'pause' ? 'Pause' : 'Resume'}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (confirm === 'pause')
            kill.mutate(
              { reason: `paused by ${auth.user.username}`, closeAll: false },
              { onError: (e) => setError(e.message) },
            )
          else if (confirm === 'resume') resume.mutate(undefined, { onError: (e) => setError(e.message) })
          setConfirm(null)
        }}
        body={
          confirm === 'pause'
            ? 'Open positions continue through their scanner exits.'
            : 'This clears the operator pause only. Loss limits and individual scanner pauses stay in force.'
        }
      />
    </>
  )
}

/** Administration is server-enforced; this only keeps the page out of the way for everyone else. */
function AdminOnly({ children }: { children: ReactNode }) {
  const auth = useAuth()
  return auth.isAdmin ? <>{children}</> : <Navigate to="/profile" replace />
}

function LegacyRedirect() {
  const location = useLocation()
  return (
    <Navigate
      replace
      to={{ pathname: canonicalPath(location.pathname), search: location.search, hash: location.hash }}
    />
  )
}
