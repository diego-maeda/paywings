<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/paywings-escuro.svg">
    <img src="assets/logo/paywings-claro.svg" alt="PayWings" width="360">
  </picture>
</p>

# PayWings (sandbox)

[Read in English](README.md)

Este protótipo deixa agentes de IA pagarem, via MCP ou terminal, apenas dentro das regras definidas pelo dono. É um sandbox: nenhum dinheiro real é movimentado, os cartões usam o BIN de teste 411111 e o Pix é simulado.

A especificação está em [SPEC.md](SPEC.md).

## Instalação

Requer Node 22.18 ou mais novo.

```bash
npm install --global paywings
paywings init       # cria ~/.paywings/sandbox.db com o agente "demo" e R$ 500,00
```

Ou sem instalar: `npx paywings init`. Nesse caso, termine o comando `claude mcp add` que o `init`
imprime com `-- npx -y paywings mcp` em vez de `-- paywings mcp`. As versões seguem
[semver](docs/VERSIONING.md); veja o [changelog](CHANGELOG.md).

## Conectando um agente

O comando `paywings init` imprime a chave do agente e o comando pronto para registrar o MCP no Claude Code:

```bash
claude mcp add paywings --env PAYWINGS_AGENT_KEY=pw_test_... --env PAYWINGS_DB=~/.paywings/sandbox.db -- paywings mcp
```

Depois disso, basta pedir ao agente algo como "assine o plano Pro da Vercel". Ele chama `request_payment` e recebe uma destas respostas:

- um cartão de uso único, travado no lojista e no valor;
- `pending_approval`, quando a compra precisa da sua aprovação;
- a recusa, com os motivos.

Usa Claude Desktop ou Cursor? Veja [docs/mcp-clients.md](docs/mcp-clients.md) (em inglês).

## Como dono

O `init` também imprime uma chave de dono; guarde num gerenciador de senhas. Criar agentes, mudar limites, recarregar, reativar, aprovar e rejeitar pedem a chave de dono. Digite no prompt (ela não aparece na tela) ou envie na primeira linha da entrada padrão. Nunca a coloque numa variável de ambiente ou arquivo que o agente consiga ler: um agente com acesso ao shell também roda o CLI. Congelar não pede chave, porque parar um agente é sempre seguro.

Sandbox criado antes da chave de dono: rode `paywings owner setup` uma vez.

```bash
paywings agents create pesquisa --balance 300 --per-tx 100 --monthly 500 --approve-above 30 --merchants vercel.com,openai.com
paywings pending
paywings approve pay_...        # chave de dono + terminal interativo + você digita o valor
paywings agents freeze pesquisa # kill switch
paywings audit verify           # confere a cadeia de hashes do log
```

## Como agente, pelo terminal

```bash
export PAYWINGS_AGENT_KEY=pw_test_...
paywings pay --amount 19,90 --rail card --merchant Vercel --domain vercel.com --category software --reason "upgrade pedido pelo usuário"
paywings pay --amount 35,90 --rail pix --merchant "Loja" --pix "$(paywings pix-code --key loja@exemplo.com --name Loja --city 'Sao Paulo' --amount 35,90)" --category office --reason "..."
paywings status pay_...
```

## Segurança

O banco do sandbox é um arquivo local que o usuário do sistema do agente consegue editar. O [SECURITY.md](SECURITY.md) explica o que está e o que não está protegido e como reportar uma vulnerabilidade.

## Testes

```bash
npm install
npm test
npm run typecheck
npm run smoke:package
```

Veja o [CONTRIBUTING.md](CONTRIBUTING.md) para o padrão de commits e releases.

## Estrutura

| Arquivo | Papel |
| --- | --- |
| `src/policy.ts` | Motor de políticas, uma função pura |
| `src/service.ts` | Carteiras, pagamentos, aprovação, idempotência e auditoria, tudo em SQLite |
| `src/brcode.ts` | Parser e gerador de BR Code Pix, com validação de CRC16 |
| `src/rails/sandbox.ts` | Trilhos simulados; adaptadores de produção implementam a mesma interface `Rails` |
| `src/mcp.ts` | Servidor MCP com as ferramentas do agente |
| `src/cli.ts` | CLI do dono e do agente |
