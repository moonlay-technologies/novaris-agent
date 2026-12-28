import axios, { AxiosInstance } from 'axios';
import { randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { AgentConfig, ResponseActionsMode } from '../types/config';
import {
  ResponseAction,
  ResponseActionExecutionResult,
  ResponseActionPolicy,
  ResponseActionResultStatus,
  ResponseActionType,
} from '../types/device';
import { CommandRunner, ExecFileCommandRunner } from '../utils/commandRunner';
import { getLogger } from '../utils/logger';
import { getStateDirectory } from '../utils/stateDirectory';
import { ActionExecutor, isElevated, LONG_RUNNING_ACTIONS, restartDelaySeconds } from './actionExecutor';
import { ActionJournal, JournalEntry } from './actionJournal';
import { NetworkIsolation } from './networkIsolation';

const MODES: ResponseActionsMode[] = ['off', 'acknowledge', 'execute'];
const MAX_ACTIONS_PER_POLL = 10;
const CAPABILITIES_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Time for a device to restart, on top of the notice period. */
const RESTART_GRACE_MS = 10 * 60 * 1000;

export interface ResponseActionDependencies {
  refreshInventory?: () => Promise<{ refreshed: string[]; failed: string[] }>;
  agentVersion?: string;
  runner?: CommandRunner;
  apiClient?: Pick<AxiosInstance, 'get' | 'post'>;
  journalFile?: string;
  isolation?: NetworkIsolation;
  elevated?: () => Promise<boolean>;
  /** When the device last started, in milliseconds. */
  bootTime?: () => number;
}

interface PollResult {
  reachable: boolean;
  standby: boolean;
  policy: ResponseActionPolicy | null;
  actions: ResponseAction[];
}

/** An unknown mode counts as "acknowledge": nothing is run because of a typing error. */
function knownMode(mode: unknown): ResponseActionsMode {
  return MODES.includes(mode as ResponseActionsMode) ? (mode as ResponseActionsMode) : 'acknowledge';
}

/**
 * The mode to work in. A policy set in Novaris replaces the local responseActionsMode, but
 * never goes above the local maxResponseActionsMode.
 */
export function effectiveMode(config: AgentConfig, policy: ResponseActionPolicy | null): ResponseActionsMode {
  const limit = config.maxResponseActionsMode === undefined ? 'execute' : knownMode(config.maxResponseActionsMode);
  const wanted = policy && policy.source !== 'none' ? knownMode(policy.mode) : knownMode(config.responseActionsMode);
  return MODES[Math.min(MODES.indexOf(limit), MODES.indexOf(wanted))];
}

export class ResponseActionService {
  private readonly instanceId = randomUUID();
  private readonly logger = getLogger();
  private readonly apiClient: Pick<AxiosInstance, 'get' | 'post'>;
  private readonly journal: ActionJournal;
  private readonly executor: ActionExecutor;
  private readonly isolation: NetworkIsolation;
  private readonly checkElevated: () => Promise<boolean>;
  private readonly bootTime: () => number;
  private readonly agentVersion: string | null;
  private elevated: boolean | null = null;
  private hasLoggedMissingEndpoint = false;
  private isPolling = false;
  private hasRecovered = false;
  private lastCapabilities = { signature: '', at: 0 };
  /** Long-running actions of this process, by action id. */
  private readonly background = new Map<number, Promise<void>>();

  constructor(private readonly config: AgentConfig, dependencies: ResponseActionDependencies = {}) {
    const runner = dependencies.runner ?? new ExecFileCommandRunner();
    this.apiClient = dependencies.apiClient ?? axios.create({
      baseURL: config.apiUrl,
      timeout: 30000,
      headers: {
        'X-API-Key': config.apiKey,
        'Content-Type': 'application/json',
      },
    });
    this.journal = new ActionJournal(
      dependencies.journalFile ?? path.join(getStateDirectory(), 'response-actions.json'),
      (error) => this.logger.warn('The remote action journal could not be read or written', { message: (error as Error).message }),
    );
    this.isolation = dependencies.isolation ?? new NetworkIsolation({
      apiUrl: config.apiUrl,
      runner,
      checkServer: () => this.isServerReachable(),
    });
    this.executor = new ActionExecutor({
      config,
      runner,
      isolation: this.isolation,
      refreshInventory: dependencies.refreshInventory,
    });
    this.checkElevated = dependencies.elevated ?? (() => isElevated(runner));
    this.bootTime = dependencies.bootTime ?? (() => Date.now() - os.uptime() * 1000);
    this.agentVersion = dependencies.agentVersion ?? null;
  }

  async processPendingActions(deviceId: number): Promise<void> {
    // A poll can take longer than the interval
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      this.elevated ??= await this.checkElevated();
      this.settleInterrupted();
      await this.reportFinished(deviceId);
      await this.pollAndRun(deviceId);
    } finally {
      this.isPolling = false;
    }
  }

  /** Resolves when the long-running actions started so far have ended. */
  async whenIdle(): Promise<void> {
    await Promise.all(this.background.values());
  }

  private async pollAndRun(deviceId: number): Promise<void> {
    for (let count = 0; count < MAX_ACTIONS_PER_POLL; count++) {
      // One at a time, so an action does not wait here while its delivery lease runs out
      const poll = await this.pollNext(deviceId);
      if (count === 0) await this.maintainIsolation(poll.reachable);
      if (!poll.reachable || poll.standby) return;
      if (count === 0) await this.reportCapabilities(deviceId, poll.policy);
      if (!poll.actions.length) return;

      for (const action of poll.actions) {
        await this.handle(deviceId, action, poll.policy);
      }
    }
  }

  private async handle(deviceId: number, action: ResponseAction, policy: ResponseActionPolicy | null): Promise<void> {
    if (this.journal.has(action.id)) {
      this.logger.warn('Ignoring a remote action that was already handled', { actionId: action.id });
      return;
    }

    const refusal = this.refusal(action.actionType, policy);
    if (refusal) {
      this.complete(action, new Date(), 'not_executed', refusal);
      await this.reportFinished(deviceId);
      return;
    }

    if (!(await this.confirmStart(deviceId, action))) return;

    const startedAt = new Date();
    this.journal.begin(action.id, action.actionType, startedAt);
    this.logger.info('Running a remote action', { actionId: action.id, actionType: action.actionType });

    if (LONG_RUNNING_ACTIONS.has(action.actionType)) {
      const running = this.run(action, startedAt)
        .then(() => this.reportFinished(deviceId))
        .catch((error) => {
          this.logger.error('A remote action failed unexpectedly', { actionId: action.id, message: error?.message });
        })
        .finally(() => this.background.delete(action.id));
      this.background.set(action.id, running);
      return;
    }

    await this.run(action, startedAt);
    await this.reportFinished(deviceId);
  }

  private refusal(type: ResponseActionType, policy: ResponseActionPolicy | null): string | null {
    // Giving the device its network back is allowed in every mode
    if (type !== 'release_isolation') {
      const mode = effectiveMode(this.config, policy);
      if (mode !== 'execute') return `Not run: remote actions are set to "${mode}" on this device.`;
      if (policy && policy.source !== 'none' && !policy.allowedActions.includes(type)) {
        return 'Not run: the remote action policy does not allow this action.';
      }
    }
    if (!this.executor.supportedActions(this.elevated === true).includes(type)) {
      if (type === 'release_isolation' && this.elevated) return 'Not run: the device is not isolated.';
      return this.elevated
        ? 'Not run: this action is not available on this device.'
        : 'Not run: this action is not available, or the agent needs administrator rights for it.';
    }
    return null;
  }

  private async run(action: ResponseAction, startedAt: Date): Promise<void> {
    try {
      const details = await this.executor.execute(action);
      if (action.actionType === 'restart_device') {
        // Reported as a success once the device has really restarted
        const deadline = startedAt.getTime() + restartDelaySeconds(action.parameters) * 1000 + RESTART_GRACE_MS;
        this.journal.restarting(action.id, new Date(deadline));
        return;
      }
      this.complete(action, startedAt, 'success', 'Action executed successfully.', details);
    } catch (error) {
      this.complete(action, startedAt, 'failed', this.describeFailure(error));
    }
  }

  private complete(
    action: Pick<ResponseAction, 'id' | 'actionType'>,
    startedAt: Date,
    status: ResponseActionResultStatus,
    message: string,
    details: Record<string, unknown> | null = null
  ): void {
    this.journal.finish(action.actionType, {
      actionId: action.id,
      status,
      success: status === 'success',
      startedAt,
      completedAt: new Date(),
      message,
      details,
    });
  }

  /** Ends the actions that a restart of the agent or the device interrupted. */
  private settleInterrupted(): void {
    const end = (entry: JournalEntry, status: ResponseActionResultStatus, message: string): void =>
      this.complete({ id: entry.actionId, actionType: entry.actionType }, new Date(entry.startedAt), status, message);

    for (const entry of this.journal.inState('restarting')) {
      if (this.bootTime() > Date.parse(entry.startedAt)) {
        end(entry, 'success', 'The device has restarted.');
      } else if (Date.now() > Date.parse(entry.deadline ?? entry.startedAt)) {
        end(entry, 'failed', 'The device did not restart. Someone may have cancelled it.');
      }
    }

    if (this.hasRecovered) return;
    this.hasRecovered = true;
    for (const entry of this.journal.inState('running')) {
      if (entry.actionType === 'restart_device' && this.bootTime() > Date.parse(entry.startedAt)) {
        end(entry, 'success', 'The device has restarted.');
      } else {
        end(entry, 'failed', 'The agent stopped while it was running this action, so the outcome is unknown.');
      }
    }
  }

  private async maintainIsolation(serverReachable: boolean): Promise<void> {
    try {
      const reason = await this.isolation.tick(serverReachable);
      if (reason) this.logger.info(`Network isolation released: ${reason}`);
    } catch (error) {
      this.logger.error('Network isolation could not be updated; trying again on the next poll', { message: (error as Error).message });
    }
  }

  private async pollNext(deviceId: number): Promise<PollResult> {
    const nothing: PollResult = { reachable: false, standby: false, policy: null, actions: [] };
    try {
      const response = await this.withRetries(() => this.apiClient.get(`/devices/${deviceId}/response-actions/pending`, {
        params: {
          limit: 1,
          supports_start: true,
          instance_id: this.instanceId,
          elevated: this.elevated === true,
        },
      }));
      const rows = Array.isArray(response.data?.data) ? response.data.data : [];
      const policy = response.data?.policy;
      return {
        reachable: true,
        standby: response.data?.standby === true,
        // A server that does not know policies sends none; the local mode applies then
        policy: policy
          ? { source: policy.source, mode: policy.mode, allowedActions: Array.isArray(policy.allowed_actions) ? policy.allowed_actions : [] }
          : null,
        actions: rows.map((row: any) => this.toResponseAction(row)),
      };
    } catch (error: any) {
      if (error.response?.status === 404) {
        if (!this.hasLoggedMissingEndpoint) {
          this.logger.info('Response actions endpoint not available; skipping polling');
          this.hasLoggedMissingEndpoint = true;
        }
      } else {
        this.logger.warn('Failed to poll pending response actions', this.requestError(error));
      }
      return { ...nothing, reachable: false };
    }
  }

  /** Asks the server whether the action may still run: it can be cancelled until this moment. */
  private async confirmStart(deviceId: number, action: ResponseAction): Promise<boolean> {
    // A server without this step hands actions out as already in progress
    if (action.status !== 'delivered') return true;
    try {
      await this.withRetries(() =>
        this.apiClient.post(`/devices/${deviceId}/response-actions/${action.id}/start`, { instance_id: this.instanceId }));
      return true;
    } catch (error: any) {
      this.logger.info('A remote action was not started', { actionId: action.id, ...this.requestError(error) });
      return false;
    }
  }

  /** Sends results that the server does not have yet. Whatever fails is kept for the next poll. */
  private async reportFinished(deviceId: number): Promise<void> {
    for (const { actionId, result } of this.journal.inState('finished')) {
      if (!result) continue;
      try {
        await this.withRetries(() => this.apiClient.post(`/devices/${deviceId}/response-actions/${actionId}/result`, {
          status: result.status,
          success: result.success,
          started_at: result.startedAt,
          completed_at: result.completedAt,
          message: result.message,
          details: result.details ?? null,
        }));
        this.journal.reported(actionId);
      } catch (error: any) {
        this.logger.warn('Failed to report a remote action result', { actionId, ...this.requestError(error) });
        // The server does not know the action or will never accept this result; repeating it cannot help
        if ([400, 404].includes(error.response?.status)) this.journal.reported(actionId);
      }
    }
  }

  private async reportCapabilities(deviceId: number, policy: ResponseActionPolicy | null): Promise<void> {
    const elevated = this.elevated === true;
    const payload = {
      agent_version: this.agentVersion,
      mode: effectiveMode(this.config, policy),
      max_mode: knownMode(this.config.maxResponseActionsMode ?? 'execute'),
      elevated,
      supported_actions: this.executor.supportedActions(elevated),
      isolated_until: this.isolation.state()?.expiresAt ?? null,
    };
    const signature = JSON.stringify(payload);
    if (signature === this.lastCapabilities.signature && Date.now() - this.lastCapabilities.at < CAPABILITIES_INTERVAL_MS) {
      return;
    }
    try {
      await this.apiClient.post(`/devices/${deviceId}/response-actions/capabilities`, { ...payload, instance_id: this.instanceId });
      this.lastCapabilities = { signature, at: Date.now() };
    } catch (error: any) {
      // An older server does not have this endpoint; do not ask it every minute
      if (error.response?.status === 404) this.lastCapabilities = { signature, at: Date.now() };
      this.logger.debug('Failed to report remote action capabilities', this.requestError(error));
    }
  }

  private async isServerReachable(): Promise<boolean> {
    try {
      await this.apiClient.get('/', { timeout: 15000 });
      return true;
    } catch (error: any) {
      return error.response !== undefined;
    }
  }

  /** Repeats a request after a network error or a server error. */
  private async withRetries<T>(request: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await request();
      } catch (error: any) {
        const canRepeat = !error.response || error.response.status >= 500;
        if (!canRepeat || attempt >= this.config.retryAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, this.config.retryDelay * Math.pow(2, attempt - 1)));
      }
    }
  }

  private requestError(error: any): Record<string, unknown> {
    return { status: error.response?.status, message: error.response?.data?.error || error.message };
  }

  private describeFailure(error: unknown): string {
    const message = (error as Error)?.message || 'Unknown error';
    if (/access is denied|permission denied|operation not permitted|system error\s*5\b/i.test(message)) {
      return `Action failed: the agent needs administrator rights for this. (${message})`;
    }
    return `Action failed: ${message}`;
  }

  private toResponseAction(row: any): ResponseAction {
    return {
      id: Number(row.id),
      actionType: row.action_type as ResponseActionType,
      status: row.status,
      requestedAt: row.requested_at ? new Date(row.requested_at) : new Date(),
      parameters: row.parameters || null,
      idempotencyKey: row.idempotency_key || null,
    };
  }
}
