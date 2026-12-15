import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { hc, exec, spaces, agents, theme, props, shared, notify, appHome, checking } from "herdr";

// Drawer "Ticket" (stack panel-body, concorre com Files/Changes/PRs). O botão da barra só abre o drawer;
// "Rodar pipeline aqui" manda o prompt fixo (mais as instruções opcionais do campo) ao agente em foco, e o drawer
// audita no transcript do Claude Code (audit.py) se o pipeline do CLAUDE.md foi seguido sem pular
// skill: diagnose -> busca de card -> create-jira-ticket -> card -> jira-estimator -> Notion -> índice.

const RUNS = "ticket.runs";      // [{ id, tag, agent, tab, space, sentAt, file, audit, auditedStatus }]
// Endereço do Jira, lido da variável de ambiente JIRA_BASE_URL (ex.: https://sua-empresa.atlassian.net).
const JIRA_ENV = "JIRA_BASE_URL";

// Endurecido em 15/12/2026 depois de auditar as rodadas reais: o agente pulava o diagnose quando achava que a
// sessão já tinha medido, buscava card existente só depois de criar (ou depois de abrir a create-jira-ticket) e,
// reaproveitando card, pulava a create-jira-ticket e gravava story points na mão. Cada regra abaixo fecha uma
// dessas portas; a ferramenta exigida em cada etapa é a mesma que o audit.py procura no transcript.
const PROMPT = (tag, extra) => [
  `[${tag}] Pipeline de ticket: transforme o assunto que estamos tratando nesta sessão num card do Jira, sem me perguntar nada que você já consiga tirar do contexto.`,
  "REGRAS DA RODADA: são 7 etapas, nesta ordem exata, uma de cada vez. Não pule, não junte, não adiante e não deixe para depois nenhuma etapa, nem quando achar que a sessão já cobriu aquilo.",
  "Esta rodada é auditada pelas chamadas de ferramenta no transcript: etapa feita de cabeça, com outra ferramenta que não a indicada, ou fora da ordem conta como pulada.",
  "Antes de cada etapa escreva \"Etapa N/7: <nome>\" e só comece a próxima quando a atual tiver terminado.",
  "Se uma etapa travar (MCP fora, sem acesso, dado que só eu tenho), pare nela, diga qual etapa e por quê, e não siga para as seguintes.",
  "Etapa 1/7, Diagnóstico: chame a ferramenta Skill com a skill diagnose, mesmo que esta sessão já tenha medido o assunto (nesse caso reconfirme os números dentro dela). Meça antes de escrever: número, fonte e data, e os pontos cegos.",
  "Etapa 2/7, Busca de card existente: chame searchJiraIssuesUsingJql procurando card sobre o mesmo assunto (inclusive fechado ou duplicado), ANTES de abrir a create-jira-ticket. Termine a etapa com a decisão escrita: reaproveitar SCRUM-NNNN ou criar card novo.",
  "Etapa 3/7, Skill create-jira-ticket: chame a ferramenta Skill com a skill create-jira-ticket, passando nos args o diagnóstico da etapa 1 e a decisão da etapa 2. Vale também para card reaproveitado: a skill reescreve a descrição dele no template dela em vez de abrir outro.",
  "Etapa 4/7, Card: dentro da skill, createJiraIssue (card novo) ou editJiraIssue (reaproveitado), com uma seção de diagnóstico na descrição. Nenhum createJiraIssue ou editJiraIssue de descrição antes de as etapas 1 a 3 terminarem.",
  "Etapa 5/7, Estimativa: chame a ferramenta Skill com a skill jira-estimator sobre a key; os story points e o comentário saem dela. Não grave story points com editJiraIssue por conta própria.",
  "Etapa 6/7, Notion: página do card em PM — Overviews por épico (notion-create-pages; se a página do card já existir, notion-update-page).",
  "Etapa 7/7, Índice: linha do card em docs/claude/pm/README.md, editada com a ferramenta Edit (não por Bash nem script).",
  "No fim, mostre um checklist das 7 etapas com o que comprova cada uma (ferramenta chamada e resultado) e me diga a key SCRUM-NNNN e o link.",
  ...(extra ? [`\n\nInstruções adicionais minhas para esta rodada (valem mais que o contexto da sessão; se citarem outro card ou assunto, é dele que se trata, não do ticket desta sessão; não dispensam nenhuma das 7 etapas): ${extra}`] : []),
].join(" ");

