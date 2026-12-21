import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import {
  AGENT_HOOK_WRITE_TARGETS,
  isAgentHookWriteAllowed,
  normalizeAgentHookWriteTarget,
  readAgentHookAdmissionPhase,
  type AgentHookWriteSettings,
  type AgentHookWriteTarget
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import {
  isAgentHookTarget,
  type AgentHookInstallStatus,
  type AgentHookTarget
} from '../../../shared/agent-hook-listener/configuration/agent-hook-types'
import { isAgentStatusHooksEnabled } from '../../../shared/agent-hook-listener/configuration/agent-status-hooks-setting'
import { normalizeDisabledTuiAgents } from '../../../shared/agent-launch/catalog/tui-agent-selection'
import { nativeChatPreferenceFor } from '../../../shared/agent-launch/choices/structured-native-chat-launch-route'
import { isLocalStructuredChatAgent } from '../../../shared/agent-session/capabilities/local-structured-agent-ids'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { isHookStartupQuitting } from './agent-hook-birth-proof'
import { recordManagedHookInstallFailure } from './install-telemetry'
import type { installManagedAgentHooks } from './managed-agent-hook-controls'
import { pendingStartupManagedAgentHooks } from './managed-agent-hook-startup'
import {
  installPluginAgentHookAsync,
  isPluginAgentHookTarget,
  type AsyncPluginFs,
  type PluginAgentHookWriteOutcome
} from './plugin-agent-hook-install'

export type ModeSwitchHookSettings = Partial<
  Pick<GlobalSettings, 'agentCmdOverrides' | 'agentDefaultEnv'>
> &
  NonNullable<AgentHookWriteSettings>

export type AgentHookVerificationOutcome = {
  agent: AgentHookWriteTarget
  status: 'installed' | 'skipped' | 'partial' | 'failed'
  targetPath?: string
  reason?: string
  detail?: string | null
}

export type SettingsModeSwitchHookResult = {
  originWebContentsId?: number
  requestedAgents: readonly AgentHookWriteTarget[]
  outcomes: readonly AgentHookVerificationOutcome[]
  verifiedAgents: readonly AgentHookWriteTarget[]
  superseded: boolean
}

export type ModeSwitchHookStore = {
  getSettings: () => ModeSwitchHookSettings
  isWritesFrozen?: () => boolean
}

export type ModeSwitchHookDeps = {
  fs?: AsyncPluginFs
  env?: NodeJS.ProcessEnv
  shouldHydrateShellPath?: boolean
  installManaged?: typeof installManagedAgentHooks
  installPlugin?: typeof installPluginAgentHookAsync
  reconcileClaudeAgentView?: (settings: ModeSwitchHookSettings) => Promise<void>
}

const targetGenerations = new Map<AgentHookWriteTarget, number>()
const targetQueues = new Map<AgentHookWriteTarget, Promise<void>>()
const targetInFlight = new Map<
  AgentHookWriteTarget,
  { configKey: string; promise: Promise<AgentHookVerificationOutcome> }
>()

const bumpGeneration = (agent: AgentHookWriteTarget): number => {
  const next = (targetGenerations.get(agent) ?? 0) + 1
  targetGenerations.set(agent, next)
  return next
}

export function computeChatToCliHookTargets(
  before: ModeSwitchHookSettings,
  after: ModeSwitchHookSettings,
  patch: Partial<Pick<GlobalSettings, 'agentDefaultSurface' | 'nativeChatProviders'>>
): AgentHookWriteTarget[] {
  if (!('agentDefaultSurface' in patch) && !('nativeChatProviders' in patch)) {
    return []
  }
  const phase = readAgentHookAdmissionPhase(after)
  if ((phase !== 'awaiting_launch' && phase !== 'settled') || !isAgentStatusHooksEnabled(after)) {
    return []
  }
  return AGENT_HOOK_WRITE_TARGETS.filter(
    (target) =>
      isLocalStructuredChatAgent(target) &&
      nativeChatPreferenceFor(before, target) &&
      !nativeChatPreferenceFor(after, target) &&
      isAgentHookWriteAllowed(after, target)
  )
}

export async function cancelPendingModeSwitchHookInstalls(
  agents: readonly AgentHookWriteTarget[] = AGENT_HOOK_WRITE_TARGETS
): Promise<void> {
  const pending = agents
    .map((agent) => {
      bumpGeneration(agent)
      return targetQueues.get(agent)
    })
    .filter((tail): tail is Promise<void> => Boolean(tail))
  if (pending.length > 0) {
    await Promise.all(pending)
  }
}

export async function cancelPendingModeSwitchHookInstallsForSettings(
  settings: Pick<ModeSwitchHookSettings, 'agentStatusHooksEnabled' | 'disabledTuiAgents'>,
  checkDisabled = true
): Promise<void> {
  if (settings.agentStatusHooksEnabled === false) {
    return cancelPendingModeSwitchHookInstalls()
  }
  if (!checkDisabled) {
    return
  }
  const disabled = normalizeDisabledTuiAgents(settings.disabledTuiAgents)
    .map(normalizeAgentHookWriteTarget)
    .filter((agent): agent is AgentHookWriteTarget => agent !== null)
  if (disabled.length > 0) {
    await cancelPendingModeSwitchHookInstalls(disabled)
  }
}

function mapStatus(
  s: AgentHookInstallStatus | PluginAgentHookWriteOutcome
): AgentHookVerificationOutcome {
  if (s.state === 'installed') {
    return {
      agent: s.agent,
      status: 'installed',
      targetPath: 'configPath' in s ? s.configPath || undefined : s.targetPath,
      detail: 'detail' in s ? s.detail : undefined
    }
  }
  if (s.state === 'skipped') {
    return {
      agent: s.agent,
      status: 'skipped',
      reason: 'reason' in s ? s.reason : (s.skipReason ?? 'skipped'),
      detail: s.detail
    }
  }
  return { agent: s.agent, status: s.state === 'partial' ? 'partial' : 'failed', detail: s.detail }
}

function serializeTarget(
  agent: AgentHookWriteTarget,
  configKey: string,
  run: () => Promise<AgentHookVerificationOutcome>
): Promise<AgentHookVerificationOutcome> {
  const existing = targetInFlight.get(agent)
  if (existing?.configKey === configKey) {
    return existing.promise
  }
  const promise = (targetQueues.get(agent) ?? Promise.resolve()).then(run, run)
  const tail = promise.then(
    () => undefined,
    () => undefined
  )
  const entry = { configKey, promise }
  targetQueues.set(agent, tail)
  targetInFlight.set(agent, entry)
  void tail.finally(() => {
    if (targetQueues.get(agent) === tail) {
      targetQueues.delete(agent)
    }
    if (targetInFlight.get(agent) === entry) {
      targetInFlight.delete(agent)
    }
  })
  return promise
}

async function runManagedTargetInstall(
  agent: AgentHookTarget,
  store: ModeSwitchHookStore,
  isCurrent: () => boolean,
  shouldHydrateShellPath: boolean,
  deps?: ModeSwitchHookDeps
): Promise<AgentHookVerificationOutcome> {
  await pendingStartupManagedAgentHooks()
  if (!isCurrent()) {
    return { agent, status: 'skipped', reason: 'superseded' }
  }
  const latest = store.getSettings()
  if (agent === 'claude') {
    const reconcile =
      deps?.reconcileClaudeAgentView ??
      (async (s: ModeSwitchHookSettings) =>
        (await import('../../claude/agent-view/agent-view-service'))
          .getClaudeAgentViewService()
          .reconcile(s))
    void reconcile(latest).catch(() => undefined)
  }
  if (!deps?.installManaged && agent === 'codex') {
    const [{ resolveCodexHookStatusHome }, { codexHookService }] = await Promise.all([
      import('../../codex/hooks/reconciliation/codex-hook-reconcile'),
      import('../../codex/hooks/installation/hook-service')
    ])
    const home = resolveCodexHookStatusHome()
    if (home.kind === 'managed') {
      return mapStatus(await codexHookService.install(home.path, true, isCurrent))
    }
  }
  const install =
    deps?.installManaged ?? (await import('./managed-agent-hook-controls')).installManagedAgentHooks
  const statuses = await install(latest, {
    agents: [agent],
    getSettings: () => store.getSettings(),
    shouldHydrateShellPath,
    onInstallError: recordManagedHookInstallFailure,
    shouldContinue: isCurrent
  })
  if (!isCurrent()) {
    return { agent, status: 'skipped', reason: 'superseded' }
  }
  if (!deps?.installManaged && agent === 'codex') {
    const { codexHookService } = await import('../../codex/hooks/installation/hook-service')
    return mapStatus(codexHookService.getStatus())
  }
  const status = statuses.find((entry) => entry.agent === agent)
  return status ? mapStatus(status) : { agent, status: 'skipped', reason: 'disallowed' }
}

export function dispatchSettingsModeSwitchHookInstalls(args: {
  store: ModeSwitchHookStore
  before: ModeSwitchHookSettings
  after: ModeSwitchHookSettings
  patch: Partial<GlobalSettings>
  originWebContentsId?: number
  deps?: ModeSwitchHookDeps
}): Promise<SettingsModeSwitchHookResult> | null {
  const { store, before, after, patch, originWebContentsId, deps } = args
  if ('agentDefaultSurface' in patch || 'nativeChatProviders' in patch) {
    for (const target of AGENT_HOOK_WRITE_TARGETS) {
      if (
        isLocalStructuredChatAgent(target) &&
        !nativeChatPreferenceFor(before, target) &&
        nativeChatPreferenceFor(after, target)
      ) {
        bumpGeneration(target)
      }
    }
  }
  const requestedAgents = computeChatToCliHookTargets(before, after, patch)
  if (requestedAgents.length === 0) {
    return null
  }
  const generations = new Map(requestedAgents.map((agent) => [agent, bumpGeneration(agent)]))
  const env = deps?.env ?? process.env
  const hydrate = deps?.shouldHydrateShellPath ?? getAppEnvironment().isPackaged()
  const isCurrent = (agent: AgentHookWriteTarget): boolean =>
    targetGenerations.get(agent) === generations.get(agent) &&
    !isHookStartupQuitting(store) &&
    isAgentHookWriteAllowed(store.getSettings(), agent)

  const work = requestedAgents.map((agent) => {
    const key = JSON.stringify([
      agent,
      after.agentCmdOverrides?.[agent] ?? null,
      after.agentDefaultEnv?.[agent] ?? null,
      env.HOME ?? null,
      env.XDG_CONFIG_HOME ?? null
    ])
    return serializeTarget(agent, key, async () => {
      if (!isCurrent(agent)) {
        return { agent, status: 'skipped', reason: 'superseded' }
      }
      if (isPluginAgentHookTarget(agent)) {
        const res = await (deps?.installPlugin ?? installPluginAgentHookAsync)(
          agent,
          store.getSettings(),
          {
            getSettings: () => store.getSettings(),
            shouldHydrateShellPath: hydrate,
            shouldContinue: () => isCurrent(agent),
            fs: deps?.fs,
            env: deps?.env
          }
        )
        return isCurrent(agent)
          ? mapStatus(res)
          : { agent, status: 'skipped', reason: 'superseded' }
      }
      return isAgentHookTarget(agent)
        ? runManagedTargetInstall(agent, store, () => isCurrent(agent), hydrate, deps)
        : { agent, status: 'skipped', reason: 'disallowed' }
    })
  })
  return Promise.all(work).then((outcomes) => ({
    ...(originWebContentsId !== undefined ? { originWebContentsId } : {}),
    requestedAgents,
    outcomes,
    verifiedAgents: outcomes
      .filter((o) => isCurrent(o.agent) && o.status === 'installed')
      .map((o) => o.agent),
    superseded: outcomes.some((o) => !isCurrent(o.agent))
  }))
}

export function resetSettingsModeSwitchHookStateForTesting(): void {
  targetGenerations.clear()
  targetQueues.clear()
  targetInFlight.clear()
}
