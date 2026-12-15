import path from "node:path";

export interface Guarded {
  kind: "commit" | "push" | "pr";
  cwd: string;
  remoteName?: string;
  remoteUrl?: string;
  ghRepo?: string;
  emailOverride?: string;
}

/** Split into segments of tokens. Separators are only recognised outside quotes. */
function tokenize(input: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let cur = "";
  let has = false;
  let quoted = false;
  let skipNext = false;
  const pending: { delim: string; strip: boolean }[] = [];
  const endToken = () => {
    if (has) {
      if (!quoted && /^(\d*|&)(>>?|<)$/.test(cur)) skipNext = true; // lone redirect operator: drop its target too
      else if (!quoted && /^(\d*|&)(>>?|<)/.test(cur)) { /* fused redirect, e.g. 2>&1 */ }
      else if (skipNext) skipNext = false;
      else tokens.push(cur);
    }
    cur = ""; has = false; quoted = false;
  };
  const endSeg = () => { endToken(); skipNext = false; if (tokens.length) segments.push(tokens); tokens = []; };
  let i = 0;
  while (i < input.length) {
    const c = input[i];
    if (c === "<" && input[i + 1] === "<" && input[i + 2] !== "<" && input[i + 2] !== "(") {
      endToken();
      i += 2;
      let strip = false;
      if (input[i] === "-") { strip = true; i++; }
      while (input[i] === " " || input[i] === "\t") i++;
      let delim = "";
      if (input[i] === "'" || input[i] === '"') {
        const q = input[i++];
        while (i < input.length && input[i] !== q) delim += input[i++];
        i++;
      } else {
        while (i < input.length && !/[\s;|&<>()]/.test(input[i])) delim += input[i++];
      }
      if (delim) pending.push({ delim, strip });
    } else if (c === "\n" && pending.length) {
      endSeg();
      i++;
      for (const h of pending) {
        while (i < input.length) {
          let end = input.indexOf("\n", i);
          if (end < 0) end = input.length;
          let line = input.slice(i, end);
          i = Math.min(end + 1, input.length);
          if (line.endsWith("\r")) line = line.slice(0, -1);
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim) break;
        }
      }
      pending.length = 0;
    } else if (c === "&" && (input[i + 1] === ">" || (has && (input[i - 1] === ">" || input[i - 1] === "<")))) {
      cur += c; has = true; i++;
    } else if (c === "'") {
      has = true; quoted = true; i++;
      while (i < input.length && input[i] !== "'") cur += input[i++];
      i++;
    } else if (c === '"') {
      has = true; quoted = true; i++;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === "\\" && i + 1 < input.length && '"\\$`'.includes(input[i + 1])) { cur += input[i + 1]; i += 2; }
        else cur += input[i++];
      }
      i++;
    } else if (c === "\\" && i + 1 < input.length && " \"'\n".includes(input[i + 1])) {
      if (input[i + 1] !== "\n") { cur += input[i + 1]; has = true; }
      i += 2;
    } else if (c === " " || c === "\t" || c === "\r") {
      endToken(); i++;
    } else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      endSeg();
      i++;
      if ((c === "|" || c === "&") && input[i] === c) i++;
    } else {
      cur += c; has = true; i++;
    }
  }
  endSeg();
  return segments;
}

function baseName(cmd: string): string {
  return cmd.split(/[\\/]/).pop()!.toLowerCase();
}
const isGit = (cmd: string) => ["git", "git.exe"].includes(baseName(cmd));
const isGh = (cmd: string) => ["gh", "gh.exe"].includes(baseName(cmd));

const PUSH_VALUE_OPTS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function isUrlLike(s: string): boolean {
  if (s.includes("://") || s.includes("@")) return true;
  const colon = s.indexOf(":");
  if (colon < 0) return false;
  const slash = s.search(/[\\/]/);
  return slash < 0 || colon < slash;
}

function expandTilde(p: string, home?: string): string {
  if (!home) return p;
  if (p === "~") return home;
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
  return p;
}

