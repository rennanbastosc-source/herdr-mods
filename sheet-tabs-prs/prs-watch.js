// Vigia de pull requests: uma consulta GraphQL do `gh` a cada minuto, resultado em
// shared("prs.state") para o painel PRs e o quadro de spaces lerem; avisos (toast) quando
// algo muda e o número de coisas pedindo você no ícone do Dock.
// Roda numa cópia só: a da barra de abas (sheet-tabs-prs), que está sempre na tela.
import { exec, shared, setShared, notify, setBadge, window, checking } from "herdr";

const POLL_MS = 60_000;
const QUERY = `
fragment pr on PullRequest {
  number title url isDraft reviewDecision headRefName updatedAt
  baseRefName headRefOid mergeStateStatus
  labels(first: 20) { nodes { name } }
  reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { slug } } } }
  repository { nameWithOwner }
  author { login }
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl }
    ... on StatusContext { context state targetUrl }
  } } } } } }
}
query {
  viewer {
    open: pullRequests(first: 40, states: OPEN, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...pr } }
    done: pullRequests(first: 60, states: [MERGED, CLOSED], orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { number state headRefName url repository { nameWithOwner } } }
  }
  review: search(query: "is:pr is:open archived:false review-requested:@me", type: ISSUE, first: 30) { nodes { ... on PullRequest { ...pr } } }
}`;

const FAIL = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
const PENDING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"]);

export const keyOf = (pr) => `${pr.repo}#${pr.number}`;

// Apta a mergear em staging pelo padrão do repo (skill bulk-merge-pr), no que dá para ver
// barato a cada minuto. O resto (review da review-pr no head atual, CodeRabbit Critical/Major
// aberto) o painel confere na hora do clique, antes de pedir a confirmação.
const MERGE_BLOCKED = new Set(["DIRTY", "BLOCKED", "BEHIND"]);
function readyToMerge(p) {
  return p.base === "staging" && !p.draft && p.review === "APPROVED" && p.ci === "ok"
    && p.labels.includes("approved") && !p.labels.includes("don't merge")
    && !MERGE_BLOCKED.has(p.mergeState);
}

function slim(n) {
  const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const failing = [], seen = new Set();
  let pending = 0;
  for (const c of rollup?.contexts?.nodes ?? []) {
    const name = c.name ?? c.context;
    const s = c.__typename === "StatusContext" ? c.state : (c.status !== "COMPLETED" ? "PENDING" : c.conclusion);
    if (FAIL.has(s) && !seen.has(name)) { seen.add(name); failing.push({ name, url: c.detailsUrl ?? c.targetUrl ?? null }); }
    else if (PENDING.has(s)) pending++;
  }
  const st = rollup?.state;
  const ci = !rollup ? null : FAIL.has(st) ? "fail" : PENDING.has(st) ? "pending" : "ok";
  const p = {
    number: n.number, title: n.title, url: n.url, draft: n.isDraft, review: n.reviewDecision,
    branch: n.headRefName, repo: n.repository.nameWithOwner, author: n.author?.login ?? null,
    base: n.baseRefName, head: n.headRefOid, mergeState: n.mergeStateStatus,
    labels: (n.labels?.nodes ?? []).map((l) => l.name),
    // Revisores chamados que ainda não revisaram (o GitHub tira da lista quem já revisou).
    requested: (n.reviewRequests?.nodes ?? []).map((r) => r.requestedReviewer?.login ?? r.requestedReviewer?.slug).filter(Boolean),
    ci, failing, pending,
  };
  p.ready = readyToMerge(p);
  return p;
}

