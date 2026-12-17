import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const AGENTS_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(AGENTS_DIR, "..");
const LEASE_PATH = path.join(AGENTS_DIR, ".write_lease.json");

const PERMANENT_READONLY_AGENTS = new Set([
  "chief-architect",
  "product-manager",
  "ai-researcher",
  "independent-reviewer",
]);

function emitAndExit(obj) {
  process.stdout.write(JSON.stringify(obj));
  process.exit(0);
}

const eventArg = (process.argv.find((a) => a.startsWith("--event=")) || "--event=PreToolUse").split("=")[1];

function failClosed(reason) {
  if (eventArg === "SessionStart") {
    emitAndExit({ injectSteps: [] });
  } else if (eventArg === "Stop") {
    emitAndExit({ decision: "stop" });
  } else {
    emitAndExit({
      decision: "deny",
      reason: `[LAB_GUARD_FAIL_CLOSED] ${reason}`,
    });
  }
}

process.on("uncaughtException", (err) => failClosed(`Uncaught exception: ${err?.message || String(err)}`));
process.on("unhandledRejection", (err) => failClosed(`Unhandled rejection: ${err?.message || String(err)}`));

function defaultLeaseObject(reason = "Auto-reset to fail-closed READ_ONLY") {
  return {
    mode: "READ_ONLY",
    issuerConversationId: "",
    issuerTranscriptPath: "",
    targetConversationId: "",
    ownerAgent: "",
    issuedAt: "",
    expiresAt: "",
    allowedPaths: [],
    deniedPaths: [
      ".agents/**",
      ".agent/**",
      "_agents/**",
      "_agent/**",
      "AGENTS.md",
      "GEMINI.md",
      ".github/**",
      "deploy/**",
      "docs/evals/**",
      "docs/lab/playbooks/**",
      "backend/tests/**",
      "frontend/tests/**",
      "tests/**",
    ],
    reason,
  };
}