export function parseCommand(command: string, baseCwd: string, home?: string): Guarded[] {
  const out: Guarded[] = [];
  let cwd = baseCwd;
  for (const seg of tokenize(command)) {
    let i = 0;
    let emailOverride: string | undefined;
    let ghRepoEnv: string | undefined;
    let unsupportedPrefix = false;

    // Unwrap leading assignments and command/env utility prefixes.
    while (i < seg.length) {
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(seg[i])) {
        const eq = seg[i].indexOf("=");
        if (seg[i].slice(0, eq) === "GIT_AUTHOR_EMAIL") {
          emailOverride = seg[i].slice(eq + 1);
        } else if (seg[i].slice(0, eq) === "GH_REPO") {
          ghRepoEnv = seg[i].slice(eq + 1) || undefined;
        }
        i++;
        continue;
      }

      if (seg[i] === "command") {
        i++;
        if (seg[i] === "-p") {
          i++;
        } else if (seg[i]?.startsWith("-")) {
          unsupportedPrefix = true;
          break;
        }
        continue;
      }

      if (seg[i] === "env") {
        i++;
        while (i < seg.length && seg[i].startsWith("-")) {
          const option = seg[i++];

          if (option === "--") break;

          // gh reads GH_REPO from the environment env hands it, so a cleared or
          // unset GH_REPO no longer picks the PR's repo.
          if (option === "-i" || option === "--ignore-environment") {
            ghRepoEnv = undefined;
            continue;
          }

          if (
            option === "-0" ||
            option === "--null" ||
            option === "-v" ||
            option === "--debug"
          ) {
            continue;
          }

          if (option === "-u" || option === "--unset") {
            if (i >= seg.length) {
              unsupportedPrefix = true;
              break;
            }
            if (seg[i] === "GH_REPO") ghRepoEnv = undefined;
            i++;
            continue;
          }

          if (option.startsWith("--unset=")) {
            if (option === "--unset=GH_REPO") ghRepoEnv = undefined;
            continue;
          }

          // Do not guess at options requiring shell-specific parsing.
          unsupportedPrefix = true;
          break;
        }

        if (unsupportedPrefix) break;
        continue;
      }

      break;
    }

    if (unsupportedPrefix) continue;
    const cmd = seg[i++];
    if (cmd === undefined) continue;

    if (cmd === "cd") {
      if (seg[i] === "/d") i++;
      if (seg[i] === "--") i++;
      const arg = seg[i];
      if (arg !== undefined && arg !== "-") cwd = path.resolve(cwd, expandTilde(arg, home));
      continue;
    }

    if (isGit(cmd)) {
      let segCwd = cwd;
      let skip = false;
      while (i < seg.length && seg[i].startsWith("-")) {
        const o = seg[i];
        if (o === "-C") {
          if (seg[i + 1] === undefined) { skip = true; break; }
          segCwd = path.resolve(segCwd, expandTilde(seg[i + 1], home)); i += 2;
        } else if (o === "-c") {
          const kv = seg[i + 1];
          if (kv === undefined) { skip = true; break; }
          const eq = kv.indexOf("=");
          if (eq > 0 && kv.slice(0, eq).toLowerCase() === "user.email") emailOverride = kv.slice(eq + 1);
          i += 2;
        } else if (/^--(git-dir|work-tree)(=|$)/.test(o)) {
          skip = true; break;
        } else i++;
      }
      if (skip) continue;
      const sub = seg[i++];
      if (sub === "commit") {
        // git uses --author last, so it wins over -c user.email and GIT_AUTHOR_EMAIL.
        for (let j = i; j < seg.length; j++) {
          const a = seg[j];
          if (a === "--") break;
          const value = a === "--author" ? seg[j + 1] : a.startsWith("--author=") ? a.slice(9) : undefined;
          if (value === undefined) continue;
          const m = /<([^<>]+)>/.exec(value);
          if (m) emailOverride = m[1];
        }
        const g: Guarded = { kind: "commit", cwd: segCwd };
        if (emailOverride !== undefined) g.emailOverride = emailOverride;
        out.push(g);
      } else if (sub === "push") {
        let remote: string | undefined;
        let repoOpt: string | undefined;
        let onlyPos = false;
        for (; i < seg.length; i++) {
          const a = seg[i];
          if (!onlyPos && a === "--") { onlyPos = true; continue; }
          if (!onlyPos && a.startsWith("-")) {
            if (a.startsWith("--repo=")) repoOpt = a.slice(7);
            else if (PUSH_VALUE_OPTS.has(a)) {
              if (a === "--repo") repoOpt = seg[i + 1];
              i++;
            }
            continue;
          }
          remote = a;
          break;
        }
        const target = repoOpt ?? remote;
        const g: Guarded = { kind: "push", cwd: segCwd };
        if (target !== undefined && target !== "") {
          if (isUrlLike(target)) g.remoteUrl = target; else g.remoteName = target;
        }
        if (emailOverride !== undefined) g.emailOverride = emailOverride;
        out.push(g);
      }
    } else if (isGh(cmd)) {
      if (seg[i] === "pr" && (seg[i + 1] === "create" || seg[i + 1] === "new")) {
        const g: Guarded = { kind: "pr", cwd };
        for (let j = i + 2; j < seg.length; j++) {
          const a = seg[j];
          if ((a === "-R" || a === "--repo") && seg[j + 1] !== undefined) { g.ghRepo = seg[j + 1]; break; }
          if (a.startsWith("--repo=")) { g.ghRepo = a.slice(7); break; }
          // Fused short flag: -Rcorp/app, or -R=corp/app as pflag also accepts.
          if (a.startsWith("-R") && a.length > 2) { g.ghRepo = a.slice(2).replace(/^=/, ""); break; }
        }
        if (g.ghRepo === undefined && ghRepoEnv !== undefined) g.ghRepo = ghRepoEnv;
        out.push(g);
      }
    }
  }
  return out;
}