// As etapas obrigatórias, na ordem. Card reaproveitado também cobra estimativa, Notion e índice (Rennan, 15/12/2026).
const STEPS = [
  { id: "diagnose", label: "Diagnóstico", sub: "skill diagnose" },
  { id: "search", label: "Busca de card existente", sub: "antes da create-jira-ticket" },
  { id: "create-jira-ticket", label: "Skill create-jira-ticket", sub: "também se reaproveitar" },
  { id: "card", label: "Card no Jira", sub: "criado ou reaproveitado" },
  { id: "jira-estimator", label: "Estimativa", sub: "skill jira-estimator" },
  { id: "notion", label: "Página no Notion", sub: "PM — Overviews por épico" },
  { id: "index", label: "Índice", sub: "docs/claude/pm/README.md" },
];

function loadRuns() {
  try { const v = JSON.parse(localStorage.getItem(RUNS) ?? "[]"); return Array.isArray(v) ? v : []; } catch { return []; }
}
function saveRuns(runs) { if (!checking()) localStorage.setItem(RUNS, JSON.stringify(runs.slice(0, 30))); }

function targetAgent() {
  const sp = spaces().find((s) => s.active);
  if (!sp) return null;
  const tab = sp.tabs?.find((t) => t.active);
  const all = agents().filter((a) => a.space === sp.id);
  const inTab = all.filter((a) => a.tab === tab?.id);
  return inTab.find((a) => a.focused) ?? inTab[0] ?? all.find((a) => a.focused) ?? null;
}

