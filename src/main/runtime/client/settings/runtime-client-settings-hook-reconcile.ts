import { readAgentHookAdmissionPhase } from '../../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import { haveSameDisabledTuiAgents } from '../../../../shared/agent-launch/catalog/tui-agent-selection'
import type { AgentLaunchProfileSettings } from '../../../../shared/agent-launch/choices/tui-agent-launch-defaults'
import type { AgentStatusHooksSettings } from '../../../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import {
  pendingAgentHookBirthProof,
  runSyncOrAfterAgentHookBirthProof
} from '../../../agent-hooks/installation/agent-hook-birth-proof'
import {
  cancelPendingModeSwitchHookInstallsForSettings,
  dispatchSettingsModeSwitchHookInstalls,
  type ModeSwitchHookSettings,
  type ModeSwitchHookStore
} from '../../../agent-hooks/installation/settings-mode-switch-hook-install'
import { getClaudeAgentViewService } from '../../../claude/agent-view/agent-view-service'
import { hermesLaunchNeedsPlugin } from '../../../hermes/hermes-arguments-profile'
import type { RuntimeClientSettingsUpdate } from './runtime-client-settings-shape'

type HookReconcileSettings = AgentLaunchProfileSettings & NonNullable<AgentStatusHooksSettings>
type AgentViewSettings = Parameters<ReturnType<typeof getClaudeAgentViewService>['reconcile']>[0]

export const runAfterBirthProof = (run: () => Promise<void>): Promise<void> =>
  runSyncOrAfterAgentHookBirthProof(run)

import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { isAgentStatusHooksEnabledForAgent } from '../../../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import { recordManagedHookInstallFailure } from '../../../agent-hooks/installation/install-telemetry'
import { isWslHostOrcadProcess } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'

export async function applyRuntimeManagedHooksReconcile(
  getSettings: () => (HookReconcileSettings & ModeSwitchHookSettings) | undefined,
  hermesOnly: boolean
): Promise<void> {
  const settings = getSettings()
  if (!settings) {
    return
  }
  await cancelPendingModeSwitchHookInstallsForSettings(settings, !hermesOnly)
  const { applyAgentStatusHooksEnabled } =
    await import('../../../agent-hooks/installation/managed-agent-hook-controls')
  await applyAgentStatusHooksEnabled(settings.agentStatusHooksEnabled !== false, settings, {
    agents: hermesOnly ? ['hermes'] : undefined,
    // R42, COMPAT(wsl-bridge): the bridge's panes in this distro share these entries; drop at D4.
    keepSharedEntries: isWslHostOrcadProcess(),
    shouldHydrateShellPath: getAppEnvironment().isPackaged(),
    onInstallError: recordManagedHookInstallFailure,
    shouldContinue: (agent) => {
      const current = getSettings()
      return current !== undefined && isAgentStatusHooksEnabledForAgent(current, agent)
    }
  })
}

export function reconcileAgentView(
  before: HookReconcileSettings & AgentViewSettings & ModeSwitchHookSettings,
  after: HookReconcileSettings & AgentViewSettings & ModeSwitchHookSettings,
  updates: RuntimeClientSettingsUpdate,
  store?: ModeSwitchHookStore | null,
  isHeadless = false
): Promise<void> {
  if (!isHeadless && store && updates.agentDefaultSurface !== undefined) {
    dispatchSettingsModeSwitchHookInstalls({
      store,
      before,
      after,
      patch: { agentDefaultSurface: after.agentDefaultSurface }
    })
  }
  const birthProof = pendingAgentHookBirthProof()
  const relevant =
    settingsUpdateHookReconcile(before, after, updates) === 'all' ||
    (updates.claudeSubagentNavigationEnabled !== undefined &&
      before.claudeSubagentNavigationEnabled !== after.claudeSubagentNavigationEnabled) ||
    before.agentDefaultEnv?.claude?.CLAUDE_CONFIG_DIR !==
      after.agentDefaultEnv?.claude?.CLAUDE_CONFIG_DIR
  if (!birthProof) {
    if (!relevant && readAgentHookAdmissionPhase(after) !== null) {
      return Promise.resolve()
    }
    return getClaudeAgentViewService().reconcile(after)
  }
  return relevant
    ? birthProof.then(() => getClaudeAgentViewService().reconcile(store?.getSettings?.() ?? after))
    : Promise.resolve()
}

/** Which managed hooks a settings.update must reinstall: all of them, Hermes only, or none. */
export function settingsUpdateHookReconcile(
  before: HookReconcileSettings,
  after: HookReconcileSettings,
  updates: RuntimeClientSettingsUpdate
): 'all' | 'hermes' | null {
  if (
    // An explicit enable while already enabled is a repair request (`orca agent hooks on`), so a wiped hook config reinstalls.
    updates.agentStatusHooksEnabled === true ||
    (typeof updates.agentStatusHooksEnabled === 'boolean' &&
      (before.agentStatusHooksEnabled !== false) !== updates.agentStatusHooksEnabled) ||
    (updates.disabledTuiAgents !== undefined &&
      !haveSameDisabledTuiAgents(before.disabledTuiAgents, after.disabledTuiAgents))
  ) {
    return 'all'
  }
  // Older clients still save Arguments here.
  return hermesLaunchNeedsPlugin(before, after) ? 'hermes' : null
}
