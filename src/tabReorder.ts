import { scheduleSave, state } from "./state";

// Use pointer events so reordering stays local to the strip, independent of
// the desktop's native file drop handling. Only commit on pointerup.
export function initTabReorder(strip: HTMLElement): () => boolean {
  let refresh: (() => void) | undefined;
  let suppressClick = false;

  strip.addEventListener("click", ev => {
    if (suppressClick && ev.detail) {
      ev.preventDefault();
      ev.stopPropagation();
    }
  }, true);

  strip.addEventListener("pointerdown", down => {
    if (down.button !== 0 || !down.isPrimary || refresh) return;
    suppressClick = false;
    const target = down.target as Element;
    const tab = target.closest<HTMLElement>(".tab");
    if (!tab || target.closest(".tab-close") || strip.childElementCount < 2) return;

    const { pointerId, clientX: startX } = down;
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const order = state.tabOrder.slice();
    const from = order.findIndex(ref => ref.id === tab.dataset.id && ref.kind === tab.dataset.kind);
    if (from < 0 || order.length !== strip.childElementCount || strip.children[from] !== tab) return;
    const initialScroll = strip.scrollLeft;
    let x = startX;
    let to = from;
    let frame = 0;
    let dragging = false;
    let bounds: DOMRect;
    let slots: DOMRect[];

    const unchanged = () => order.length === state.tabOrder.length &&
      order.every((ref, i) => ref === state.tabOrder[i]);
    const item = (i: number) => strip.children[i] as HTMLElement;

    function shiftNeighbors(): void {
      for (let i = 0; i < slots.length; i++) {
        if (i === from) continue;
        const shift = i > from && i <= to ? -1 : i < from && i >= to ? 1 : 0;
        item(i).style.translate = shift ? `${shift * slots[from].width}px` : "";
      }
    }

    function preview(): void {
      const source = slots[from];
      const scroll = strip.scrollLeft - initialScroll;
      const left = scroll + Math.max(bounds.left, Math.min(source.left + x - startX, bounds.right - source.width));
      const center = left + source.width / 2;
      const previous = to;
      while (to < slots.length - 1 && center >= slots[to].right) to++;
      while (to > 0 && center < slots[to].left) to--;
      if (to !== previous) shiftNeighbors();
      item(from).style.translate = `${left - source.left}px`;
    }

    function scrollEdge(): void {
      frame = 0;
      const edge = 40;
      const speed = Math.min(0, x - bounds.left - edge) + Math.max(0, x - bounds.right + edge);
      if (!speed) return;
      const before = strip.scrollLeft;
      strip.scrollLeft += Math.sign(speed) * Math.min(18, Math.ceil(Math.abs(speed) / 2));
      if (before === strip.scrollLeft) return;
      frame = requestAnimationFrame(scrollEdge);
    }

    function finish(commit = false): void {
      listeners.abort();
      refresh = undefined;
      if (!dragging) return;
      cancelAnimationFrame(frame);
      if (strip.hasPointerCapture(pointerId)) strip.releasePointerCapture(pointerId);
      strip.classList.remove("reordering");
      for (const node of strip.children as HTMLCollectionOf<HTMLElement>) {
        node.style.translate = "";
        delete node.dataset.dragging;
      }
      if (!commit || !unchanged()) {
        strip.scrollLeft = initialScroll;
        return;
      }
      if (from === to) return;
      // Move the existing element with its listeners. Activation and the
      // session view are independent of the visual order.
      strip.insertBefore(item(from), from < to ? item(to).nextSibling : item(to));
      const [moved] = state.tabOrder.splice(from, 1);
      state.tabOrder.splice(to, 0, moved);
      scheduleSave();
    }

    const cancel = () => finish();
    refresh = () => {
      if (!unchanged()) return cancel();
      // A task may update the title or status and replace a node mid-drag.
      if (dragging) {
        item(from).dataset.dragging = "";
        shiftNeighbors();
        preview();
      }
    };
    window.addEventListener("pointermove", ev => {
      if (ev.pointerId !== pointerId) return;
      x = ev.clientX;
      if (!dragging) {
        if (Math.abs(x - startX) < 5) return;
        if (!unchanged()) return cancel();
        strip.setPointerCapture(pointerId);
        bounds = strip.getBoundingClientRect();
        slots = Array.from(strip.children, node => node.getBoundingClientRect());
        strip.addEventListener("scroll", preview, options);
        dragging = suppressClick = true;
        strip.classList.add("reordering");
        item(from).dataset.dragging = "";
      }
      preview();
      if (!frame) frame = requestAnimationFrame(scrollEdge);
    }, options);
    window.addEventListener("pointerup", ev => {
      if (ev.pointerId !== pointerId) return;
      if (!dragging || ev.clientY < bounds.top - 20 || ev.clientY > bounds.bottom + 20) return cancel();
      x = ev.clientX;
      preview();
      finish(true);
    }, options);
    window.addEventListener("pointercancel", ev => {
      if (ev.pointerId === pointerId) cancel();
    }, options);
    strip.addEventListener("lostpointercapture", ev => {
      if (ev.target === strip && ev.pointerId === pointerId) cancel();
    }, options);
    window.addEventListener("blur", cancel, options);
    window.addEventListener("resize", cancel, options);
    window.addEventListener("keydown", ev => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      }
    }, { ...options, capture: true });
  });

  return () => {
    refresh?.();
    return !!refresh;
  };
}
