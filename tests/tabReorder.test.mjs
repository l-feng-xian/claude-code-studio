import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("dragging mixed tabs previews first, saves only on drop and leaves selection unchanged", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { state, buildPersisted } = await vite.ssrLoadModule("/src/state.ts");
  const { initTabReorder } = await vite.ssrLoadModule("/src/tabReorder.ts");
  const active = { kind: "session", id: "chat" };
  state.active = active;
  state.tabOrder = [active, { kind: "file", id: "file" }, { kind: "git", id: "git" }];

  // Simulate layout and pointer capture without a desktop WebView.
  let saves = 0;
  globalThis.window = Object.assign(new EventTarget(), {
    setTimeout: () => ++saves, clearTimeout() {},
  });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const strip = Object.assign(new EventTarget(), {
    scrollLeft: 0, classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ left: 0, right: 450, top: 0, bottom: 40 }),
    setPointerCapture() {}, hasPointerCapture: () => true, releasePointerCapture() {},
    insertBefore(node, next) {
      this.children.splice(this.children.indexOf(node), 1);
      this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
    },
  });
  strip.children = state.tabOrder.map(ref => ({
    dataset: { ...ref }, style: {},
    closest(selector) { return selector === ".tab" ? this : null; },
    get nextSibling() { return strip.children[strip.children.indexOf(this) + 1]; },
    getBoundingClientRect() {
      const left = strip.children.indexOf(this) * 150;
      return { left, right: left + 150, width: 150 };
    },
  }));
  strip.childElementCount = strip.children.length;
  const refresh = initTabReorder(strip);
  function pointer(type, x, y = 20) {
    const ev = Object.assign(new Event(type), {
      pointerId: 1, isPrimary: true, button: 0, clientX: x, clientY: y,
    });
    if (type === "pointerdown") {
      Object.defineProperty(ev, "target", { value: strip.children[Math.floor(x / 150)] });
      strip.dispatchEvent(ev);
    } else window.dispatchEvent(ev);
  }
  function verify(ids, count) {
    assert.deepEqual(strip.children.map(node => node.dataset.id), ids);
    assert.deepEqual(buildPersisted().tabOrder.map(ref => ref.id), ids);
    assert.equal(state.active, active);
    assert.equal(saves, count);
  }
  const initial = ["chat", "file", "git"];
  pointer("pointerdown", 75);
  pointer("pointermove", 78);
  pointer("pointerup", 78);
  verify(initial, 0);
  pointer("pointerdown", 375);
  pointer("pointermove", 75);
  assert.equal(strip.children[0].style.translate, "150px");
  verify(initial, 0);
  window.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  pointer("pointerup", 75);
  verify(initial, 0);
  assert.ok(strip.children.every(node => !node.style.translate));
  pointer("pointerdown", 75);
  pointer("pointermove", 375);
  pointer("pointerup", 375, 150);
  verify(initial, 0);
  pointer("pointerdown", 375);
  pointer("pointermove", 75);
  pointer("pointerup", 75);
  verify(["git", "chat", "file"], 1);
  pointer("pointerdown", 75);
  pointer("pointermove", 225);
  pointer("pointerup", 225);
  verify(["chat", "git", "file"], 2);
  pointer("pointerdown", 75);
  pointer("pointermove", 375);
  state.tabOrder.push({ kind: "session", id: "new" });
  assert.equal(refresh(), false);
  pointer("pointerup", 375);
  assert.equal(saves, 2);
  assert.deepEqual(state.tabOrder.map(ref => ref.id), ["chat", "git", "file", "new"]);
});
