import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Popover } from "gpui-base";
import { exec, hc, spaces, agents, theme, props, run, shared, setShared, openOverlay, closeOverlay, checking } from "herdr";
// Mesma chave do vigia (sheet-tabs-prs/prs-watch.js).
const keyOf = (pr) => `${pr.repo}#${pr.number}`;

// Painel de pull requests. Os dados vêm do vigia (sheet-tabs-prs/prs-watch.js), que roda na barra de abas e grava
// shared("prs.state"); aqui só se lê, e o ↻ pede uma leitura nova por shared("prs.refresh").

const REPO_RE = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/;

// Conferência fresca de uma PR antes do merge: o que o vigia não traz (review da review-pr,
// threads do CodeRabbit) e o que pode ter mudado desde a última leitura (head, CI, conflito).
const MERGE_QUERY = `query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){
  state isDraft baseRefName headRefOid mergeStateStatus reviewDecision
  labels(first:20){nodes{name}}
  commits(last:1){nodes{commit{statusCheckRollup{state}}}}
  reviews(last:50){nodes{body state commit{oid}}}
  reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{author{login} body}}}}
}}}`;

// Resultado da review: a linha **Resultado:** quando existe; senão o estado da review no GitHub
// (APPROVED passa, CHANGES_REQUESTED barra); review só comentada (PR própria) passa se o texto aprova.
function reviewResult(rv) {
  const line = rv.body.match(/\*\*Resultado:\*\*\s*(.+)/)?.[1]?.trim();
  if (line) return line.includes("APROVADO") ? { text: line } : { error: line };
  if (rv.state === "APPROVED") return { text: "✅ APROVADO (review aprovada no GitHub)" };
  if (rv.state === "CHANGES_REQUESTED") return { error: "pediu mudanças" };
  if (/mudanças necessárias/i.test(rv.body)) return { error: "mudanças necessárias" };
  if (/\b(aprovad[oa]|sem bloqueio)\b/i.test(rv.body)) return { text: "✅ APROVADO (texto da review)" };
  return { error: "sem resultado" };
}

// Os critérios da skill bulk-merge-pr, na ordem dela. Devolve o motivo de pular ou o resumo para a confirmação.
function mergeVerdict(d) {
  if (d.state !== "OPEN") return { error: `PR ${d.state === "MERGED" ? "já mergeada" : "fechada"}` };
  if (d.baseRefName !== "staging") return { error: `base é ${d.baseRefName}, não staging` };
  if (d.isDraft) return { error: "PR em rascunho" };
  const labels = d.labels.nodes.map((l) => l.name);
  if (labels.includes("don't merge")) return { error: "tem a label don't merge" };
  if (!labels.includes("approved")) return { error: "falta a label approved" };
  if (d.reviewDecision !== "APPROVED") return { error: "sem aprovação formal no GitHub" };
  const ms = { DIRTY: "conflito com staging", BEHIND: "atrás de staging", BLOCKED: "bloqueada pela proteção da branch" }[d.mergeStateStatus];
  if (ms) return { error: ms };
  if (d.commits.nodes[0]?.commit?.statusCheckRollup?.state !== "SUCCESS") return { error: "CI não está todo verde" };
  const rabbit = d.reviewThreads.nodes.filter((th) => !th.isResolved).map((th) => th.comments.nodes[0])
    .filter((c) => c?.author?.login === "coderabbitai" && /<\/picture> (Critical|Major)\*\*/.test(c.body)).length;
  if (rabbit > 0) return { error: `CodeRabbit: ${rabbit} Critical/Major sem resolver` };
  // A chave de máquina da review-pr/review-pr-lite é o carimbo `<!-- review-pr sha:… -->`; o template
  // (`# Review da PR`, **Resultado:**, **Head:**) nem sempre vem inteiro, ex. review lite escrita à mão.
  const rv = [...d.reviews.nodes].reverse().find((r) => r.body.includes("<!-- review-pr") || r.body.startsWith("# Review da PR"));
  if (!rv) return { error: "sem review da review-pr" };
  const result = reviewResult(rv);
  if (result.error) return { error: `review: ${result.error}` };
  const head = rv.body.match(/<!-- review-pr[^ ]* sha:([0-9a-f]+)/)?.[1]
    ?? rv.body.match(/\*\*Head:\*\* `([0-9a-f]+)`/)?.[1]
    ?? rv.commit?.oid;
  if (!head) return { error: "review sem head (nem carimbo, nem linha Head)" };
  const summary = `Review: ${result.text} · CodeRabbit ok · CI verde · head ${d.headRefOid.slice(0, 8)}`;
  // Review de head anterior: o painel aceita se o que entrou depois for só merge de staging.
  if (!d.headRefOid.startsWith(head)) return { reviewHead: head, head: d.headRefOid, summary };
  return { head: d.headRefOid, summary };
}

