#!/usr/bin/env python3
"""Audita, no transcript do Claude Code, um pipeline de ticket disparado pelo botão Ticket do Herdr.

Uso: audit.py <tag> <desde_ms> [arquivo_conhecido]

Acha o .jsonl (em ~/.claude/projects) cuja mensagem do usuário traz a <tag> do disparo e lê
dali em diante, só a conversa principal, as chamadas de ferramenta em ordem. Imprime JSON:
  {found, file, steps: {id: {at, detail}}, issues: [...], key, keys}
Não decide o que "falta": isso depende de o agente já ter terminado, e quem sabe é o mod.
"""
import glob
import json
import os
import re
import sys

KEY_RE = re.compile(r"SCRUM-\d+")
# Bash que escreve no índice (python open(...,'w')/write, sed -i, redirecionamento). Leitura com grep/sed -n não conta.
BASH_WRITE = re.compile(r"\.write\(|write_text|sed -i|>>|> *docs/|tee ")

# A ordem do pipeline, a mesma de STEPS no main.js e das etapas do PROMPT.
ORDER = ["diagnose", "search", "create-jira-ticket", "card", "jira-estimator", "notion", "index"]
LABEL = {
    "diagnose": "diagnose", "search": "busca de card existente", "create-jira-ticket": "create-jira-ticket",
    "card": "card", "jira-estimator": "jira-estimator", "notion": "página no Notion", "index": "índice",
}


def candidates(tag, since_ms, known):
    """Arquivos que citam a tag; o conhecido primeiro. A tag pode aparecer em outra sessão
    (alguém colou o texto), por isso quem confirma é a mensagem do usuário em scan()."""
    if known and os.path.exists(known):
        yield known
    since = since_ms / 1000 - 120
    paths = [p for p in glob.glob(os.path.expanduser("~/.claude/projects/*/*.jsonl")) if os.path.getmtime(p) >= since]
    paths.sort(key=os.path.getmtime, reverse=True)
    needle = tag.encode()
    for p in paths:
        if p == known:
            continue
        try:
            with open(p, "rb") as f:
                if needle in f.read():
                    yield p
        except OSError:
            pass


def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(text_of(b.get("text") or b.get("content")) for b in content if isinstance(b, dict))
    return ""


def short(name):
    # mcp__claude_ai_Atlassian_MCP__createJiraIssue -> createJiraIssue; plugin:skill -> skill
    return name.split("__")[-1]


def main():
    tag, since_ms = sys.argv[1], int(sys.argv[2])
    for path in candidates(tag, since_ms, sys.argv[3] if len(sys.argv) > 3 else None):
        out = scan(tag, path)
        if out["found"]:
            print(json.dumps(out, ensure_ascii=False))
            return
    print(json.dumps({"found": False, "file": None, "steps": {}, "issues": [], "key": None, "keys": []}))


