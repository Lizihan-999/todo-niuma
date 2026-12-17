import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".turbo",
  ".vercel",
  "dist",
  "build",
  "playwright-report",
  "test-results",
]);

function isBlockedPath(relPosix) {
  const low = relPosix.toLowerCase();
  const base = path.posix.basename(low);
  if (low === "backend/data" || low.startsWith("backend/data/")) return true;
  if (low === ".vercel" || low.startsWith(".vercel/")) return true;
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example") || base.endsWith(".env")) return true;
  if (
    base === "private.key" ||
    /^private\..*\.key$/.test(base) ||
    base.endsWith(".key") ||
    base.endsWith(".pem") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base === ".npmrc" ||
    base === ".review-diff.txt" ||
    base.endsWith(".log")
  ) {
    return true;
  }
  return false;
}

function resolveSafeRepoTarget(relArg = ".") {
  const target = path.resolve(REPO_ROOT, relArg);
  let realRepo = REPO_ROOT;
  try {
    realRepo = fs.realpathSync.native(REPO_ROOT);
  } catch {}
  let realTarget = target;
  if (fs.existsSync(target)) {
    try {
      realTarget = fs.realpathSync.native(target);
    } catch {}
  }
  const rel = path.relative(realRepo, realTarget).replace(/\\/g, "/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Target outside repository root: ${relArg}`);
  }
  if (rel && isBlockedPath(rel)) {
    throw new Error(`Target path is protected by secret firewall: ${rel}`);
  }
  return { abs: realTarget, rel: rel || "." };
}

function buildSanitizedEnv() {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      /^(?:DATABASE_URL|PLAN_TEST_DATABASE_URL|POSTGRES_.*|NEON_.*|DASHSCOPE_.*|OPENAI_.*|GEMINI_API_KEY|ANTHROPIC_.*|WX_.*|JWT_.*|.*_SECRET|.*_TOKEN|.*_API_KEY|.*_PASSWORD)$/i.test(
        k,
      )
    ) {
      continue;
    }
    clean[k] = v;
  }
  clean.COREPACK_ENABLE_DOWNLOAD_PROMPT = "0";
  clean.CI = "1";
  return clean;
}

function cmdTree(relDir = ".", maxDepthStr = "4") {
  const { abs } = resolveSafeRepoTarget(relDir);
  const maxDepth = Math.min(Math.max(Number.parseInt(maxDepthStr, 10) || 4, 1), 6);
  const lines = [];
  function walk(dir, depth) {
    if (depth > maxDepth || lines.length >= 400) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (isBlockedPath(rel)) continue;
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        lines.push(`${"  ".repeat(depth - 1)}[DIR]  ${rel}/`);
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        const st = fs.statSync(full);
        lines.push(`${"  ".repeat(depth - 1)}[FILE] ${rel} (${st.size} B)`);
      }
    }
  }
  walk(abs, 1);
  console.log(lines.join("\n"));
}

