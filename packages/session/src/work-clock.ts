export class WorkClock {
  private from = Date.now();
  private pausedAt?: number;

  pause(): void { this.pausedAt ??= Date.now(); }

  resume(): void {
    if (this.pausedAt === undefined) return;
    this.from += Date.now() - this.pausedAt;
    this.pausedAt = undefined;
  }

  get worked(): number { return (this.pausedAt ?? Date.now()) - this.from; }

  lap(): void { this.from += this.worked; }
}
