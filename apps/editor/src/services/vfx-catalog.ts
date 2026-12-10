export interface VfxCatalogEntry { name: string; path: string; hasGraph: boolean; unreadable?: boolean }

/** One editor page owns the selector projection; refresh after a disk change. */
export class VfxCatalog {
  private pending: Promise<readonly VfxCatalogEntry[]> | undefined;
  private entries: readonly VfxCatalogEntry[] | undefined;
  private readonly consumers = new Set<{ update(entries: readonly VfxCatalogEntry[]): void; fail(error: unknown): void }>();

  read(): Promise<readonly VfxCatalogEntry[]> { return this.pending ?? this.refresh(); }

  refresh(): Promise<readonly VfxCatalogEntry[]> {
    const pending = this.pending = fetch('/__fs/vfx-catalog', { cache: 'no-store' }).then(async response => {
      const result = await response.json() as { entries?: VfxCatalogEntry[]; error?: string };
      if (!response.ok || !result.entries) throw new Error(result.error ?? 'VFX 目录读取失败');
      return result.entries;
    });
    void pending.then(entries => {
      if (this.pending !== pending) return;
      this.entries = entries;
      for (const consumer of this.consumers) consumer.update(entries);
    }, error => {
      if (this.pending !== pending) return;
      this.pending = undefined;
      for (const consumer of this.consumers) consumer.fail(error);
    });
    return pending;
  }

  bind(select: HTMLSelectElement, status: HTMLElement, options: { path?: HTMLInputElement; graphs?: boolean; update?(): void } = {}): void {
    let diagnostic = '';
    const report = (message: string): void => {
      if (message || status.textContent === diagnostic) status.textContent = message;
      diagnostic = message;
    };
    const consumer = {
      update: (entries: readonly VfxCatalogEntry[]) => {
        const before = select.value;
        select.replaceChildren(...entries.filter(row => !options.graphs || row.hasGraph).map(row => new Option(row.name, row.path)));
        if (entries.some(row => row.path === before && (!options.graphs || row.hasGraph))) select.value = before;
        if (options.path && (!options.path.value || options.path.value === before)) options.path.value = select.value;
        const bad = entries.filter(row => row.unreadable);
        report(bad.length ? 'VFX 目录存在不可读资源：' + bad.map(row => row.name).join('、') : '');
        options.update?.();
      },
      fail: (error: unknown) => report(String(error)),
    };
    this.consumers.add(consumer);
    if (this.entries) consumer.update(this.entries);
    else void this.read();
  }
}
