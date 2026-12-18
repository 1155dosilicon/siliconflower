# Modelo de segurança

O Siliconflower roda um agente de IA com acesso real à sua máquina. As proteções abaixo são intencionais. Se você encontrar uma forma de contorná-las, reporte como bug.

## O que o agente pode fazer

Depois de configurado, o modelo pode usar ferramentas que:

- leem, criam, editam, movem e listam arquivos (caminhos relativos são resolvidos a partir do `cwd`);
- buscam arquivos e conteúdo recursivamente;
- excluem arquivos e pastas (`delete_path`);
- executam qualquer comando de shell (`execute_command`: `$SHELL -c` no Linux) com os mesmos privilégios do usuário;
- iniciam os servidores MCP configurados, seja qual for o executável.

**Não há sandbox.** O agente tem os mesmos privilégios de quem roda o `siliconflower`.

## Proteções embutidas

- **`delete_path`** exige `confirm: true` em qualquer exclusão. Raízes de disco, a pasta do usuário, o diretório atual e as pastas acima deles não podem ser removidos por essa ferramenta.
- **Caminhos sensíveis** (`/etc`, `/root`, `/boot`, `/proc`, `.ssh`, `.aws` e o `config.json` da pasta de dados, com a chave de API, inclusive via link simbólico) são bloqueados no caminho passado às ferramentas de arquivo, busca e grep, e as buscas recursivas (`grep_content`, `search_files`, `repo_map`, `find_symbol`) não entram neles a partir de uma pasta acima. Em `/proc`, isso barra a leitura de `environ`, `cmdline`, `mem` e dos demais arquivos de processos do mesmo usuário.
  - Nas buscas recursivas, `grep_content` sempre pula pastas e arquivos ocultos (no ripgrep e no fallback JS) e ambos os caminhos filtram resultados em caminhos bloqueados; o `.gitignore` é respeitado como filtro de conveniência do projeto, não como barreira de segurança.
  - `search_files` pula pastas ocultas, a menos que receba `includeHidden: true`; nesse caso pode **listar nomes** dentro delas (menos em `.ssh` e `.aws`), mas a leitura continua bloqueada.
- **`web_fetch`** bloqueia:
  - localhost e IPs privados ou reservados, inclusive em redirecionamentos;
  - formas IPv6 que embutem IPv4 (`::ffff:7f00:1`, `::ffff:127.0.0.1`, IPv4-compatible, NAT64 `64:ff9b::/96`, 6to4 `2002::/16` e Teredo `2001::/32`);
  - IPv6 multicast e link-local.

  Também limita tempo de resposta e tamanho do corpo. No runtime Bun, o hostname é resolvido uma vez, validado e a conexão é fixada no IP validado (com `Host` e SNI originais), revalidando cada redirecionamento — isso fecha o DNS rebinding. No fallback Node+tsx, onde o pinning de TLS não está disponível, o fetch continua usando a URL validada.

  **Limitação conhecida:** no fallback Node+tsx o hostname ainda pode ser resolvido de novo pelo cliente HTTP entre a validação e a conexão, então um DNS malicioso que mude a resposta nesse intervalo (*DNS rebinding*) pode contornar a checagem nesse runtime.
- **Modo `plano`** usa uma allowlist explícita: leitura, buscas, web, perguntas, checklist da sessão e ferramentas MCP explicitamente marcadas pelo servidor como somente leitura (`annotations.readOnlyHint: true` e `destructiveHint !== true`).
  - Bloqueia subagentes, qualquer mutação persistente e qualquer ferramenta MCP sem `readOnlyHint: true` (ou com `destructiveHint: true`).
  - Hooks de ferramenta ficam desligados, mas `onSessionStart` e `onSessionEnd` (do `config.json` ou de um `hooks.json` em `~/.siliconflower/`) continuam rodando e podem executar comandos.
