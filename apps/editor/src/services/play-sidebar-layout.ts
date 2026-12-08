/** Play 的宽画布会隐藏两侧作者表单。暂存原节点，避免浏览器在战斗时遍历几千个不可见控件。 */
export class PlaySidebarLayout {
  private readonly panels: { element: HTMLElement; anchor: Comment }[];
  private readonly scrollAreas: HTMLElement[];
  private saved: { scroll: number[]; focus: HTMLElement | null } | null = null;
  private parked = false;

  constructor(left: HTMLElement, inspector: HTMLElement) {
    this.panels = [left, inspector].map(element => ({ element, anchor: document.createComment(element.id) }));
    this.scrollAreas = [left, ...inspector.querySelectorAll<HTMLElement>('.insp-pane')];
  }

  get suspended(): boolean { return this.parked; }

  sync(playing: boolean, suspend: boolean): void {
    if (playing && !this.saved) {
      const active = document.activeElement;
      this.saved = {
        scroll: this.scrollAreas.map(area => area.scrollTop),
        focus: active instanceof HTMLElement && this.panels.some(({ element }) => element.contains(active)) ? active : null,
      };
    }

    const park = playing && suspend;
    if (park !== this.parked) {
      for (const { element, anchor } of this.panels) {
        if (park) element.replaceWith(anchor);
        else anchor.replaceWith(element);
      }
      this.parked = park;
    }

    if (!playing && this.saved) {
      const { scroll, focus } = this.saved;
      this.saved = null;
      this.scrollAreas.forEach((area, i) => { if (scroll[i]) area.scrollTop = scroll[i]!; });
      if (focus?.isConnected && document.activeElement === document.body) focus.focus({ preventScroll: true });
    }
  }
}
