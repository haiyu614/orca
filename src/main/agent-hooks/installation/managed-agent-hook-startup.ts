import {
  isAgentHookWriteAllowed,
  readAgentHookAdmissionPhase
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import {
  isAgentStatusHooksEnabled,
  isAgentStatusHooksEnabledForAgent
} from '../../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import {
  resumeCodexHooksIfDeferred,
  startCodexHooks
} from '../../codex/hooks/reconciliation/codex-hook-reconcile'
import {
  advanceAgentHookAdmissionIfMilestoneReached,
  ensureAgentHookBirthProof,
  hasReachedAgentHookOnboardingMilestone,
  isHookStartupQuitting,
  registerDeferredAgentHookStartupOwner,
  runAfterAgentHookBirthProof,
  type BirthProofStore
} from './agent-hook-birth-proof'
import { recordManagedHookInstallFailure } from './install-telemetry'
import { hydrateAgentCliShellPath } from './local-agent-cli-presence'
import type { installManagedAgentHooks } from './managed-agent-hook-controls'

type StartupHookSettings = NonNullable<Parameters<typeof installManagedAgentHooks>[0]>

let pendingStartupReconcile: Promise<void> | null = null

export const pendingStartupManagedAgentHooks = (): Promise<void> | null => pendingStartupReconcile

export function reconcileStartupManagedAgentHooks(host: {
  getSettings: () => StartupHookSettings
  isQuitting: () => boolean
  shouldHydrateShellPath: boolean
}): Promise<void> {
  const run = import('./managed-agent-hook-controls')
    .then(async ({ installManagedAgentHooks: installHooks, refreshManagedAgentHookScripts }) => {
      if (host.isQuitting()) {
        return
      }
      const settings = host.getSettings()
      if (!isAgentStatusHooksEnabled(settings)) {
        if (readAgentHookAdmissionPhase(settings) === null) {
          await refreshManagedAgentHookScripts(settings, { resolveWindowsRuntimePath: false })
        }
        return
      }
      await installHooks(settings, {
        getSettings: host.getSettings,
        shouldHydrateShellPath: host.shouldHydrateShellPath,
        onInstallError: recordManagedHookInstallFailure,
        shouldContinue: (agent) =>
          !host.isQuitting() && isAgentStatusHooksEnabledForAgent(host.getSettings(), agent)
      })
    })
    .catch((error: unknown) =>
      console.warn('[agent-hooks] failed to reconcile managed hooks on startup:', error)
    )
    .finally(() => {
      if (pendingStartupReconcile === run) {
        pendingStartupReconcile = null
      }
    })
  pendingStartupReconcile = run
  return run
}

/** Register desktop Codex and managed agent hook passes behind any pending new-profile check. */
export function startDesktopAgentHooks(host: {
  store: Omit<BirthProofStore, 'getSettings'> & { getSettings: () => StartupHookSettings }
  providerMaintenanceReady: Promise<void>
  isPackaged: boolean
  installManagedHooks: boolean
  isQuitting: () => boolean
  resolveCodexLaunchHome: () => string | null
}): void {
  const birthProof = ensureAgentHookBirthProof(host.store)
  if (
    !birthProof &&
    readAgentHookAdmissionPhase(host.store.getSettings()) === 'waiting' &&
    hasReachedAgentHookOnboardingMilestone(host.store.getOnboarding?.())
  ) {
    void advanceAgentHookAdmissionIfMilestoneReached(host.store)
  }
  const pathReady = host.isPackaged ? hydrateAgentCliShellPath() : Promise.resolve()
  const isCodexEnabled = () => {
    const settings = host.store.getSettings()
    return (
      isAgentStatusHooksEnabledForAgent(settings, 'codex') &&
      isAgentHookWriteAllowed(settings, 'codex')
    )
  }
  startCodexHooks({
    startAfter: host.providerMaintenanceReady,
    birthProof,
    // pathReady is not releasable by early pane spawns, so Codex reconcile never outraces birthProof.
    pathReady: birthProof ? Promise.all([birthProof, pathReady]) : pathReady,
    isEnabled: birthProof
      ? () => !isHookStartupQuitting(host.store) && isCodexEnabled()
      : isCodexEnabled,
    resolveLaunchHome: host.resolveCodexLaunchHome
  })
  registerDeferredAgentHookStartupOwner(host.store, 'codex', () => {
    void resumeCodexHooksIfDeferred()
  })
  if (host.installManagedHooks) {
    const startManaged = (checkQuit: () => boolean): void => {
      void reconcileStartupManagedAgentHooks({
        getSettings: () => host.store.getSettings(),
        isQuitting: checkQuit,
        shouldHydrateShellPath: host.isPackaged
      })
    }
    runAfterAgentHookBirthProof(birthProof, () => {
      if (readAgentHookAdmissionPhase(host.store.getSettings()) === 'waiting') {
        registerDeferredAgentHookStartupOwner(host.store, 'managed-startup', () =>
          startManaged(() => isHookStartupQuitting(host.store) || host.isQuitting())
        )
        return
      }
      startManaged(birthProof ? () => isHookStartupQuitting(host.store) : host.isQuitting)
    })
  }
}
