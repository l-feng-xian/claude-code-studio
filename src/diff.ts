export interface DiffOp {
  type: "add" | "del" | "ctx";
  text: string;
  oldNo?: number;
  newNo?: number;
}

export interface DiffResult {
  ops: DiffOp[];
  added: number;
  removed: number;
}

function splitLines(s: string): string[] {
  if (s === "") return [];
  const lines = s.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** LCS line diff with a hard size cap so huge files never stall the UI. */
export function computeLineDiff(oldText: string, newText: string, maxCells = 420_000): DiffResult {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (!a.length && !b.length) return { ops: [], added: 0, removed: 0 };

  if (a.length * b.length > maxCells) {
    const ops: DiffOp[] = [];
    a.forEach((text, i) => ops.push({ type: "del", text, oldNo: i + 1 }));
    b.forEach((text, i) => ops.push({ type: "add", text, newNo: i + 1 }));
    return { ops, added: b.length, removed: a.length };
  }

  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j]
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "ctx", text: a[i], oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      ops.push({ type: "del", text: a[i], oldNo: i + 1 });
      removed++;
      i++;
    } else {
      ops.push({ type: "add", text: b[j], newNo: j + 1 });
      added++;
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "del", text: a[i], oldNo: i + 1 });
    removed++;
    i++;
  }
  while (j < m) {
    ops.push({ type: "add", text: b[j], newNo: j + 1 });
    added++;
    j++;
  }
  return { ops, added, removed };
}

/** Collapse long unchanged stretches into a context window around changes. */
export function compactDiff(ops: DiffOp[], context = 3, maxOps = 600): { ops: DiffOp[]; hidden: number; omitted: number } {
  const keep = new Uint8Array(ops.length);
  ops.forEach((op, idx) => {
    if (op.type === "ctx") return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++) keep[k] = 1;
  });
  const out: DiffOp[] = [];
  let hidden = 0;
  let omitted = 0;
  let run = 0;
  for (let idx = 0; idx < ops.length; idx++) {
    if (!keep[idx]) {
      run++;
      continue;
    }
    if (run > 0) {
      hidden += run;
      if (out.length < maxOps) out.push({ type: "ctx", text: `… 省略 ${run} 行未修改内容` });
      run = 0;
    }
    if (out.length >= maxOps) {
      omitted++;
      continue;
    }
    out.push(ops[idx]);
  }
  if (run > 0) {
    hidden += run;
    if (out.length < maxOps) out.push({ type: "ctx", text: `… 省略 ${run} 行未修改内容` });
  }
  return { ops: out, hidden, omitted };
}
