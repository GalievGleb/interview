export interface RecentLiveTurn { question: string; answer: string }
export const CANDIDATE_SOURCES_EPOCH_KEY = 'skillcue.candidate-sources-epoch';

/** Only an invalidation nonce crosses windows; candidate text/history never enters storage. */
export function notifyCandidateSourcesChanged<T>(result: T): T {
  try { localStorage.setItem(CANDIDATE_SOURCES_EPOCH_KEY, `${Date.now()}:${Math.random()}`); } catch { /* unavailable */ }
  window.dispatchEvent(new Event('skillcue:candidate-sources-updated'));
  return result;
}

export class LiveAnswerMemory {
  constructor(private capacity = 2) {}
  setCapacity(capacity: number): void {
    this.capacity = capacity;
    this.turns = this.turns.slice(-capacity);
  }
  epoch = 0;
  private turns: RecentLiveTurn[] = [];
  private sensitive = false;
  hasSensitiveContext(): boolean { return this.sensitive; }
  reset(): number { this.turns = []; this.sensitive = false; return ++this.epoch; }
  complete(epoch: number, question: string, answer: string, completed: boolean, contentSensitive = false): void {
    if (epoch !== this.epoch || !completed || !question.trim() || !answer.trim()) return;
    this.sensitive ||= contentSensitive;
    this.turns = [...this.turns, {
      question: question.trim().slice(0, 800), answer: answer.trim().slice(0, 1800),
    }].slice(-this.capacity);
  }
  snapshot(): RecentLiveTurn[] { return this.turns.map((turn) => ({ ...turn })); }
}
