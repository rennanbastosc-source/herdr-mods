// Vigia da caixa de learnings do Trail: roda mods/learnings/inbox.py scan a cada 3 min (e quando
// o drawer grava learnings.refresh) e grava shared("learnings.state"). O scan copia para a caixa
// todo learning solto nas worktrees, então ele sobrevive à remoção da worktree.
// Mora aqui porque a barra de abas está sempre na tela; o drawer só existe depois de aberto.
import { exec, shared, setShared, notify, appHome, window, checking } from "herdr";

const POLL_MS = 180_000;

export function pendingLearnings(state) {
  return (state?.repos ?? []).reduce((n, r) => n + (r.items ?? []).filter((i) => i.status === "pending").length, 0);
}

export class LearningsWatch {
  constructor() {
    this.busy = false;
    this.refreshToken = shared("learnings.refresh") ?? null;
  }

  start(cx) {
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.poll(cx, false);
    });
    this.poll(cx, false);
  }

  // Chamado no render: o drawer pede leitura gravando um token novo ("fetch:<ms>" também busca a base).
  maybeRefresh(cx) {
    if (checking()) return;
    const token = shared("learnings.refresh") ?? null;
    if (token === this.refreshToken) return;
    this.refreshToken = token;
    this.poll(cx, String(token).startsWith("fetch:"));
  }

  poll(cx, fetch) {
    if (this.busy) return;
    this.busy = true;
    setShared("learnings.loading", true);
    cx.spawn(async () => {
      try {
        const r = await exec("python3", [`${appHome()}/mods/learnings/inbox.py`, "scan", ...(fetch ? ["--fetch"] : [])], { timeout: 180_000 });
        const next = JSON.parse(r.stdout);
        if (!next.ok) throw new Error(next.error ?? "scan falhou");
        const before = new Set((shared("learnings.state")?.repos ?? []).flatMap((x) => x.items.map((i) => i.file)));
        const fresh = before.size || shared("learnings.state") ? next.repos.flatMap((x) => x.items).filter((i) => i.status === "pending" && !before.has(i.file)) : [];
        if (fresh.length) {
          notify({ title: fresh.length === 1 ? "Learning guardado na caixa" : `${fresh.length} learnings guardados na caixa`,
            body: fresh.map((i) => i.title).join(" · "), level: "info", action: { name: "sheet-tabs-prs.learnings" } });
        }
        setShared("learnings.state", next);
        setShared("learnings.error", null);
      } catch (e) {
        setShared("learnings.error", String(e?.message ?? e));
      }
      this.busy = false;
      setShared("learnings.loading", false);
    });
  }
}
