import os

REPO_ROOT = WORKSPACES[0] if WORKSPACES else os.getcwd()
focus_area = (
    args.get("focus", "context-budget, memory-engine, memory-governance, summarizer, and ablation-scenarios")
    if isinstance(args, dict)
    else "memory and context pipeline"
)

AUDIT_SCHEMA = {
    "type": "object",
    "properties": {
        "expert": {"type": "string"},
        "evidence_tier": {"type": "string"},
        "checked_invariants": {"type": "array", "items": {"type": "string"}},
        "defects_or_gaps": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "severity": {"type": "string", "enum": ["P0", "P1", "P2", "P3"]},
                    "location": {"type": "string"},
                    "issue": {"type": "string"},
                    "counterfactual_probe": {"type": "string"},
                },
                "required": ["severity", "location", "issue", "counterfactual_probe"],
            },
        },
    },
    "required": ["expert", "evidence_tier", "checked_invariants", "defects_or_gaps"],
}


def read_playbook(name):
    p = os.path.join(REPO_ROOT, "docs", "lab", "playbooks", f"{name}.md")
    return open(p, "r", encoding="utf-8").read() if os.path.isfile(p) else "(empty)"


async def safe_audit(expert_name, specific_mandate):
    pb = read_playbook(expert_name)
    try:
        data = await agent(
            (
                f"[MODE: READ_ONLY] Memory Evaluation Focus: {focus_area}\n"
                f"Active Playbook:\n{pb}\n\n"
                f"Mandate: {specific_mandate}\n"
                "Use read_file and 'node .agents/hooks/ro_inspect.mjs <tree|grep>'. Never read .env* or backend/data/**."
            ),
            schema=AUDIT_SCHEMA,
            role=f"Memory Eval: {expert_name}",
            type_name=expert_name,
            model="inherit",
        )
        return {"ok": True, "expert": expert_name, "report": data}
    except Exception as exc:
        return {"ok": False, "expert": expert_name, "error": str(exc)}


phase("1. Parallel Mechanism & De-Confounding Audit")
pair_reports = await parallel(
    [
        (
            "memory-engineer",
            "Trace all exit branches in backend/src/ai/{context-budget,memory-engine,memory-governance,trajectory-feedback}.ts and backend/src/chat/{context,summarizer,memory-ack}.ts for token-cap bypasses, stale-value leaks, idempotency, and userId/blackboard isolation.",
        ),
        (
            "eval-engineer",
            "Audit docs/evals/ablation-scenarios.json and ablation-results.json against anti-cheating invariants: information parity, api_calls=0 prompt-substring labeling, task-success floor, and unconfounded sub-metrics.",
        ),
    ],
    lambda item: safe_audit(item[0], item[1]),
)
log(pair_reports)

phase("2. Independent Red-Team Verification")
final_verdict = await agent(
    (
        f"[MODE: READ_ONLY] Cross-check these memory evaluation findings against actual source lines:\n{pair_reports}\n"
        f"Reviewer Playbook:\n{read_playbook('independent-reviewer')}\n"
        "Output concise verdict (APPROVED / CONDITIONAL_APPROVAL / REJECTED), verified P0-P3 risks, and required counterfactual probes."
    ),
    schema={"type": "string"},
    role="Memory Eval Gatekeeper",
    type_name="independent-reviewer",
    model="inherit",
)
log(final_verdict)
print(final_verdict)