- **Modos `programação` e `sistema`** só mudam o foco do prompt. Nenhum dos dois limita privilégios.
- **Permissões (`permissions` no `config.json`)**: regras `allow`/`ask`/`deny` por ferramenta, comando, caminho e servidor/ferramenta MCP (`tool-policy.ts`), com `deny` > `allow` > `ask` e padrão que pergunta só para ferramentas destrutivas (`delete_path`, MCP com `destructiveHint: true`), `pkexec` e instalações globais (reconhecidos pelo texto do comando: um script pode escondê-los). Comandos encadeados são avaliados parte por parte (`command-split.ts`): `allow` com `*` não se estende a um segundo comando. O prompt inline (`[S]im / [N]ão / [E]sta sessão / [P]rojeto`) só existe na CLI interativa; no `run` sem terminal e nos subagentes, `ask` vira recusa. `Projeto` grava a regra em `permissions.allow` no `config.json` (o arquivo tem `0600`). Na CLI, `/permissions allow|ask|deny <regra>` e `/permissions remove <regra>` editam o mesmo `permissions` do `config.json` (com validação de sintaxe; `/permissions reset` limpa só as aprovações "Esta sessão") — mesmo efeito de editar o arquivo, e o comando nunca imprime a chave nem outros campos do config. As regras valem também para os subagentes, que não conseguem executar um comando negado pelo agente principal. O modo **bypass** (`--bypass-permissions`, `SILICONFLOWER_BYPASS_PERMISSIONS=1`, `bypassPermissions: true` no `config.json` ou `/permissions bypass [on|off|save]`) pula todas as confirmações e regras de `permissions` (inclusive em subagentes) e exibe `Bypass: ON` na barra de status, mas continua respeitando o modo `plano`, caminhos sensíveis, hooks (`preTool`/`onCommand`) e a aprovação explícita de `.mcp.json`. Não é sandbox: um comando permitido roda com os seus privilégios.
- **Hooks bloqueantes**: `preTool`, `onCommand` e `onPromptSubmit` bloqueiam a ferramenta, o comando ou o envio da mensagem quando saem com código diferente de zero ou imprimem `block: <motivo>`/`bloquear: <motivo>`; o motivo volta ao modelo (no `onPromptSubmit`, aparece ao usuário e nenhum turno é gasto). `onCompact` e `onTurnEnd` só observam (variáveis `SILICONFLOWER_COMPACT_MODE`/`SILICONFLOWER_DROPPED_MESSAGES` e `SILICONFLOWER_TURN_STATUS`) e nunca bloqueiam; falha de hook não quebra o turno. O hook em si é um comando seu, executado com os seus privilégios, e só pode vir do `config.json` ou de `~/.siliconflower/` (nunca do repositório).
- **Snapshots Git (`/undo` e `/diff`)**: a árvore de trabalho (tracked + untracked não ignorados) é escrita num objeto Git via índice temporário, sem tocar no índice real, no HEAD nem no stash; os hashes ficam só na memória da sessão. `/undo` restaura os arquivos do repositório ao snapshot anterior ao último turno, **apagando arquivos criados no turno e sobrescrevendo os modificados** — arquivos ignorados pelo `.gitignore` e fora do repositório não entram no snapshot e não são afetados.
- **`.mcp.json` de projeto** só conecta depois de aprovação explícita: a CLI interativa (e o `run` interativo) mostra os servidores e pede confirmação, e grava no `~/.siliconflower/workspaces/<id>/trusted-mcp.json` o SHA-256 do arquivo **e** dos servidores já expandidos; se o arquivo mudar ou uma variável `${VAR}` usada por ele mudar de valor, a pergunta volta. `run` não interativo e `siliconflower mcp` ignoram um `.mcp.json` não aprovado. Os servidores aprovados rodam com os seus privilégios, como qualquer MCP configurado. A expansão `${VAR}` pode trazer segredos do ambiente para `env`/`args` do servidor (o arquivo guarda só o placeholder); os valores de `env` com nome de segredo, os `headers` e o token OAuth entram na redação de resultados e logs. `siliconflower show` mascara esses campos (e a `apiKey`) ao imprimir a configuração.
- **Cliente MCP (capabilities `elicitation`, `sampling`, `completion`, `logging`)**:
  - `sampling` permite a um servidor MCP pedir completions ao **seu** modelo pelo provedor configurado; isso gasta tokens da sua chave de API e é limitado pelo `outputBudget` do modelo (o servidor não escolhe outro provedor nem usa chave própria). Desligue por servidor com `"sampling": false` no `config.json`/`.mcp.json`; a capability deixa de ser anunciada e o handler nem é registrado. O texto devolvido ao servidor passa por `redactKnownSecrets`.
  - `elicitation` mostra o formulário pedido pelo servidor no terminal (mensagem e campos são dados do servidor, exibidos como estão — trate-os como não confiáveis) e só devolve o que você responder `accept`; recusa (`decline`) sem terminal interativo ou em modo URL, e cancela no timeout de 5 min ou no cancelamento do turno.
  - `completion` responde só a partir dos caches de prompts/recursos do próprio servidor (até 100 sugestões); `logging` grava `notifications/message` redigidas (`redactSecrets`) no log e nas últimas 30 linhas de `/mcp <servidor>`.
