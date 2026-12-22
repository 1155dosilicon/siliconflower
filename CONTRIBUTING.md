# Contribuindo com o Siliconflower

O projeto é pequeno e focado. As contribuições costumam ser de três tipos:

1. Relatos de bug e pedidos de recurso: abra uma issue primeiro.
2. Correções de documentação: abra o PR direto.
3. Mudanças no código: abra um PR seguindo as orientações abaixo.

## Ambiente

```bash
git clone https://github.com/1155dosilicon/siliconflower.git
cd siliconflower
bun install
bun run typecheck
bun test
(cd tela && cargo test && cargo build)  # a tela; compilada, `bun test` também a testa
bun run build   # gera dist/siliconflower
SILICONFLOWER_TEST_BINARY=dist/siliconflower bun test tests/binary.test.ts  # o arquivo pronto
bun start       # roda sem compilar, com a tela anterior
```

Requisitos: Linux ou Windows em x86_64 (sem macOS nem ARM), Bun (recomendado) ou Node com `tsx`; Rust para a tela (`tela/`) e para o `bun run build`; no Linux, `tmux` para os testes dela (sem ele, são pulados). Requisitos e convenções de sistema em [docs/PLATAFORMAS.md](docs/PLATAFORMAS.md). O CI roda typecheck, testes e build em `ubuntu-24.04` e `windows-2025`.

O mapa do código, os comandos e as regras que já evitaram bugs estão em [AGENTS.md](AGENTS.md). A arquitetura detalhada está em [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Estilo

- TypeScript em modo strict. Sem `any`, exceto ao envolver respostas de SDK.
- Textos para o usuário e prompts em pt-BR. Logs, campos de protocolo e saídas lidas por máquina em ASCII.
- Unicode decorativo só nos indicadores de status já existentes da interface. Mensagens operacionais precisam fazer sentido mesmo num terminal que não mostra esses símbolos.
- Prefira `void promise.catch(...)` a caminhos de promise sem tratamento. `log()` nunca deve lançar exceção.
- Saída do modelo não é confiável: valide caminhos e argumentos.

## Fluxo de pull request

1. Para contribuições externas, faça um fork e crie uma branch a partir de `main`, abrindo PR com o CI verde.
2. `bun run typecheck` e `bun test` (no Windows, `bun test --timeout 30000`) precisam passar.
3. Adicione ou atualize testes do comportamento alterado. Correções de bug ganham um teste em `tests/regressions.test.ts`.
4. Registre a mudança em `CHANGELOG.md`, seção `[Unreleased]`, com **uma linha** por item. O CI recusa mudanças em `src/`, `scripts/`, `bin/` ou `tela/src/` sem linha no CHANGELOG; refatorações e testes que não afetam ninguém levam `[skip changelog]` na mensagem do commit.
5. Confira as docs, mesmo que não precisem mudar: o template do PR lista quais. `tests/docs-sync.test.ts` pega versão, ferramentas e comandos fora do README.
6. Na descrição do PR, explique a motivação, a mudança e qualquer impacto em compatibilidade.

## Lançando uma versão

```bash
bun run release X.Y.Z   # versão nos 3 arquivos, badge do README e [Unreleased] -> [0.11.0]
```

O script recusa versão menor que a atual, `[Unreleased]` vazio e mudanças sem commit. Ele não faz commit: mostra o que mudou no código e nas docs desde a última tag, para conferir se README, `docs/` e `SECURITY.md` acompanham, e depois os comandos de commit, tag e push. A tag `vX.Y.Z` dispara `.github/workflows/release.yml`, que gera os pacotes e publica a release, com o título `Siliconflower X.Y.Z`, a seção do CHANGELOG como descrição e a marcação de "Latest". Nunca crie duas releases na mesma tag: o GitHub aceita, e a que fica sem pacotes passa a ser a que a página da tag mostra.

**Sem esperar o CI**, quem mantém o projeto pode publicar da própria máquina. O commit `release X.Y.Z` leva `[skip ci]`, senão a tag também dispara o `release.yml`. Com typecheck, testes e `tests/binary.test.ts` verdes:

```bash
bun run build && mkdir -p dist/release && cp dist/siliconflower dist/release/siliconflower-linux-x64
(cd dist/release && sha256sum siliconflower-linux-x64 > SHA256SUMS)
git push origin main vX.Y.Z
bun scripts/release-notes.ts vX.Y.Z > dist/release/notas.md
# falta o Windows: gere lá o dist/siliconflower.exe, copie-o como dist/release/siliconflower-windows-x64.exe e refaça o SHA256SUMS com os dois
gh release create vX.Y.Z --latest --title "Siliconflower X.Y.Z" --notes-file dist/release/notas.md dist/release/siliconflower-linux-x64 dist/release/siliconflower-windows-x64.exe dist/release/SHA256SUMS
```

Depois, baixe o que foi publicado, atualize uma cópia separada e abra a tela.