def scan(tag, path):
    out = {"found": False, "file": path, "steps": {}, "issues": [], "key": None, "keys": []}

    started = False
    finished = False  # o índice é a última etapa: o que vem depois já não é do pipeline
    names = {}       # tool_use_id -> nome curto
    steps = {}       # id -> {at, detail}
    seq = []         # ordem em que cada etapa apareceu pela primeira vez
    keys = []
    manual_sp = []   # editJiraIssue de story points antes do jira-estimator

    def mark(sid, at, detail=""):
        if sid not in steps:
            steps[sid] = {"at": at, "detail": detail}
            seq.append(sid)

    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            if finished:
                break
            if not started and tag not in line:
                continue
            try:
                o = json.loads(line)
            except ValueError:
                continue
            if o.get("isSidechain"):
                continue
            msg = o.get("message") if isinstance(o.get("message"), dict) else {}
            content = msg.get("content")
            at = o.get("timestamp")
            if not started:
                if o.get("type") == "user" and tag in text_of(content if isinstance(content, str) else [b for b in (content or []) if isinstance(b, dict) and b.get("type") == "text"]):
                    started = True
                    out["found"] = True
                    out["sent_at"] = at
                continue
            if o.get("type") == "user":
                t = text_of(content) if isinstance(content, str) else ""
                m = re.search(r"<command-name>/([\w:-]+)</command-name>", t)
                if m:
                    skill = m.group(1).split(":")[-1]
                    if skill in ("diagnose", "create-jira-ticket", "jira-estimator"):
                        mark(skill, at, "slash")
                if isinstance(content, list):
                    for b in content:
                        if isinstance(b, dict) and b.get("type") == "tool_result":
                            n = names.get(b.get("tool_use_id"))
                            if n == "createJiraIssue":
                                ks = KEY_RE.findall(text_of(b.get("content")))
                                if ks and "card" in steps and not steps["card"]["detail"]:
                                    steps["card"]["detail"] = ks[0]
                                keys += ks
                continue
            if o.get("type") != "assistant" or not isinstance(content, list):
                continue
            for b in content:
                if not isinstance(b, dict) or b.get("type") != "tool_use":
                    continue
                full = b.get("name", "")
                n, inp = short(full), b.get("input") or {}
                names[b.get("id")] = n
                blob = json.dumps(inp, ensure_ascii=False)
                if n == "Skill":
                    skill = str(inp.get("skill", "")).split(":")[-1]
                    if skill in ("diagnose", "create-jira-ticket", "jira-estimator"):
                        mark(skill, at)
                elif n == "searchJiraIssuesUsingJql" or (n == "search" and "Atlassian" in full):
                    mark("search", at)
                elif n == "createJiraIssue":
                    # Um editJiraIssue anterior noutro card (vínculo, épico) não é reaproveitamento: o card é este.
                    if steps.get("card", {}).get("how") == "reaproveitado":
                        del steps["card"]
                        seq.remove("card")
                    mark("card", at)
                    steps["card"].setdefault("how", "criado")
                elif n in ("editJiraIssue", "addOrEditJiraIssueComment"):
                    k = inp.get("issueIdOrKey")
                    if k:
                        keys.append(str(k))
                    if n == "addOrEditJiraIssueComment":
                        mark("comment", at, str(k or ""))
                    else:
                        sp = "customfield_10016" in blob or "Story Points" in blob or "story_points" in blob
                        if sp and "jira-estimator" not in steps:
                            manual_sp.append(str(k or ""))
                        if not sp and "card" not in steps:
                            mark("card", at, str(k or ""))
                            steps["card"]["how"] = "reaproveitado"
                elif n == "notion-create-pages" or (n == "notion-update-page" and "card" in steps):
                    mark("notion", at)
                elif n in ("Edit", "Write", "MultiEdit") and "docs/claude/pm/README.md" in blob:
                    mark("index", at)
                    finished = True
                elif n == "Bash" and "pm/README.md" in blob and BASH_WRITE.search(blob):
                    mark("index", at, "via Bash")
                    finished = True

    # Card reaproveitado só com comentário: sem createJiraIssue nem edição de descrição.
    if "card" not in steps and keys:
        steps["card"] = {"at": steps.get("comment", {}).get("at"), "detail": keys[-1], "how": "reaproveitado"}
        if steps["card"]["at"]:
            seq.append("card")

    issues = []
    verb = "card reaproveitado" if steps.get("card", {}).get("how") == "reaproveitado" else "card criado"
    if "card" in seq and "diagnose" not in seq:
        issues.append(f"{verb} sem o diagnose")
    if "create-jira-ticket" in seq and "diagnose" not in seq:
        issues.append("create-jira-ticket rodou sem o diagnose")
    if "card" in seq and "search" not in seq:
        issues.append(f"{verb} sem procurar card existente")
    if "card" in seq and "create-jira-ticket" not in seq:
        issues.append(f"{verb} fora da skill create-jira-ticket")
    if manual_sp:
        issues.append("story points gravados à mão, fora do jira-estimator")
    # Ordem: cada etapa que apareceu antes de uma anterior a ela no pipeline (uma queixa por etapa).
    for j, later in enumerate(ORDER):
        if later not in seq:
            continue
        for earlier in ORDER[:j]:
            if earlier in seq and seq.index(earlier) > seq.index(later):
                issues.append(f"{LABEL[earlier]} só depois de {LABEL[later]}")
                break

    out["steps"] = steps
    out["issues"] = issues
    out["keys"] = list(dict.fromkeys(keys))[-6:]
    out["key"] = steps.get("card", {}).get("detail") or (keys[-1] if keys else None)
    return out


if __name__ == "__main__":
    main()
