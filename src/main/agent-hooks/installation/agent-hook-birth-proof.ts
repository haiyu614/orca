import {
  AGENT_HOOK_BIRTH_ADMISSION,
  readAgentHookAdmissionPhase,
  type AgentHookAdmission,
  type AgentHookConsentGlobalSettings
} from '../../../shared/agent-hook-listener/configuration/agent-hook-consent'
import type { OnboardingState } from '../../../shared/onboarding/onboarding-state-types'
import { isHostShuttingDown } from '../../startup/quit/host-shutdown-state'
import { quitTeardownStartGate } from '../../startup/quit/quit-teardown-start-gate'
import type {
  LocalAgentHookFootprint,
  LocalAgentHookFootprintOptions
} from './local-agent-hook-footprint'
import { orcaRootTraceAtEntry, type OrcaRootTrace } from './orca-root-trace'

const FOOTPRINT_WAIT_MS = 2_000

let pendingProof: Promise<void> | null = null

export const pendingAgentHookBirthProof = (): Promise<void> | null => pendingProof

export function isHookStartupQuitting(store?: Pick<BirthProofStore, 'isWritesFrozen'>): boolean {
  return Boolean(
    isHostShuttingDown() || quitTeardownStartGate.hasStarted() || store?.isWritesFrozen?.()
  )
}

export function runSyncOrAfterAgentHookBirthProof<T>(run: () => Promise<T>): Promise<T>
export function runSyncOrAfterAgentHookBirthProof<T>(run: () => T): T | Promise<T>
export function runSyncOrAfterAgentHookBirthProof<T>(run: () => T | Promise<T>): T | Promise<T> {
  return pendingProof ? pendingProof.then(run) : run()
}

function trackAgentHookBirthProof(proof: Promise<void>): Promise<void> {
  const tracked = proof
    .catch((error: unknown) => console.warn('[agent-hooks] new-profile check failed:', error))
    .then(() => {
      if (pendingProof === tracked) {
        pendingProof = null
      }
    })
  pendingProof = tracked
  return tracked
}

export type AgentHookOnboardingMilestone = Pick<OnboardingState, 'lastCompletedStep' | 'closedAt'>

export type BirthProofStore = {
  profileBornThisLoad: boolean
  isWritesFrozen?: () => boolean
  getSettings?: () => AgentHookConsentGlobalSettings
  getOnboarding?: () => AgentHookOnboardingMilestone
  updateSettingsAndFlush: (
    updates: { agentHookAdmission: AgentHookAdmission },
    options?: { shouldUpdate?: (current: { agentHookAdmission?: AgentHookAdmission }) => boolean }
  ) => Promise<unknown>
}

export type AdmissionMilestoneStore = Pick<
  BirthProofStore,
  'isWritesFrozen' | 'updateSettingsAndFlush'
> & {
  getSettings: () => AgentHookConsentGlobalSettings
  getOnboarding?: () => AgentHookOnboardingMilestone
}

export const hasReachedAgentHookOnboardingMilestone = (
  onboarding: AgentHookOnboardingMilestone | null | undefined
): boolean =>
  Boolean(
    onboarding &&
    ((typeof onboarding.lastCompletedStep === 'number' && onboarding.lastCompletedStep >= 1) ||
      onboarding.closedAt !== null)
  )

const deferredStartupOwners = new WeakMap<object, Map<string, () => void>>()
const admissionAdvanceChains = new WeakMap<object, Promise<void>>()

export function registerDeferredAgentHookStartupOwner(
  store: object,
  ownerId: string,
  resume: () => void
): void {
  const owners = deferredStartupOwners.get(store) ?? new Map<string, () => void>()
  owners.set(ownerId, resume)
  deferredStartupOwners.set(store, owners)
}

function resumeDeferredAgentHookStartupOwners(store: object): void {
  const owners = deferredStartupOwners.get(store)
  if (!owners?.size) {
    return
  }
  const callbacks = [...owners.values()]
  owners.clear()
  for (const resume of callbacks) {
    try {
      resume()
    } catch (error) {
      console.warn('[agent-hooks] deferred startup owner failed:', error)
    }
  }
}

export function advanceAgentHookAdmissionIfMilestoneReached(
  store: AdmissionMilestoneStore,
  onboarding?: AgentHookOnboardingMilestone,
  options: { skipPendingProofWait?: boolean } = {}
): Promise<boolean> {
  const prior = admissionAdvanceChains.get(store) ?? Promise.resolve()
  const next = prior.then(async (): Promise<boolean> => {
    if (!options.skipPendingProofWait && pendingProof) {
      await pendingProof
    }
    if (
      isHookStartupQuitting(store) ||
      readAgentHookAdmissionPhase(store.getSettings()) !== 'waiting' ||
      (!hasReachedAgentHookOnboardingMilestone(store.getOnboarding?.()) &&
        !hasReachedAgentHookOnboardingMilestone(onboarding))
    ) {
      return false
    }
    try {
      await store.updateSettingsAndFlush(
        { agentHookAdmission: { version: 3, phase: 'awaiting_launch' } },
        { shouldUpdate: (current) => readAgentHookAdmissionPhase(current) === 'waiting' }
      )
    } catch (error) {
      console.warn('[agent-hooks] failed to advance admission phase:', error)
      return false
    }
    if (readAgentHookAdmissionPhase(store.getSettings()) !== 'awaiting_launch') {
      return false
    }
    resumeDeferredAgentHookStartupOwners(store)
    return true
  })
  admissionAdvanceChains.set(
    store,
    next.then(
      () => undefined,
      () => undefined
    )
  )
  return next
}

