import hashlib
import os
import re

REPO_ROOT = WORKSPACES[0] if WORKSPACES else os.getcwd()
expert_name = args.get("expert", "agent-engineer") if isinstance(args, dict) else "agent-engineer"
task_brief = (
    args.get("task", "Audit transactional idempotency and recovery invariants in backend/src/agent-runtime and backend/src/chat")
    if isinstance(args, dict)
    else "Audit target module invariants"
)

LENSES = [
    (
        "A",
        "Lens-1 Implementation & Dataflow Tracer",
        "Trace exact execution paths, state transitions, and storage writes from entrypoints to persistence with exact file:line citations.",
    ),
    (
        "B",
        "Lens-2 Counter-Hypothesis & Failure-Boundary Hunter",
        "Actively seek crash races, partial failures, idempotency breaks, security/tenant/ACL bypasses, and unhandled edge cases with concrete counterexamples.",
    ),
    (
        "C",
        "Lens-3 Contract, Caller & Regression Impact Auditor",
        "Audit upstream/downstream callers, package boundary invariants (.dependency-cruiser.cjs / api-core purity), feature-flag fallbacks, and test coverage gaps.",
    ),
]

TURN1_SCHEMA = {
    "type": "object",
    "properties": {
        "lens_id": {"type": "string"},
        "applied_playbook_ids": {"type": "array", "items": {"type": "string"}},
        "verified_facts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "file": {"type": "string"},
                    "line": {"type": "integer"},
                    "symbol": {"type": "string"},
                    "claim": {"type": "string"},
                },
                "required": ["file", "line", "symbol", "claim"],
            },
        },
        "risks_or_gaps": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["lens_id", "applied_playbook_ids", "verified_facts", "risks_or_gaps"],
}

TURN2_DELTA_SCHEMA = {
    "type": "object",
    "properties": {
        "lens_id": {"type": "string"},
        "confirmed_by_independent_evidence": {"type": "array", "items": {"type": "string"}},
        "refuted_or_narrowed_claims": {"type": "array", "items": {"type": "string"}},
        "unique_blind_spots_added": {"type": "array", "items": {"type": "string"}},
        "proposed_heuristic": {
            "type": "object",
            "properties": {
                "title": {"type": "string"},
                "tier": {"type": "string", "enum": ["P1", "P2"]},
                "anchor_file": {"type": "string"},
                "anchor_symbol": {"type": "string"},
                "anti_pattern": {"type": "string"},
                "rule": {"type": "string"},
            },
            "required": ["title", "tier", "anchor_file", "anchor_symbol", "anti_pattern", "rule"],
        },
    },
    "required": [
        "lens_id",
        "confirmed_by_independent_evidence",
        "refuted_or_narrowed_claims",
        "unique_blind_spots_added",
        "proposed_heuristic",
    ],
}

TURN3_SYNTHESIS_SCHEMA = {
    "type": "object",
    "properties": {
        "executive_summary": {"type": "string"},
        "surviving_consensus_findings": {"type": "array", "items": {"type": "string"}},
        "resolved_contradictions": {"type": "array", "items": {"type": "string"}},
        "experience_candidates": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "tier": {"type": "string", "enum": ["P1", "P2"]},
                    "anchor_file": {"type": "string"},
                    "anchor_symbol": {"type": "string"},
                    "anti_pattern": {"type": "string"},
                    "rule": {"type": "string"},
                },
                "required": ["title", "tier", "anchor_file", "anchor_symbol", "anti_pattern", "rule"],
            },
        },
    },
    "required": ["executive_summary", "surviving_consensus_findings", "resolved_contradictions", "experience_candidates"],
}


def load_expert_playbook(name):
    pb_file = os.path.join(REPO_ROOT, "docs", "lab", "playbooks", f"{name}.md")
    if os.path.isfile(pb_file):
        with open(pb_file, "r", encoding="utf-8") as f:
            return f.read()
    return "(empty playbook)"


def is_blocked_secret(rel_posix):
    low = rel_posix.lower().replace("\\", "/")
    base = os.path.basename(low)
    if low.startswith("backend/data") or low.startswith(".vercel"):
        return True
    if base == ".env" or (base.startswith(".env.") and base != ".env.example") or base.endswith(".env"):
        return True
    if base == "private.key" or base.endswith((".key", ".pem", ".p12", ".pfx", ".log", ".npmrc")):
        return True
    return False


def verify_symbol_anchor(rel_file, symbol):
    clean_rel = rel_file.replace("\\", "/").lstrip("./")
    if not clean_rel or clean_rel.startswith("..") or is_blocked_secret(clean_rel):
        return {"verified": False, "reason": "Blocked or out-of-repo file path"}
    abs_file = os.path.normpath(os.path.join(REPO_ROOT, clean_rel))
    if not os.path.isfile(abs_file):
        return {"verified": False, "reason": f"File not found: {clean_rel}"}
    if not re.match(r"^[A-Za-z_$][A-Za-z0-9_$]*$", symbol or ""):
        return {"verified": False, "reason": f"Invalid identifier syntax: {symbol}"}
    with open(abs_file, "r", encoding="utf-8", errors="replace") as f:
        lines = f.read().splitlines()
    esc = re.escape(symbol)
    decl_re = re.compile(
        rf"(?:^|\b)(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+{esc}\b|\b{esc}\s*\([^)]*\)\s*(?::\s*[^={{]+)?\{{"
    )
    start_idx = next((idx for idx, line in enumerate(lines) if decl_re.search(line)), -1)
    if start_idx == -1:
        return {"verified": False, "reason": f"Declaration of '{symbol}' not found in {clean_rel}"}
    window = "\n".join(lines[start_idx : min(start_idx + 35, len(lines))])
    norm = re.sub(r"\s+", " ", window).strip()
    sha16 = hashlib.sha256(norm.encode("utf-8")).hexdigest()[:16]
    return {
        "verified": True,
        "file": clean_rel,
        "symbol": symbol,
        "start_line": start_idx + 1,
        "snippet_sha256": sha16,
    }