const hhmm = (iso) => { const d = new Date(iso); return isNaN(d) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

// Veredito de uma rodada: o que o painel mostra no topo e se ainda vale auditar.
function verdict(run, agent) {
  const a = run.audit;
  const working = agent?.status === "working";
  if (!agent && !a?.found) return { kind: "gone", text: "o agente foi fechado antes de receber o prompt" };
  if (!a?.found) return { kind: "wait", text: working ? "o agente está terminando outra coisa; o prompt está na fila" : "aguardando o agente receber o prompt" };
  const reused = a.steps.card?.how === "reaproveitado";
  const missing = STEPS.filter((s) => !a.steps[s.id]);
  if (a.issues.length) return { kind: "skip", text: `Pulou etapa: ${a.issues.join("; ")}`, missing, reused };
  if (!missing.length) return { kind: "ok", text: `Pipeline completo${a.key ? `: ${a.key}` : ""}${reused ? " (reaproveitado)" : ""}`, missing, reused };
  if (working) return { kind: "run", text: "em andamento", missing, reused };
  return { kind: "stop", text: `O agente parou e faltam ${missing.length} etapa(s). Pode estar esperando você no terminal.`, missing, reused };
}

export default class Ticket extends View {
  init(_props, cx) {
    this.runs = loadRuns();
    this.auditing = {};
    // Instruções opcionais que complementam o prompt fixo (ex.: "os cards são do SCRUM-1234, não desta sessão").
    this.extra = "";
    this.input = InputState.new({ placeholder: "Instruções extras" });
    this.input.on("change", (_e, cx) => { this.extra = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => { const a = targetAgent(); if (a) this.start(a, cx); });
    this.inputFocused = false;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.jira = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      const r = await exec("printenv", [JIRA_ENV]).catch(() => null);
      this.jira = (r?.stdout ?? "").trim().replace(/\/+$/, "") || null;
      cx.notify();
    });
    cx.timer.every(1500, (cx) => this.tick(cx));
  }

  tick(cx) {
    // Audita enquanto o agente trabalha (a cada ~4,5 s) e uma vez a cada troca de status.
    this.tickN = (this.tickN ?? 0) + 1;
    const live = new Map(agents().map((a) => [a.address, a]));
    for (const run of this.runs) {
      const agent = live.get(run.agent);
      if (!agent) continue;
      const due = agent.status === "working" ? this.tickN % 3 === 0 : run.auditedStatus !== agent.status;
      if (due) this.audit(run, agent.status, cx);
    }
  }

  start(agent, cx) {
    if (agent.app !== "claude-code" && agent.program?.key !== "claude") {
      notify({ title: "Ticket", body: `${agent.tab_name} não é Claude Code.`, level: "warning" });
      return;
    }
    const id = Math.random().toString(36).slice(2, 8);
    const extra = (this.extra ?? "").trim();
    const run = { id, tag: `ticket-run:${id}`, agent: agent.address, tab: agent.tab_name, space: agent.space_name, sentAt: Date.now(), audit: null, auditedStatus: null, extra: extra || null };
    this.runs = [run, ...loadRuns()];
    saveRuns(this.runs);
    cx.notify();
    const queued = agent.status === "working";
    cx.spawn(async (cx) => {
      const r = await hc(["send", agent.address, PROMPT(run.tag, extra)]).catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code !== 0) {
        this.runs = this.runs.filter((x) => x.id !== id);
        saveRuns(this.runs);
        notify({ title: "Ticket", body: `Não enviou: ${(r.stderr || "").trim().split("\n")[0]}`, level: "error" });
      } else {
        notify({ title: "Ticket", body: `Pipeline ${queued ? "na fila de" : "enviado para"} ${agent.tab_name} · ${agent.space_name}` });
        if (extra && (this.extra ?? "").trim() === extra) { this.extra = ""; this.input.set_value(""); }
      }
      cx.notify();
    });
  }

  audit(run, status, cx) {
    if (this.auditing[run.id]) return;
    this.auditing[run.id] = true;
    cx.spawn(async (cx) => {
      const args = [`${appHome()}/mods/ticket/audit.py`, run.tag, String(run.sentAt)];
      if (run.file) args.push(run.file);
      const r = await exec("python3", args, { timeout: 30_000 }).catch(() => null);
      this.auditing[run.id] = false;
      let a = null;
      try { a = JSON.parse(r?.stdout ?? ""); } catch { /* fica como estava */ }
      if (!a) return;
      const cur = this.runs.find((x) => x.id === run.id);
      if (!cur) return;
      cur.audit = a;
      if (a.found) cur.file = a.file;
      cur.auditedStatus = status;
      saveRuns(this.runs);
      cx.notify();
    });
  }

  openKey(key) {
    if (!this.jira) {
      notify({ title: "Ticket", body: `Defina ${JIRA_ENV} (ex.: https://sua-empresa.atlassian.net) para abrir o card.`, level: "warning" });
      return;
    }
    exec("open", [`${this.jira}/browse/${key}`]).catch(() => null);
  }

  forget(id, cx) {
    this.runs = this.runs.filter((x) => x.id !== id);
    saveRuns(this.runs);
    cx.notify();
  }

  button(id, label, color, t, onClick) {
    return div().id(id).px(9).py(4).rounded(6).border_1().border_color(t.border).text_size(12)
      .text_color(color ?? t.foreground).hover((s) => s.bg(t.hover))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  stepRow(step, run, v, agent, t) {
    const s = run.audit?.steps?.[step.id];
    const working = agent?.status === "working";
    const [glyph, color, note] = s
      ? ["✓", t.ansi2, `${hhmm(s.at)}${s.detail && s.detail !== "slash" ? ` · ${s.detail}` : ""}${s.how ? ` · ${s.how}` : ""}`]
      : !run.audit?.found || working ? ["○", t.dim, "pendente"]
      : ["✗", t.ansi1, "não rodou"];
    return h_flex().gap(8).items_start().py(3)
      .child(div().w(14).flex_none().text_color(color).font_semibold().child(glyph))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_color(s ? t.foreground : t.muted).child(step.label))
        .child(div().text_size(11).text_color(t.dim).truncate().child(`${step.sub} · ${note}`)));
  }

  runView(run, agent, t) {
    const v = verdict(run, agent);
    const color = { ok: t.ansi2, skip: t.ansi1, stop: t.ansi3, run: t.working, wait: t.muted, gone: t.dim }[v.kind];
    const key = run.audit?.key;
    return v_flex().gap(4)
      .child(div().px(10).py(8).rounded(8).bg(t.raised).text_size(12.5).text_color(color).font_medium().child(v.text))
      .children(STEPS.map((s) => this.stepRow(s, run, v, agent, t)))
      .child(h_flex().gap(6).flex_wrap().pt(6)
        .when(!!key, (el) => el.child(this.button(`open-${run.id}`, `Abrir ${key} ↗`, t.ansi2, t, () => this.openKey(key))))
        .child(this.button(`forget-${run.id}`, "Esquecer", t.dim, t, (cx) => this.forget(run.id, cx))))
      .when(!!run.extra, (el) => el.child(div().text_size(11).text_color(t.dim).child(`Instruções: ${run.extra}`)))
      .when((run.audit?.keys?.length ?? 0) > 1, (el) => el.child(div().text_size(11).text_color(t.dim).child(`Cards citados: ${run.audit.keys.join(", ")}`)));
  }

  // O bloco de disparo: para onde vai, o campo opcional e o botão, juntos num cartão só.
  composer(agent, mine, t) {
    const busy = mine && ["run", "wait"].includes(verdict(mine, agent).kind);
    const can = !!agent && !busy;
    const label = mine ? "Rodar de novo" : "Rodar";
    return v_flex().p(10).gap(8).rounded(10).bg(t.raised)
      .child(h_flex().gap(6).items_center().text_size(11.5)
        .child(div().text_color(t.dim).flex_none().child("Para"))
        .child(div().flex_1().min_w(0).truncate().text_color(agent ? t.foreground : t.dim).font_medium()
          .child(agent ? agent.space_name : "nenhum agente na aba")))
      .child(div().id("ticket-extra").h(32).px(10).flex().items_center().rounded(7).border_1()
        .border_color(this.inputFocused ? t.accent : t.border).bg(t.background).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Input.new(this.input).w_full().h_full().text_size(12).text_color(t.foreground)))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(11).text_color(t.dim).truncate()
          .child(busy ? "rodada em andamento" : "opcional · ex.: SCRUM-1234"))
        .child(div().id("ticket-run").h(28).px(14).flex().items_center().rounded(7).text_size(12).font_medium()
          .bg(can ? t.solid : t.hover).text_color(can ? t.solid_foreground : t.dim)
          .when(can, (el) => el.cursor_pointer().hover((s) => s.opacity(0.88)))
          .on_click((e, cx) => { cx.stop_propagation(); if (can) this.start(agent, cx); })
          .child(label)));
  }

  render(cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const agent = targetAgent();
    const live = new Map(agents().map((a) => [a.address, a]));
    const mine = agent ? this.runs.find((r) => r.agent === agent.address) : null;
    const others = this.runs.filter((r) => r !== mine);
    const section = (text) => div().pt(6).text_size(11).font_semibold().text_color(t.muted).child(text);

    return v_flex().id("ticket-root").size_full().min_h(0).text_size(13)
      .when(!bare, (el) => el.bg(t.chrome))
      .child(h_flex().h(bare ? 32 : 40).flex_none().px(14).items_center()
        .child(div().font_medium().text_color(t.foreground).child("Ticket")))
      .child(v_flex().id("ticket-body").flex_1().min_h(0).overflow_y_scrollbar().px(12).pb(12).gap(10)
        .child(this.composer(agent, mine, t))
        .when(!!mine, (el) => el.child(section("Esta sessão")).child(this.runView(mine, agent, t)))
        .when(others.length > 0, (el) => el
          .child(section(`Outras rodadas (${others.length})`))
          .child(v_flex().children(others.map((r) => {
            const v = verdict(r, live.get(r.agent));
            const mark = { ok: ["✓", t.ansi2], skip: ["✗", t.ansi1], stop: ["!", t.ansi3], run: ["●", t.working], wait: ["◌", t.muted], gone: ["–", t.dim] }[v.kind];
            return h_flex().id(`other-${r.id}`).gap(8).items_start().px(6).py(5).rounded(6).hover((s) => s.bg(t.hover))
              .when(!!r.audit?.key, (el) => el.cursor_pointer())
              .on_click(() => { if (r.audit?.key) this.openKey(r.audit.key); })
              .child(div().w(12).flex_none().text_color(mark[1]).child(mark[0]))
              .child(v_flex().flex_1().min_w(0)
                .child(div().truncate().text_color(t.foreground).child(r.audit?.key ?? r.space))
                .child(div().truncate().text_size(11).text_color(t.dim)
                  .child(`${r.audit?.key ? `${r.space} · ` : ""}${hhmm(new Date(r.sentAt).toISOString())}${r.extra ? ` · ${r.extra}` : ""}`)));
          })))));
  }
}
