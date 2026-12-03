import { _electron, type ElectronApplication } from '@playwright/test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchRagApp } from './ragApp'
import type { inspectGovernanceContinuationPipeline } from './knowledgeHealthGovernanceContinuationEvidence'

export type GovernanceBarrierState = {
  installedBeforeMain: boolean
  armed: boolean
  requestId: string | null
  task: string | null
  assetHash: string | null
  terminalHash: string | null
  terminalOk: boolean | null
  heldCallbacks: number
  releasedCallbacks: number
  childExited: boolean
  childPid: number | null
  restored: boolean
  error: string | null
  pipeline: ReturnType<typeof inspectGovernanceContinuationPipeline>
}

/** Test bootstrap only, before compiled Main imports Electron's real fork.
 * The actual worker receives the unchanged request. Only its exact genuine
 * terminal callback is held; progress and every unrelated task pass through.
 * No business module, database writer, proof or successful reply is fabricated. */
export function writeGovernanceBarrierBootstrap(
  file: string,
  target: {
    directory: string
    helper: string
    assetPath: string
    originalHash: string
    mainEntry: string
    planId: string
    planHash: string
    mainHash: string
  }
) {
  writeFileSync(
    file,
    `
'use strict';
if (process.type === 'browser') {
  const { app, utilityProcess } = require('electron');
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const target = ${JSON.stringify(target)};
  const key = Symbol.for('jiwei.governance-continuation-barrier');
  if (globalThis[key]) throw new Error('GOVERNANCE_BARRIER_ALREADY_INSTALLED');
  if (require.cache[target.mainEntry]) throw new Error('GOVERNANCE_BARRIER_MAIN_ALREADY_LOADED');
  const pipeline = require(target.helper).inspectGovernanceContinuationPipeline(target.directory, target.mainEntry, target);
  const state = { installedBeforeMain: !require.cache[target.mainEntry], armed: false, requestId: null, task: null, assetHash: null,
    terminalHash: null, terminalOk: null, heldCallbacks: 0, releasedCallbacks: 0, childExited: false, childPid: null, restored: false, error: null, pipeline };
  if (!state.installedBeforeMain) throw new Error('GOVERNANCE_BARRIER_MAIN_ALREADY_LOADED');
  const actualFork = utilityProcess.fork;
  const children = new Set();
  const held = [];
  let matchedChild = null;
  const hash = value => crypto.createHash('sha256').update(value).digest('hex');
  const release = () => {
    state.armed = false;
    for (const entry of held.splice(0)) {
      if (hash(JSON.stringify(entry.args[0])) !== entry.hash) throw new Error('GOVERNANCE_GENUINE_TERMINAL_CHANGED');
      state.releasedCallbacks++;
      Reflect.apply(entry.listener, entry.receiver, entry.args);
    }
  };
  utilityProcess.fork = function(...args) {
    const child = Reflect.apply(actualFork, this, args);
    const actualOn = child.on;
    const actualPost = child.postMessage;
    children.add({ child, actualOn, actualPost });
    child.postMessage = function(...args) {
      const message = args[0];
      if (state.armed && !state.requestId && message && message.id && message.task === 'segmentTextFile' && message.payload?.path) {
        try {
          if (fs.realpathSync(message.payload.path) === fs.realpathSync(target.assetPath)) {
            const assetHash = hash(fs.readFileSync(message.payload.path));
            if (assetHash !== target.originalHash) throw new Error('GOVERNANCE_BARRIER_ORIGINAL_CHANGED');
            state.requestId = message.id; state.task = message.task; state.assetHash = assetHash;
            matchedChild = child; state.childPid = child.pid || null;
          }
        } catch (error) { state.error = error.message || 'GOVERNANCE_BARRIER_REQUEST_FAILED'; }
      }
      return Reflect.apply(actualPost, this, args);
    };
    child.on = function(event, listener) {
      if (event !== 'message') return Reflect.apply(actualOn, this, [event, listener]);
      return Reflect.apply(actualOn, this, [event, function(...args) {
        const message = args[0];
        if (state.armed && state.requestId && message?.id === state.requestId && message.progress === undefined) {
          const terminalHash = hash(JSON.stringify(message));
          state.terminalHash = terminalHash; state.terminalOk = message.ok === true; state.heldCallbacks++;
          held.push({ listener, receiver: this, args, hash: terminalHash });
          return;
        }
        return Reflect.apply(listener, this, args);
      }]);
    };
    Reflect.apply(actualOn, child, ['spawn', () => { if (child === matchedChild) state.childPid = child.pid || null; }]);
    Reflect.apply(actualOn, child, ['exit', () => { if (child === matchedChild) state.childExited = true; }]);
    return child;
  };
  globalThis[key] = {
    read: () => ({ ...state }),
    arm: () => {
      if (state.requestId || state.restored || state.armed) throw new Error('GOVERNANCE_BARRIER_CANNOT_REARM');
      state.armed = true;
      return { ...state };
    },
    release,
    restore: () => {
      release();
      utilityProcess.fork = actualFork;
      for (const { child, actualOn, actualPost } of children) { child.on = actualOn; child.postMessage = actualPost; }
      state.restored = true;
      return { ...state };
    }
  };
  app.once('will-quit', () => { if (held.length) release(); });
}

`,
    { flag: 'wx', mode: 0o600 }
  )
}

/** Playwright deliberately removes NODE_OPTIONS. Add one real CLI preload only
 * to this launchRagApp call, preserving its early fence, appData/cache isolation,
 * actual compiled entrypoint and real launcher. Restore before returning. */
export async function launchGovernanceContinuationApp(
  directory: string,
  bootstrap: string,
  auditFile?: string,
  modelRoute?: { original: string; endpoint: string }
) {
  const original = _electron.launch,
    own = Object.getOwnPropertyDescriptor(_electron, 'launch'),
    forward = original.bind(_electron)
  _electron.launch = (options = {}) => {
    if (options.args?.[0] !== join(directory, 'rag-bootstrap.cjs')) throw new Error('GOVERNANCE_BARRIER_WRONG_LAUNCH')
    return forward({ ...options, args: ['-r', bootstrap, ...options.args] })
  }
  try {
    return await launchRagApp(directory, '', {
      denyExternalNetworkUntilRouted: true,
      deniedModelAuditFile: auditFile,
      ...(auditFile ? { nativeNetworkMeter: { auditFile, ...(modelRoute ? { modelRoute } : {}) } } : {})
    })
  } finally {
    if (own) Object.defineProperty(_electron, 'launch', own)
    else Reflect.deleteProperty(_electron, 'launch')
  }
}

export async function governanceBarrier(
  app: ElectronApplication,
  operation: 'read' | 'arm' | 'release' | 'restore'
): Promise<GovernanceBarrierState> {
  return app.evaluate((_electron, operation) => {
    const owner = (
      globalThis as unknown as Record<
        symbol,
        {
          read(): GovernanceBarrierState
          arm(): GovernanceBarrierState
          release(): void
          restore(): GovernanceBarrierState
        }
      >
    )[Symbol.for('jiwei.governance-continuation-barrier')]
    if (!owner) throw new Error('GOVERNANCE_BARRIER_NOT_INSTALLED_BEFORE_MAIN')
    owner[operation]()
    return owner.read()
  }, operation)
}
