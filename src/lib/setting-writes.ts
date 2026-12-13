import type { SearchProvider } from "./types.js";

export type Setting = SearchProvider | "model";

// The native store has one write slot. Debounce each field independently, and
// discard a superseded acknowledgement even if the write has already started.
export class SettingWrites {
  private readonly queued = new Map<Setting, ReturnType<typeof setTimeout>>();
  private readonly revisions = new Map<Setting, symbol>();
  private writing: Promise<void> | null = null;

  constructor(
    private readonly save: (field: Setting) => Promise<() => void>,
    private readonly finished: (field: Setting, error?: unknown) => void,
  ) {}

  schedule(field: Setting, immediate: boolean): Promise<void> {
    clearTimeout(this.queued.get(field));
    this.revisions.set(field, Symbol());
    if (immediate) return this.start(field);
    this.queued.set(
      field,
      setTimeout(() => void this.start(field), 400),
    );
    return Promise.resolve();
  }

  flush(): Promise<void> | null {
    for (const field of this.queued.keys()) void this.start(field);
    return this.writing;
  }

  private start(field: Setting): Promise<void> {
    clearTimeout(this.queued.get(field));
    this.queued.delete(field);
    const revision = this.revisions.get(field);
    const current = () => this.revisions.get(field) === revision;
    const write = async () => {
      if (!current()) return;
      try {
        const accept = await this.save(field);
        if (!current()) return;
        accept();
        this.finished(field);
      } catch (error) {
        if (current()) this.finished(field, error);
      }
    };
    const result = this.writing ? this.writing.then(write) : write();
    this.writing = result;
    void result.then(() => {
      if (this.writing === result) this.writing = null;
    });
    return result;
  }
}