// Do head atual até o head da review, pelo primeiro pai (a linha da própria branch): cada passo tem
// que ser merge de staging na branch, "Merge branch 'staging' …" (botão Update branch do GitHub) ou
// "Merge remote-tracking branch 'origin/staging' …". Devolve o motivo de recusar, ou null.
const STAGING_MERGE = /^Merge (remote-tracking )?branch '(origin\/)?staging'/;
const MAX_MERGES = 15;
async function onlyStagingMergesSince(repo, reviewHead, head) {
  let sha = head;
  for (let i = 0; i <= MAX_MERGES; i++) {
    if (sha.startsWith(reviewHead)) return null;
    const r = await exec("gh", ["api", `repos/${repo}/commits/${sha}`, "--jq", "{message: .commit.message, parents: [.parents[].sha]}"], { timeout: 30_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n")[0] || "gh falhou");
    const c = JSON.parse(r.stdout);
    if (c.parents.length < 2 || !STAGING_MERGE.test(c.message)) {
      return `review é do ${reviewHead}; depois dele entrou ${sha.slice(0, 8)} (${c.message.split("\n")[0].slice(0, 60)}), que não é merge de staging`;
    }
    sha = c.parents[0];
  }
  return `review é do ${reviewHead}; mais de ${MAX_MERGES} merges depois dele`;
}

// Quem pode revisar no repo (assignableUsers) e quem é você, para tirar da lista.
const PEOPLE_QUERY = `query($o:String!,$r:String!){viewer{login} repository(owner:$o,name:$r){
  assignableUsers(first:100){nodes{login name}}
}}`;
const RECENT_KEY = "reviewers.recent";
const RECENT_MAX = 12;
const personLabel = (u) => u.name ? `${u.name.split(" ")[0]} · ${u.login}` : u.login;

function activeSpace() {
  return spaces().find((s) => s.active) ?? null;
}

function hhmm(ms) {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// A space cuja branch é a da PR, e um agente nela para receber a falha.
function spaceFor(pr) {
  return spaces().find((s) => s.branch === pr.branch) ?? null;
}
function agentFor(space) {
  if (!space) return null;
  const here = agents().filter((a) => a.space === space.id);
  return here.find((a) => a.status !== "working") ?? here[0] ?? null;
}

export default class Prs extends View {
  init(_props, cx) {
    this.open = null;        // PR expandida (repo#número)
    this.others = false;     // seção de outros repositórios aberta
    this.sent = {};          // repo#número -> texto do envio ao agente
    this.repos = {};         // pasta -> owner/repo
    this.merge = {};         // repo#número -> { phase: checking|confirm|merging|done|error, text, head }
    this.people = {};        // owner/repo -> { users, me } | { loading } | { error }
    this.askNote = {};       // repo#número -> texto do último pedido (enviando, falhou)
    try { this.recent = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]"); } catch { this.recent = []; }
    // Menu suspenso de revisores (Popover ancorado no campo): qual PR está com ele aberto e a busca.
    this.rvOpen = null;
    this.filter = "";
    this.input = InputState.new({ placeholder: "Buscar pessoa" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    // O drawer guarda quem você chamou por último (localStorage dele) e o publica para o popup.
    if (!checking()) setShared("prs.recent", this.recent);
    if (checking()) return;
    cx.timer.every(3000, (cx) => this.resolveRepo(cx));
    this.resolveRepo(cx);
  }

  // owner/repo da space ativa, pelo remote origin (cacheado por pasta).
  resolveRepo(cx) {
    const sp = activeSpace();
    if (!sp?.folder || sp.folder in this.repos) return;
    this.repos[sp.folder] = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["remote", "get-url", "origin"], { cwd: sp.folder, on: sp.machine });
        this.repos[sp.folder] = r.stdout.trim().match(REPO_RE)?.[1] ?? null;
      } catch { /* pasta sem git */ }
      cx.notify();
    });
  }

  toAgent(pr, cx) {
    const sp = spaceFor(pr), agent = agentFor(sp);
    if (!agent) return;
    const checks = pr.failing.map((f) => `- ${f.name}${f.url ? `: ${f.url}` : ""}`).join("\n");
    const text = `O CI da PR #${pr.number} (${pr.url}) falhou nestes checks:\n${checks}\nInvestiga a causa e corrige.`;
    this.sent[keyOf(pr)] = "enviando…";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", agent.address, text]).catch((e) => ({ code: 1, stderr: String(e) }));
      this.sent[keyOf(pr)] = r.code === 0 ? `enviado para ${sp.name}` : `falhou: ${(r.stderr || "").trim().split("\n")[0]}`;
      cx.notify();
    });
  }

  // Revisores pendentes da PR: o que o vigia trouxe, corrigido pelos pedidos feitos aqui depois da leitura dele.
  requestedOf(pr) {
    const at = shared("prs.state")?.at ?? 0;
    const set = new Set(pr.requested ?? []);
    for (const [login, a] of Object.entries(shared("prs.asked")?.[keyOf(pr)] ?? {})) {
      if (a.at < at) continue;
      if (a.on) set.add(login); else set.delete(login);
    }
    return [...set];
  }

  loadPeople(repo, cx) {
    if (this.people[repo] && !this.people[repo].error) return;
    const [owner, name] = repo.split("/");
    this.people[repo] = { loading: true };
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["api", "graphql", "-f", `query=${PEOPLE_QUERY}`, "-f", `o=${owner}`, "-f", `r=${name}`], { timeout: 30_000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n")[0] || "gh falhou");
        const d = JSON.parse(r.stdout).data;
        this.people[repo] = { me: d.viewer.login, users: d.repository.assignableUsers.nodes };
      } catch (e) {
        this.people[repo] = { error: String(e?.message ?? e) };
      }
      cx.notify();
    });
  }

  // Clique num nome: pede a review; num nome já pedido, retira o pedido.
  toggleReviewer(pr, login, cx) {
    const k = keyOf(pr), on = !this.requestedOf(pr).includes(login);
    this.askNote[k] = on ? `pedindo review a ${login}…` : `retirando o pedido a ${login}…`;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("gh", ["pr", "edit", String(pr.number), "--repo", pr.repo, on ? "--add-reviewer" : "--remove-reviewer", login], { timeout: 30_000 })
        .catch((e) => ({ code: 1, stderr: String(e) }));
      if (r.code === 0) {
        const asked = { ...(shared("prs.asked") ?? {}) };
        asked[k] = { ...(asked[k] ?? {}), [login]: { on, at: Date.now() } };
        setShared("prs.asked", asked);
        this.askNote[k] = on ? `✓ review pedida a ${login}` : `pedido a ${login} retirado`;
        if (on) {
          this.recent = [login, ...this.recent.filter((l) => l !== login)].slice(0, RECENT_MAX);
          localStorage.setItem(RECENT_KEY, JSON.stringify(this.recent));
          setShared("prs.recent", this.recent);
        }
        setShared("prs.refresh", Date.now());
      } else {
        this.askNote[k] = `falhou: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}`;
      }
      cx.notify();
    });
  }

  // Nome de exibição de um login, pelos assignableUsers já carregados do repo.
  nameOf(repo, login) {
    const u = this.people[repo]?.users?.find((x) => x.login === login);
    return u?.name ? u.name.split(" ")[0] : login;
  }

  setReviewersOpen(k, open, pr, cx) {
    this.rvOpen = open ? k : null;
    if (open) {
      this.filter = "";
      this.input.set_value("");
      this.loadPeople(pr.repo, cx);
      cx.timer.after(60, () => this.input.focus());
    }
    cx.notify();
  }

  // O campo tipo select e o menu suspenso preso a ele. O mesmo clique no campo abre e fecha;
  // clique fora, Esc ou OK fecham.
  reviewersSelect(pr, requested, t) {
    const k = keyOf(pr), open = this.rvOpen === k;
    const trigger = h_flex().id(`rq-${k}`).h(28).px(9).gap(6).items_center().rounded(6).border_1()
      .border_color(open ? t.accent : t.input).bg(t.background).cursor_pointer().hover((s) => s.border_color(t.accent))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(requested.length ? t.foreground : t.dim)
        .child(requested.length ? requested.map((l) => this.nameOf(pr.repo, l)).join(", ") : "Escolher revisores"))
      .child(div().flex_none().text_size(10).text_color(t.muted).child(open ? "▴" : "▾"));
    return Popover.new(`rvp-${k}`).anchor("top_left").open(open)
      .on_open_change((o, cx) => this.setReviewersOpen(k, o, pr, cx))
      .trigger(trigger)
      .content(this.reviewersMenu(pr, t));
  }

  // A lista: busca, uma linha por pessoa com caixa marcada quando a review já foi pedida.
  // Quem já foi chamado vem primeiro, depois quem você chamou por último.
  reviewersMenu(pr, t) {
    const k = keyOf(pr), ppl = this.people[pr.repo], note = this.askNote[k];
    const requested = new Set(this.requestedOf(pr));
    const rank = (u) => { const i = this.recent.indexOf(u.login); return i < 0 ? RECENT_MAX : i; };
    const q = (this.filter ?? "").trim().toLowerCase();
    const users = (ppl?.users ?? []).filter((u) => u.login !== ppl.me && u.login !== pr.author)
      .filter((u) => !q || u.login.toLowerCase().includes(q) || (u.name ?? "").toLowerCase().includes(q))
      .sort((a, b) => (requested.has(b.login) - requested.has(a.login)) || rank(a) - rank(b) || personLabel(a).localeCompare(personLabel(b)));
    const msg = (text, color) => div().px(8).py(6).text_size(12).text_color(color ?? t.dim).child(text);
    return v_flex().id(`rv-menu-${k}`).w(272).mt(4).p(5).gap(4).rounded(9).border_1().border_color(t.border)
      .bg(t.popover).shadow_lg().text_size(12.5)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .child(div().h(28).px(8).flex().items_center().rounded(6).border_1().border_color(t.input).bg(t.background).cursor_text()
        .child(Input.new(this.input).w_full().h_full().text_size(12).text_color(t.foreground)))
      .child(v_flex().id(`rv-list-${k}`).max_h(270).overflow_y_scrollbar()
        .when(!ppl || ppl.loading, (el) => el.child(msg("buscando quem pode revisar…")))
        .when(!!ppl?.error, (el) => el.child(msg(`Não deu pra listar: ${ppl.error}`, t.ansi1)))
        .when(!!ppl?.users && users.length === 0, (el) => el.child(msg(q ? "ninguém com esse nome" : "ninguém além de você pode revisar")))
        .children(users.map((u) => {
          const on = requested.has(u.login);
          return h_flex().id(`rv-${k}-${u.login}`).h(30).px(8).gap(9).flex_none().items_center().rounded(6).cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((e, cx) => { cx.stop_propagation(); this.toggleReviewer(pr, u.login, cx); })
            .child(div().size(15).flex_none().flex().items_center().justify_center().rounded(4).border_1()
              .border_color(on ? t.accent : t.input).when(on, (el) => el.bg(t.accent)).text_size(10).text_color(t.accent_foreground).child(on ? "✓" : ""))
            .child(div().flex_none().text_color(t.foreground).child(u.name ? u.name.split(" ")[0] : u.login))
            .when(!!u.name, (el) => el.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(u.login)));
        })))
      .child(h_flex().px(4).pt(4).gap(8).items_center().border_t_1().border_color(t.border)
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(note?.startsWith("falhou") ? t.ansi1 : t.dim)
          .child(note ?? (requested.size ? `${requested.size} chamado${requested.size > 1 ? "s" : ""}` : "ninguém chamado")))
        .child(div().id(`rv-ok-${k}`).h(26).px(14).flex().items_center().rounded(6).bg(t.solid).text_color(t.solid_foreground)
          .text_size(12).font_medium().cursor_pointer().hover((s) => s.opacity(0.88))
          .on_click((e, cx) => { cx.stop_propagation(); this.rvOpen = null; cx.notify(); })
          .child("OK")));
  }

  // 1º clique: confere tudo de novo e, se passar, troca o botão por "Confirmar merge".
  checkMerge(pr, cx) {
    const k = keyOf(pr), [owner, name] = pr.repo.split("/");
    this.merge[k] = { phase: "checking", text: "conferindo review, CodeRabbit e CI…" };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["api", "graphql", "-f", `query=${MERGE_QUERY}`, "-f", `o=${owner}`, "-f", `r=${name}`, "-F", `n=${pr.number}`], { timeout: 45_000 });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n")[0] || "gh falhou");
        const v = mergeVerdict(JSON.parse(r.stdout).data.repository.pullRequest);
        if (v.reviewHead) {
          const why = await onlyStagingMergesSince(pr.repo, v.reviewHead, v.head);
          if (why) v.error = why;
          else v.summary += ` · review do ${v.reviewHead}, depois só merge de staging`;
        }
        this.merge[k] = v.error ? { phase: "error", text: `Não dá pra mergear: ${v.error}` } : { phase: "confirm", text: v.summary, head: v.head };
      } catch (e) {
        this.merge[k] = { phase: "error", text: `Falhou a conferência: ${String(e?.message ?? e)}` };
      }
      cx.notify();
    });
  }

  // 2º clique: merge commit (padrão do repo), travado no head conferido. Head novo → o GitHub recusa.
  doMerge(pr, cx) {
    const k = keyOf(pr), m = this.merge[k];
    if (m?.phase !== "confirm") return;
    this.merge[k] = { phase: "merging", text: "mergeando em staging…" };
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await exec("gh", ["pr", "merge", String(pr.number), "--repo", pr.repo, "--merge", "--match-head-commit", m.head], { timeout: 60_000 })
        .catch((e) => ({ code: 1, stderr: String(e) }));
      this.merge[k] = r.code === 0
        ? { phase: "done", text: `✓ #${pr.number} mergeada em staging` }
        : { phase: "error", text: `Merge falhou: ${(r.stderr || r.stdout || "").trim().split("\n")[0]}` };
      if (r.code === 0) setShared("prs.refresh", Date.now());
      cx.notify();
    });
  }

  mergeControls(pr, t) {
    const k = keyOf(pr), m = this.merge[k];
    if (m?.phase === "confirm") {
      return h_flex().gap(6)
        .child(this.button(`mc-${k}`, `Confirmar merge #${pr.number}`, t.ansi2, t, (cx) => this.doMerge(pr, cx)))
        .child(this.button(`mx-${k}`, "Cancelar", t.dim, t, (cx) => { delete this.merge[k]; cx.notify(); }));
    }
    if (m && m.phase !== "error") return null;
    return this.button(`mg-${k}`, "Mergear em staging", t.ansi2, t, (cx) => this.checkMerge(pr, cx));
  }

  button(id, label, color, t, onClick, solid = false) {
    return div().id(id).h(26).px(10).flex().items_center().rounded(6).text_size(11.5).font_medium().cursor_pointer()
      .when(solid, (el) => el.bg(color ?? t.solid).text_color(t.background))
      .when(!solid, (el) => el.bg(t.background).border_1().border_color(t.border).text_color(color ?? t.foreground))
      .hover((s) => s.opacity(0.85))
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  mergeControls(pr, t) {
    const k = keyOf(pr), m = this.merge[k];
    if (m?.phase === "confirm") {
      return h_flex().gap(6)
        .child(this.button(`mc-${k}`, `Confirmar merge #${pr.number}`, t.ansi2, t, (cx) => this.doMerge(pr, cx), true))
        .child(this.button(`mx-${k}`, "Cancelar", t.muted, t, (cx) => { delete this.merge[k]; cx.notify(); }));
    }
    if (m && m.phase !== "error") return null;
    return this.button(`mg-${k}`, "Mergear em staging", t.ansi2, t, (cx) => this.checkMerge(pr, cx), true);
  }

  chip(text, color, t) {
    return div().px(6).py(1).rounded(5).bg(t.background).text_size(10.5).font_medium().text_color(color).child(text);
  }

  label(text, t) {
    return div().text_size(10.5).font_semibold().text_color(t.dim).child(text);
  }

  // Sua PR pronta pra revisar e sem ninguém chamado.
  needsReviewer(pr, mine) {
    return mine && !pr.draft && pr.review !== "APPROVED" && this.requestedOf(pr).length === 0;
  }

  details(pr, t, mine) {
    const sp = spaceFor(pr), agent = agentFor(sp), k = keyOf(pr);
    const requested = mine ? this.requestedOf(pr) : [];
    const m = this.merge[k];
    const merge = pr.ready === true ? this.mergeControls(pr, t) : null;
    return v_flex().gap(10).mt(6).p(10).rounded(8).bg(t.raised)
      .on_click((e, cx) => cx.stop_propagation())
      // Checks
      .child(v_flex().gap(3)
        .child(this.label("CHECKS", t))
        .when(pr.failing.length > 0, (el) => el.children(pr.failing.map((f, i) =>
          h_flex().id(`fail-${k}-${i}`).gap(6).items_center().rounded(4).px(2).hover((s) => s.bg(t.hover))
            .on_click((e, cx) => { cx.stop_propagation(); if (f.url) exec("open", [f.url]).catch(() => null); })
            .child(div().text_size(11.5).text_color(t.ansi1).child("✗"))
            .child(div().flex_1().truncate().text_size(12).text_color(t.foreground).child(f.name))
            .when(!!f.url, (el) => el.child(div().text_size(11).text_color(t.dim).child("log ↗"))))))
        .when(pr.pending > 0, (el) => el.child(div().text_size(12).text_color(t.ansi3).child(`${pr.pending} rodando`)))
        .when(pr.ci === "ok", (el) => el.child(div().text_size(12).text_color(t.ansi2).child("todos passaram")))
        .when(!pr.ci, (el) => el.child(div().text_size(12).text_color(t.dim).child("sem checks")))
        .when(pr.failing.length > 0 && !!agent, (el) => el.child(h_flex().pt(2).child(this.button(`ag-${k}`, "Mandar falha pro agente", t.ansi3, t, (cx) => this.toAgent(pr, cx)))))
        .when(pr.failing.length > 0 && !agent, (el) => el.child(div().text_size(11).text_color(t.dim).child(sp ? "Nenhum agente na space desta branch." : "Nenhuma space aberta nesta branch.")))
        .when(!!this.sent[k], (el) => el.child(div().text_size(11).text_color(t.dim).child(this.sent[k]))))
      // Revisores: um campo do tipo select com o menu suspenso preso a ele.
      .when(mine && !pr.draft, (el) => el.child(v_flex().gap(4)
        .child(this.label("REVISORES", t))
        .child(this.reviewersSelect(pr, requested, t))))
      // Ações
      .child(h_flex().gap(6).flex_wrap()
        .when(!!merge, (el) => el.child(merge))
        .child(this.button(`gh-${k}`, "GitHub ↗", null, t, () => exec("open", [pr.url]).catch(() => null)))
        .when(!!sp && !sp.active, (el) => el.child(this.button(`go-${k}`, "Ir pra space", null, t, () => {
          run("space.select", { id: sp.id });
          const ov = props()?.overlay;
          if (ov) closeOverlay(ov);
        }))))
      .when(!!m, (el) => el.child(div().text_size(11).text_color(m.phase === "error" ? t.ansi1 : m.phase === "done" ? t.ansi2 : t.dim).child(m.text)));
  }

  row(pr, t, branch, showAuthor, showRepo) {
    const k = keyOf(pr), expanded = this.open === k, mine = !showAuthor;
    const dot = { fail: t.ansi1, pending: t.ansi3, ok: t.ansi2 }[pr.ci] ?? t.dim;
    const ciTip = { fail: "CI falhou", pending: "CI rodando", ok: "CI verde" }[pr.ci] ?? "sem CI";
    const rv = { APPROVED: ["aprovada", t.ansi2], CHANGES_REQUESTED: ["mudanças pedidas", t.ansi1] }[pr.review];
    const here = branch && pr.branch === branch;
    const meta = [`#${pr.number}`, showRepo ? pr.repo.split("/")[1] : null, showAuthor ? pr.author : pr.branch].filter(Boolean).join(" · ");
    const noReviewer = this.needsReviewer(pr, mine);
    return v_flex()
      .id(`pr-${k}`)
      .px(10).py(7).rounded(8).cursor_pointer()
      .when(expanded, (el) => el.bg(t.hover))
      .when(!expanded, (el) => el.hover((s) => s.bg(t.hover)))
      .on_click((_e, cx) => { this.open = expanded ? null : k; if (!expanded && mine) this.loadPeople(pr.repo, cx); cx.notify(); })
      .child(h_flex().gap(8).items_center()
        .child(div().id(`dot-${k}`).size(7).flex_none().rounded(4).bg(dot).tooltip(ciTip))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).when(here, (el) => el.font_medium()).child(pr.title)))
      .child(h_flex().pl(15).pt(3).gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(meta))
        .when(here, (el) => el.child(this.chip("esta space", t.accent, t)))
        .when(pr.draft, (el) => el.child(this.chip("rascunho", t.muted, t)))
        .when(pr.ready === true, (el) => el.child(this.chip("pronta pra merge", t.ansi2, t)))
        .when(pr.ready !== true && !!rv, (el) => el.child(this.chip(rv[0], rv[1], t)))
        .when(noReviewer, (el) => el.child(div().id(`ask-${k}`).child(this.chip("sem revisor", t.ansi3, t))
          .on_click((e, cx) => { cx.stop_propagation(); this.open = k; this.setReviewersOpen(k, true, pr, cx); }))))
      .when(expanded, (el) => el.child(this.details(pr, t, mine)));
  }

  heading(id, text, t, onClick) {
    return div().id(id).px(10).pt(14).pb(4).text_size(10.5).font_semibold().text_color(t.dim)
      .when(!!onClick, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => onClick(cx)))
      .child(text);
  }

  render(cx) {
    const t = theme();
    const bare = props()?.bare === true;
    const recent = shared("prs.recent");
    if (Array.isArray(recent) && recent.join() !== this.recent.join() && !checking()) {
      this.recent = recent;
      localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    }
    const state = shared("prs.state");
    const loading = shared("prs.loading") === true;
    const error = shared("prs.error");
    const sp = activeSpace();
    const repo = sp ? this.repos[sp.folder] : null;
    const branch = sp?.branch ?? null;
    const mine = state?.mine ?? [], review = state?.review ?? [];
    const here = repo ? mine.filter((p) => p.repo === repo) : mine;
    const others = repo ? mine.filter((p) => p.repo !== repo) : [];
    const empty = (text) => div().px(10).py(6).text_size(12).text_color(t.dim).child(text);
    const nothing = !!state && review.length === 0 && here.length === 0 && others.length === 0;

    return v_flex().id("root").size_full().min_h(0).text_size(13)
      .when(!bare, (el) => el.bg(t.chrome))
      .child(h_flex().h(bare ? 32 : 40).flex_none().px(14).gap(8).items_center()
        .when(!bare, (el) => el.border_b(1).border_color(t.border))
        .child(div().font_medium().flex_1().text_color(t.foreground).child("Pull requests"))
        .child(div().text_size(11).text_color(t.dim).child(loading ? "atualizando…" : state ? hhmm(state.at) : ""))
        .child(div().id("refresh").px(6).rounded(4).text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Atualizar").on_click(() => setShared("prs.refresh", Date.now()))
          .child("↻")))
      .child(v_flex().id("list").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(10)
        .when(!!error, (el) => el.child(div().p(10).text_size(12).text_color(t.ansi1).child(error)))
        .when(!state && !error, (el) => el.child(empty(loading ? "buscando PRs…" : "aguardando a primeira leitura…")))
        .when(nothing, (el) => el.child(empty("Nenhuma PR aberta sua e ninguém pediu sua review.")))
        .when(review.length > 0, (el) => el
          .child(this.heading("h-review", `PEDEM SUA REVIEW · ${review.length}`, t))
          .children(review.map((p) => this.row(p, t, branch, true, true))))
        .when(!!state && (here.length > 0 || others.length === 0) && !nothing, (el) => el
          .child(this.heading("h-mine", `MINHAS${repo ? ` · ${repo.split("/")[1].toUpperCase()}` : ""} · ${here.length}`, t))
          .when(here.length === 0, (el) => el.child(empty("nenhuma neste repositório")))
          .children(here.map((p) => this.row(p, t, branch, false, !repo))))
        .when(others.length > 0, (el) => el
          .child(this.heading("h-others", `${this.others ? "▾" : "▸"} OUTROS REPOSITÓRIOS · ${others.length}`, t, (cx) => { this.others = !this.others; cx.notify(); }))
          .when(this.others, (el) => el.children(others.map((p) => this.row(p, t, branch, false, true))))));
  }
}
