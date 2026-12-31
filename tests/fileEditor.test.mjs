import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "vite";

test("dotenv editing is limited to text previews and preserves the file format", async t => {
  const vite = await createServer({
    configFile: false, server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  const { editorLabel, startEdit, serializeEdit } = await vite.ssrLoadModule("/src/fileEditor.ts");
  for (const name of [".env", ".ENV", ".env.local", ".env.example", ".env.production.local"]) {
    assert.equal(editorLabel({ name, kind: "code" }), ".env");
  }
  for (const name of [".environment", ".envrc", "settings.txt", "config.json"]) {
    assert.equal(editorLabel({ name, kind: "code" }), undefined);
  }
  assert.equal(editorLabel({ name: ".env.local", kind: "binary" }), undefined);
  assert.equal(editorLabel({ name: ".env", kind: "code", lossy: true }), undefined);
  assert.equal(editorLabel({ name: ".env", kind: "code", text: "A\0B" }), undefined);
  assert.equal(editorLabel({ name: "notes.md", kind: "markdown" }), "Markdown");

  for (const input of ["", "KEY=1", "# 注释\nKEY=1\n", "\uFEFF# 注释\r\nKEY=1\r\n", "A='x=y'\r\nKEY=1"]) {
    const { original, draft } = startEdit(input);
    assert.equal(original, draft);
    assert.doesNotMatch(draft, /\r|\uFEFF/);
    assert.equal(serializeEdit(input, draft), input);
    assert.equal(serializeEdit(input, draft.replace("KEY=1", "KEY=2")), input.replace("KEY=1", "KEY=2"));
  }
});