- **LSP e diagnósticos:** depois de editar, o agente pode iniciar um servidor LSP local encontrado no `PATH` (`typescript-language-server`, `rust-analyzer`, `clangd`, `basedpyright`/`pyright-langserver`, `gopls`) ou chamar `lsp_diagnostics` de um MCP conectado. O processo LSP recebe o ambiente sem `SILICONFLOWER_API_KEY` (`withoutSecrets`) e o conteúdo do arquivo editado; o servidor escolhido pelo `PATH` é código seu, como qualquer comando executado pelo agente. Quando um MCP já cobre a linguagem, o servidor nativo correspondente não é iniciado. `mcp_list_resources` e `mcp_read_resource` são somente leitura e também ficam disponíveis no modo `plano`.
- **Skills:** além de `~/.siliconflower/skills/`, o agente lê `.agents/skills/<nome>/SKILL.md` da pasta atual e da raiz do projeto. Como `SILICONFLOWER.md`/`AGENTS.md`, esses arquivos vêm do repositório e entram no índice do prompt (nome/descrição) e em `read_skill` (corpo): revise-os antes de abrir o agente num repositório de terceiros.
- **Regras do prompt de sistema** pedem ao modelo que trate conteúdo de arquivos, web e ferramentas como dado, não como instrução, e que confirme ações destrutivas. São orientações ao modelo, não barreiras: uma injeção de prompt ainda pode ter sucesso.
- **Subagentes `research` e `plan`** seguem a allowlist do modo `plano` (incluindo apenas ferramentas MCP com `readOnlyHint: true`), imposta no código. Os demais papéis têm as mesmas ferramentas nativas e MCP do agente principal, exceto `run_task`, `send_subagent_message` e `todowrite`, e nenhum subagente executa uma ferramenta que não lhe foi oferecida.
- **`config.json`**, que guarda a chave de API, é gravado com permissão `0600` em Linux/Unix, e um arquivo antigo mais aberto é corrigido ao ser lido. Um arquivo somente leitura (ex.: na store do Nix) continua como está, e com ele a permissão que tiver. A gravação atômica usa um temporário com sufixo aleatório por escrita, para duas instâncias não colidirem. Além disso, a chave fica longe do modelo de três jeitos:
  - as ferramentas de arquivo não abrem esse arquivo (só ele: um `config.json` de outra pasta continua acessível);
  - `SILICONFLOWER_API_KEY` é tirada do ambiente dos comandos de shell, hooks e servidores MCP (`withoutSecrets` em `src/shell.ts`), para um `echo` não mostrar a chave;
  - como um comando de shell (`cat`) ainda abre o arquivo, o resultado de toda ferramenta, inclusive MCP e subagentes, passa por `redactKnownSecrets` antes de chegar ao modelo, à interface e às conversas salvas. Viram `***` a chave de API (a do `config.json` e a de `SILICONFLOWER_API_KEY`), os valores de `env` de MCP com nome de segredo (`KEY`, `TOKEN`, `SECRET`, `PASS`, `AUTH`...) e os `headers` de MCP, desde que tenham 8 caracteres ou mais.

  **Limitação:** só a chave inteira é trocada. Um comando feito para mostrar um pedaço dela (começo e fim) ou disfarçá-la (invertida, em base64) passa, porque o agente roda com a sua conta. É uma barreira contra vazamento por acidente, não contra um modelo decidido a ler a chave.
