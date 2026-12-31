import { toast } from "./state";
import type { FilePreviewData } from "./types";
import { confirmDialog } from "./ui";

export function editorLabel(data: FilePreviewData): string | undefined {
  if (data.lossy || data.text?.includes("\0")) return;
  if (data.kind === "markdown") return "Markdown";
  if ((data.kind === "code" || data.kind === "text") && /^\.env(?:\..+)?$/i.test(data.name)) return ".env";
}

// Keep drafts separate from FileTab: tabs are persisted to state.json.
export interface FileEdit {
  original: string;
  draft: string;
  saving: boolean;
}

export const fileEdits = new Map<string, FileEdit>();

export function startEdit(text: string): FileEdit {
  // A textarea normalizes CRLF to LF. Keep the BOM outside the editable text.
  const original = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  return { original, draft: original, saving: false };
}

export function serializeEdit(text: string, draft: string): string {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const eol = text.match(/\r\n?|\n/)?.[0] ?? "\n";
  return bom + (eol === "\n" ? draft : draft.replaceAll("\n", eol));
}

export async function confirmDiscardEdits(ids: Iterable<string> = fileEdits.keys()): Promise<boolean> {
  let dirty = 0;
  for (const id of ids) {
    const edit = fileEdits.get(id);
    if (!edit) continue;
    if (edit.saving) {
      toast("文件正在保存，请稍后再试");
      return false;
    }
    if (edit.draft !== edit.original) dirty++;
  }
  if (!dirty) return true;
  return confirmDialog({
    title: "放弃修改？",
    message: `有 ${dirty} 个文件尚未保存，确定要放弃修改吗？`,
    confirmText: "放弃修改",
    danger: true,
  });
}
