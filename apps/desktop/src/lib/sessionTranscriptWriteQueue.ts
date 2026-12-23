export type SessionTranscriptWrite = () => Promise<void>;

/**
 * Serializes transcript writes per session and lets session finalization wait
 * until every accepted line has reached the backend.
 */
interface SessionWrites {
  writes: SessionTranscriptWrite[];
  running?: Promise<void>;
  failed: boolean;
}

export class SessionTranscriptWriteQueue {
  private pending = new Map<string, SessionWrites>();

  enqueue(sessionId: string, write: SessionTranscriptWrite): Promise<void> {
    let state = this.pending.get(sessionId);
    if (!state) {
      state = { writes: [], failed: false };
      this.pending.set(sessionId, state);
    }
    state.writes.push(write);
    // New lines must not trigger an unbounded retry loop during an outage.
    return state.running ?? (state.failed ? Promise.resolve() : this.run(state, 1));
  }

  private run(state: SessionWrites, attempts: number): Promise<void> {
    const running = Promise.resolve().then(async () => {
      while (state.writes.length) {
        for (let attempt = 1; ; attempt += 1) {
          try {
            await state.writes[0]();
            state.writes.shift();
            state.failed = false;
            break;
          } catch (error) {
            state.failed = true;
            if (attempt >= attempts) throw error;
          }
        }
      }
    });
    state.running = running;
    // Observe fire-and-forget rejection; drain still receives the failure and
    // the accepted operation remains retained. Writes must be idempotent.
    void running.finally(() => {
      if (state.running === running) state.running = undefined;
    }).catch(() => undefined);
    return running;
  }

  async drain(sessionId: string): Promise<void> {
    const state = this.pending.get(sessionId);
    if (!state) return;
    await state.running?.catch(() => undefined);
    if (state.writes.length) await (state.running ?? this.run(state, 3));
    if (!state.writes.length && this.pending.get(sessionId) === state) this.pending.delete(sessionId);
  }
}
