/** A FIFO async mutex; not reentrant. */
export class AsyncLock {
  #held = false;
  readonly #waiters: (() => void)[] = [];

  /** Resolves with the release function once the lock is held. */
  async lock(): Promise<() => void> {
    if (!this.#held) {
      this.#held = true;
      return this.#releaser();
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
    return this.#releaser();
  }

  /** The release function, or null when the lock is held. */
  tryLock(): (() => void) | null {
    if (this.#held) return null;
    this.#held = true;
    return this.#releaser();
  }

  async run<T>(fn: () => T | Promise<T>): Promise<T> {
    const release = await this.lock();
    try {
      return await fn();
    } finally {
      release();
    }
  }

  #releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.#waiters.shift();
      if (next === undefined) this.#held = false;
      else next(); // the lock passes straight to the next waiter (held stays true)
    };
  }
}
