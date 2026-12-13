/** Serialize saves, replacing only an unstarted automatic save at the tail.
 * Explicit saves are barriers: work before them cannot absorb later edits.
 * Idle-time SSE merges run only when no HTTP save is in flight and are bounded
 * so rapid external updates cannot starve autosave. */
export class SaveQueue<T> {
  private tail = Promise.resolve(true);
  private queued = 0;
  private saving = false;
  private idleMerging = false;
  private consecutiveIdleMerges = 0;
  private readonly maxConsecutiveIdleMerges = 3;
  private pending?: {
    value: T;
    key?: string;
    promise: Promise<boolean>;
  };

  private readonly save: (value: T) => Promise<boolean>;
  constructor(save: (value: T) => Promise<boolean>) {
    this.save = save;
  }

  get busy() {
    return this.queued > 0 || this.idleMerging;
  }

  get inFlight() {
    return this.saving || this.idleMerging;
  }

  /** Run a serialized SSE 3-way merge only while no HTTP save or prior merge is in flight.
   * Async merges are chained onto the queue tail so subsequent saves wait for rebase completion.
   * Returns false if deferred (an HTTP save/merge is active or autosave starvation guard tripped). */
  runWhenIdle(merge: () => void | Promise<void>): boolean {
    if (this.saving || this.idleMerging) return false;
    if (this.queued > 0 && this.consecutiveIdleMerges >= this.maxConsecutiveIdleMerges) {
      return false;
    }
    this.consecutiveIdleMerges += 1;
    this.idleMerging = true;
    const run = Promise.resolve()
      .then(() => merge())
      .finally(() => {
        this.idleMerging = false;
      });
    this.tail = this.tail.then(
      () => run.then(() => true, () => true),
      () => run.then(() => true, () => true),
    );
    return true;
  }

  enqueue(value: T, key?: string): Promise<boolean> {
    if (key !== undefined && this.pending?.key === key) {
      this.pending.value = value;
      return this.pending.promise;
    }
    this.queued += 1;
    const task: { value: T; key?: string; promise: Promise<boolean> } = {
      value,
      key,
      promise: this.tail
        .then(async () => {
          if (this.pending === task) this.pending = undefined;
          this.saving = true;
          this.consecutiveIdleMerges = 0;
          try {
            return await this.save(task.value);
          } finally {
            this.saving = false;
          }
        })
        .finally(() => {
          this.queued -= 1;
        }),
    };
    this.pending = key === undefined ? undefined : task;
    // A failure must not block the next explicit save or a project switch.
    this.tail = task.promise.catch(() => false);
    return task.promise;
  }

  wait() {
    return this.tail;
  }
}
