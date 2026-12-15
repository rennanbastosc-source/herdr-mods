# herdr-mods

Mods do Herdr que uso no dia a dia, para quem quiser copiar.

| Pasta | O que é |
|---|---|
| `ticket/` | Drawer **Ticket**: manda ao agente em foco o pipeline de card do Jira (diagnose → busca de card → create-jira-ticket → card → jira-estimator → Notion → índice) e audita no transcript do Claude Code (`audit.py`) se alguma etapa foi pulada. |
| `prs/` | Drawer **PRs**: suas PRs e as que pedem sua review, com CI, revisores (pedir/retirar), "mandar falha pro agente" e merge em `staging` com conferência (label `approved`, aprovação, CI verde, CodeRabbit, review-pr no head). |
| `sheet-tabs-prs/` | Clone da barra de abas nativa (`sheet-tabs` 0.1.20) com os botões PRs/Ticket e o **vigia de PRs** (`prs-watch.js`): consulta o GitHub a cada minuto, avisa por toast e põe o contador no Dock. **O painel de PRs não tem dados sem ele.** |

## Instalar

```sh
git clone https://github.com/rennanbastosc-source/herdr-mods.git
cp -R herdr-mods/{ticket,prs,sheet-tabs-prs} ~/.config/herdr-app/mods/
```

Depois troque, no Herdr, a barra de abas `sheet-tabs` pela `sheet-tabs-prs`.

Requisitos: `gh` logado (o vigia e o painel usam `gh api graphql`) e `python3` (auditoria do Ticket).

O botão "Abrir SCRUM-NNNN" do Ticket lê o endereço do Jira da variável `JIRA_BASE_URL`. Ponha no `~/.zshenv` e reinicie o Herdr:

```sh
export JIRA_BASE_URL="https://sua-empresa.atlassian.net"
```
O `gpui-kit.d.ts` não vem no repo: o Herdr gera sozinho.

## O que é específico da Achei

- O prompt do `ticket/main.js` cita as skills e o índice `docs/claude/pm/README.md` do achei-b2b.
- `prs/main.js` segue as regras da skill `bulk-merge-pr` (base `staging`, label `approved`, review da `review-pr`).
- `sheet-tabs-prs` também tem botões e vigia para os mods `learnings` e `space-board`, que não estão aqui; sem eles, esses botões não fazem nada.

## Cuidado

Não edite mod nativo do Herdr: no próximo start ele vira `<nome>-edited`. Edite um clone, como o `sheet-tabs-prs`.
