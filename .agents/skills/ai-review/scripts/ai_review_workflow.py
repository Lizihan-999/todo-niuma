import os

REPO_ROOT = WORKSPACES[0] if WORKSPACES else os.getcwd()
target = args.get("target", "backend/src/agent-runtime and backend/src/chat") if isinstance(args, dict) else "backend/src"
specialists = (
    args.get("specialists", ["chief-architect", "agent-engineer"])
    if isinstance(args, dict)
    else ["chief-architect", "agent-engineer"]
)

FINDING_SCHEMA = {
    "type": "object",
    "properties": {
        "specialist": {"type": "string"},
        "playbook_ids_checked": {"type": "array", "items": {"type": "string"}},
        "findings": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "severity": {"type": "string", "enum": ["P0", "P1", "P2", "P3"]},
                    "file": {"type": "string"},
                    "line": {"type": "integer"},
                    "title": {"type": "string"},
                    "trigger": {"type": "string"},
                    "fix": {"type": "string"},
                },
                "required": ["severity", "file", "line", "title", "trigger", "fix"],
            },
        },
    },
    "required": ["specialist", "playbook_ids_checked", "findings"],
}

VERDICT_SCHEMA = {
    "type": "object",
    "properties": {
        "verdict": {"type": "string", "enum": ["APPROVED", "CONDITIONAL_APPROVAL", "REJECTED", "BLOCKED_INSUFFICIENT_EVIDENCE"]},
        "confirmed_findings": {"type": "array", "items": {"type": "object"}},
        "dismissed_false_positives": {"type": "array", "items": {"type": "string"}},
        "residual_risks": {"type": "array", "items": {"type": "string"}},
    },
    "required": ["verdict", "confirmed_findings", "dismissed_false_positives", "residual_risks"],
}


def load_playbook(expert_name):
    pb_path = os.path.join(REPO_ROOT, "docs", "lab", "playbooks", f"{expert_name}.md")
    if os.path.isfile(pb_path):
        with open(pb_path, "r", encoding="utf-8") as f:
            return f.read()
    return "(empty playbook)"


async def run_specialist_safe(spec_name):
    pb_text = load_playbook(spec_name)
    prompt = (
        f"[MODE: READ_ONLY] Audit target: {target}\n"
        f"Your active Expert Playbook:\n{pb_text}\n\n"
        "Inspect real source files using read_file and 'node .agents/hooks/ro_inspect.mjs <tree|grep|git-diff>'. "
        "Never read .env*, *.key, or backend/data/**. Cite exact file paths and line numbers."
    )
    try:
        res = await agent(
            prompt,
            schema=FINDING_SCHEMA,
            role=f"Domain Audit: {spec_name}",
            type_name=spec_name,
            model="inherit",
        )
        return {"ok": True, "specialist": spec_name, "data": res}
    except Exception as exc:
        return {"ok": False, "specialist": spec_name, "error": str(exc)}


phase("1. Parallel Domain Specialist Audit (READ_ONLY)")
domain_reports = await parallel(specialists, run_specialist_safe)
for r in domain_reports:
    log(f"specialist={r['specialist']} ok={r['ok']}")

phase("2. Independent Gatekeeper Cross-Verification")
rev_pb = load_playbook("independent-reviewer")
verdict = await agent(
    (
        f"[MODE: READ_ONLY] Target under review: {target}\n"
        f"Your active Reviewer Playbook:\n{rev_pb}\n\n"
        f"Domain specialist reports to cross-verify (do NOT trust blindly; verify file:line with read_file / ro_inspect.mjs git-diff):\n"
        f"{domain_reports}\n\n"
        "Reject false positives, elevate missed P0/P1 security/idempotency/ACL defects, and issue final verdict."
    ),
    schema=VERDICT_SCHEMA,
    role="Independent Gatekeeper Verdict",
    type_name="independent-reviewer",
    model="inherit",
)
log(verdict)
print(verdict)