export type BirthProofAdoptOptions = { signal: AbortSignal; timeoutMs: number }

export type BirthProofOptions = {
  active?: boolean
  isServeMode?: boolean
  rootTrace?: OrcaRootTrace
  waitMs?: number
  adoptLoginShellHomes?: (options: BirthProofAdoptOptions) => Promise<boolean>
  readFootprint?: (options: LocalAgentHookFootprintOptions) => Promise<LocalAgentHookFootprint>
}

function withinWait(
  run: (signal: AbortSignal, deadline: number) => Promise<LocalAgentHookFootprint>,
  waitMs: number
): Promise<LocalAgentHookFootprint> {
  const deadline = performance.now() + waitMs
  if (waitMs <= 0) {
    return Promise.resolve('unknown')
  }
  return new Promise((resolve) => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
      resolve('unknown')
    }, waitMs)
    void run(controller.signal, deadline)
      .catch((): LocalAgentHookFootprint => 'unknown')
      .then((footprint) => {
        clearTimeout(timer)
        resolve(controller.signal.aborted || performance.now() >= deadline ? 'unknown' : footprint)
      })
  })
}

async function readFootprintAfterLoginShellHomes(
  deadline: number,
  signal: AbortSignal,
  adoptHomes: ((options: BirthProofAdoptOptions) => Promise<boolean>) | undefined,
  readFootprint: (options: LocalAgentHookFootprintOptions) => Promise<LocalAgentHookFootprint>
): Promise<LocalAgentHookFootprint> {
  if (adoptHomes) {
    const adopted = await adoptHomes({
      signal,
      timeoutMs: Math.max(0, deadline - performance.now())
    })
    if (!adopted || signal.aborted) {
      return 'unknown'
    }
  }
  const remainingMs = deadline - performance.now()
  if (remainingMs <= 0 || signal.aborted) {
    return 'unknown'
  }
  return readFootprint({ timeoutMs: remainingMs })
}

export function startAgentHookBirthProof(
  store: BirthProofStore,
  options: BirthProofOptions = {}
): Promise<void> | null {
  if (
    options.active === false ||
    (options.isServeMode ?? process.argv.includes('--serve')) ||
    !store.profileBornThisLoad ||
    (options.rootTrace ?? orcaRootTraceAtEntry()) !== 'absent'
  ) {
    return null
  }
  const waitMs = options.waitMs ?? FOOTPRINT_WAIT_MS
  const adoptHomes =
    options.adoptLoginShellHomes ??
    (options.readFootprint
      ? undefined
      : async (adoptOptions: BirthProofAdoptOptions) =>
          (await import('./agent-home-login-shell')).adoptLoginShellAgentHomesForBirthProof(
            process.env,
            adoptOptions
          ))
  const readFootprint =
    options.readFootprint ??
    (async (footprintOptions: LocalAgentHookFootprintOptions) =>
      (await import('./local-agent-hook-footprint')).readLocalAgentHookFootprint(footprintOptions))
  return trackAgentHookBirthProof(
    withinWait(
      (signal, deadline) =>
        readFootprintAfterLoginShellHomes(deadline, signal, adoptHomes, readFootprint),
      waitMs
    ).then(async (footprint) => {
      console.log(`[agent-hooks] new-profile check: existing hooks ${footprint}`)
      if (footprint === 'absent' && !isHookStartupQuitting(store)) {
        const milestoneReached = hasReachedAgentHookOnboardingMilestone(store.getOnboarding?.())
        const initialAdmission: AgentHookAdmission = milestoneReached
          ? { version: 3, phase: 'awaiting_launch' }
          : AGENT_HOOK_BIRTH_ADMISSION
        await store.updateSettingsAndFlush(
          { agentHookAdmission: initialAdmission },
          { shouldUpdate: (current) => current.agentHookAdmission === undefined }
        )
        if (
          !milestoneReached &&
          store.getSettings &&
          hasReachedAgentHookOnboardingMilestone(store.getOnboarding?.())
        ) {
          await advanceAgentHookAdmissionIfMilestoneReached(
            store as AdmissionMilestoneStore,
            undefined,
            { skipPendingProofWait: true }
          )
        }
      }
    })
  )
}

export const runAfterAgentHookBirthProof = (
  proof: Promise<void> | null,
  startHooks: () => void
): void => {
  if (proof) {
    void proof.then(startHooks)
  } else {
    startHooks()
  }
}

let processProof: { proof: Promise<void> | null } | undefined
export const ensureAgentHookBirthProof = (store: BirthProofStore): Promise<void> | null =>
  (processProof ??= { proof: startAgentHookBirthProof(store) }).proof
