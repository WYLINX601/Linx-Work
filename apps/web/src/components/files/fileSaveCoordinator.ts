import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export type FileSaveFlushOutcome = "saved" | "paused" | "unavailable";

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  readonly canPersist?: () => boolean;
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>>;
  readonly onPendingChange: (pending: boolean) => void;
  /** Return false when another editor has newer unsaved contents. */
  readonly onConfirmed: (contents: string, result: A) => boolean | void;
  /** Called for every write that does not succeed; the draft stays pending. */
  readonly onFailed?: (result: AtomCommandResult<A, E>) => void;
  /** Called with the attempted contents when a write fails, for revision conflict handling. */
  readonly onFailure?: (result: AtomCommandResult<A, E>, contents: string) => void;
  /** Called when a write pass ends with nothing further scheduled. */
  readonly onSettled?: () => void;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents = "";
  private latestRevision = 0;
  private confirmedRevision = 0;
  private lastChangeAt = 0;
  private saving = false;
  private disposed = false;
  private flushing = false;
  private pausedReason: string | null = null;
  private flushWaiters: Array<(outcome: FileSaveFlushOutcome) => void> = [];
  /** Set when the editor flushes or closes during a write, so a failed write of the newest draft is retried once. */
  private retryFailedWrite = false;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  change(contents: string): void {
    if (this.disposed) return;
    this.flushing = false;
    this.retryFailedWrite = false;
    this.latestContents = contents;
    this.latestRevision += 1;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    if (this.pausedReason === null) this.schedule(this.options.debounceMs);
  }

  /** The newest contents not yet written, which is the last write this coordinator will make. */
  get unconfirmedContents(): string | null {
    return this.latestRevision === this.confirmedRevision ? null : this.latestContents;
  }

  get isSaving(): boolean {
    return this.saving;
  }

  /** Stops autosave; a conflict pauses here so a retry cannot overwrite the disk revision. */
  pause(reason: string): void {
    if (this.disposed) return;
    this.pausedReason = reason;
    this.clearTimer();
    if (!this.saving) this.settle();
  }

  resume(): void {
    if (this.disposed || this.pausedReason === null) return;
    this.pausedReason = null;
    if (this.unconfirmedContents !== null && !this.saving) {
      this.schedule(this.options.debounceMs);
    }
  }

  /** Drops the pending draft without writing, for an explicit reload from disk. */
  discard(): void {
    this.confirmedRevision = this.latestRevision;
    this.options.onPendingChange(false);
    this.settle();
  }

  /**
   * Writes the newest draft now instead of after the debounce, then any draft queued behind it,
   * and resolves once the coordinator settles or pauses.
   */
  flush(): Promise<FileSaveFlushOutcome> {
    if (this.disposed) return Promise.resolve(this.outcome());
    this.clearTimer();
    const settled = new Promise<FileSaveFlushOutcome>((resolve) => {
      this.flushWaiters.push(resolve);
    });
    this.flushing = true;
    this.retryFailedWrite = this.saving;
    void this.persistLatest();
    return settled;
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.retryFailedWrite = this.saving;
    if (this.latestRevision > 0) void this.persistLatest();
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private outcome(): FileSaveFlushOutcome {
    if (this.pausedReason !== null) return "paused";
    return this.unconfirmedContents === null ? "saved" : "unavailable";
  }

  private async persistLatest(): Promise<void> {
    if (this.saving) return;
    if (
      this.pausedReason !== null ||
      this.latestRevision === this.confirmedRevision ||
      this.options.canPersist?.() === false
    ) {
      this.settle();
      return;
    }

    this.saving = true;
    const contents = this.latestContents;
    const revision = this.latestRevision;
    const result = await this.options.persist(contents);
    const succeeded = result._tag === "Success";
    let confirmed = false;
    if (succeeded) {
      this.confirmedRevision = revision;
      confirmed = this.options.onConfirmed(contents, result.value) !== false;
    } else {
      this.options.onFailed?.(result);
      this.options.onFailure?.(result, contents);
    }

    this.saving = false;
    const wroteLatest = revision === this.latestRevision;
    const retry = this.retryFailedWrite && !succeeded && wroteLatest;
    // Keep the retry for the newest draft when an older write finished first.
    if (wroteLatest) this.retryFailedWrite = false;
    if (wroteLatest && !retry) {
      if (confirmed) this.options.onPendingChange(false);
      this.settle();
      return;
    }

    const remainingDebounce = Math.max(
      0,
      this.options.debounceMs - (Date.now() - this.lastChangeAt),
    );
    if (this.disposed || this.flushing) {
      void this.persistLatest();
    } else if (this.pausedReason === null) {
      this.schedule(remainingDebounce);
    } else {
      this.settle();
    }
  }

  private settle(): void {
    this.flushing = false;
    this.retryFailedWrite = false;
    this.options.onSettled?.();
    const waiters = this.flushWaiters;
    this.flushWaiters = [];
    const outcome = this.outcome();
    for (const resolve of waiters) resolve(outcome);
  }
}
