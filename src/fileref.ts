import { api } from "./backend";
import { activeSessionTab, isWindowsPath, joinPath, normalizePath, peekRuntime, projectById, sessionCwd, toForward } from "./state";

/* ------------------------------------------------------------------
   Resolving file references written in a chat reply
   ------------------------------------------------------------------
   Claude often links files relative to the repository it is working in
   (`kappflow/evidence/x.png`), while the session's working directory is a
   folder above it (`D:\work`). Taken against the working directory alone the
   link points at a file that does not exist. A reference is therefore tried:
     1. against the working directory,
     2. against a folder Claude read or edited in during the session,
     3. anywhere under the project, as a path ending with the reference.
   ------------------------------------------------------------------ */

export interface FileRefContext {
  /** The directory a relative reference is written against: the session's working directory. */
  base?: string;
  /** Project root, searched when nothing else matches. */
  projectPath?: string;
  /** Absolute paths Claude read or edited in this session, newest last. */
  recentFiles?: string[];
}

export type FileRefResult = { path: string } | { choices: string[] } | null;

function isAbsolute(ref: string): boolean {
  return isWindowsPath(ref) || ref.startsWith("/") || ref.startsWith("\\\\");
}

function parentDir(path: string): string {
  const f = toForward(path).replace(/\/+$/, "").replace(/^[a-zA-Z]:/, (m) => m.toUpperCase());
  const i = f.lastIndexOf("/");
  if (i < 0) return "";
  if (i === 2 && /^[A-Z]:\//.test(f)) return f.slice(0, 3);
  return f.slice(0, i);
}

/** True when `path` ends with `suffix`, whole segments only (case-insensitive: Windows). */
function endsWithSegments(path: string, suffix: string): boolean {
  const p = path.replace(/\/+$/, "").toLowerCase();
  const s = suffix.replace(/^\/+|\/+$/g, "").toLowerCase();
  return !!s && (p === s || p.endsWith(`/${s}`));
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export async function resolveFileRef(ref: string, ctx: FileRefContext): Promise<FileRefResult> {
  const raw = ref.trim();
  if (!raw) return null;
  if (isAbsolute(raw)) return { path: normalizePath(raw) };

  // Resolves "./" and ".." textually; the reference stays relative.
  const refNorm = toForward(normalizePath(raw));
  if (!refNorm || isAbsolute(refNorm)) return null;
  // A reference that climbs out of its folder ("../x") can only mean the folder it was written against.
  const climbs = refNorm === ".." || refNorm.startsWith("../");
  const slash = refNorm.lastIndexOf("/");
  const refDir = slash >= 0 ? refNorm.slice(0, slash) : "";
  const refName = slash >= 0 ? refNorm.slice(slash + 1) : refNorm;
  if (!refName) return null;

  const candidates: string[] = [];
  const push = (p: string) => {
    const n = normalizePath(p);
    if (!candidates.some((c) => sameName(c, n))) candidates.push(n);
  };

  // 1. Against the working directory.
  if (ctx.base) push(joinPath(ctx.base, refNorm));

  // 2. Against a folder Claude worked in: `…/sk-mes/kappflow/evidence/x.md` was written
  //    this session, so `evidence/y.png` resolves beside it and `kappflow/evidence/y.png`
  //    against `…/sk-mes`.
  const recent = climbs ? [] : ctx.recentFiles || [];
  for (let i = recent.length - 1; i >= 0; i--) {
    const file = recent[i];
    if (!isAbsolute(file)) continue;
    const dir = parentDir(file);
    if (!dir) continue;
    if (refDir) {
      if (endsWithSegments(dir, refDir)) push(joinPath(dir.slice(0, dir.length - refDir.length), refNorm));
    } else if (sameName(file.replace(/\\/g, "/").split("/").pop() || "", refName)) {
      push(file);
    }
  }

  let flags: boolean[] = [];
  try {
    flags = await api.pathsExist(candidates);
  } catch {
    flags = [];
  }
  const hit = flags.findIndex(Boolean);
  if (hit >= 0) return { path: candidates[hit] };

  // 3. Under the project: prefer a path that ends with the whole reference,
  //    then (for a bare file name) any file with that name.
  const root = ctx.projectPath || ctx.base;
  if (climbs || !root) return null;
  let rels: string[] = [];
  try {
    rels = await api.searchFiles(root, refName, 80);
  } catch {
    rels = [];
  }
  const exact: string[] = [];
  const byName: string[] = [];
  for (const rel of rels) {
    const r = toForward(rel);
    if (refDir ? endsWithSegments(r, refNorm) : sameName(r.split("/").pop() || "", refName)) exact.push(r);
    else byName.push(r);
  }
  const toAbs = (rel: string) => joinPath(root, rel);
  if (exact.length) return exact.length === 1 ? { path: toAbs(exact[0]) } : { choices: exact.map(toAbs) };
  if (!refDir && byName.length) return byName.length === 1 ? { path: toAbs(byName[0]) } : { choices: byName.map(toAbs) };
  return null;
}

/**
 * Where to resolve a reference written in the open session's transcript. When the
 * active tab is a preview there is no session: only the document's own folder counts.
 */
export function sessionRefContext(base?: string): FileRefContext {
  const tab = activeSessionTab();
  if (!tab) return { base };
  const project = projectById(tab.projectId);
  return {
    base: sessionCwd(tab) || project?.path,
    projectPath: project?.path,
    recentFiles: peekRuntime(tab.id)?.recentFiles,
  };
}
