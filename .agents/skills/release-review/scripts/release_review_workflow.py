import os

REPO_ROOT = WORKSPACES[0] if WORKSPACES else os.getcwd()
release_scope = (
    args.get("scope", "Full pre-release readiness audit against docs/LAUNCH_CHECKLIST.md and docs/arch/agent-platform-target.md")
    if isinstance(args, dict)
    else "Pre-release readiness audit"
)

GATE_ITEM_SCHEMA = {
    "type": "object",
    "properties": {
        "domain": {"type": "string"},
        "status": {"type": "string", "enum": ["PASS", "WARN", "BLOCK"]},
        "verified_evidence": {"type": "array", "items": {"type": "string"}},
        "blockers": {"type": "array", "items": {"type": "string"}},
        "untested_blind_spots": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["domain", "status", "verified_evidence", "blockers", "untested_blind_spots"],
}


def read_pb(name):
    p = os.path.join(REPO_ROOT, "docs", "lab", "playbooks", f"{name}.md")
    return open(p, "r", encoding="utf-8").read() if os.path.isfile(p) else "(empty)"


CHECKS = [
    (
        "chief-architect",
        "Verify migration & flag rollout order (migrate -> migrate:plans -> compatible backend -> AI_GOAL_PLAN/VITE_GOAL_PLAN -> AI_CHAT_GRAPH), legacy checkpoint compatibility, and dependency-cruiser boundaries.",
    ),
    (
        "backend-engineer",
        "Audit schema backward compatibility, userId/RBAC tenant scoping, DLP secret isolation (inspect env.ts/secrets.ts code ONLY; NEVER read .env*), and rollback safety.",
    ),
    (
        "frontend-engineer",
        "Audit Web + WeChat Mini Program flag parity, packages/api-core platform purity, and UI handling of awaiting_approval / failed / outcome_unknown states.",
    ),
    (
        "eval-engineer",
        "Audit docs/evals/* and docs/arch/goal-agent.md to separate verified offline/isolated-DB checks from unexecuted real-LLM / staging smoke gates.",
    ),
]


async def run_gate_check(item):
    expert_name, mandate = item
    try:
        res = await agent(
            (
                f"[MODE: READ_ONLY] Release Scope: {release_scope}\n"
                f"Active Playbook:\n{read_pb(expert_name)}\n\n"
                f"Mandate: {mandate}\n"
                "Use read_file and 'node .agents/hooks/ro_inspect.mjs <tree|grep|git-diff>'. Never read .env*, *.key, or backend/data/**; never deploy."
            ),
            schema=GATE_ITEM_SCHEMA,
            role=f"Release Check: {expert_name}",
            type_name=expert_name,
            model="inherit",
        )
        return {"ok": True, "expert": expert_name, "result": res}
    except Exception as exc:
        return {"ok": False, "expert": expert_name, "error": str(exc)}


phase("1. Parallel 4-Domain Pre-Release Gate Audit")
gate_results = await parallel(CHECKS, run_gate_check)
for g in gate_results:
    log(f"expert={g['expert']} ok={g['ok']}")

phase("2. Independent GO / NO-GO Gatekeeper Decision")
decision = await agent(
    (
        f"[MODE: READ_ONLY] Release Scope: {release_scope}\n"
        f"Reviewer Playbook:\n{read_pb('independent-reviewer')}\n\n"
        f"Domain Gate Reports:\n{gate_results}\n\n"
        "Issue an authoritative GO / CONDITIONAL-GO / NO-GO verdict, listing exact P0/P1 blockers, mandatory pre-cut commands, and honest untested blind spots."
    ),
    schema={
        "type": "object",
        "properties": {
            "release_decision": {"type": "string", "enum": ["GO", "CONDITIONAL-GO", "NO-GO"]},
            "p0_p1_blockers": {"type": "array", "items": {"type": "string"}},
            "rollout_sequence": {"type": "array", "items": {"type": "string"}},
            "rollback_triggers": {"type": "array", "items": {"type": "string"}},
            "honest_unverified_gaps": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["release_decision", "p0_p1_blockers", "rollout_sequence", "rollback_triggers", "honest_unverified_gaps"],
    },
    role="Release GO/NO-GO Gatekeeper",
    type_name="independent-reviewer",
    model="inherit",
)
log(decision)
print(decision)
