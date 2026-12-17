import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { locateSymbolSnippet } from "./ro_inspect.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");

const VALID_EXPERTS = new Set([
  "chief-architect",
  "product-manager",
  "ai-researcher",
  "agent-engineer",
  "memory-engineer",
  "rag-engineer",
  "backend-engineer",
  "frontend-engineer",
  "eval-engineer",
  "independent-reviewer",
]);

const MAX_ENTRIES = 15;
const MAX_BYTES = 8192;

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!k?.startsWith("--") || v === undefined) {
      throw new Error(`Malformed CLI argument at '${k}'`);
    }
    out[k.slice(2)] = v;
  }
  return out;
}

function parsePlaybookEntries(markdown) {
  const parts = markdown.split(/(?=^### \[PB-[A-Z0-9-]+\])/m);
  const header = parts[0]?.startsWith("### [PB-") ? "" : parts.shift() || "";
  const entries = parts.map((raw) => {
    const idMatch = raw.match(/^### \[(PB-[A-Z0-9-]+)\]\s+\((P0|P1|P2)\)\s+([^\r\n]+)/);
    const anchorMatch = raw.match(/-\s+\*\*Anchor\*\*:\s+`([^`]+)`\s+@\s+`([A-Za-z0-9_$]+)`\s+\(sha256:`([a-f0-9]+)`\)/);
    return {
      id: idMatch ? idMatch[1] : "PB-UNKNOWN",
      tier: idMatch ? idMatch[2] : "P2",
      title: idMatch ? idMatch[3].trim() : "",
      file: anchorMatch ? anchorMatch[1] : "",
      symbol: anchorMatch ? anchorMatch[2] : "",
      hash: anchorMatch ? anchorMatch[3] : "",
      raw: raw.trim(),
    };
  });
  return { header: header.trimEnd(), entries };
}

function acquireLock(lockPath) {
  const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
  fs.writeFileSync(fd, `${process.pid}:${Date.now()}`);
  fs.closeSync(fd);
}

function main() {
  const args = parseArgs(process.argv);
  const repoRoot = args["repo-root"] ? path.resolve(args["repo-root"]) : DEFAULT_REPO_ROOT;
  const expert = args.expert;
  const tier = args.tier || "P1";
  const relFile = (args.file || "").replace(/\\/g, "/");
  const symbol = args.symbol || "";
  const title = (args.title || "").trim();
  const antiPattern = (args["anti-pattern"] || "").trim();
  const rule = (args.rule || "").trim();
  const verdictRef = (args["verdict-ref"] || "").trim();

  if (!VALID_EXPERTS.has(expert)) throw new Error(`Unknown expert '${expert}'`);
  if (!["P0", "P1", "P2"].includes(tier)) throw new Error(`Invalid tier '${tier}' (expected P0|P1|P2)`);
  if (!relFile || relFile.startsWith("..") || path.isAbsolute(relFile)) throw new Error("Invalid --file");
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol)) throw new Error(`Invalid identifier --symbol '${symbol}'`);
  if (!title || title.length > 90) throw new Error("--title is required and must be <= 90 chars");
  if (!antiPattern || Buffer.byteLength(antiPattern, "utf8") > 220) {
    throw new Error("--anti-pattern is required and must be <= 220 bytes");
  }
  if (!rule || Buffer.byteLength(rule, "utf8") > 340) {
    throw new Error("--rule is required and must be <= 340 bytes");
  }
  if (!verdictRef || /REJECTED/i.test(verdictRef) || !/^(?:APPROVED:|ADR-|EXP-|FAIL-)/i.test(verdictRef)) {
    throw new Error("--verdict-ref must cite an APPROVED Stage-7 receipt or ADR-/EXP-/FAIL- record ID");
  }

  const absSource = path.resolve(repoRoot, relFile);
  const loc = locateSymbolSnippet(absSource, symbol);
  if (!loc) {
    throw new Error(`AST/Declaration anchor verification failed: symbol '${symbol}' not found in '${relFile}'`);
  }

  const pbPath = path.join(repoRoot, "docs", "lab", "playbooks", `${expert}.md`);
  if (!fs.existsSync(pbPath)) throw new Error(`Playbook file missing: ${pbPath}`);
  const lockPath = `${pbPath}.lock`;

  acquireLock(lockPath);
  try {
    const currentMd = fs.readFileSync(pbPath, "utf8");
    const { header, entries } = parsePlaybookEntries(currentMd);

    const prefix = expert
      .split("-")
      .map((s) => s[0].toUpperCase())
      .join("");
    const existingIdx = entries.findIndex((e) => e.file === relFile && e.symbol === symbol);
    const nextNum =
      entries.reduce((mx, e) => {
        const m = e.id.match(/-(\d+)$/);
        return m ? Math.max(mx, Number.parseInt(m[1], 10)) : mx;
      }, 0) + 1;
    const entryId = existingIdx >= 0 ? entries[existingIdx].id : `PB-${prefix}-${String(nextNum).padStart(3, "0")}`;

    const formatted = [
      `### [${entryId}] (${tier}) ${title}`,
      `- **Anchor**: \`${relFile}\` @ \`${symbol}\` (sha256:\`${loc.snippetHash}\`)`,
      `- **Anti-Pattern**: ${antiPattern}`,
      `- **Rule**: ${rule}`,
      `- **Verified**: \`${verdictRef}\` (${new Date().toISOString().slice(0, 10)})`,
    ].join("\n");

    if (existingIdx >= 0) {
      entries[existingIdx] = { id: entryId, tier, title, file: relFile, symbol, hash: loc.snippetHash, raw: formatted };
    } else {
      entries.push({ id: entryId, tier, title, file: relFile, symbol, hash: loc.snippetHash, raw: formatted });
    }

    // Evict oldest P2 then P1 while preserving all P0 entries
    function evictOldestRolling() {
      const p2Idx = entries.findIndex((e) => e.tier === "P2");
      if (p2Idx !== -1) {
        entries.splice(p2Idx, 1);
        return true;
      }
      const p1Idx = entries.findIndex((e) => e.tier === "P1");
      if (p1Idx !== -1) {
        entries.splice(p1Idx, 1);
        return true;
      }
      return false;
    }

    while (entries.length > MAX_ENTRIES) {
      if (!evictOldestRolling()) {
        throw new Error(`Playbook capacity exceeded with ${entries.length} pinned P0 invariants (max ${MAX_ENTRIES})`);
      }
    }

    const assemble = () => `${header}\n\n${entries.map((e) => e.raw).join("\n\n")}\n`;
    while (Buffer.byteLength(assemble(), "utf8") > MAX_BYTES) {
      if (!evictOldestRolling()) {
        throw new Error(`Playbook byte cap (${MAX_BYTES} B) exceeded by pinned P0 invariants`);
      }
    }

    const finalMd = assemble();
    const tmpPath = `${pbPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, finalMd, "utf8");
    fs.renameSync(tmpPath, pbPath);
    console.log(
      JSON.stringify({
        ok: true,
        entryId,
        expert,
        anchor: `${relFile}@${symbol}`,
        snippet_sha256: loc.snippetHash,
        totalEntries: entries.length,
        totalBytes: Buffer.byteLength(finalMd, "utf8"),
      }),
    );
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

main();
