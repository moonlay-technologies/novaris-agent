import * as fs from 'fs';
import * as path from 'path';
import { ResponseActionExecutionResult, ResponseActionType } from '../types/device';

export type JournalState = 'running' | 'restarting' | 'finished' | 'reported';

export interface JournalEntry {
  actionId: number;
  actionType: ResponseActionType;
  state: JournalState;
  startedAt: string;
  /** restarting: when the device should have restarted by */
  deadline?: string;
  /** finished: the result that still has to reach the server */
  result?: Omit<ResponseActionExecutionResult, 'startedAt' | 'completedAt'> & { startedAt: string; completedAt: string };
}

const MAX_REPORTED = 200;

/**
 * Remembers actions on disk, so that an agent or device restart neither repeats
 * an action nor loses its result.
 */
export class ActionJournal {
  private entries: JournalEntry[];

  constructor(private readonly file: string, private readonly onError: (error: unknown) => void = () => undefined) {
    this.entries = this.load();
  }

  has(actionId: number): boolean {
    return this.entries.some((entry) => entry.actionId === actionId);
  }

  inState(state: JournalState): JournalEntry[] {
    return this.entries.filter((entry) => entry.state === state);
  }

  begin(actionId: number, actionType: ResponseActionType, startedAt: Date): void {
    this.put({ actionId, actionType, state: 'running', startedAt: startedAt.toISOString() });
  }

  restarting(actionId: number, deadline: Date): void {
    const entry = this.entries.find((candidate) => candidate.actionId === actionId);
    if (entry) this.put({ ...entry, state: 'restarting', deadline: deadline.toISOString() });
  }

  finish(actionType: ResponseActionType, result: ResponseActionExecutionResult): void {
    const startedAt = result.startedAt.toISOString();
    this.put({
      actionId: result.actionId,
      actionType,
      state: 'finished',
      startedAt,
      result: { ...result, startedAt, completedAt: result.completedAt.toISOString() },
    });
  }

  reported(actionId: number): void {
    const entry = this.entries.find((candidate) => candidate.actionId === actionId);
    if (entry) {
      this.put({ actionId, actionType: entry.actionType, state: 'reported', startedAt: entry.startedAt });
    }
  }

  private put(entry: JournalEntry): void {
    const others = this.entries.filter((candidate) => candidate.actionId !== entry.actionId);
    const all = [...others, entry];
    const obsolete = new Set(all.filter((candidate) => candidate.state === 'reported').slice(0, -MAX_REPORTED));
    this.entries = all.filter((candidate) => !obsolete.has(candidate));
    this.save();
  }

  private load(): JournalEntry[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf-8'));
      return Array.isArray(parsed) ? parsed.filter((entry) => Number.isInteger(entry?.actionId)) : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.onError(error);
      return [];
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      // Written next to the file and renamed, so a power cut cannot leave half a journal
      const temporary = `${this.file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(this.entries), 'utf-8');
      fs.renameSync(temporary, this.file);
    } catch (error) {
      this.onError(error);
    }
  }
}
