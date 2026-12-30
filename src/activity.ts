type Entry = { at: number; description: string };

// Only controlled descriptions and public identifiers. Never append exception or CLI text.
export class Activity {
  private running = new Set<Entry>();
  private events: Entry[] = [];
  record(description: string) {
    this.events.unshift({ at: Date.now(), description });
    this.events.length = Math.min(this.events.length, 100);
  }
  async run<T>(description: string, work: () => Promise<T>): Promise<T> {
    const task = { at: Date.now(), description };
    this.running.add(task);
    this.record("Inicio · " + description);
    try {
      const result = await work();
      this.record("Fin · " + description);
      return result;
    } catch (error) {
      this.record("Error · " + description);
      throw error;
    } finally {
      this.running.delete(task);
    }
  }
  snapshot() {
    return { running: [...this.running], events: [...this.events] };
  }
}