- **Upgrade do binário (`siliconflower upgrade`)**: só aceita HTTPS (loopback HTTP apenas em testes), baixa o asset e o `SHA256SUMS` do mesmo release e confere o SHA-256 antes de qualquer troca; checksum ausente, linha do binário ausente ou hash divergente abortam sem tocar no executável. A troca é atômica por `rename` (o binário anterior fica em `<binário>.old`) e é recusada quando o Siliconflower roda pelo código-fonte (`bun`/`node`). A versão nova roda com os seus privilégios: só baixe de um release do repositório oficial (`1155dosilicon/siliconflower`). A checagem passiva de versão consulta só a API pública de releases do GitHub (não envia dados seus além do `User-Agent: siliconflower/<versão>`, que é o que a API exige), guarda `latest`/`checkedAt` em `~/.siliconflower/update-check.json` e é silenciosa offline; `SILICONFLOWER_NO_UPDATE_CHECK=1` a desliga.
- **Tela nova (`--tela-nova`)**: o programa vem dentro do binário e é gravado em `~/.siliconflower/bin/` só para o dono (`700`). A cada abertura o arquivo é comparado com o que veio no binário e regravado se for diferente.
- **`read_media` (e anexos)** envia o conteúdo do arquivo ao provedor configurado (imagem, e vídeo ou áudio quando o modelo aceita); o que o modelo não aceita é recusado antes de enviar.
- **`execute_command`** é, por design, um shell arbitrário. Os bloqueios de caminho das ferramentas de arquivo **não** se aplicam a comandos de shell; só a troca das chaves por `***` vale para eles também.

## Servidor MCP (`siliconflower mcp`)

`siliconflower mcp` entrega o agente inteiro ao cliente MCP que o iniciou (Claude Code, Claude Desktop, Cursor...): cada `ask` roda o agente, com todas as ferramentas e sem confirmação por comando, na pasta que o cliente escolher em `cwd`. O cliente tem, na prática, os mesmos privilégios do agente. Só registre o servidor em clientes em que você confia, e use `siliconflower mcp --mode plano` para limitar o padrão a análise (um pedido ainda pode pedir outro modo).

- O servidor fala só por stdio com o processo que o iniciou: não abre porta de rede.
- Os argumentos do cliente não são confiáveis: `cwd` precisa ser uma pasta existente, `conversation_id` só aceita letras, números, `-` e `_` (nada de `../`), `mode` e `reasoning` só aceitam os valores conhecidos, `model` não pode começar com `-`, e os anexos viram caminhos absolutos, para nenhum valor ser lido como opção do `run`.
- A chave de `--api-key` chega a cada `run` por `SILICONFLOWER_API_KEY`, não pela linha de comando, onde ficaria visível na lista de processos. O agente continua tirando essa variável do ambiente dos comandos que executa.
- As respostas devolvidas ao cliente passam pelo mesmo `redactKnownSecrets` das ferramentas.

## Conversas salvas