playbook_body = load_expert_playbook(expert_name)

# Instantiate 3 persistent context-keeping subordinate workers under expert_name's exact tool profile
workers = []
for lid, title, lens_mandate in LENSES:
    w = agent(
        (
            f"[MODE: READ_ONLY] You are subordinate squad member [{lid}] ({title}) reporting to '{expert_name}'.\n"
            f"Deterministically injected '{expert_name}' Playbook:\n{playbook_body}\n\n"
            "Rules: Use read_file and 'node .agents/hooks/ro_inspect.mjs <tree|grep|git-diff>'. "
            "Never modify files and never touch .env*, *.key, or backend/data/**."
        ),
        role=f"{expert_name} / {title}",
        type_name=expert_name,
        model="inherit",
    )
    workers.append((lid, title, lens_mandate, w))


async def run_turn1_safe(item):
    lid, title, lens_mandate, w = item
    prompt = (
        f"Task: {task_brief}\n"
        f"Your Exclusive Orthogonal Lens ({lid} - {title}): {lens_mandate}\n"
        "Investigate the codebase independently and return verified facts with exact file, line, and declared symbol names."
    )
    try:
        res = await w(prompt, TURN1_SCHEMA)
        return {"ok": True, "lens_id": lid, "cid": w.conversation_id, "brief": res}
    except Exception as exc:
        return {"ok": False, "lens_id": lid, "cid": w.conversation_id, "error": str(exc)}


phase("1. Blind Parallel Orthogonal Investigation (Turn 1)")
t1_results = await parallel(workers, run_turn1_safe)
surviving = [r for r in t1_results if r["ok"]]
if len(surviving) < 2:
    raise RuntimeError(f"Squad quorum failed in Turn 1 (<2 workers succeeded): {t1_results}")

anonymized_pool = {f"Brief_{r['lens_id']}": r["brief"] for r in surviving}
for r in t1_results:
    log(f"Turn1 lens={r['lens_id']} ok={r['ok']} conversation_id={r['cid']}")


async def run_turn2_cross_exam(item):
    lid, title, _, w = item
    own_ok = any(r["lens_id"] == lid and r["ok"] for r in t1_results)
    if not own_ok:
        return {"ok": False, "lens_id": lid, "cid": w.conversation_id, "error": "Skipped Turn 2 due to Turn 1 failure"}
    prompt = (
        f"Anonymized Turn-1 peer briefs from all orthogonal lenses:\n{anonymized_pool}\n\n"
        f"Perform permutation-invariant cross-examination from Lens {lid} ({title}) using YOUR Turn-1 first-hand code context:\n"
        "1. Do NOT parrot peers; list only claims you can corroborate with distinct code evidence.\n"
        "2. Refute or narrow any peer claim that overgeneralizes or misses a branch/condition.\n"
        "3. Surface blind spots peers missed and propose 1 concrete symbol-anchored heuristic."
    )
    try:
        delta = await w(prompt, TURN2_DELTA_SCHEMA)
        return {"ok": True, "lens_id": lid, "cid": w.conversation_id, "delta": delta}
    except Exception as exc:
        return {"ok": False, "lens_id": lid, "cid": w.conversation_id, "error": str(exc)}


phase("2. Permutation-Invariant Cross-Examination Debrief (Turn 2)")
t2_deltas = await parallel(workers, run_turn2_cross_exam)
for d in t2_deltas:
    log(f"Turn2 delta lens={d['lens_id']} ok={d['ok']} conversation_id={d['cid']}")

phase("3. Warm-Context Lead Synthesis (Turn 3)")
lead_worker = next(w for lid, _, _, w in workers if any(r["lens_id"] == lid and r["ok"] for r in t1_results))
synthesis = await lead_worker(
    (
        f"Synthesize the squad's Turn-1 briefs and Turn-2 cross-examination deltas for '{expert_name}':\n"
        f"Turn-2 Deltas: {t2_deltas}\n"
        "Produce the authoritative deliverable and 1-3 symbol-anchored experience_candidates."
    ),
    TURN3_SYNTHESIS_SCHEMA,
)

phase("4. Deterministic AST/Declaration Anchor Verification")
audited_candidates = []
for cand in synthesis.get("experience_candidates", []):
    check = verify_symbol_anchor(cand.get("anchor_file", ""), cand.get("anchor_symbol", ""))
    status = "ANCHOR_VERIFIED" if check.get("verified") else "HALLUCINATED_ANCHOR_REJECTED"
    audited_candidates.append({**cand, "anchor_audit_status": status, "anchor_audit_detail": check})
    log(f"Candidate '{cand.get('title')}' -> {status} ({check})")

final_payload = {
    "expert": expert_name,
    "squad_conversation_ids": {lid: w.conversation_id for lid, _, _, w in workers},
    "synthesis": synthesis,
    "audited_experience_candidates": audited_candidates,
}

for _, _, _, w in workers:
    del w

print(final_payload)
