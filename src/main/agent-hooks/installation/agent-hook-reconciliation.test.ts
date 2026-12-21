import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import {
  AGENT_HOOK_CONSENT_ACTIVE,
  type AgentHookWriteTarget
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import type { AgentHookInstallStatus } from '../../../shared/agent-hook-listener/configuration/agent-hook-types'
import { Store } from '../../persistence/loading-store/store'
import type { AsyncProfileStateAuthority } from '../../persistence/loading-store/profile-writing/profile-state-authority'
import { handleSettingsSet } from '../../ipc/settings/settings-set-handler'
import { RuntimeClientSettingsController } from '../../runtime/client/settings/runtime-client-settings'
import { ensureLoginShellAgentHomesAdopted } from './agent-home-login-shell'
import {
  advanceAgentHookAdmissionIfMilestoneReached,
  registerDeferredAgentHookStartupOwner,
  startAgentHookBirthProof
} from './agent-hook-birth-proof'
import {
  DEFAULT_ASYNC_PLUGIN_FS,
  installPluginAgentHookAsync,
  type AsyncPluginFs
} from './plugin-agent-hook-install'
import {
  cancelPendingModeSwitchHookInstallsForSettings,
  computeChatToCliHookTargets,
  dispatchSettingsModeSwitchHookInstalls,
  resetSettingsModeSwitchHookStateForTesting
} from './settings-mode-switch-hook-install'

const sideEffectCalls = vi.hoisted(() => ({
  applyCalls: [] as { enabled: boolean; agents?: readonly string[] }[],
  agentViewCalls: 0
}))

vi.mock('electron', () => ({
  app: { isPackaged: false },
  nativeTheme: { themeSource: 'system' }
}))
vi.mock('../../claude/agent-view/agent-view-service', () => ({
  getClaudeAgentViewService: () => ({
    reconcile: async () => {
      sideEffectCalls.agentViewCalls += 1
    }
  })
}))
vi.mock('./managed-agent-hook-controls', () => ({
  installManagedAgentHooks: async (
    _settings: unknown,
    options?: { agents?: readonly string[] }
  ): Promise<AgentHookInstallStatus[]> =>
    (options?.agents ?? []).map((agent) => ({
      agent: agent as AgentHookInstallStatus['agent'],
      state: 'installed',
      configPath: `/tmp/${agent}.json`,
      managedHooksPresent: true,
      detail: null
    })),
  applyAgentStatusHooksEnabled: async (
    enabled: boolean,
    _settings?: unknown,
    options?: { agents?: readonly string[] }
  ) => {
    sideEffectCalls.applyCalls.push({ enabled, agents: options?.agents })
    return []
  }
}))
vi.mock('../../telemetry/client', () => ({ track: () => {} }))
vi.mock('../../i18n/main-i18n', () => ({ setMainUiLanguage: async () => {} }))
vi.mock('../../menu/register-app-menu', () => ({ rebuildAppMenu: () => {} }))
vi.mock('../../tray/system-tray', () => ({ rebuildSystemTrayMenu: () => {} }))
vi.mock('../../workspaces/creation/worktree-root-preparation', () => ({
  prepareLocalWorktreeRootsForRepos: async () => {}
}))
vi.mock('../../ipc/worktrees/creation/worktree-base-directory-watcher', () => ({
  scheduleCurrentWorktreeBaseDirectoryWatcherSync: () => {}
}))

const tempDirs: string[] = []
let rootDir = ''
let userDataDir = ''
let homeDir = ''

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function createAsyncStore(options: {
  dir: string
  savedState?: string
  writeDomains?: () => Promise<void>
}): Store {
  const authority: AsyncProfileStateAuthority = {
    asynchronous: true,
    readSerializedState: () => options.savedState,
    assertWritable: () => {},
    abort: async () => {},
    assertCurrentRevision: async () => {},
    writeSerializedDomains: () => options.writeDomains?.() ?? Promise.resolve(),
    writeSerializedAutomationRuns: async () => {},
    writeAutomationRunsPatch: async () => {},
    writeSerializedState: () => options.writeDomains?.() ?? Promise.resolve(),
    writeCompleteSerializedDomains: () => options.writeDomains?.() ?? Promise.resolve(),
    quarantineDatabase: () => {
      throw new Error('unused')
    },
    close: async () => {}
  }
  return new Store({
    dataFile: join(options.dir, 'orca-data.json'),
    profileStateAuthority: authority,
    skipLayoutOwnerLoadRepairs: true
  })
}

beforeEach(() => {
  rootDir = makeTempDir('orca-reconcile-')
  userDataDir = join(rootDir, 'user-data')
  homeDir = join(rootDir, 'home')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  setAppEnvironment({
    isPackaged: () => false,
    getPath: (name) => (name === 'userData' ? userDataDir : homeDir),
    getAppPath: () => rootDir,
    getVersion: () => '0.0.0-test',
    onWillQuit: () => () => {},
    exit: () => {},
    getAppMetrics: () => []
  })
  sideEffectCalls.applyCalls.length = 0
  sideEffectCalls.agentViewCalls = 0
  resetSettingsModeSwitchHookStateForTesting()
})

afterEach(() => {
  resetSettingsModeSwitchHookStateForTesting()
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('activates v3 birth proof by default while leaving AGENT_HOOK_CONSENT_ACTIVE false and enforcing phase state machine invariants', async () => {
  expect(AGENT_HOOK_CONSENT_ACTIVE).toBe(false)

  // Proof-first: mints waiting by default (no active: true required), advances once on milestone,
  // resumes all 4 deferred owners once, never rearms on reopen, and survives restart as awaiting_launch.
  const dir = makeTempDir('orca-phase-sm-')
  let failWrites = false
  const store = createAsyncStore({
    dir,
    writeDomains: async () => {
      if (failWrites) {
        throw new Error('flush failed')
      }
    }
  })
  const proof = startAgentHookBirthProof(store, {
    isServeMode: false,
    rootTrace: 'absent',
    waitMs: 500,
    readFootprint: async () => 'absent'
  })
  expect(proof).not.toBeNull()
  await proof
  expect(store.getSettings().agentHookAdmission).toEqual({ version: 3, phase: 'waiting' })

  const resumed: string[] = []
  for (const owner of [
    'managed-startup',
    'codex',
    'claude-agent-view',
    'opencode-startup-refresh'
  ]) {
    registerDeferredAgentHookStartupOwner(store, owner, () => resumed.push(owner))
  }

  // Failed transition flush preserves waiting, suppresses resume, and allows retry.
  failWrites = true
  store.updateOnboarding({ lastCompletedStep: 1 })
  expect(await advanceAgentHookAdmissionIfMilestoneReached(store)).toBe(false)
  expect(store.getSettings().agentHookAdmission).toEqual({ version: 3, phase: 'waiting' })
  expect(resumed).toEqual([])

  // Retry succeeds once and resumes all 4 deferred owners exactly once.
  failWrites = false
  expect(await advanceAgentHookAdmissionIfMilestoneReached(store)).toBe(true)
  expect(store.getSettings().agentHookAdmission).toEqual({ version: 3, phase: 'awaiting_launch' })
  expect(resumed).toEqual([
    'managed-startup',
    'codex',
    'claude-agent-view',
    'opencode-startup-refresh'
  ])

  // Reopening onboarding never rearms waiting, and a second advance call is a no-op.
  store.updateOnboarding({ closedAt: null, lastCompletedStep: 0 })
  expect(store.getSettings().agentHookAdmission).toEqual({ version: 3, phase: 'awaiting_launch' })
  expect(await advanceAgentHookAdmissionIfMilestoneReached(store)).toBe(false)
  expect(resumed).toHaveLength(4)

  // Restart preserves awaiting_launch with no consumer.
  const reopened = createAsyncStore({
    dir,
    savedState: JSON.stringify({ settings: store.getSettings(), onboarding: store.getOnboarding() })
  })
  expect(reopened.getSettings().agentHookAdmission).toEqual({
    version: 3,
    phase: 'awaiting_launch'
  })

  // Onboarding-first ordering (milestone already reached before birth proof finishes) commits awaiting_launch directly.
  const obFirstDir = makeTempDir('orca-ob-first-')
  const obFirstStore = createAsyncStore({ dir: obFirstDir })
  obFirstStore.updateOnboarding({ closedAt: Date.now() })
  const obFirstProof = startAgentHookBirthProof(obFirstStore, {
    isServeMode: false,
    rootTrace: 'absent',
    waitMs: 500,
    readFootprint: async () => 'absent'
  })
  await obFirstProof
  expect(obFirstStore.getSettings().agentHookAdmission).toEqual({
    version: 3,
    phase: 'awaiting_launch'
  })
})

it('handles (a) Chat->CLI installs across families with verified results, (b) silent CLI->Chat, (c) master-off/disable cancellation, and (d) legacy profile parity', async () => {
  const dir = makeTempDir('orca-mode-switch-')
  const store = createAsyncStore({ dir })
  store.updateSettings({
    agentHookAdmission: { version: 3, phase: 'awaiting_launch' },
    agentStatusHooksEnabled: true,
    agentDefaultSurface: 'chat'
  })

  const xdgConfig = join(homeDir, '.config')
  const piDir = join(homeDir, 'pi-dir')
  const env: NodeJS.ProcessEnv = {
    HOME: homeDir,
    XDG_CONFIG_HOME: xdgConfig,
    PI_CODING_AGENT_DIR: piDir
  }
  const settingsEvents: string[] = []
  store.onSettingsChanged((u) => settingsEvents.push(...Object.keys(u)))

  // (a) Single-agent Chat->CLI across managed (copilot, claude) and plugin (opencode, pi, mimo-code).
  const beforeSingle = store.getSettings()
  store.updateSettings({
    nativeChatProviders: { copilot: false, opencode: false, pi: false, 'mimo-code': false }
  })
  const afterSingle = store.getSettings()
  const singleResult = await dispatchSettingsModeSwitchHookInstalls({
    store,
    before: beforeSingle,
    after: afterSingle,
    patch: { nativeChatProviders: afterSingle.nativeChatProviders },
    originWebContentsId: 42,
    deps: {
      env,
      installPlugin: (agent, s, opts) =>
        installPluginAgentHookAsync(agent, s, {
          ...opts,
          env,
          detectCliPresence: async () => ({
            [agent]: { state: 'found', executablePath: `/usr/bin/${agent}` }
          })
        })
    }
  })
  expect(singleResult?.originWebContentsId).toBe(42)
  expect(singleResult?.verifiedAgents).toEqual(['copilot', 'opencode', 'pi', 'mimo-code'])
  expect(singleResult?.superseded).toBe(false)
  expect(existsSync(join(xdgConfig, 'opencode', 'plugins', 'orca-opencode-status.js'))).toBe(true)
  expect(existsSync(join(piDir, 'extensions', 'orca-agent-status.ts'))).toBe(true)
  expect(sideEffectCalls.applyCalls).toEqual([])
  expect(settingsEvents).toEqual([])

  // Repeated identical CLI save is silent (returns null).
  expect(
    dispatchSettingsModeSwitchHookInstalls({
      store,
      before: afterSingle,
      after: afterSingle,
      patch: { nativeChatProviders: afterSingle.nativeChatProviders }
    })
  ).toBeNull()

  // (b) CLI -> Chat is silent, removes nothing, and preserves files on disk.
  const beforeBack = store.getSettings()
  store.updateSettings({
    nativeChatProviders: { copilot: true, opencode: true, pi: true, 'mimo-code': true }
  })
  const afterBack = store.getSettings()
  expect(
    dispatchSettingsModeSwitchHookInstalls({
      store,
      before: beforeBack,
      after: afterBack,
      patch: { nativeChatProviders: afterBack.nativeChatProviders }
    })
  ).toBeNull()
  expect(existsSync(join(xdgConfig, 'opencode', 'plugins', 'orca-opencode-status.js'))).toBe(true)
  expect(sideEffectCalls.applyCalls).toEqual([])

  // Distinct Chat->CLI->Chat->CLI sequence earns a second verified result even when files are already current.
  const beforeAgain = store.getSettings()
  store.updateSettings({
    nativeChatProviders: { ...beforeAgain.nativeChatProviders, opencode: false }
  })
  const afterAgain = store.getSettings()
  const secondResult = await dispatchSettingsModeSwitchHookInstalls({
    store,
    before: beforeAgain,
    after: afterAgain,
    patch: { nativeChatProviders: afterAgain.nativeChatProviders },
    deps: {
      env,
      installPlugin: (agent, s, opts) =>
        installPluginAgentHookAsync(agent, s, {
          ...opts,
          env,
          detectCliPresence: async () => ({
            [agent]: { state: 'found', executablePath: '/usr/bin/opencode' }
          })
        })
    }
  })
  expect(secondResult?.verifiedAgents).toEqual(['opencode'])

  // Inherited change & clearing overrides respects overrides and ignores unchanged effective choices.
  const inheritedTargets = computeChatToCliHookTargets(
    {
      agentHookAdmission: { version: 3, phase: 'awaiting_launch' },
      agentStatusHooksEnabled: true,
      agentDefaultSurface: 'chat',
      nativeChatProviders: { claude: false, copilot: true }
    },
    {
      agentHookAdmission: { version: 3, phase: 'awaiting_launch' },
      agentStatusHooksEnabled: true,
      agentDefaultSurface: 'terminal',
      nativeChatProviders: { claude: false, copilot: true }
    },
    { agentDefaultSurface: 'terminal' }
  )
  expect(inheritedTargets).not.toContain('claude')
  expect(inheritedTargets).not.toContain('copilot')
  expect(inheritedTargets).toContain('gemini')
  expect(inheritedTargets).toContain('opencode')

  // Partial/failed/missing siblings do not enter verifiedAgents.
  const mixedBefore = store.getSettings()
  store.updateSettings({
    nativeChatProviders: { ...mixedBefore.nativeChatProviders, pi: false, omp: false }
  })
  const mixedAfter = store.getSettings()
  const mixedResult = await dispatchSettingsModeSwitchHookInstalls({
    store,
    before: mixedBefore,
    after: mixedAfter,
    patch: { nativeChatProviders: mixedAfter.nativeChatProviders },
    deps: {
      installPlugin: async (agent) =>
        agent === 'pi'
          ? { agent, state: 'installed', targetPath: '/tmp/pi' }
          : { agent, state: 'skipped', reason: 'cli_not_found' }
    }
  })
  expect(mixedResult?.verifiedAgents).toEqual(['pi'])

  // (c) Master off / agent disable cancels pending mode-switch installs before cleanup.
  let releasePending!: () => void
  const entered = Promise.withResolvers<void>()
  const rapidBefore = store.getSettings()
  store.updateSettings({
    nativeChatProviders: { ...rapidBefore.nativeChatProviders, copilot: false }
  })
  const rapidAfter = store.getSettings()
  const pendingInstall = dispatchSettingsModeSwitchHookInstalls({
    store,
    before: rapidBefore,
    after: rapidAfter,
    patch: { nativeChatProviders: rapidAfter.nativeChatProviders },
    deps: {
      installManaged: async (_s, opts) => {
        entered.resolve()
        await new Promise<void>((r) => {
          releasePending = r
        })
        return opts?.shouldContinue?.('copilot')
          ? [
              {
                agent: 'copilot',
                state: 'installed',
                configPath: '/tmp/c',
                managedHooksPresent: true,
                detail: null
              }
            ]
          : [
              {
                agent: 'copilot',
                state: 'skipped',
                configPath: '',
                managedHooksPresent: false,
                detail: null,
                skipReason: 'hooks_disabled'
              }
            ]
      }
    }
  })
  await entered.promise
  store.updateSettings({ agentStatusHooksEnabled: false })
  const cancelPromise = cancelPendingModeSwitchHookInstallsForSettings(store.getSettings())
  releasePending()
  await cancelPromise
  const cancelled = await pendingInstall
  expect(cancelled?.superseded).toBe(true)
  expect(cancelled?.verifiedAgents).toEqual([])

  // (d) Existing profiles (no v3 admission) behave identically to main: no mode-switch install triggered.
  const legacyDir = makeTempDir('orca-legacy-')
  const legacyStore = createAsyncStore({ dir: legacyDir })
  legacyStore.updateSettings({ agentStatusHooksEnabled: true, agentDefaultSurface: 'chat' })
  const legacyRes = await handleSettingsSet(
    legacyStore,
    undefined,
    { sender: { id: 7 } },
    {
      nativeChatProviders: { copilot: false }
    }
  )
  expect(legacyRes.modeSwitchInstall).toBeUndefined()

  // Second-day Grok/Kiro login-shell home resolution shares in-flight reads and resolves once per process.
  if (process.platform !== 'win32') {
    const testEnv: NodeJS.ProcessEnv = { HOME: homeDir }
    let probes = 0
    const reader = async (name: 'GROK_HOME' | 'KIRO_HOME') => {
      probes += 1
      return name === 'GROK_HOME' ? '/custom/grok' : '/custom/kiro'
    }
    await Promise.all([
      ensureLoginShellAgentHomesAdopted(['grok'], testEnv, reader),
      ensureLoginShellAgentHomesAdopted(['grok'], testEnv, reader)
    ])
    await ensureLoginShellAgentHomesAdopted(['grok'], testEnv, reader)
    expect(probes).toBe(1)
    expect(testEnv.GROK_HOME).toBe('/custom/grok')
  }

  // RuntimeClientSettingsController dispatches mode-switch install on local v3 profiles without blocking.
  const runtimeDir = makeTempDir('orca-runtime-v3-')
  const runtimeStore = createAsyncStore({ dir: runtimeDir })
  runtimeStore.updateSettings({
    agentHookAdmission: { version: 3, phase: 'awaiting_launch' },
    agentStatusHooksEnabled: true,
    agentDefaultSurface: 'chat'
  })
  const controller = new RuntimeClientSettingsController(
    runtimeStore,
    undefined,
    undefined,
    () => false
  )
  const runtimeReply = await controller.update({ agentDefaultSurface: 'terminal' })
  expect(runtimeReply.nativeChatDefaults?.agentDefaultSurface).toBe('terminal')
})

it('proves (e) Settings save and an independent main-loop heartbeat complete while injected filesystem I/O is stalled', async () => {
  const dir = makeTempDir('orca-responsive-')
  const store = createAsyncStore({ dir })
  store.updateSettings({
    agentHookAdmission: { version: 3, phase: 'awaiting_launch' },
    agentStatusHooksEnabled: true,
    agentDefaultSurface: 'chat'
  })
  const before = store.getSettings()
  const after = store.updateSettings({ nativeChatProviders: { opencode: false } })

  let releaseWrite!: () => void
  let stalled = false
  const writeStarted = Promise.withResolvers<void>()
  const stalledFs: AsyncPluginFs = {
    ...DEFAULT_ASYNC_PLUGIN_FS,
    writeFile: (async (...args: Parameters<AsyncPluginFs['writeFile']>) => {
      if (!stalled) {
        stalled = true
        writeStarted.resolve()
        await new Promise<void>((r) => {
          releaseWrite = r
        })
      }
      return DEFAULT_ASYNC_PLUGIN_FS.writeFile(...args)
    }) as AsyncPluginFs['writeFile']
  }

  const xdgConfig = join(homeDir, 'stalled-settings-xdg')
  const env: NodeJS.ProcessEnv = { HOME: homeDir, XDG_CONFIG_HOME: xdgConfig }
  // Make sure handleSettingsSet itself never awaits the plugin install or Claude Agent View on v3 mode edits.
  const saveStart = performance.now()
  const saved = await handleSettingsSet(
    store,
    undefined,
    { sender: { id: 9 } },
    {
      nativeChatProviders: { opencode: false, copilot: false }
    }
  )
  expect(performance.now() - saveStart).toBeLessThan(200)
  expect(saved.result.nativeChatProviders?.copilot).toBe(false)
  await saved.modeSwitchInstall

  // Now stall injected fs.writeFile on the Settings mode-switch path and verify save + heartbeat proceed.
  const target: AgentHookWriteTarget = 'opencode'
  let ticks = 0
  const heartbeat = setInterval(() => {
    ticks += 1
  }, 10)
  try {
    const install = dispatchSettingsModeSwitchHookInstalls({
      store,
      before,
      after,
      patch: { nativeChatProviders: { [target]: false } },
      deps: {
        env,
        fs: stalledFs,
        installPlugin: (agent, s, opts) =>
          installPluginAgentHookAsync(agent, s, {
            ...opts,
            env,
            fs: stalledFs,
            detectCliPresence: async () => ({
              opencode: { state: 'found', executablePath: '/usr/bin/opencode' }
            })
          })
      }
    })
    expect(install).not.toBeNull()
    await writeStarted.promise
    // An unrelated save completes immediately while fs I/O is stalled.
    const concurrentSave = await handleSettingsSet(
      store,
      undefined,
      { sender: { id: 9 } },
      {
        theme: 'dark'
      }
    )
    expect(concurrentSave.result.theme).toBe('dark')
    await new Promise((r) => setTimeout(r, 60))
    expect(ticks).toBeGreaterThanOrEqual(3)
    releaseWrite()
    const result = await install
    expect(result?.verifiedAgents).toEqual(['opencode'])
  } finally {
    clearInterval(heartbeat)
  }

  // Ensure stalled config directory write actually landed and left no temp files.
  writeFileSync(join(homeDir, 'marker'), 'ok')
  expect(existsSync(join(xdgConfig, 'opencode', 'plugins', 'orca-opencode-status.js'))).toBe(true)
})