export async function fetchPrs() {
  const r = await exec("gh", ["api", "graphql", "-f", `query=${QUERY}`], { timeout: 45_000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n")[0] || "gh falhou");
  const d = JSON.parse(r.stdout).data;
  return {
    at: Date.now(),
    mine: d.viewer.open.nodes.map(slim),
    review: d.review.nodes.filter((n) => n?.number).map(slim),
    done: d.viewer.done.nodes.map((n) => ({ number: n.number, state: n.state, branch: n.headRefName, url: n.url, repo: n.repository.nameWithOwner })),
  };
}

// O que mudou entre duas leituras e vale um aviso.
function changes(prev, next) {
  if (!prev) return [];
  const out = [];
  const before = new Map(prev.mine.map((p) => [keyOf(p), p]));
  for (const p of next.mine) {
    const b = before.get(keyOf(p));
    if (!b) continue;
    const name = `#${p.number}`;
    if (p.ci === "fail" && b.ci !== "fail") out.push({ level: "error", title: `CI quebrou na ${name}`, body: `${p.failing.map((f) => f.name).join(", ") || "check falhou"} · ${p.title}` });
    if (p.ci === "ok" && b.ci === "pending") out.push({ level: "success", title: `CI verde na ${name}`, body: p.title });
    if (p.review === "APPROVED" && b.review !== "APPROVED") out.push({ level: "success", title: `${name} aprovada`, body: p.title });
    if (p.ready && !b.ready) out.push({ level: "success", title: `${name} pronta pra mergear`, body: p.title });
    if (p.review === "CHANGES_REQUESTED" && b.review !== "CHANGES_REQUESTED") out.push({ level: "warning", title: `Pediram mudanças na ${name}`, body: p.title });
  }
  const openBefore = new Set(prev.mine.map(keyOf));
  const doneBefore = new Set(prev.done.map(keyOf));
  for (const d of next.done) {
    if (openBefore.has(keyOf(d)) && !doneBefore.has(keyOf(d))) {
      out.push({ level: d.state === "MERGED" ? "success" : "info", title: `#${d.number} ${d.state === "MERGED" ? "mergeada" : "fechada"}`, body: d.branch });
    }
  }
  const reviewBefore = new Set(prev.review.map(keyOf));
  for (const p of next.review) {
    if (!reviewBefore.has(keyOf(p))) out.push({ level: "info", title: `Pediram sua review: #${p.number}`, body: `${p.author ?? ""} · ${p.title}` });
  }
  return out;
}

// CI vermelho ou mudanças pedidas nas suas + reviews pedidas a você.
export function attention(state) {
  if (!state) return 0;
  return state.mine.filter((p) => p.ci === "fail" || p.review === "CHANGES_REQUESTED").length + state.review.length;
}

export class PrWatch {
  constructor() {
    this.busy = false;
    this.refreshToken = shared("prs.refresh") ?? null;
    this.badge = undefined;
  }

  start(cx) {
    if (checking()) return;
    this.setBadge(attention(shared("prs.state")));
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.poll(cx);
    });
    this.poll(cx);
  }

  // Chamado no render: o painel pede atualização gravando um token novo em prs.refresh.
  maybeRefresh(cx) {
    if (checking()) return;
    const token = shared("prs.refresh") ?? null;
    if (token === this.refreshToken) return;
    this.refreshToken = token;
    this.poll(cx);
  }

  setBadge(n) {
    if (n === this.badge) return;
    this.badge = n;
    setBadge(n ? String(n) : null);
  }

  poll(cx) {
    if (this.busy) return;
    this.busy = true;
    setShared("prs.loading", true);
    cx.spawn(async () => {
      try {
        const next = await fetchPrs();
        const found = changes(shared("prs.state"), next);
        if (found.length > 4) {
          notify({ title: `${found.length} mudanças nas suas PRs`, body: found.map((f) => f.title).join(" · "), level: "info", action: { name: "sheet-tabs-prs.prs" } });
        } else {
          for (const f of found) notify({ ...f, action: { name: "sheet-tabs-prs.prs" } });
        }
        setShared("prs.state", next);
        setShared("prs.error", null);
        this.setBadge(attention(next));
      } catch (e) {
        setShared("prs.error", String(e?.message ?? e));
      }
      this.busy = false;
      setShared("prs.loading", false);
    });
  }
}