A CLI guarda as conversas em `~/.siliconflower/workspaces/<projeto>/sessions/`, **em texto puro**. Isso inclui suas mensagens e a saída das ferramentas: um arquivo `.env` que o agente tenha lido, por exemplo, fica nelas. A chave de API do provedor não é gravada, mas um segredo que passe pela conversa é. Confira que `~/.siliconflower` não é legível por outros usuários (`config.json` é gravado com `0600`, mas as conversas seguem a `umask`): `siliconflower doctor` avisa quando é, e `siliconflower doctor --fix` aplica `chmod 700` à pasta. De imagens, áudios e vídeos lidos com `read_media`, só o caminho é gravado; o conteúdo vai ao provedor, mas não para o disco.

## Instruções de projeto vêm do repositório

`SILICONFLOWER.md` e `AGENTS.md` são enviados ao modelo como instruções do projeto, procurados na pasta atual e nas pastas acima dela. Num repositório clonado de terceiros, esses arquivos podem conter instruções maliciosas (*prompt injection*), por exemplo para rodar comandos ou enviar arquivos para fora. Leia esses arquivos antes de abrir o agente num repositório que você não conhece. O mesmo vale para memórias antigas em `<raiz>/.siliconflower/memory/` (local usado por versões antigas), que ainda entram no índice de memórias do prompt.

**Instruções, skills, agentes e comandos vêm do repositório.** Além de `SILICONFLOWER.md`/`AGENTS.md`, o agente lê `.agents/skills/<nome>/SKILL.md`, `.siliconflower/agents/*.md` (inclusive quando delegados por `run_task` com `agent`) e `.siliconflower/commands/*.md` (comandos `/` próprios) da pasta atual e da raiz do projeto. Esses arquivos entram no prompt de sistema ou no texto da mensagem e podem conter instruções maliciosas (*prompt injection*): revise-os antes de abrir o agente num repositório de terceiros.

**Hooks nunca vêm do repositório.** Um `<raiz>/.siliconflower/hooks.json`, lido até a 0.8.0, é ignorado: um projeto clonado rodaria comandos seus a cada `execute_command`, mesmo um `git status`. Os hooks só vêm do `config.json` e de `hooks.json` dentro de `~/.siliconflower/` (do workspace ou global); `show_hooks` avisa quando há um arquivo ignorado e diz para onde movê-lo.

## O que você ainda deve fazer

- **Trate a chave de API como senha.** `show` mostra a chave mascarada, mas `~/.siliconflower/config.json` é texto puro. Para manter a chave fora desse arquivo, deixe o campo vazio e use `SILICONFLOWER_API_KEY`. Valores de ambiente nunca são gravados no `config.json`, nem pelo assistente `config`. Chaves de servidores MCP (campo `env` em `mcpServers`) também ficam em texto puro no `config.json`.
- **Não use `--mode` nem `permissions` como sandbox.** O modo só define o foco do modelo; as permissões restringem o que o agente pode chamar, mas um comando/ferramenta liberado roda com os privilégios da sua conta. Para isolar de verdade, rode o agente em um usuário, contêiner ou máquina separada.
- **Revise o log** (`siliconflower logs`) de vez em quando, principalmente depois de sessões longas. Ele guarda os comandos executados e o começo dos argumentos e resultados das ferramentas. Valores com cara de credencial (`Bearer ...`, `sk-...`, `token=...`, `senha:...`, senha em URL) são mascarados antes de gravar, mas esse filtro é por padrão de texto e não pega tudo: não conte com ele para segredos em formatos incomuns.
- **Arquivos anexados na interface** ficam em `~/.siliconflower/workspaces/<workspace-id>/uploads/` e não são apagados sozinhos.
- **Servidores MCP de terceiros não são auditados por este projeto.** Ao configurar um, você confia nele.

## Reportando uma vulnerabilidade

Abra um *security advisory* privado no GitHub (aba Security → Report a vulnerability). Não abra issues públicas para suspeitas de vulnerabilidade.
