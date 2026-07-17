export class LifecycleGuard {
  private generation = 0;
  private active = false;

  public begin(): number {
    this.generation += 1;
    this.active = true;
    return this.generation;
  }

  public stop(): void {
    this.generation += 1;
    this.active = false;
  }

  public isCurrent(generation: number): boolean {
    return this.active && generation === this.generation;
  }
}