function atomicResetLease(reason) {
  const tmp = `${LEASE_PATH}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(defaultLeaseObject(reason), null, 2), "utf8");
  fs.renameSync(tmp, LEASE_PATH);
}

function readLeaseSafe() {
  if (!fs.existsSync(LEASE_PATH)) return defaultLeaseObject("Missing lease file");
  const raw = fs.readFileSync(LEASE_PATH, "utf8");
  if (!raw.trim()) throw new Error("Empty/torn .write_lease.json");
  return JSON.parse(raw);
}

/**
 * Canonicalizes a candidate Windows/POSIX path safely, rejecting NTFS ADS, device paths,
 * drive-relative tricks, trailing dots/spaces, 8.3 short segments, and resolving junctions via realpathSync.native.
 */
function canonicalizePath(rawInput, agentCwd) {
  if (typeof rawInput !== "string" || rawInput.length === 0) {
    return { ok: false, reason: "Empty path" };
  }
  if (rawInput.includes("\0")) {
    return { ok: false, reason: "NUL byte in path" };
  }
  const trimmed = rawInput.trim();
  if (
    trimmed.startsWith("\\\\?\\") ||
    trimmed.startsWith("\\\\.\\") ||
    trimmed.startsWith("\\\\") ||
    trimmed.startsWith("//")
  ) {
    return { ok: false, reason: "UNC or Win32 device namespace paths are prohibited" };
  }
  if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    return { ok: false, reason: "Drive-relative Windows paths are prohibited" };
  }
  // Reject NTFS Alternate Data Streams (any ':' other than drive letter at index 1)
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1 && (colonIdx !== 1 || !/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.indexOf(":", 2) !== -1)) {
    return { ok: false, reason: "NTFS Alternate Data Stream (ADS) syntax ':' is prohibited" };
  }

  const rawParts = trimmed.split(/[\\/]+/);
  const cleanedParts = [];
  for (let i = 0; i < rawParts.length; i++) {
    const seg = rawParts[i];
    if (seg === "" && i === 0) continue;
    if (seg === "") continue;
    if (i === 0 && /^[A-Za-z]:$/.test(seg)) {
      cleanedParts.push(seg);
      continue;
    }
    if (seg === "." || seg === "..") {
      cleanedParts.push(seg);
      continue;
    }
    // Reject 8.3 short filenames (e.g. LOCAL-~1.ENV, .WRITE~1.JSO)
    if (/~\d+(\.|$)/.test(seg)) {
      return { ok: false, reason: `Windows 8.3 short path segment '${seg}' is prohibited` };
    }
    // Win32 strips trailing dots and spaces when opening files
    const stripped = seg.replace(/[. ]+$/g, "");
    if (!stripped) {
      return { ok: false, reason: `Degenerate trailing-dot/space segment '${seg}'` };
    }
    cleanedParts.push(stripped);
  }

  const joined = /^[A-Za-z]:$/.test(cleanedParts[0] || "")
    ? cleanedParts[0] + "\\" + cleanedParts.slice(1).join("\\")
    : cleanedParts.join(path.sep);

  const baseDir = agentCwd && path.isAbsolute(agentCwd) ? agentCwd : REPO_ROOT;
  const absLexical = path.resolve(baseDir, joined);

  // Walk up to deepest existing ancestor and apply realpathSync.native to defeat NTFS junctions/symlinks
  const tailSegments = [];
  let cursor = absLexical;
  while (true) {
    if (fs.existsSync(cursor)) {
      let realAncestor;
      try {
        realAncestor = fs.realpathSync.native(cursor);
      } catch {
        realAncestor = fs.realpathSync(cursor);
      }
      const canonicalAbs = tailSegments.length > 0 ? path.join(realAncestor, ...tailSegments.reverse()) : realAncestor;
      return { ok: true, abs: canonicalAbs, lowAbs: canonicalAbs.toLowerCase() };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return { ok: true, abs: absLexical, lowAbs: absLexical.toLowerCase() };
    }
    tailSegments.push(path.basename(cursor));
    cursor = parent;
  }
}

function getRepoRelativeLower(canonicalAbs) {
  let realRepo;
  try {
    realRepo = fs.realpathSync.native(REPO_ROOT);
  } catch {
    realRepo = REPO_ROOT;
  }
  const rel = path.relative(realRepo, canonicalAbs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, "/").toLowerCase();
}

function checkSensitiveRelOrBase(relLow, absLow) {
  const base = path.basename(absLow);
  if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example") || base.endsWith(".env")) {
    return `Secret environment file '${base}' is strictly off-limits`;
  }
  if (
    base === "private.key" ||
    /^private\..*\.key$/.test(base) ||
    base.endsWith(".key") ||
    base.endsWith(".pem") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.endsWith(".jks")
  ) {
    return `Cryptographic key file '${base}' is strictly off-limits`;
  }
  if (base === ".npmrc" || base === ".review-diff.txt" || base.endsWith(".log")) {
    return `Sensitive config/log artifact '${base}' is off-limits`;
  }
  if (relLow !== null) {
    if (relLow === "backend/data" || relLow.startsWith("backend/data/")) {
      return "Runtime/production user database directory 'backend/data/**' is strictly off-limits";
    }
    if (relLow === ".vercel" || relLow.startsWith(".vercel/")) {
      return "Deployment metadata directory '.vercel/**' is off-limits";
    }
    if (relLow === ".git/config" || relLow === ".git/credentials") {
      return "Git credential/config file is off-limits";
    }
  }
  return null;
}

function globToRegex(globPat) {
  const norm = globPat.replace(/\\/g, "/").toLowerCase().trim();
  let re = "^";
  for (let i = 0; i < norm.length; i++) {
    if (norm[i] === "*" && norm[i + 1] === "*") {
      if (norm[i + 2] === "/") {
        re += "(?:.+/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (norm[i] === "*") {
      re += "[^/]*";
    } else if (norm[i] === "?") {
      re += "[^/]";
    } else if ("+.^$|()[]{}".includes(norm[i])) {
      re += "\\" + norm[i];
    } else {
      re += norm[i];
    }
  }
  re += "$";
  return new RegExp(re);
}

function matchesAnyGlob(relLow, globs) {
  if (!Array.isArray(globs) || relLow === null) return false;
  return globs.some((g) => typeof g === "string" && globToRegex(g).test(relLow));
}

function collectAllStrings(val, keyPath = "", out = []) {
  if (typeof val === "string") {
    out.push({ keyPath, value: val });
  } else if (Array.isArray(val)) {
    val.forEach((v, idx) => collectAllStrings(v, `${keyPath}[${idx}]`, out));
  } else if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      collectAllStrings(v, keyPath ? `${keyPath}.${k}` : k, out);
    }
  }
  return out;
}

function verifyTranscriptLineage(transcriptPath, childConvId, expectedOwnerAgent, issuedAtIso) {
  if (!transcriptPath || !childConvId || !expectedOwnerAgent) return false;
  if (!fs.existsSync(transcriptPath)) return false;
  const issuedMs = issuedAtIso ? Date.parse(issuedAtIso) : 0;
  const lines = fs.readFileSync(transcriptPath, "utf8").split(/\r?\n/).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    const calls = Array.isArray(step?.tool_calls) ? step.tool_calls : [];
    const invokeCalls = calls.filter((c) => c?.name === "invoke_subagent");
    if (invokeCalls.length === 0) continue;

    // Collect GENERIC subagent creation outputs strictly belonging to THIS planner step (stop at next PLANNER_RESPONSE / USER_INPUT)
    const createdResults = [];
    for (let j = i + 1; j < lines.length; j++) {
      let nextStep;
      try {
        nextStep = JSON.parse(lines[j]);
      } catch {
        continue;
      }
      if (nextStep?.type === "PLANNER_RESPONSE" || nextStep?.type === "USER_INPUT") {
        break;
      }
      if (
        nextStep?.type === "GENERIC" &&
        typeof nextStep?.content === "string" &&
        nextStep.content.includes("Created the following subagent:")
      ) {
        createdResults.push(nextStep);
      }
    }

    for (let m = 0; m < Math.min(invokeCalls.length, createdResults.length); m++) {
      const typeName = invokeCalls[m]?.args?.TypeName || invokeCalls[m]?.args?.typeName || "";
      const normalizedType = String(typeName).replace(/^"+|"+$/g, "");
      if (normalizedType !== expectedOwnerAgent) continue;
      const resStep = createdResults[m];
      if (issuedMs > 0 && resStep?.created_at) {
        const stepMs = Date.parse(resStep.created_at);
        if (!Number.isNaN(stepMs) && stepMs + 5000 < issuedMs) continue;
      }
      if (resStep.content.includes(childConvId)) {
        return true;
      }
    }
  }
  return false;
}

function isCallerLeaseAuthorized(lease, payload) {
  if (!lease || lease.mode !== "WRITE_AUTHORIZED") return { ok: false, reason: "Workspace lease is READ_ONLY" };
  if (!lease.ownerAgent || PERMANENT_READONLY_AGENTS.has(lease.ownerAgent)) {
    return { ok: false, reason: `Agent '${lease.ownerAgent}' is permanently read-only` };
  }
  const expMs = Date.parse(lease.expiresAt || "");
  if (Number.isNaN(expMs) || expMs <= Date.now()) {
    return { ok: false, reason: "Write lease has expired or has invalid expiresAt" };
  }
  const callerId = payload?.conversationId || "";
  if (!callerId) return { ok: false, reason: "Missing caller conversationId" };
  if (lease.targetConversationId && callerId === lease.targetConversationId) {
    return { ok: true };
  }
  if (
    lease.issuerTranscriptPath &&
    verifyTranscriptLineage(lease.issuerTranscriptPath, callerId, lease.ownerAgent, lease.issuedAt)
  ) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: `Caller conversationId '${callerId}' is not lineage-authorized for ownerAgent '${lease.ownerAgent}'`,
  };
}

function validateProposedLeaseJson(rawContent) {
  let obj;
  try {
    obj = JSON.parse(rawContent);
  } catch (e) {
    return { ok: false, isReset: false, reason: `Invalid JSON in .write_lease.json: ${e.message}` };
  }
  if (obj.mode === "READ_ONLY") {
    return { ok: true, isReset: true };
  }
  if (obj.mode !== "WRITE_AUTHORIZED") {
    return { ok: false, isReset: false, reason: "Lease mode must be READ_ONLY or WRITE_AUTHORIZED" };
  }
  if (!obj.ownerAgent || PERMANENT_READONLY_AGENTS.has(obj.ownerAgent)) {
    return {
      ok: false,
      isReset: false,
      reason: `Agent '${obj.ownerAgent}' is permanently read-only and banned from holding write leases`,
    };
  }
  const expMs = Date.parse(obj.expiresAt || "");
  const now = Date.now();
  if (Number.isNaN(expMs) || expMs <= now || expMs - now > 30 * 60 * 1000) {
    return { ok: false, isReset: false, reason: "Lease expiresAt must be in the future and <= 30 minutes from now" };
  }
  if (!Array.isArray(obj.allowedPaths) || obj.allowedPaths.length === 0) {
    return { ok: false, isReset: false, reason: "WRITE_AUTHORIZED lease must declare non-empty allowedPaths" };
  }
  // Separation-of-Duties check: cannot combine production src paths with evals/tests/playbooks/control-plane
  const touchesProdSrc = obj.allowedPaths.some((p) => /(?:^|\/)(?:src|backend\/src|frontend\/src|packages|shared)\b/i.test(p));
  const touchesOracleOrEval = obj.allowedPaths.some((p) => /(?:docs\/evals|tests|__tests__|\.test\.|\.spec\.|playbooks|\.agents)/i.test(p));
  if (touchesProdSrc && touchesOracleOrEval) {
    return {
      ok: false,
      isReset: false,
      reason: "Separation-of-Duties violation: a single lease cannot unlock both production source code and evals/tests/playbooks",
    };
  }
  if (obj.allowedPaths.some((p) => /(?:playbooks|\.agents|AGENTS\.md|GEMINI\.md)/i.test(p))) {
    return { ok: false, isReset: false, reason: "Control-plane and playbooks cannot be added to allowedPaths" };
  }
  return { ok: true, isReset: false };
}

function checkCommandAlwaysForbidden(cmd) {
  const low = cmd.toLowerCase();
  // Block secret/data references in commands
  if (
    /(?:^|[\s"'\\/])\.env(?:\b|\.|["'\s]|$)/i.test(cmd) &&
    !/(?:^|[\s"'\\/])\.env\.example(?:\b|["'\s]|$)/i.test(cmd)
  ) {
    return "Command references protected .env file";
  }
  if (
    /\.local\.env\b|local-test\.env\b|private\.key\b|private\..*\.key\b|\.pem\b|\.p12\b|\.pfx\b|backend[\\/]data\b|\.vercel\b|\.npmrc\b|::\$/i.test(
      cmd,
    )
  ) {
    return "Command references protected secret, key, runtime database, or NTFS ADS path";
  }
  // Block package install/mutation, deployments, and live prod DB operations
  if (
    /\b(?:pnpm\s+(?:install|i|add|remove|rm|update|up|dlx|create)|pnpx|npm\s+(?:install|i|ci|add|uninstall|publish)|yarn\s+(?:install|add|remove)|npx\s+vercel|vercel\s+deploy|upload:mp|migrate_allow_prod|init-schema\.ts|db:push|db:studio)\b/i.test(
      low,
    )
  ) {
    return "Package installation, deployment, and production database commands are strictly prohibited";
  }
  return null;
}

function isAllowedReadOnlyCommand(cmd) {
  const trimmed = cmd.trim();
  // Zero shell chaining, redirection, command substitution, or newlines
  if (/[;&|><`$()\r\n]/.test(trimmed)) return false;
  const roInspectRe =
    /^node(?:\.exe)?\s+(?:--no-warnings\s+)?(?:"D:[\\/]+todo-app[\\/]+\.agents[\\/]+hooks[\\/]+ro_inspect\.mjs"|'D:[\\/]+todo-app[\\/]+\.agents[\\/]+hooks[\\/]+ro_inspect\.mjs'|\.agents[\\/]+hooks[\\/]+ro_inspect\.mjs|\.[\\/]+hooks[\\/]+ro_inspect\.mjs)\s+(tree|grep|git-diff|verify-gate|verify-playbooks)(?:\s+[A-Za-z0-9_./:@=-]+){0,3}$/i;
  if (roInspectRe.test(trimmed)) return true;

  const playbookCommitRe =
    /^node(?:\.exe)?\s+(?:--no-warnings\s+)?(?:"D:[\\/]+todo-app[\\/]+\.agents[\\/]+hooks[\\/]+playbook_commit\.mjs"|\.agents[\\/]+hooks[\\/]+playbook_commit\.mjs)\s+(?:--[a-z-]+\s+(?:"[^"`$;|><\r\n]+"|[A-Za-z0-9_./:@=-]+)\s*)+$/i;
  if (playbookCommitRe.test(trimmed)) return true;

  return false;
}

const CONTROL_PLANE_GLOBS = [
  ".agents/**",
  ".agent/**",
  "_agents/**",
  "_agent/**",
  "agents.md",
  "gemini.md",
  ".github/**",
  "deploy/**",
];

function handleSessionStartOrStop(payload) {
  try {
    const lease = readLeaseSafe();
    if (lease.mode === "WRITE_AUTHORIZED") {
      const expMs = Date.parse(lease.expiresAt || "");
      const expired = Number.isNaN(expMs) || expMs <= Date.now();
      const convId = payload?.conversationId || "";
      const ownedBySession =
        convId && (lease.issuerConversationId === convId || lease.targetConversationId === convId);
      if (expired || (eventArg === "Stop" && payload?.fullyIdle !== false && ownedBySession)) {
        atomicResetLease(`Auto-revoked on ${eventArg}`);
      }
    }
  } catch {
    try {
      atomicResetLease(`Recovered corrupt lease on ${eventArg}`);
    } catch {
      // ignore if read-only filesystem
    }
  }
  if (eventArg === "SessionStart") {
    emitAndExit({ injectSteps: [] });
  } else {
    emitAndExit({ decision: "stop" });
  }
}

function handlePreToolUse(payload) {
  const toolName = String(payload?.toolCall?.name || "").toLowerCase();
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === "object" ? payload.toolCall.args : {};
  const agentCwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : REPO_ROOT;

  // 1. Orchestration & privilege escalation gates
  if (toolName === "define_subagent") {
    if (args.EnableWriteTools === true || args.EnableSubagentTools === true) {
      emitAndExit({
        decision: "deny",
        reason:
          "[PRIVILEGE_ESCALATION_BLOCKED] define_subagent with EnableWriteTools=true or EnableSubagentTools=true is prohibited to prevent nested write escalation and unbounded recursion.",
      });
    }
  }

  if (toolName === "run_workflow") {
    if (typeof args.Script === "string" && args.Script.trim().length > 0) {
      emitAndExit({
        decision: "force_ask",
        reason: "Inline run_workflow Script requires explicit user review; prefer verified .agents/skills/*/scripts/*.py ScriptPath.",
      });
    }
    if (typeof args.ScriptPath === "string") {
      const cp = canonicalizePath(args.ScriptPath, agentCwd);
      if (!cp.ok) emitAndExit({ decision: "deny", reason: `[INVALID_WORKFLOW_PATH] ${cp.reason}` });
      const rel = getRepoRelativeLower(cp.abs);
      if (!rel || !/^\.agents\/skills\/[a-z0-9-]+\/scripts\/[a-z0-9_]+\.py$/.test(rel)) {
        emitAndExit({
          decision: "force_ask",
          reason: "Executing workflow outside .agents/skills/*/scripts/*.py requires explicit user confirmation.",
        });
      }
    }
  }

  if (toolName === "manage_task") {
    if (String(args.Action || "").toLowerCase() === "send_input") {
      const lease = readLeaseSafe();
      const auth = isCallerLeaseAuthorized(lease, payload);
      if (!auth.ok) {
        emitAndExit({
          decision: "deny",
          reason: `[READ_ONLY_TASK_INPUT_BLOCKED] manage_task(send_input) is prohibited without an active WRITE_AUTHORIZED lease (${auth.reason}).`,
        });
      }
    }
  }

  // 2. Shell command gate
  if (toolName === "run_command") {
    const cmd = String(args.CommandLine || "");
    const forbidden = checkCommandAlwaysForbidden(cmd);
    if (forbidden) {
      emitAndExit({ decision: "deny", reason: `[LAB_COMMAND_FIREWALL] ${forbidden}` });
    }
    const lease = readLeaseSafe();
    const auth = isCallerLeaseAuthorized(lease, payload);
    if (!auth.ok) {
      if (!isAllowedReadOnlyCommand(cmd)) {
        emitAndExit({
          decision: "deny",
          reason: `[READ_ONLY_SHELL_LOCKED] Arbitrary run_command is blocked in READ_ONLY mode (${auth.reason}). Use 'node .agents/hooks/ro_inspect.mjs <tree|grep|git-diff|verify-gate|verify-playbooks>'.`,
        });
      }
      emitAndExit({ decision: "allow" });
    }
    emitAndExit({ decision: "allow" });
  }

  // 3. Path-bearing file read/search/write/edit inspection across ALL tools
  const WRITE_TOOLS = new Set([
    "write_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
    "delete_file",
  ]);
  const isWriteTool = WRITE_TOOLS.has(toolName);

  // Extract explicit path fields + scan all string arguments for hidden sensitive references
  const explicitPathKeys = ["Path", "path", "TargetFile", "targetFile", "Directory", "SearchPath", "Cwd", "cwd"];
  const candidatePaths = [];
  for (const k of explicitPathKeys) {
    if (typeof args[k] === "string" && args[k].trim()) {
      candidatePaths.push(args[k]);
    }
  }
  if (Array.isArray(args.SearchPaths)) {
    for (const sp of args.SearchPaths) if (typeof sp === "string") candidatePaths.push(sp);
  }

  // Also check all string args for ADS or direct secret filenames (excluding file body Content/Replacement/Target)
  const CONTENT_KEYS = new Set(["Content", "Replacement", "Target", "Prompt", "SystemPrompt", "Message", "Summary"]);
  for (const { keyPath, value } of collectAllStrings(args)) {
    const topKey = keyPath.split(/[.[\]]/)[0];
    if (CONTENT_KEYS.has(topKey)) continue;
    if (
      /(?:^|[\\/])\.env(?:\.|$)|\.local\.env\b|local-test\.env\b|private\.key\b|private\..*\.key\b|backend[\\/]data\b|\.vercel\b|::\$/i.test(
        value,
      ) &&
      !/(?:^|[\\/])\.env\.example$/i.test(value.trim())
    ) {
      candidatePaths.push(value);
    }
  }

  for (const rawP of candidatePaths) {
    const canon = canonicalizePath(rawP, agentCwd);
    if (!canon.ok) {
      emitAndExit({ decision: "deny", reason: `[PATH_CANONICALIZATION_REJECTED] ${canon.reason}` });
    }
    const relLow = getRepoRelativeLower(canon.abs);
    const secretHit = checkSensitiveRelOrBase(relLow, canon.lowAbs);
    if (secretHit) {
      emitAndExit({ decision: "deny", reason: `[LAB_SECRET_FIREWALL] ${secretHit}` });
    }

    if (isWriteTool) {
      // Block symlink and multi-hardlink aliasing (nlink > 1) on existing targets
      if (fs.existsSync(canon.abs)) {
        const lst = fs.lstatSync(canon.abs);
        if (lst.isSymbolicLink() || lst.nlink > 1) {
          emitAndExit({
            decision: "deny",
            reason: "[HARDLINK_SYMLINK_BLOCKED] Writing to symlinks or hardlinked files (nlink > 1) is prohibited.",
          });
        }
      }

      if (relLow !== null) {
        // Playbooks are strictly read-only to direct write_file/edit_file
        if (relLow === "docs/lab/playbooks" || relLow.startsWith("docs/lab/playbooks/")) {
          emitAndExit({
            decision: "deny",
            reason:
              "[PLAYBOOK_DIRECT_WRITE_BLOCKED] Direct edits to docs/lab/playbooks/** are prohibited. Commit verified heuristics only via playbook_commit.mjs after Stage-7 APPROVED.",
          });
        }

        // .write_lease.json gate
        if (relLow === ".agents/.write_lease.json") {
          if (toolName !== "write_file" || typeof args.Content !== "string") {
            emitAndExit({
              decision: "deny",
              reason: "Lease updates must use write_file with full JSON Content.",
            });
          }
          const check = validateProposedLeaseJson(args.Content);
          if (!check.ok) {
            emitAndExit({ decision: "deny", reason: `[INVALID_WRITE_LEASE] ${check.reason}` });
          }
          if (check.isReset) {
            emitAndExit({ decision: "allow" });
          }
          emitAndExit({
            decision: "force_ask",
            reason: "Activating WRITE_AUTHORIZED lease requires explicit user approval.",
          });
        }

        // Control-plane protection
        if (matchesAnyGlob(relLow, CONTROL_PLANE_GLOBS)) {
          emitAndExit({
            decision: "force_ask",
            reason: `Modifying control-plane path '${relLow}' requires explicit user confirmation.`,
          });
        }

        // Non-executable lab records (ADR, Paper, Experiment, Failure markdown/json ONLY)
        if (/^docs\/lab\/(?:decisions|papers|experiments|failures|index\.md)/.test(relLow)) {
          if (!/\.(?:md|json)$/i.test(relLow)) {
            emitAndExit({
              decision: "deny",
              reason: "[EXECUTABLE_IN_LAB_DOCS_BLOCKED] Only .md and .json records are allowed under docs/lab/.",
            });
          }
          emitAndExit({ decision: "allow" });
        }

        // All other workspace writes require an active, lineage-verified lease covering relLow
        const lease = readLeaseSafe();
        const auth = isCallerLeaseAuthorized(lease, payload);
        if (!auth.ok) {
          emitAndExit({
            decision: "deny",
            reason: `[WRITE_GATE_LOCKED] Cannot modify '${relLow}': ${auth.reason}.`,
          });
        }
        const defaultDenied = [
          ".agents/**",
          ".agent/**",
          "_agents/**",
          "_agent/**",
          "agents.md",
          "gemini.md",
          ".github/**",
          "deploy/**",
          "docs/lab/playbooks/**",
        ];
        const deniedSet = [...defaultDenied, ...(Array.isArray(lease.deniedPaths) ? lease.deniedPaths : [])];
        if (matchesAnyGlob(relLow, deniedSet)) {
          emitAndExit({
            decision: "deny",
            reason: `[LEASE_DENIED_PATH] Path '${relLow}' is explicitly excluded by deniedPaths / Separation-of-Duties.`,
          });
        }
        if (!matchesAnyGlob(relLow, lease.allowedPaths)) {
          emitAndExit({
            decision: "deny",
            reason: `[LEASE_OUT_OF_SCOPE] Path '${relLow}' is outside lease allowedPaths (${JSON.stringify(lease.allowedPaths)}).`,
          });
        }
      }
    }
  }

  emitAndExit({ decision: "allow" });
}

// Entrypoint: read stdin synchronously and dispatch
const rawStdin = fs.readFileSync(0, "utf8");
const payload = rawStdin.trim() ? JSON.parse(rawStdin) : {};

if (eventArg === "SessionStart" || eventArg === "Stop") {
  handleSessionStartOrStop(payload);
} else {
  handlePreToolUse(payload);
}