function cmdGrep(pattern, relDir = ".") {
  if (!pattern) throw new Error("Usage: ro_inspect.mjs grep <pattern> [relDir]");
  const { abs } = resolveSafeRepoTarget(relDir);
  let regex;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  }
  const hits = [];
  function walk(dir) {
    if (hits.length >= 150) return;
    const stDir = fs.statSync(dir);
    if (stDir.isFile()) {
      scanFile(dir);
      return;
    }
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(ent.name) || ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/");
      if (isBlockedPath(rel)) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) scanFile(full, rel);
      if (hits.length >= 150) break;
    }
  }
  function scanFile(full, rel = path.relative(REPO_ROOT, full).replace(/\\/g, "/")) {
    const st = fs.statSync(full);
    if (st.size > 512 * 1024) return;
    const text = fs.readFileSync(full, "utf8");
    if (text.includes("\0")) return;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (regex.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 180)}`);
        if (hits.length >= 150) break;
      }
    }
  }
  walk(abs);
  console.log(hits.length > 0 ? hits.join("\n") : "(0 matches)");
}

function cmdGitDiff() {
  const env = buildSanitizedEnv();
  const statusOut = execFileSync("git", ["status", "--porcelain"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  const safeStatusLines = statusOut
    .split(/\r?\n/)
    .filter((l) => l.trim() && !isBlockedPath(l.slice(3).trim().replace(/^"+|"+$/g, "")));
  const diffStat = execFileSync("git", ["diff", "--stat", "--", ".", ":!.env*", ":!*.key", ":!backend/data"], {
    cwd: REPO_ROOT,
    env,
    encoding: "utf8",
  });
  console.log("=== GIT STATUS (FILTERED) ===");
  console.log(safeStatusLines.join("\n") || "(clean working tree)");
  console.log("=== GIT DIFF STAT ===");
  console.log(diffStat.trim() || "(no tracked file diffs)");
}

function computeNormalizedSnippetHash(textSlice) {
  const normalized = textSlice.replace(/\s+/g, " ").trim();
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

export function locateSymbolSnippet(absFile, symbol) {
  if (!fs.existsSync(absFile)) return null;
  const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const declRe = new RegExp(
    `(?:^|\\b)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?(?:function|class|const|let|var|type|interface|enum)\\s+${escaped}\\b|\\b${escaped}\\s*\\([^)]*\\)\\s*(?::\\s*[^={]+)?\\{`,
  );
  let startIdx = lines.findIndex((l) => declRe.test(l));
  if (startIdx === -1) return null;
  const windowLines = lines.slice(startIdx, Math.min(startIdx + 35, lines.length));
  return {
    startLine: startIdx + 1,
    endLine: startIdx + windowLines.length,
    snippetHash: computeNormalizedSnippetHash(windowLines.join("\n")),
  };
}

function cmdVerifyPlaybooks() {
  const pbDir = path.join(REPO_ROOT, "docs", "lab", "playbooks");
  if (!fs.existsSync(pbDir)) {
    console.log("PLAYBOOKS_DIR_MISSING");
    return;
  }
  const files = fs.readdirSync(pbDir).filter((f) => f.endsWith(".md")).sort();
  const report = [];
  for (const f of files) {
    const content = fs.readFileSync(path.join(pbDir, f), "utf8");
    const entryRe = /###\s+\[(PB-[A-Z0-9-]+)\].*?\r?\n-\s+\*\*Anchor\*\*:\s+`([^`]+)`\s+@\s+`([A-Za-z0-9_$]+)`\s+\(sha256:`([a-f0-9]+)`\)/g;
    let m;
    let total = 0;
    let stale = 0;
    while ((m = entryRe.exec(content)) !== null) {
      total++;
      const [, id, relFile, sym, recordedHash] = m;
      if (isBlockedPath(relFile)) {
        stale++;
        report.push(`STALE_BLOCKED ${f} ${id} ${relFile}`);
        continue;
      }
      const loc = locateSymbolSnippet(path.join(REPO_ROOT, relFile), sym);
      if (!loc || loc.snippetHash !== recordedHash) {
        stale++;
        report.push(`STALE_ANCHOR ${f} ${id} ${relFile}@${sym} expected=${recordedHash} actual=${loc ? loc.snippetHash : "MISSING"}`);
      }
    }
    report.push(`OK_SUMMARY ${f} entries=${total} stale=${stale} bytes=${Buffer.byteLength(content, "utf8")}`);
  }
  console.log(report.join("\n"));
}

function cmdVerifyGate(scope = "quick") {
  const env = buildSanitizedEnv();
  const checks = [
    { name: "typecheck", bin: "corepack", args: ["pnpm", "typecheck"] },
    { name: "arch:circular", bin: "corepack", args: ["pnpm", "arch:circular"] },
  ];
  if (scope === "full") {
    checks.push({ name: "lint", bin: "corepack", args: ["pnpm", "lint"] });
    checks.push({ name: "test", bin: "corepack", args: ["pnpm", "test"] });
  }
  const results = [];
  for (const c of checks) {
    try {
      const out = execFileSync(c.bin, c.args, {
        cwd: REPO_ROOT,
        env,
        encoding: "utf8",
        shell: process.platform === "win32",
        timeout: 180000,
      });
      results.push({ check: c.name, ok: true, tail: out.trim().slice(-300) });
    } catch (e) {
      results.push({
        check: c.name,
        ok: false,
        exitCode: e.status ?? 1,
        tail: String(e.stdout || e.stderr || e.message).slice(-500),
      });
    }
  }
  const statusOut = execFileSync("git", ["status", "--porcelain"], { cwd: REPO_ROOT, env, encoding: "utf8" });
  const payload = {
    timestamp: new Date().toISOString(),
    scope,
    allPassed: results.every((r) => r.ok),
    gitStatusLines: statusOut.split(/\r?\n/).filter(Boolean).length,
    results,
  };
  const receiptHash = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const outObj = { ...payload, receipt_sha256: receiptHash };
  const receiptPath = path.join(os.tmpdir(), "todo-app-stage7-verify-receipt.json");
  fs.writeFileSync(receiptPath, JSON.stringify(outObj, null, 2), "utf8");
  console.log(JSON.stringify(outObj, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const sub = process.argv[2];
  if (sub === "tree") cmdTree(process.argv[3], process.argv[4]);
  else if (sub === "grep") cmdGrep(process.argv[3], process.argv[4]);
  else if (sub === "git-diff") cmdGitDiff();
  else if (sub === "verify-playbooks") cmdVerifyPlaybooks();
  else if (sub === "verify-gate") cmdVerifyGate(process.argv[3]);
  else {
    console.error("Usage: ro_inspect.mjs <tree|grep|git-diff|verify-playbooks|verify-gate>");
    process.exit(1);
  }
}
