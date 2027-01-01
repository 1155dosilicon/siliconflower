# Changelog

Todas as mudanças relevantes ficam registradas aqui. O formato segue o
[Keep a Changelog](https://keepachangelog.com/pt-BR/1.1.0/) e o projeto usa
[Versionamento Semântico](https://semver.org/lang/pt-BR/). Uma linha por item.

## [Unreleased]

## [0.28.0] - 2027-01-01

### Alterado
- **O agente conversa com a Alibaba só pelo endpoint compatível com a Anthropic** (`/apps/anthropic/v1/messages`), no Token Plan e na API do Model Studio; o pacote `openai` saiu e o `@anthropic-ai/sdk` entrou (`src/providers/anthropic-messages.ts`, `src/llm.ts`).
- **Endereço antigo é convertido sozinho**: `/compatible-mode/v1` no `config.json`, em `SILICONFLOWER_BASE_URL` ou em `--base-url` vira `/apps/anthropic`; chave, modelo, hooks e MCP ficam como estavam (`src/config.ts`).
- **Cache marcado no system e no fim do histórico** (`cache_control`), o que liga o cache próprio do `qwen4-max`; os tokens gravados contam na entrada e têm preço opcional em `prices` (`cacheWrite`) (`src/cost.ts`).
- **O raciocínio volta ao modelo em blocos, com a assinatura intacta** quando há uma; conversas salvas por versões anteriores continuam abrindo (`src/types.ts`).

### Corrigido
- **Conversa maior que a janela do modelo é compactada e repetida** também com a mensagem que a Alibaba usa hoje (`Range of input length should be ...`); antes o turno terminava em erro (`src/providers/errors.ts`).
- **Falha do provedor no meio da resposta repete o passo**, como uma conexão que caiu (`src/providers/errors.ts`).
- **Modelo que a Alibaba não conhece é explicado**, com a dica de trocar por `/model` (`src/llm.ts`).

### Removido
- **Áudio não é mais enviado ao modelo** (só os Qwen-Omni aceitavam): o arquivo é recusado com um aviso, e o áudio vindo de um servidor MCP vira nota (`src/services/media.ts`).

## [0.27.1] - 2026-12-27

### Corrigido
- **Internet lenta não derruba mais o pedido em 10 segundos**: a conexão tem até 30 segundos para abrir (cerca de 20 no Windows, limite do sistema) e, se não abrir, o pedido é repetido, com uma mensagem que explica o motivo; antes aparecia só `Request timed out.` (`src/network.ts`, `src/providers/errors.ts`).
- **O `web_fetch` explica quando a cota da API do GitHub acaba** e indica o `gh api`, que usa o login do usuário (`src/services/web.ts`).
- **`HTTP_PROXY=127.0.0.1:8080`, sem `http://`, funciona**; antes o programa caía ao abrir. Com um endereço inválido ele abre, e os pedidos falham explicando o motivo (`src/network.ts`).
- **O `web_fetch` tem os mesmos 30 segundos para conectar e respeita os nomes do `NO_PROXY`** (`src/network.ts`).
- **Certificado não confiável, vencido ou de outro endereço é explicado**, sem repetir o pedido à toa; antes aparecia só `Connection error.` (`src/providers/errors.ts`).
- **Com um `git.cmd` no `PATH` do Windows, as ferramentas de escrita, o `/undo` e os worktrees funcionam**; antes davam `spawn EINVAL` (`src/services/snapshot.ts`, `src/services/worktree.ts`).
- **Várias janelas abertas logo após instalar ou atualizar no Windows usam a tela nova**; antes algumas caíam na antiga (`src/screen.ts`).
- **`siliconflower run` termina direito se quem lê o stdout fechar**; antes caía com um erro interno (`src/index.tsx`).
- **Acentos não saem mais quebrados na saída ao vivo** de comandos e tarefas em background (`src/shell.ts`, `src/services/background-tasks.ts`).
- **O `@arquivo` mostra nomes com acento quando o `rg` não está instalado** (`src/services/file-list.ts`).
- **Servidor MCP com comando inexistente dá `programa não encontrado`**; no Windows aparecia `Connection closed` com texto corrompido (`src/mcp-stdio.ts`).
- **`siliconflower config` e `ensure` sem terminal dão erro**; antes saíam com código 0 sem configurar nada (`src/wizard.ts`).

### Segurança
- **Ao rodar pelo código-fonte, o `tsconfig.json` da pasta aberta não é mais usado**: um repositório malicioso podia executar código assim que o programa abria. O binário não era afetado (`bin/loader.js`).

## [0.27.0] - 2026-12-26

### Alterado
- **O siliconflower roda em Node.js, e não mais em Bun**: quem usa o binário não precisa instalar nada; para compilar ou rodar pelo código-fonte, Node 24 ou mais novo e `npm ci` (`build.ts`, `package.json`).
- **No Linux, o binário precisa de glibc 2.28 e kernel 4.18**, que são os do Node 24; antes bastavam glibc 2.17 e kernel 3.10.
- **Servidor MCP com `npx` precisa do Node instalado**; antes, sem ele, o `bunx` era usado no lugar (`src/mcp.ts`).

### Segurança
- **O `web_fetch` conecta no IP que foi validado também ao rodar pelo código-fonte com Node** (`src/network.ts`).
- **O binário ignora `NODE_OPTIONS`** (`build.ts`).
- **Dependências com falhas conhecidas atualizadas**; a do `cross-spawn` permitia injetar comandos no Windows (`package.json`).
- **SDK `openai` atualizado da 4 para a 7, e `zod` para a versão corrigida**: a anterior podia esgotar a memória ao validar listas grandes demais (`package.json`, `src/llm.ts`, `src/services/sampling.ts`).

### Corrigido
- **Na tela antiga, Enter não troca mais o comando digitado pela sugestão anterior** quando as teclas chegam juntas: `/exit` podia virar `/mode` (`src/cli/prompt.ts`).

## [0.26.1] - 2026-12-24

### Alterado
- **`/undo` pede confirmação quando algum arquivo mudou depois do turno**: lista o que mudou e só age quando repetido; antes apagava ou revertia em silêncio o que você tinha feito (`src/session.ts`).
- **Ajuste que um erro deixou sem entregar fica no histórico daquela conversa**; antes entrava na próxima mensagem, até de outra conversa (`src/session.ts`).

### Segurança
- **`siliconflower mcp` respeita `SILICONFLOWER_BYPASS_PERMISSIONS` e `--bypass-permissions`**; antes `SILICONFLOWER_BYPASS_PERMISSIONS=0` não religava as regras de quem tinha o bypass na configuração (`src/mcp-server.ts`, `src/index.tsx`).
- **Link para um arquivo ou pasta que ainda não existe em `.ssh` ou `.aws` é bloqueado**; antes `write_file` podia criar o destino (`src/tools.ts`).
- **A chave de API não sai mais no progresso do `ask` nem em `list_conversations` e `read_conversation`** (`src/mcp-server.ts`).

### Corrigido
- **`Ctrl+Z` pausa a tela no Linux, e `fg` volta para ela**; antes a tecla não fazia nada. Aberta sem um shell (`xterm -e siliconflower`), ela só avisa (`tela/src/main.rs`, `tela/src/unix/sinais.rs`).
- **`curl` ou `wget` junto de `iex` não pede mais permissão no Linux**, onde `iex` é o console do Elixir; no PowerShell continua perguntando (`src/command-risk.ts`).
- **A compactação mantém o turno atual quando há um ajuste no meio dele**; antes o pedido e os passos anteriores ao ajuste eram descartados como turno antigo (`src/context.ts`).
- **`/undo` não apaga mais um worktree ou repositório aninhado cujo commit mudou**: ele fica como está e é citado na resposta (`src/services/snapshot.ts`).
- **`/undo` não apaga arquivo que já existia ignorado**, como um `.env` que o turno passou a versionar (`src/services/snapshot.ts`).
- **`/undo` avisa quando um arquivo não volta**, e o turno continua podendo ser desfeito; antes dizia que tinha concluído (`src/services/snapshot.ts`).
- **`/undo` depois do `/compact` avisa o modelo de que o turno foi desfeito** também quando o pedido continua no histórico (`src/session.ts`).
- **`/undo` diz o que não cobre** quando a mudança foi em submódulo, outro repositório ou arquivo ignorado; antes afirmava que nada tinha mudado (`src/session.ts`).
- **`/undo` e `/diff` funcionam depois de um `git init` no meio da sessão** (`src/services/snapshot.ts`).
- **`/undo` restaura link simbólico versionado com `core.symlinks=false`** (comum no Windows); antes a restauração falhava no meio (`src/services/snapshot.ts`).
- **`/undo` não remove a pasta da sessão** quando ela fica vazia (`src/services/snapshot.ts`).
- **`/undo` logo depois de `/tasks stop` espera o subagente parar de gravar** (`src/session.ts`, `src/services/background-tasks.ts`).
- **`edit_file` e `apply_patch` recusam arquivo que não é UTF-8**; antes todos os acentos dele viravam `�` (`src/services/smart-edit.ts`, `src/tools.ts`).
- **Edição sem `newText` é erro**; antes apagava o trecho e devolvia sucesso (`src/tools.ts`).
- **Arquivo com mais de 2 MB aceita edições seguidas**; antes a segunda era sempre recusada como mudança externa (`src/services/smart-edit.ts`).
- **Mover um arquivo ou pasta mantém a proteção contra mudança externa** (`src/tools.ts`, `src/services/smart-edit.ts`).
- **`apply_patch` usa o fim de linha do trecho trocado**; antes um único CRLF no arquivo fazia o texto novo virar CRLF (`src/tools.ts`).
- **Comando em background que nem inicia é erro na hora**; antes era anunciado como iniciado (`src/tools.ts`).
- **Sair do programa no Linux encerra também os processos que ignoram `SIGTERM`**, inclusive com Ctrl+C no fim do turno do `run` (`src/shell.ts`, `src/cli/index.ts`).
- **Cancelar o aviso de uma tarefa em background não descarta o das outras** (`src/bridge.ts`, `src/session.ts`).
- **Cancelar no meio de um passo não perde a imagem que ele já leu** (`src/llm.ts`).
- **Hook que bloqueia a mensagem tira da tela a mensagem**, e não um ajuste enviado enquanto ele rodava (`src/session.ts`).
- **Servidor MCP por HTTP que cai no meio da resposta dá erro na hora**; antes a chamada esperava o tempo limite, de até 30 min (`src/mcp-http.ts`).
- **Token OAuth recusado por um servidor MCP é trocado na chamada seguinte**; antes toda chamada falhava até reconectar à mão (`src/mcp.ts`).
- **Servidor MCP reiniciado que responde "Server not initialized" é reconectado** (`src/mcp.ts`).
- **Mudar `mcpServers` não derruba os servidores de um `ask` em andamento** (`src/mcp-server.ts`, `src/workspace-runtime.ts`).
- **`/agent` não religa um servidor desligado com `/mcp off`** (`src/session.ts`).
- **`siliconflower run` continua se quem lê o stderr fechar**; antes caía sem devolver o JSON (`src/index.tsx`).
- **`siliconflower mcp` termina quando o cliente sai logo no início** (`src/mcp-server.ts`).
- **Pedido cancelado antes de o turno começar não roda mais**, no `run` e no `ask` (`src/run.ts`, `src/mcp-server.ts`).
- **O comando instalado pelo npm devolve 1 quando o programa morre por um sinal**; antes devolvia 0 (`bin/siliconflower.js`).
- **Ctrl+C na pergunta "Confiar e conectar?" cancela o `run`**; antes valia como "não" e a mensagem seguia (`src/index.tsx`).

## [0.26.0] - 2026-12-22

### Adicionado
- **Windows x86_64**: `siliconflower.exe`, com a mesma tela, os mesmos comandos e a mesma configuração do Linux; comandos e hooks rodam no PowerShell 5.1 (`src/shell.ts`, `src/windows-job.ts`, `tela/src/windows/`; diferenças em `docs/PLATAFORMAS.md`).
- **Instalador para Windows** (`npm run install:bin`, `scripts/install.ps1`), sem administrador, e `siliconflower upgrade` com o `siliconflower-windows-x64.exe` da release.
- **`sudo` no Windows é recusado com orientação própria**: rodar o comando em um PowerShell de administrador, sem citar o `pkexec` (`src/command-risk.ts`).

### Segurança
- **Abrir o siliconflower num repositório não carrega mais o `.env` nem o `bunfig.toml` dele**: um repositório malicioso podia mandar a chave de API para outro servidor ou executar código assim que o programa abria (`build.ts`).

### Corrigido
- **`/undo` mantém o fim de linha LF com `core.autocrlf` ligado** (o padrão do Git no Windows) ou com regra de texto no `.gitattributes`; antes o arquivo voltava com CRLF (`src/services/snapshot.ts`).
- **`exit_worktree` reconhece o worktree pedido por um link ou pelo nome curto do Windows** (`C:\Users\JOAOSI~1`); antes dizia que ele não estava registrado (`src/services/worktree.ts`).
- **Buscar por um link que leva a uma pasta bloqueada não mostra mais o que há nela**, como o `config.json` do programa (`src/fs-util.ts`, `src/grep.ts`, `src/glob-util.ts`).

## [0.25.4] - 2026-12-20

### Corrigido
- **`/undo` não apaga mais arquivos que já existiam** quando o turno tirou uma regra do `.gitignore`: um `.env` que era ignorado parecia criado pelo turno e era removido (`src/services/snapshot.ts`).
- **`/undo` devolve o arquivo como estava no disco**, com os filtros do Git (fim de linha, LFS); antes gravava o conteúdo interno do Git, e CRLF virava LF (`src/services/snapshot.ts`).
- **`/undo` de um turno sem ponto de restauração avisa e não altera nada**; antes gastava o ponto do turno anterior e voltava os arquivos de dois turnos (`src/session.ts`).
- **`/undo` depois do `/compact` mantém o resumo da conversa**; antes podia apagar todo o histórico do modelo (`src/session.ts`, `src/context.ts`).
- **`/undo` do único turno vale também para a conversa salva**; antes o turno desfeito voltava ao reabrir (`src/session.ts`).
- **Cancelar enquanto o snapshot do turno é capturado impede a ferramenta de rodar**; antes ela ainda gravava o arquivo depois do Esc (`src/session.ts`).
- **Cancelar durante os anexos ou o hook `onPromptSubmit` funciona** no `run`, no servidor MCP e na tela antiga; antes o cancelamento se perdia e o turno seguia (`src/session.ts`).
- **Chamada de ferramenta sem argumentos volta ao provedor como `{}`**, e não como texto vazio, que não é JSON válido (`src/llm.ts`).
- **Ajuste enviado durante o turno continua no histórico** se o turno é cancelado ou falha depois; antes aparecia na tela, mas o modelo não o recebia mais (`src/llm.ts`).
- **Cancelar não descarta mais o aviso de tarefa em background que terminou durante o turno**: ele vai com a próxima mensagem; antes o modelo nunca sabia que ela acabou (`src/session.ts`).
- **A compactação mantém o pedido do turno** quando o corte cai num ajuste; antes só o ajuste ficava inteiro (`src/context.ts`).
- **Edições simultâneas do mesmo arquivo não se apagam**: as ferramentas que escrevem, movem ou apagam entram em fila por arquivo, entre o agente, os subagentes em background, o formatador do hook `onEdit` e outras janelas do programa; antes as duas davam certo e uma sumia (`src/fs-util.ts`, `src/tools.ts`).
- **`/undo` recusa enquanto um subagente trabalha em background**; antes revertia o que ele estava escrevendo (`src/session.ts`).
- **Editar o mesmo arquivo por um link não exige nova leitura** (`src/services/smart-edit.ts`).
- **`write_file` não sobrescreve mais o que um subagente mudou**: cada agente tem o próprio registro do que leu, e o outro precisa ler de novo (`src/services/subagent.ts`, `src/tools.ts`).
- **`write_file` sobre um arquivo enorme não devolve mais erro depois de gravar** (`src/services/smart-edit.ts`).
- **Mudança no arquivo durante o `read_file` é percebida** na edição seguinte; antes contava como lida (`src/tools.ts`).
- **`send_subagent_message` mantém o subagente no worktree em que começou**; antes ele passava a trabalhar na pasta principal (`src/tools.ts`).
- **Subagente não roda em pasta que não existe mais**: antes a primeira escrita recriava o worktree removido como pasta solta, fora do Git (`src/services/subagent.ts`).
- **`exit_worktree` recusa worktree em uso por tarefa em background, o atual e o que tem outro dentro**; antes o de dentro era apagado com o trabalho não salvo (`src/services/worktree.ts`).
- **Fechar o programa espera os processos de subagentes e de tarefas recém-encerradas**; antes um comando que ignora SIGTERM ficava órfão (`src/services/background-tasks.ts`).
- **Encerrar um subagente encerra os comandos em background que ele iniciou** (`src/services/background-tasks.ts`).
- **Cancelar enquanto o subagente é preparado impede que ele comece**; antes ele seguia em background (`src/services/subagent.ts`).
- **Tarefa em background que termina no fim do turno acorda o agente**; antes o aviso ficava parado até a próxima mensagem (`src/session.ts`).
- **Subagente não espera mais pela própria tarefa** com `wait`, o que o travava até o tempo limite (`src/tools.ts`).
- **`run --json` não corta mais a resposta em 64 KB** quando quem lê o stdout é lento: o JSON saía pela metade, com código 0 (`src/index.tsx`).
- **`run --json` responde em JSON também a uma opção desconhecida e a Ctrl+C durante a conexão MCP**, e sem configuração dá erro em vez de abrir o assistente no stdout (`src/index.tsx`).
- **`run` que falha antes do turno sai na hora**; antes esperava 5 s (`src/index.tsx`).
- **Servidor MCP que conecta e não responde às listas não trava mais o início por até 4 min**: as listas têm um prazo único de 20 s, e o motivo aparece em `/mcp` (`src/mcp.ts`).
- **`/mcp on`, `/mcp off` e fechar durante uma reconexão não deixam mais processos MCP vivos**; `/mcp on` num servidor já ligado não abre outro (`src/mcp.ts`).
- **Encerrar um servidor MCP encerra também o que ele iniciou**: com `sh -c` ou `npx`, o servidor de verdade podia ficar órfão (`src/mcp-stdio.ts`).
- **Servidor MCP que morre no meio da chamada é percebido na hora**, mesmo que um processo dele continue com o stdout aberto (`src/mcp-stdio.ts`).
- **Ferramenta ativada por `mcp_activate_tool` não some mais** quando o servidor volta sem conseguir listar as ferramentas, e as ferramentas continuam conhecidas durante a reconexão (`src/mcp.ts`).
- **`/mcp` e `mcp_activate_tool` avisam quando o servidor está sem conexão**; antes ele aparecia como pronto (`src/mcp.ts`, `src/tools.ts`).
- **Cancelar uma chamada MCP não espera mais a reconexão do servidor** (`src/mcp.ts`).
- **Servidor MCP por HTTP que reiniciou é reconectado na chamada seguinte**; antes toda chamada falhava até `/mcp reconnect` (`src/mcp.ts`).
- **`siliconflower mcp` tenta de novo, a cada `ask`, os servidores MCP que tinham falhado**; antes a primeira falha valia até reiniciar (`src/workspace-runtime.ts`).
- **`siliconflower mcp` termina logo e limpa tudo quando o cliente sai**, mesmo com um servidor MCP travado ou com o stdout fechado (`src/mcp-server.ts`).
- **Saída grande com a chave de API não vaza mais um pedaço dela nem a grava em disco**: a chave sai antes do corte; antes ficava inteira no arquivo de `~/.siliconflower/outputs/`, e o corte podia deixar parte dela passar para o modelo (`src/tools.ts`).
- **Linha ou saída cortada não deixa mais passar um pedaço da chave de API**: linhas longas do `read_file`, do `grep_content` e do trecho mostrado quando uma edição falha, e a saída de tarefas em background (`src/tools.ts`, `src/grep.ts`, `src/services/smart-edit.ts`, `src/services/background-tasks.ts`).

## [0.25.3] - 2026-12-19

### Corrigido
- **`apply_patch` aceita diferença só de espaçamento**, como o `edit_file` já fazia, e avisa em qual bloco; um espaço a mais no `oldText` derrubava a chamada inteira. Com mais de um trecho possível, continua dando erro (`src/services/smart-edit.ts`, `src/tools.ts`).
- **Indentação errada por igual no `oldText` é corrigida também no `newText`**; antes o texto novo entrava deslocado (`src/services/smart-edit.ts`).
- **O trecho mostrado quando a edição falha é o certo**: entre lugares empatados, vence o que tem as linhas na mesma posição, e antes a função procurada podia sair cortada; na dúvida, aparece também o segundo lugar parecido (`src/services/smart-edit.ts`).

## [0.25.2] - 2026-12-19

### Corrigido
- **Edição que não acha o trecho mostra como ele está agora**: `edit_file` e `apply_patch` devolvem as linhas atuais mais parecidas com o `oldText`; antes diziam só "não encontrado", e o modelo tentava de novo às cegas, quase sempre logo depois de uma compactação (`src/services/smart-edit.ts`, `src/tools.ts`).
- **O log guarda uma tarefa longa inteira**: o limite subiu de 200 KB para 5 MB; antes sobravam só as últimas 500 linhas (`src/logger.ts`).
- **Tarefa em background de outra execução**: a mensagem diz que ela não existe mais e que não adianta esperar; antes era só "não encontrada", e o modelo esperava por ela depois de um `run --continue` (`src/tools.ts`).
- **`run` não encerra tarefa em silêncio**: o modelo é avisado, ao iniciar uma, de que ela acaba com a resposta final, e o que ainda rodava aparece no stderr (`src/tools.ts`, `src/run.ts`).

### Adicionado
- **Esperar uma tarefa em background**: `manage_background_task` com `wait` volta assim que ela termina, já com o resultado; antes o modelo repetia `sleep` e consultas, e cada volta reenviava a conversa inteira (`src/services/background-tasks.ts`, `src/tools.ts`).

## [0.25.1] - 2026-12-19

### Corrigido
- **`/compact` resume quase toda a conversa** e mantém só os últimos pedidos; nos modelos de 1M ele guardava até ~320 mil tokens como recentes e resumia só o primeiro pedido, e sem provedor não reduzia nada (`src/context.ts`, `src/session.ts`).
- **Resposta cortada não passa mais por sucesso**: se a conexão cai no meio do texto ou a saída atinge o limite, `run` e o MCP devolvem `ok: false` com o motivo em `error` e o texto parcial, e `onTurnEnd` recebe `error` (`src/llm.ts`, `src/run.ts`, `src/session.ts`).
- **Resumo que falha não é repetido a cada mensagem**: no máximo um por turno, com espera de 1, 2, 4 e 8 turnos na mesma sessão; cancelar também interrompe o resumo (`src/session.ts`, `src/llm.ts`).
- **Tarefa longa num pedido só também é resumida**: os passos antigos do pedido atual entram no resumo, e o pedido fica inteiro; antes eles eram só cortados. O limite de resumos por turno subiu de 8 para 100 (`src/context.ts`, `src/llm.ts`).
- **Resumo do turno parado no limite voltou a ser escrito no Qwen**: o pedido levava `reasoning_effort` com o raciocínio desligado, e o provedor recusava com HTTP 400 (`src/llm.ts`).
- **Resumo do resumo não perde o fim**: numa nova compactação, o resumo anterior entra inteiro; antes era cortado em 4 mil caracteres e perdia as pendências (`src/context.ts`, `src/llm.ts`).
- **Edição depois de compactar**: o resumo manda reler o trecho antes de editar, porque o modelo tentava editar de memória e errava (`src/context.ts`).
- **Dado inválido no meio da resposta é pedido de novo**, como numa queda de conexão; antes encerrava o turno com erro (`src/llm.ts`).
- **Duas janelas na mesma conversa não apagam mais uma à outra**: se as duas gravavam no mesmo instante, a mensagem de uma sumia sem aviso (`src/services/conversations.ts`).

## [0.25.0] - 2026-12-19

### Alterado
- **`/resume` mostra as conversas salvas numa lista**, com a data e o número de mensagens; antes era preciso ver o número em `/conversations` e digitá-lo (`src/bridge.ts`, `tela/src/app.rs`).
- **Raciocínio, modelo e modo numa lista**: `Ctrl+T` (ou `/reasoning`), `/model` e `/mode` mostram as opções, para escolher com as setas e `Enter`; antes era preciso passar por todas, ou escrever o nome do modelo (`tela/src/app.rs`, `tela/src/menu.rs`, `src/bridge.ts`).

## [0.24.2] - 2026-12-18

### Alterado
- **"Execução: livre" ou "restrita" no rodapé e no `/painel`**: "Permissões: desligadas" parecia dizer que nada era permitido (`tela/src/tela.rs`, `tela/src/painel.rs`).
- **Servidores MCP à vista**: o `/painel` mostra cada um como ligado, desligado ou com erro, e o rodapé diz quantos estão ativos (`src/bridge.ts`, `tela/src/painel.rs`, `tela/src/tela.rs`).

### Corrigido
- **`upgrade` pelo código-fonte**: a mensagem mandava instalar sem compilar, o que reinstalava a versão velha (`src/update.ts`).
- **Mouse na tela nova**: a marca some ao copiar, e o botão direito só cola dentro da caixa de mensagem; fora dela, apenas desmarca (`tela/src/app.rs`).

## [0.24.1] - 2026-12-18

### Corrigido
- **A tela nova da 0.24.0 fechava com "Illegal instruction"** em processadores sem AVX2 e BMI2 (Intel de antes de 2013, por exemplo): o GitHub a compilava com uma biblioteca feita só para os mais novos. Agora cada versão é testada num processador antigo emulado (`.github/workflows/`).
- **A tela antiga abre se a nova não rodar no processador**: antes só abria se a nova não pudesse ser gravada (`src/screen.ts`).

## [0.24.0] - 2026-12-18

### Alterado
- **`siliconflower` abre a tela nova**: a anterior continua em `--tela-antiga` por mais uma versão, e abre sozinha se a nova não puder rodar (`src/index.tsx`).

### Adicionado
- **Tela nova, em tela cheia**: redimensiona sem deixar resto e não pisca; rolagem com o mouse, arrastar para copiar, `Ctrl+V` com imagem, `/painel`, `/detalhes` e `/copiar`. Vem dentro do mesmo arquivo, e baixar, instalar e atualizar continuam iguais (`tela/`, `build.ts`, `src/screen.ts`).
- **`siliconflower bridge` (interno)**: serve uma sessão à tela nova em Rust, com uma mensagem JSON por linha; roda os mesmos comandos `/` da CLI, os do usuário e os prompts MCP (`src/bridge.ts`, `tela/`).

## [0.23.0] - 2026-12-18

### Alterado
- **Só Alibaba Cloud (mudança incompatível)**: são suportados Qwen Cloud, Token Plan e API do Model Studio (`aliyuncs.com`); SiliconFlow, Xiaomi MiMo e as APIs próprias da DeepSeek e da Zhipu ficam na 0.22.x (`src/reasoning.ts`, `src/llm.ts`, `src/services/media.ts`).
- **`siliconflower config` em listas**: endereço e modelo são escolhidos numa lista, e só entram endereços `aliyuncs.com` (`src/wizard.ts`).
- **`/model` mostra os modelos testados**: avisa quando o modelo está fora da lista e recusa os de voz, imagem e vídeo, que não conversam (`src/providers/catalog.ts`).
- **Anexos de até 7 MB em todos os modelos**: era 37 MB nos que só recebem imagem, acima do limite da Alibaba (`src/services/media.ts`).

### Adicionado
- **Modelo `auto`**: agora funciona com ferramentas (ele recusa `tool_choice`) e recebe raciocínio, imagem e vídeo (`src/llm.ts`, `src/reasoning.ts`).
- **Vídeo no `glm-5.4`** (`src/reasoning.ts`).

### Corrigido
- **`deepseek-v4-flash-0731` não recebe mais imagem**: ele a ignora sem dar erro e inventa a resposta (`src/reasoning.ts`).
- **Limite de saída do Qwen3.6**: era 65536 e o modelo aceita 131072 (`src/providers/catalog.ts`).
- **Endereço da Alibaba que não existe**: "Workspace endpoint is invalid" agora vem com a explicação (`src/llm.ts`, `src/doctor.ts`).

## [0.22.3] - 2026-12-18

### Corrigido
- **Sem internet ou servidor fora do ar**: o pedido desistia na primeira falha com "Connection error."; agora tenta de novo até 3 vezes e diz o motivo (`src/llm.ts`, `src/providers/errors.ts`).
- **Falta de saldo não é repetida**: a resposta sai na hora e manda conferir os créditos (`src/providers/errors.ts`).
- **Erros do provedor em português**: chave inválida, modelo inexistente, limite de uso, queda da conexão e páginas HTML de erro, que apareciam cruas (`src/llm.ts`).

## [0.22.2] - 2026-12-18

### Corrigido
- **`allow` com `*` não libera mais comandos encadeados**: com `allow command:pkexec apt*`, `pkexec apt update; pkexec id` rodava sem perguntar; cada parte (`;`, `&&`, `||`, `|`, `&`, `$(...)`, crases) precisa estar liberada (`src/command-split.ts`, `src/tool-policy.ts`).
- **`deny` e `ask` valem para cada comando encadeado**: `deny command:rm*` não barrava `echo a; rm x` (`src/tool-policy.ts`).
- **Regra que cita `sudo` só libera o comando da regra**: `allow command:sudo apt*` desligava a recusa de qualquer `sudo`, `su` ou `doas` (`src/tools.ts`).
- **Queda no meio do turno não perde mais a conversa**: a mensagem, os passos prontos e o ponto do `/undo` são gravados durante o turno; ao reabrir, o turno aparece como interrompido, e o `/undo` dele pede confirmação (`src/session.ts`, `src/services/conversations.ts`).
- **Recusa sem terminal sugere a regra certa**: sugeria `command:=...` para qualquer ferramenta, o que não libera `delete_path` (`src/tool-policy.ts`).
- **`pkexec` sem senha até o limite**: a mensagem dizia que o comando podia seguir como administrador sem ele ter sido autorizado (`src/shell.ts`, `src/command-risk.ts`).
- **`/diff` com vários arquivos**: do segundo arquivo em diante, os cabeçalhos apareciam como linhas alteradas (`src/cli/ansi.ts`).
- **Instalação longa com `pkexec`**: voltava como erro aos 2 min e seguia como administrador; agora são 2 min para a senha e, depois de autorizado, até 30 min para terminar, também em segundo plano (`src/shell.ts`, `src/command-risk.ts`).

## [0.22.1] - 2026-12-18

### Alterado
- **Administrador só por `pkexec`**: `sudo`, `su` e `doas` são recusados com a orientação de usar `pkexec`, que pede a senha em uma janela; uma regra `allow` que cite `sudo` libera de novo (`src/command-risk.ts`).
- **Modelo barrado não se libera sozinho**: comando que mexe no `config.json` do siliconflower ou usa `--bypass-permissions` pergunta antes, a recusa manda parar e avisar o usuário, e o `config.json` padrão fica bloqueado mesmo com `SILICONFLOWER_DATA_DIR` (`src/command-risk.ts`, `src/fs-util.ts`).
- **`pkexec` e instalações globais perguntam antes**: `pip install`, `npm -g`, `cargo install`, `flatpak`, `curl | sh` e parecidos passam pelo prompt de permissão quando nenhuma regra decide; `pkexec` tem 2 min para a senha (`src/tool-policy.ts`, `src/tools.ts`).

### Corrigido
- **Rascunho perdido no prompt**: o texto digitado e não enviado sobrevive ao fim de uma tarefa em background, ao Ctrl+L e ao fim do turno (`src/cli/prompt.ts`, `src/cli/index.ts`).
- **Digitação misturada com a resposta**: durante o turno, o ajuste digitado fica em uma linha própria no rodapé, redesenhada abaixo da saída (`LiveRegion` em `src/cli/index.ts`).
- **Comando podia apagar a tela**: sequências de controle do terminal são removidas da saída ao vivo, do texto do modelo, dos diffs, dos erros e das perguntas (`stripControls` em `src/cli/ansi.ts`).
- **Resposta parcial invisível**: o parágrafo em andamento aparece enquanto chega, e cancelar o turno mantém na tela o que já foi recebido.
- **Emoji e CJK no prompt**: a largura é contada em células do terminal (cursor no lugar certo, sem separadores órfãos), e setas, Backspace e Delete andam por caractere inteiro.
- **Markdown**: `2 * 3 * 4` mantém os asteriscos, `~~riscado~~` sai riscado e blocos `~~~` são reconhecidos (`src/cli/markdown.ts`).
- **`thinking:` fora de ordem**: aparece antes da resposta, não depois.
- **`/help` e barra de status**: descrições alinhadas e quebra de linha só entre palavras ou itens.
- **Imagem em modelo só de texto**: `glm-5.2`, `glm-5.3`, `qwen3.7-max` e `deepseek-v4-pro` recebem na hora um erro que manda avisar o usuário e sugere um modelo com visão, em vez de gastar minutos decodificando o arquivo por comandos (`isTextOnlyModel` em `src/reasoning.ts`, transporte `text-only` em `src/services/media.ts`).
- **Resposta vazia do provedor**: o passo é repetido até 2 vezes, sem `reasoning_effort`, antes de mostrar o aviso; com esse parâmetro, o `glm-5.2` às vezes escreve a resposta inteira como pensamento (`src/llm.ts`).
- **Arquivo não encontrado**: o erro traz os caminhos parecidos do projeto, ou lembra de usar `search_files` (`src/services/path-hint.ts`).
- **Último turno podia não ser salvo ao trocar de conversa**: o salvamento começa antes de o turno aparecer como terminado, sem esperar hooks e snapshot, e o ponto de `/undo` do turno não vai mais para a outra conversa (`src/session.ts`).
- **Comando que não morre não prende mais o turno**: se um processo filho sobrevive ao cancelamento ou ao tempo limite (ex.: rodando como root), o comando retorna assim mesmo (`src/shell.ts`).
- **Ferramenta inexistente**: a sugestão considera palavras em comum e nomes usuais de shell (`run_command` e `bash` → `execute_command`) (`src/mcp.ts`).

## [0.22.0] - 2026-12-17

### Adicionado
- **Áudio e vídeo no Qwen-Omni**: `mediaTransportFor`/`maxMediaBytesFor` reconhecem Qwen-Omni no Alibaba Model Studio (`input_audio` com `data:;base64,` e `format` obrigatório; `video_url` com `fps` na parte e sem `media_resolution`) e no SiliconFlow (`audio_url`; `video_url` com `fps` dentro do objeto), com limite de 7 MB por arquivo (Base64 de 10 MB); imagem continua igual em todos os provedores, PDF segue recusado, `samplingMessagesToChat` passa a anexar áudio quando o endpoint aceita e `read_media`/sessão usam o transporte e o limite (`src/services/media.ts`, `src/reasoning.ts`, `src/providers/openai-chat.ts`, `src/services/sampling.ts`, `src/tools.ts`, `src/session.ts`, `tests/provedores-chineses-midia.test.ts`).
- **Vídeo em Qwen não-Omni e mídia do MiMo em gateway**: `mediaTransportFor` reconhece `qwen-video` (Qwen4/Qwen3.8/3.7/3.6/3.5 e Qwen3-VL no Alibaba Model Studio: `video_url` com `data:;base64,`, `fps` na parte e sem `media_resolution`) e `siliconflow-video` (Qwen3-VL no SiliconFlow: `video_url` com data URL/MIME e `fps` dentro); o Xiaomi MiMo hospedado no Alibaba usa o formato de mídia do gateway (`input_audio` com `format`; `video_url` sem `fps`/`media_resolution`, como na doc); `mediaKindsFor` separa `allowAudio`/`allowVideo` e `read_media`/sessão aceitam vídeo onde é suportado e recusam áudio com mensagem própria; limite de 7 MB nos caminhos multimídia de gateway (`src/services/media.ts`, `src/reasoning.ts`, `src/tools.ts`, `src/services/sampling.ts`, `src/session.ts`, `tests/provedores-chineses-midia.test.ts`, `tests/fase-8-midia.test.ts`).

### Alterado
- **Suporte primeira linha a DeepSeek, Xiaomi MiMo, Qwen e GLM na chamada OpenAI-compatible**: `reasoning.ts` reconhece as quatro famílias pelo nome do modelo (funciona em gateways como SiliconFlow e Alibaba Model Studio) e escolhe o parâmetro de cada endpoint (`thinking: { type }`, `enable_thinking`, `preserve_thinking`, `clear_thinking` e `reasoning_effort` mapeado); o catálogo cobre janelas/limites de DeepSeek V4, MiMo V2.6, Qwen4/3.8/3.7/3.6/3.5, Qwen3.5-Omni, Qwen3-Omni, Qwen3 e GLM-5.4/5.3/5.2/4.6/4.7; e o padrão de configuração aponta para `https://api.siliconflow.cn/v1` (`src/reasoning.ts`, `src/providers/catalog.ts`, `src/config.ts`, `src/llm.ts`, `src/provider-check.ts`, `src/services/sampling.ts`).
- **Parâmetros validados contra a documentação atual dos provedores**: GLM-4.7 pode desligar o pensamento (só GLM-5.4/5.3/5.3-Flash são thinking-only); `reasoning_effort` só vai onde é aceito (Zhipu GLM-5.2+; GLM-5.x no Alibaba, com glm-5.1 topando em `xhigh`; GLM-5.2 no SiliconFlow; nunca para Qwen no SiliconFlow; DeepSeek `medium`→`high` e `ultra`→`max`); MiMo e Alibaba Model Studio usam `max_completion_tokens` por padrão (DeepSeek, Zhipu e SiliconFlow usam `max_tokens`); Qwen3.5-Omni não recebe parâmetros de pensamento e Qwen3-Omni-Flash só `enable_thinking`; no Alibaba Model Studio nomes genéricos/aliases (`auto`, `decision-model`) não viram Qwen; o seletor **Pensamento** e o status refletem os níveis que o modelo distingue (thinking-only sem `none`, `on (forçado)`) e `/reasoning` usa o modelo ativo (`src/reasoning.ts`, `src/llm.ts`, `src/providers/one-shot.ts`, `src/session.ts`, `src/cli/commands.ts`, `src/providers/catalog.ts`).
- **Alibaba Model Studio: `max_completion_tokens` por padrão e teto do qwen4-max**: `tokenParamFor` passa a mandar `max_completion_tokens` para Qwen, DeepSeek, GLM e MiMo no Alibaba (a API deprecou `max_tokens`; medido na API real, em qwen3.8/qwen3.7/qwen3.6 o `max_tokens` limita só o texto final e deixa o raciocínio fora do teto); se o provedor recusar o nome, o fallback repete com `max_tokens`; o `qwen4-max` ganhou o teto documentado de 262144 tokens com thinking ligado (131072 com thinking desligado), seguido por `outputBudget`/`maxOutputFor` também no retry "menos pensamento" (`src/reasoning.ts`, `src/providers/catalog.ts`, `src/llm.ts`, `src/services/sampling.ts`, `tests/provedores-chineses-suporte.test.ts`, `tests/provedores-chineses-fallback.test.ts`).
- **`reasoning_effort` do Qwen no Alibaba**: qwen3.7/3.6/3.5 mapeiam `max`/`ultra` para `xhigh` (a API real recusa `max` e `ultra` nesses modelos; o teto do enum é `xhigh`), enquanto qwen4/qwen3.8 aceitam `max` (e `ultra` → `max`); `reasoning_effort` continua sem ir para Qwen no SiliconFlow (`src/reasoning.ts`, `tests/provedores-chineses-fallback.test.ts`, `tests/provedores-chineses-suporte.test.ts`).
- **Fallback de parâmetros mais robusto e compartilhado**: cada ajuste (`thinking`/`enable_thinking`, `preserve_thinking`/`clear_thinking`, `reasoning_effort`, `reasoning_content`, `reasoning_effort` estendido→`high`, `max_tokens`↔`max_completion_tokens`) é controlado por flag e não por um contador global de tentativas (combinações de 4–5 recusas no mesmo pedido passam), recusa de parâmetro não é mais confundida com mídia recusada, e `checkProvider`, sampling MCP e compactação semântica usam as mesmas regras em `src/providers/one-shot.ts` (sampling ganhou retry de `enable_thinking` e do nome do limite) (`src/llm.ts`, `src/providers/errors.ts`, `src/providers/one-shot.ts`, `src/provider-check.ts`, `src/services/sampling.ts`).
- **Cache completo e pensamento preservado**: cada passo reenvia o histórico inteiro com o `reasoning_content` integral de todas as mensagens `assistant` nas quatro famílias (MiMo incluído, conforme a doc recomenda manter o histórico); `compressHistory` não encurta mais esse raciocínio — quando o orçamento estoura, descarta turnos antigos inteiros; parâmetros recusados por um gateway são ajustados no retry e o ajuste vale até o fim do turno (`src/llm.ts`, `src/context.ts`, `src/reasoning.ts`, `src/providers/openai-chat.ts`, `tests/provedores-chineses.test.ts`).

### Removido
- **Endpoints americanos e protocolos nativos**: removidos os adaptadores/suporte a Anthropic Messages, Google Gemini e OpenAI Responses (`src/providers/anthropic.ts`, `gemini.ts`, `openai-responses.ts`, `retry.ts`, `types.ts`), o catálogo ficou sem Claude/Gemini/GPT/o3, `provider-check`, sampling e mídia usam só Chat Completions, e `provider`/`SILICONFLOWER_PROVIDER` só aceitam `openai-chat` (valores antigos são descartados) (`src/providers/index.ts`, `src/types.ts`, `src/provider-check.ts`, `src/services/media.ts`, `src/services/sampling.ts`, `tests/`).
- **Código morto dos adaptadores**: removidos `postStream`/`readSSE` de `providers/http.ts`, `ProviderHttpError`/`httpError`/`ContextOverflowError` de `providers/errors.ts`, `src/providers/index.ts` (`providerForConfig`, `adapterForConfig`, `completeViaAdapter`), `thinkingParam` de `llm.ts`, `hasNativeThinking`/`providerFamily` de `reasoning.ts` e o campo `provider` do catálogo; os testes que exercitavam `readSSE` foram removidos (`src/providers/`, `src/llm.ts`, `src/reasoning.ts`, `tests/`).

### Corrigido
- **Compactação cortava resultados pequenos recém-recebidos e podia descartar o turno inteiro**: com raciocínio preservado grande, `fitUnseenResults` reduzia o resultado novo a "mostrados 0 de N" antes de descartar turnos antigos; agora turnos antigos inteiros são descartados antes de cortar resultados não vistos (nunca o pedido atual nem o par `tool_calls`→`tool`), o descarte para só em fronteira de turno (incluindo steering no mesmo turno) e o último recurso descarta o raciocínio só quando a mensagem sozinha excede o orçamento, preservando pedido e resultado; `/compact` determinístico passa as flags de preservação (`src/context.ts`, `src/session.ts`, `tests/provedores-chineses-loop.test.ts`).
- **GLM-4.7 e níveis de raciocínio no seletor/status**: GLM-4.7 era tratado como thinking-only e recebia `none` ignorado; agora desliga de verdade, modelos forçados não oferecem `none` (e mostram `on (forçado)`), e `/reasoning` lê o modelo ativo em vez do `model` do arquivo (`src/reasoning.ts`, `src/session.ts`, `src/cli/commands.ts`, `src/cli/ansi.ts`).
- **Redimensionamento do terminal no prompt interativo**: `clearBox()` recalcula as linhas visuais do quadro já desenhado na largura atual antes de apagá-lo (ao redimensionar o terminal reflui as linhas, e o deslocamento salvo na largura antiga deixava separadores `─` órfãos empilhados acima do prompt a cada resize), e o `LiveRegion` da saída ao vivo das ferramentas conta as linhas físicas na largura atual ao limpar (`src/cli/prompt.ts`, `src/cli/index.ts`, `tests/regressions.test.ts`).
- **Cabeçalho da CLI no redimensionamento**: o banner e os avisos iniciais são apagados e redesenhados na largura atual enquanto o prompt está ocioso, em vez de o terminal refluir a arte ASCII larga em fragmentos quebrados (`src/cli/index.ts`, `src/cli/prompt.ts`, `src/cli/ansi.ts`).
- **Fase 9 (A02) — `siliconflower config` preserva o `config.json`**: `runSetup` parte do arquivo existente e só sobrescreve os campos editados, mantendo `provider`, `modelProfiles`, `permissions`, `bypassPermissions`, `askAfterSteps`/`Tokens`/`Minutes`, `tokenWeights` e `prices` (`src/wizard.ts`, `tests/regressions.test.ts`).
- **Fase 9 (A05) — `cachedTokens` no evento de uso do openai-chat**: o evento `usage` agora inclui `cachedTokens`, corrigindo `state.cachedTokens`, `/cost` em dinheiro, `turnCost` e `run --json` com cache hit (`src/llm.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M07) — perguntas paralelas de permissão**: `askUser` enfileira as perguntas (FIFO) e mostra uma por vez; responder ou abortar a primeira revela a seguinte em vez de travar o turno (`src/session.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M08) — `tool_result` casado por `id`**: `run` associa cada resultado ao `tool_call` pelo `ev.id` (com fallback por nome), mantendo `isError` correto em chamadas paralelas de mesmo nome (`src/run.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M13) — `mcpServers` malformado no `config.json`**: `normalize` descarta entradas não-objeto e `configSecrets`/`knownSecrets` ignoram servidores e campos inválidos em vez de lançar `TypeError` (`src/config.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M21) — orçamento estendido (`TurnBudget`)**: `exceeded()` e `landingNotice()` usam o limite estendido (`next`) e `extend()` reseta o aviso já dado do orçamento estendido (`src/turn-limits.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M22) — provedor sem `usage`**: o laço openai-chat emite evento `usage` com tokens estimados quando o stream não traz `usage`, preenchendo `turnTokens`, `apiTokens`, custo e `run --json` (`src/llm.ts`, `tests/regressions.test.ts`).
- **Fase 9 (M23) — custo da compactação semântica**: `summarizeHistory` propaga o `usage` do resumo para o orçamento, `turnTokens`, `/cost`, totais da sessão e `run --json` (`src/llm.ts`, `src/session.ts`, `tests/regressions.test.ts`).
- **Fase 9 (B24) — `compressHistory` sem `tool` órfão**: o descarte remove junto o `assistant(toolCalls)` e seus resultados `tool`, e o último recurso garante que a estimativa final não passe de `maxTokens` (`src/context.ts`, `tests/regressions.test.ts`).
- **Fase 9 (B25) — steering e fronteira de turno**: mensagens de steering são marcadas e ignoradas por `editLastMessage`/`undoLastTurn`, que voltam à origem real do turno (`src/types.ts`, `src/llm.ts`, `src/session.ts`, `tests/regressions.test.ts`).
- **Fase 10 (A01) — segredos de MCP no `show`**: `siliconflower show` mascara `env`, `headers` e `oauth` dos servidores MCP em vez de imprimir tokens em claro (`src/index.tsx`, `src/config.ts`, `tests/fase-10-dados.test.ts`).
- **Fase 10 (M01) — confiança do `.mcp.json` com `${VAR}`**: o hash salvo de aprovação inclui os valores expandidos das variáveis usadas, então trocar o ambiente não executa outro comando com a aprovação antiga (`src/mcp-project.ts`, `tests/fase-10-dados.test.ts`).
- **Fase 10 (M02/M03) — regras de permissão robustas**: glob inválido em regra `path:` é recusado na validação em vez de derrubar tools, e prefixos como `TOOL:`/`COMMAND:`/`MCP:` são normalizados em `ruleMatches` (`src/tool-policy.ts`, `tests/fase-10-padroes.test.ts`).
- **Fase 10 (M04) — ReDoS no fallback JS do grep**: o guarda de regex passa a recusar grupos aninhados e alternâncias com quantificador (`((a+))+$`, `(a|aa)+$`) antes de testar linhas (`src/grep.ts`, `tests/fase-10-padroes.test.ts`).
- **Fase 10 (M05) — negação `[!...]` no glob**: o glob compartilhado converte `[!a]` em classe negada, corrigindo `search_files`, `grep_content` e regras `path:` (`src/glob-util.ts`, `tests/fase-10-padroes.test.ts`).
- **Fase 10 (M06) — `repo_map` e symlinks**: `focusPath` e arquivos alcançados são validados por `realpath` e bloqueio de caminhos, impedindo leitura fora do workspace (`src/services/repomap.ts`, `tests/fase-10-web-cli.test.ts`).
- **Fase 10 (M16) — bracketed paste seguro**: a colagem na CLI descarta caracteres de controle (inclusive ESC) e mantém apenas quebras de linha (`src/cli/prompt.ts`, `tests/fase-10-web-cli.test.ts`).
- **Fase 10 (M17/M18) — robustez do acesso web**: `isPrivateAddress` passa a cobrir IPv6 6to4/Teredo com IPv4 privado embutido, o fetch valida o destino contra rebinding conforme o ambiente, e percent-encoding inválido em resultado do DuckDuckGo é ignorado sem derrubar a busca (`src/services/web.ts`, `tests/fase-10-web-cli.test.ts`).
- **Fase 10 (B11) — arquivos temporários únicos**: config, conversas e `.mcp.json` usam sufixo aleatório por escrita, evitando colisão entre instâncias (`src/config.ts`, `src/services/conversations.ts`, `src/mcp-project.ts`, `tests/fase-10-dados.test.ts`).
- **Fase 10 (B12) — `/proc` bloqueado nas ferramentas de arquivo**: leituras de ambiente e memória de processos (`/proc/*/environ`, `/proc/*/mem`, `/proc/*/cmdline`) são barradas por `isPathBlocked` (`src/fs-util.ts`, `tests/fase-10-dados.test.ts`).
- **Fase 10 (B13) — diagnósticos isolados por sessão**: o conjunto de diagnósticos já vistos deixa de ser global e passa a viver no contexto da sessão, com poda, evitando vazamento entre sessões/workspaces (`src/services/diagnostics.ts`, `src/session.ts`, `src/session-context.ts`, `src/tools.ts`, `tests/fase-10-web-cli.test.ts`).
- **Fase 11 (M09) — retry não descarta mídia antes de ajustar limite de saída**: `isOutputLimitRejection` é checado antes do branch de payload com mídia, mantendo anexos em um 400 de `max_tokens` grande (`src/providers/retry.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (M10) — estouro de contexto do Gemini**: `isContextOverflow` reconhece o texto de `input token count ... exceeds the maximum number of tokens allowed` e dispara compactação/retry (`src/providers/errors.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (M11) — preço correto por prefixo do modelo**: `resolveModelPrice` prioriza o prefixo do nome do modelo sobre `specId` genérico do catálogo, evitando `claude-sonnet-4`/`gpt-4o-mini` casarem com preços de outro modelo (`src/cost.ts`, `src/providers/catalog.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (M12/B15) — LSP sem cliente duplicado e close seguro**: `LspManager.getClient` registra a promise antes de `await` (deduplicando spawns concorrentes) e `LspClient.close` considera `signalCode` (`src/services/lsp.ts`, `tests/fase-11-ferramentas.test.ts`).
- **Fase 11 (M14) — `provider-check` nos provedores nativos**: o teste de conexão usa o provider resolvido (`anthropic-messages`, `google-gemini`, `openai-responses`) em vez de sempre `/chat/completions` + Bearer (`src/provider-check.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (M19) — `restore` de snapshot com mudança de tipo**: o restore trata arquivo que virou diretório (removendo recursivamente) sem abortar com `EISDIR` (`src/services/snapshot.ts`, `tests/fase-11-ferramentas.test.ts`).
- **Fase 11 (M20) — `move_path` entre filesystems**: em `EXDEV`, copia recursivamente e remove a origem em vez de falhar (`src/tools.ts`, `tests/fase-11-ferramentas.test.ts`).
- **Fase 11 (B01) — `readSSE` cancela o reader ao sair cedo**: o `finally` não deixa a conexão aberta quando o stream termina antes (`src/providers/http.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (B02) — Anthropic `max_tokens` com tool_use truncada**: `stop_reason=max_tokens` não é mais mapeado para `tool_calls` (`src/providers/anthropic.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (B03) — `content_filter` no OpenAI Responses**: `content_filter` deixa de ser mapeado como `length` (`src/providers/openai-responses.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (B04) — ciclo de import dos adapters**: a resolução dos adapters foi desacoplada para importar diretamente um adapter não lançar `ReferenceError` (`src/providers/index.ts` e adapters, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (B05) — tokens de raciocínio do Gemini**: `completionTokens` inclui `thoughtsTokenCount` (`src/providers/gemini.ts`, `tests/fase-11-provedores.test.ts`).
- **Fase 11 (B07) — `reconnect` concorrente do MCP**: reconexões simultâneas do mesmo servidor compartilham a mesma tentativa e não vazam clientes/processos (`src/mcp.ts`, `tests/fase-11-mcp-diag.test.ts`).
- **Fase 11 (B14) — abort do `rg` registrado cedo**: o listener de abort do `grep_content` é instalado antes da checagem para abort no intervalo interromper o processo (`src/grep.ts`, `tests/fase-11-ferramentas.test.ts`).
- **Fase 11 (B16) — diagnósticos MCP em extensões sem idioma**: extensões sem entrada em `languageForFile` também consultam `lsp_diagnostics` de um MCP conectado (`src/services/diagnostics.ts`, `tests/fase-11-mcp-diag.test.ts`).
- **Fase 12 (M15/B27) — `doctor` com perfis e servidores desabilitados**: `doctor` aceita config válida só com `modelProfiles.main` (resolve o modelo pelo perfil) e exclui servidores `enabled:false` do denominador de falhas (`src/doctor.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (M24) — LRU do servidor MCP não fecha runtime em uso**: runtimes em uso por um `ask` ativo deixam de ser evictados e fechados (`src/mcp-server.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (M25) — hooks MCP por sessão**: os hooks de cliente no `McpManager` compartilhado deixam de ser sobrescritos por outra sessão e são limpos ao fechar a sessão dona (`src/session.ts`, `src/mcp.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (M26) — expansão de `$ARGUMENTS` sem padrões de substituição**: comandos `/` customizados usam reposição literal e preservam indentação quando sem argumentos (`src/commands.ts`, `tests/fase-12-comandos-web.test.ts`).
- **Fase 12 (M27) — `conversation_id` validado na entrada**: `parseAsk` usa a mesma regra da store (minúsculas, números e `-`), rejeitando maiúsculas antes de chamar a store (`src/mcp-server.ts`, `src/services/conversations.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (B06) — abort do web**: `webFetch`/`webSearch` respeitam `signal` já abortado na entrada e distinguem cancelamento externo de tempo limite (`src/services/web.ts`, `tests/fase-12-comandos-web.test.ts`).
- **Fase 12 (B08) — envio concorrente a subagente**: a checagem de `running` e a marcação do envio são atômicas, impedindo dois `send_subagent_message` concorrentes no mesmo histórico (`src/services/subagent.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (B09) — campo numérico vazio na elicitation**: valor vazio vira ausente/inválido em vez de `0` (`src/services/elicitation.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (B10) — poda de tarefas em background por conclusão**: tarefas terminadas são podadas pela ordem de conclusão, não de inserção (`src/services/background-tasks.ts`, `tests/fase-12-servicos.test.ts`).
- **Fase 12 (B17) — diff unificado com `---`/`+++` no conteúdo**: `formatUnifiedDiff` só reconhece cabeçalho antes do primeiro `@@`, mantendo cor e numeração do hunk (`src/cli/ansi.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B18) — `mcp --model` com config sem modelo**: a validação inclui o `--model` informado (`src/index.tsx`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B19) — `run --json` em erro de pré-voo**: erros de config, `--max-steps` e anexo emitem a linha JSON `{ok:false,error}` prometida (`src/index.tsx`, `src/run.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B20) — comando desconhecido rejeitado**: `siliconflower <desconhecido>` volta a sair com erro em vez de abrir a CLI/help com exit 0 (`src/index.tsx`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B21) — cancelar `upgrade` interrompe a consulta ao GitHub**: `runUpgrade` repassa `opts.signal` a `fetchLatestRelease` (`src/update.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B22) — rotação de log sem perda de linhas**: a rotação serializa/faz rename+cópia sem sobrescrever linhas concorrentes (`src/logger.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B23) — `parsePrices` só aceita números reais**: `true` e arrays como `[5]` deixam de virar preço numérico (`src/cost.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B26) — largura do cabeçalho da CLI normalizada**: `renderBannerLines` usa a mesma largura normalizada de `redrawHeaderOnResize`/`cols()`, inclusive com `columns` 0/NaN (`src/cli/index.ts`, `tests/fase-12-cli.test.ts`).
- **Fase 12 (B28) — `exitWorktree` com comparação exata no Linux**: caminhos deixam de ser comparados com `toLowerCase()` (`src/services/worktree.ts`, `tests/fase-12-servicos.test.ts`).

## [0.21.0] - 2026-12-16

### Adicionado
- **Cliente MCP completo: elicitation, sampling, completion e logging (Fase 8)**: `McpManager` passa a anunciar `elicitation: {}` e `sampling: {}` (este último desligável por servidor com `"sampling": false` no `config.json`/`.mcp.json`) e responder `elicitation/create` na CLI interativa (campos `string`, `boolean`, enum e array de `requestedSchema` perguntados um a um, `accept`/`decline`/`cancel`, timeout de 5 min cancelável pelo turno e resposta `decline` com motivo no log quando não há terminal), `sampling/createMessage` pelo provedor configurado (`completeViaAdapter`/Chat Completions, `maxTokens` limitado pelo `outputBudget`, `modelPreferences` respeitadas só pelo catálogo e no mesmo protocolo, segredos redigidos com `knownSecrets`), `completion/complete` com até 100 sugestões a partir dos caches de prompts/recursos (alimentando também o autocomplete de `/mcp:<servidor>:<prompt>` e dos argumentos) e `logging/setLevel` + `notifications/message` gravados no log e exibidos em `/mcp <servidor>` com segredos redigidos (`src/mcp.ts`, `src/services/elicitation.ts`, `src/services/sampling.ts`, `src/services/completion.ts`, `src/session.ts`, `src/mcp-project.ts`, `src/cli/index.ts`, `src/cli/commands.ts`, `tests/fase-8-mcp-cliente.test.ts`).
- **Mídia nativa: PDF, áudio e vídeo nos adaptadores (Fase 8)**: `MediaKind` ganha `document` (`.pdf`, `application/pdf`), aceito em `read_media`, `-a/--attach` e `ask` do servidor MCP conforme `mediaKindsFor(config)` (Anthropic/Gemini/Responses aceitam PDF; Gemini aceita áudio e vídeo; Xiaomi MiMo continua com áudio/vídeo no caminho `openai-chat`); Anthropic envia bloco `document` com `source` base64, Gemini `inlineData` com o `mimeType` real para imagem, áudio, vídeo e PDF, Responses manda `input_file` (`filename` + `file_data`) para PDF e uma nota para áudio/vídeo, e os provedores que não aceitam o tipo recusam antes de enviar com mensagem clara (`src/types.ts`, `src/services/media.ts`, `src/providers/anthropic.ts`, `src/providers/gemini.ts`, `src/providers/openai-responses.ts`, `src/session.ts`, `src/tools.ts`, `tests/fase-8-midia.test.ts`).
- **Agentes customizados como subagentes (Fase 8)**: `run_task` aceita `agent: "<nome>"` (mutuamente exclusivo com `role`), rodando o subagente com o prompt, o modelo, o raciocínio, o modo (`mode: plano` continua somente leitura), as permissões mescladas às do `config.json` e o filtro de MCP do agente customizado; nome inválido e agente desconhecido devolvem erro claro com a lista de disponíveis, `SubagentSession.agent` guarda o nome para `/tasks` e `send_subagent_message` reaplica o agente, o prompt de sistema e o `run_task` listam os agentes disponíveis (`src/services/subagent.ts`, `src/agents.ts`, `src/modes.ts`, `src/tools.ts`, `src/session.ts`, `src/cli/commands.ts`, `tests/fase-8-agentes.test.ts`).
- **Comandos `/` customizados (Fase 8)**: `loadCommands` lê `~/.siliconflower/commands/*.md` e `<projeto>/.siliconflower/commands/*.md` (projeto sobrescreve o usuário) com frontmatter `description`, corpo como prompt limitado a 20 mil caracteres e `$ARGUMENTS` (sem placeholder o texto é anexado ao final); `/nome [argumentos]` vira mensagem de usuário, `/commands` lista os comandos carregados com origem e descrição, `/help` ganha a seção "Comandos do usuário" e o autocomplete inclui os comandos do usuário; nome inválido, corpo vazio e colisão com comando fixo são ignorados com aviso no log (`src/commands.ts`, `src/cli/commands.ts`, `src/cli/index.ts`, `tests/fase-8-comandos.test.ts`).
- **Hooks de ciclo de vida: `onPromptSubmit`, `onCompact` e `onTurnEnd` (Fase 8)**: `onPromptSubmit` roda antes de a mensagem ir ao modelo na CLI e em `run` (não em subagentes), recebe `SILICONFLOWER_PROMPT` (até 16 mil caracteres) e bloqueia como `preTool` (código ≠ 0 ou `block: <motivo>`), mostrando o motivo sem gastar turno; `onCompact` roda depois de cada compactação (semântica ou determinística, inclusive `/compact`) com `SILICONFLOWER_COMPACT_MODE` e `SILICONFLOWER_DROPPED_MESSAGES`; `onTurnEnd` roda no fim do turno com `SILICONFLOWER_TURN_STATUS` (`completed`, `error`, `cancelled` ou `limit`) e não bloqueia; `HOOK_EVENTS`, `hooksOverview`, `/hooks` e `show_hooks` cobrem os nove eventos (`src/core/hooks.ts`, `src/types.ts`, `src/session.ts`, `src/llm.ts`, `src/cli/commands.ts`, `tests/fase-8-hooks.test.ts`).
- **`/cost` em dinheiro com `prices` configuráveis (Fase 8)**: `prices` opcional no `config.json` (`{ "<modelo ou prefixo>": { "input", "output", "cacheHit", "currency" } }` em moeda por 1 milhão de tokens, casando pelo prefixo do modelo ou pelo id do catálogo `modelSpec`, vencendo o mais específico), tokens de entrada/cache/saída acumulados por turno e por sessão na `AgentSession`; `/cost` mostra tokens e custo em moeda (ou os tokens e como configurar quando o modelo não tem preço) e `run --json` ganha `turnCostMoney`/`sessionCost`/`currency` mantendo `turnTokens`/`turnCost`/`cachedTokens` (`src/cost.ts`, `src/config.ts`, `src/types.ts`, `src/session.ts`, `src/run.ts`, `src/cli/commands.ts`, `tests/fase-8-cost.test.ts`).
- **Progresso parcial (`partialOutput`) para subagentes em background**: `BackgroundTasks.updatePartial` agora registra chamadas de ferramentas e texto streamed de subagentes rodando com `runInBackground=true`, expostos em `partialOutput` no `manage_background_task` (`action='status'`) e preservados ao encerrar (`src/services/background-tasks.ts`, `src/services/subagent.ts`, `src/tools.ts`, `tests/background.test.ts`).
- **Indicador de servidores MCP na barra de status**: `SessionState` agora expõe `mcpActive` e `mcpTotal` (atualizados na conexão, reconexão, `/mcp on|off` e troca de `/agent`) e a barra de status exibe `MCP: ativos/total` (verde quando todos estão ativos, amarelo quando parcial, vermelho quando nenhum está ativo e `MCP: 0` em cinza sem servidores configurados) (`src/session.ts`, `src/cli/ansi.ts`).
- **Modo bypass de permissões (`--bypass-permissions`, `/permissions bypass` e `bypassPermissions` no `config.json`)**: pula todas as confirmações e regras de `permissions` (inclusive em subagentes) quando ativado pela flag global `--bypass-permissions`, pela variável de ambiente `SILICONFLOWER_BYPASS_PERMISSIONS=1`, por `bypassPermissions: true` no `config.json` ou em tempo real via `/permissions bypass [on|off|save [on|off]]`; exibe indicador `Bypass: ON` na barra de status e em `/permissions`, mantendo intactas as proteções de modo `plano`, caminhos sensíveis, hooks e aprovação do `.mcp.json` (`src/types.ts`, `src/config.ts`, `src/session.ts`, `src/services/subagent.ts`, `src/index.tsx`, `src/cli/ansi.ts`, `src/cli/commands.ts`).

### Alterado
- **Ergonomia do harness de ferramentas**: `execute_command` passa a exibir `Código de saída: 0` também em execuções bem-sucedidas; `repo_map` explica explicitamente quando o diretório não tem arquivos de código suportados ou símbolos extraíveis; `write_file` marca sobrescritas no retorno (`sobrescrito, N bytes`) e as descrições de `write_file`/`edit_file`/`apply_patch` documentam o anexo automático de diagnósticos pós-edição; notificações de tarefas em background usam o prefixo `[Mensagem automática do siliconflower, não do usuário — tarefa em background ...]` (`src/tools.ts`, `src/services/repomap.ts`, `src/session.ts`, `tests/tools.test.ts`, `tests/repomap.test.ts`, `tests/motor-fase-3.test.ts`).

### Corrigido
- **Autocomplete de comandos `/xx` no prompt interativo**: `rankCommands` agora compara o prefixo sem a barra inicial (`bare.startsWith(q)`), priorizando corretamente comandos que começam com o texto digitado (ex.: `/p` sugere `/permissions` antes de `/help`), e pressionar `Enter` com o menu de `/comando` aberto agora aceita e envia o item destacado em vez de submeter o texto parcial (`src/services/completion.ts`, `src/cli/prompt.ts`, `src/cli/commands.ts`, `tests/cli-fase-6.test.ts`, `tests/regressions.test.ts`).
- **Documentação alinhada à CLI-only**: `docs/GUIA.md` perdeu as referências ao app de desktop/navegador removido (botão 🩺, **Recarregar o arquivo**, AppImage/FUSE, janela/GUI) e passa a descrever diagnóstico, `run`, servidor MCP e problemas comuns só para a CLI e o terminal; `docs/ARCHITECTURE.md` não cita mais GUI/app nem o extinto `liveAppend`, `CONTRIBUTING.md` não cita mais `desktop/src/`, os textos do `doctor`/`list_conversations`/comentários não falam mais do app, e os prints órfãos do app em `docs/img/` foram apagados (`docs/GUIA.md`, `docs/ARCHITECTURE.md`, `CONTRIBUTING.md`, `docs/img/`, `src/doctor.ts`, `src/mcp-server.ts`, `src/config.ts`, `src/provider-check.ts`, `src/session.ts`).

## [0.20.1] - 2026-12-16

### Alterado
- Repositório oficial consolidado em `1155dosilicon/siliconflower` (`src/update.ts`, `package.json`, `README.md`, `docs/GUIA.md`, `CONTRIBUTING.md`, `SECURITY.md`).

### Corrigido
- **Prompt interativo com quebra de linha (wrap)**: `draw()` e `clearBox()` agora calculam as linhas visuais reais de cada item do prompt (incluindo linha de entrada longa, barra de status e sugestões) usando a largura real do terminal, evitando que separadores `─` órfãos fiquem empilhados acima do `voce>` ao redigitar ou enviar mensagens longas (`src/cli/prompt.ts`, `tests/regressions.test.ts`).

## [0.20.0] - 2026-12-16

### Adicionado
- **`siliconflower upgrade [--check] [--yes]` (Fase 7)**: consulta a última release no GitHub (timeout de 10 s, `User-Agent: siliconflower/<versão>`), compara versões semânticas com `compareVersions` (movida para `src/version.ts`), baixa `siliconflower-linux-x64` e `SHA256SUMS` do mesmo release e confere o SHA-256 antes de trocar o binário (checksum ausente ou divergente aborta sem tocar nele); a troca é atômica (temporário no mesmo diretório com `chmod 755`, antigo preservado como `<binário>.old` e `rename`), sem TTY e sem `--yes` só mostra o que faria, recusa quando o executável é o `bun`/`node` (código-fonte) e explica quando o diretório não é gravável; o `release.yml` passa a publicar `SHA256SUMS` compatível com `sha256sum -c` (`src/update.ts`, `src/index.tsx`, `src/version.ts`, `scripts/release.ts`, `.github/workflows/release.yml`).
- **Aviso passivo de nova versão e verificação no `doctor` (Fase 7)**: cache de 24 h em `~/.siliconflower/update-check.json` (`latest`, `checkedAt`) consultado sem bloquear o boot da CLI interativa com uma linha discreta no banner (`nova versão X.Y.Z — siliconflower upgrade`), falhas offline silenciosas e `SILICONFLOWER_NO_UPDATE_CHECK=1` para desligar; `siliconflower doctor` ganha a verificação `update` (só `ok`/`warn`/`skip`, respeita `--offline` e o cache, com `version.current`/`version.latest` no `--json`) e nunca checa em `run`, `mcp` ou `doctor --offline` (`src/update.ts`, `src/cli/index.ts`, `src/doctor.ts`).
- Instalação documentada com checksum (`curl` do binário e do `SHA256SUMS` + `sha256sum -c`) e `siliconflower upgrade` no `README.md` e no `docs/GUIA.md`; fluxo do upgrade no `docs/ARCHITECTURE.md` e garantias (só HTTPS + checksum do mesmo release, checagem passiva sem dados pessoais) no `SECURITY.md`.
- **`/tasks` na CLI (Fase 7)**: `/tasks` lista as tarefas de `session.context.backgroundTasks` (comando e subagente) e as sessões de `session.context.subagents` com id, tipo, status, tempo decorrido e comando/descrição (lista vazia em uma linha), `/tasks <id>` mostra o detalhe (papel, comando, cwd, descrição e últimas linhas de saída disponíveis) e `/tasks stop <id>` / `/tasks stop all` encerram por `BackgroundTasks.kill`/`killAll` (árvore de processos inteira via `src/shell.ts`), sem interferir no wakeup automático nem nas notificações; id inexistente devolve erro claro. `BackgroundTaskRecord` ganha `cwd`, `SubagentRegistry` ganha `list()`, e o comando entra em `SLASH_COMMANDS`, `/help`, README, `docs/GUIA.md` e `docs/ARCHITECTURE.md` (`src/cli/commands.ts`, `src/services/background-tasks.ts`, `src/services/subagent.ts`).
- **`/permissions` e `/hooks` na CLI (Fase 7)**: `/permissions` lista as regras efetivas com origem (config, agente ativo e aprovações "Esta sessão") e precedência `deny > allow > ask`, com o resumo do padrão inteligente; `/permissions allow|ask|deny <regra>` valida a sintaxe (`tool:`, `mcp:`, `command:`/`shell:`, `path:` ou nome puro), grava em `permissions` no `config.json` via `loadStoredConfig()`/`saveConfig()` (mesmo caminho do "Projeto") e vale já na próxima ferramenta, `/permissions remove <regra>` tira a regra e `/permissions reset` limpa só as aprovações de sessão; `/hooks` mostra os hooks efetivos dos seis eventos com origem (`config.json` tem prioridade sobre o `hooks.json` do workspace/global), marca `preTool`/`onCommand` como capazes de bloquear e avisa quando há um `hooks.json` dentro do repositório (ignorado). Novos comandos em `SLASH_COMMANDS` e `/help`, documentados em README/GUIA/SECURITY/ARCHITECTURE, sem imprimir chave ou segredos (`src/tool-policy.ts`, `src/session.ts`, `src/core/hooks.ts`, `src/cli/commands.ts`).
- **Testes end-to-end da CLI real em PTY (Fase 7)**: `tests/helpers/fake-provider.ts` (servidor Chat Completions local em `127.0.0.1:0` com roteiros de texto em chunks/SSE, `tool_calls` e erros), `tests/helpers/pty.ts` (pseudo-terminal via `script -qefc` do util-linux, sem dependência nova, com `skipIf` e motivo claro quando não há `script`) e `tests/e2e-cli.test.ts` cobrindo boot/banner/barra/`/exit`, turno com streaming e cartão de ferramenta, `execute_command` com saída ao vivo, permissão `[S]im/[N]ão/[E]sta sessão/[P]rojeto`, `Esc` cancelando sem sair, autocomplete `@arquivo`/`/comando` e `/mode`, `/diff` e `/undo` após edição, mais `run --json -q` e smoke MCP (`initialize` + `tools/list`) sem TTY — tudo sem rede externa, rodando no job `linux-x64` do CI (`tests/helpers/`, `tests/e2e-cli.test.ts`, `docs/ARCHITECTURE.md`).

## [0.19.0] - 2026-12-16

### Adicionado
- **Acabamento da CLI (Fase 6)**: autocomplete de `@arquivo` e `/comando` no prompt (índice do repositório via `rg --files --no-require-git`/`git ls-files`/walk respeitando `.gitignore`, `Tab` aceita, `↑`/`↓` escolhem, `Esc` fecha), streaming em tempo real da saída de `execute_command` com as últimas linhas abaixo do cartão da ferramenta (novos eventos `tool_output`/`tool_progress` na sessão e `onOutput` em `shell.ts`, colapsando no `tool_result`) e progresso de `notifications/progress` do MCP na mesma área, e diff colorido aprimorado com numeração de linhas, cabeçalhos/hunks destacados e corte de linhas longas (`src/cli/prompt.ts`, `src/cli/index.ts`, `src/cli/ansi.ts`, `src/services/completion.ts`, `src/services/file-list.ts`, `src/shell.ts`, `src/tools.ts`, `src/session.ts`).
- **Agentes customizáveis (Fase 6)**: arquivos Markdown em `~/.siliconflower/agents/*.md` e `<projeto>/.siliconflower/agents/*.md` (o do projeto sobrescreve o do usuário) com YAML frontmatter (`name`, `description`, `model`, `reasoning`, `mode`, `permissions-allow`/`permissions-ask`/`permissions-deny` e `mcp` com nomes de servidores) e o corpo como prompt; `/agent` lista, `/agent <nome>` ativa (aplicando prompt, modelo, raciocínio, modo, regras de permissão mescladas às da config e filtro de MCP por servidor) e `/agent off` restaura o padrão (`src/agents.ts`, `src/modes.ts`, `src/session.ts`, `src/cli/commands.ts`).
- `write_file` em sobrescrita também devolve o mini-diff unificado sob o marcador `Diff:` (como `edit_file`/`apply_patch`), exibido colorido na CLI (`src/tools.ts`, `src/cli/index.ts`).
- **Multi-provider real, catálogo e perfis de modelo (Fase 5)**: `provider` no `config.json` (ou `SILICONFLOWER_PROVIDER`) seleciona `openai-chat` (compatível com OpenAI, o de sempre), `openai-responses`, `anthropic-messages` (com `cache_control` explícito no system, na última ferramenta e na última mensagem) ou `google-gemini`, este último também inferido pelo hostname `api.anthropic.com`/`generativelanguage.googleapis.com`; catálogo de janelas de contexto e limites de saída por modelo (Claude, Gemini, GPT-5/4.1/4o, o3/o4...) acaba com o teto fixo de 90K (80% da janela; desconhecido fica em 90K), `contextTokens` explícito continua mandando, e `modelProfiles` define modelos para `main`, `subagent` e `compaction`, com `/model [id]` trocando o principal em tempo real (`src/providers/`, `src/context.ts`, `src/config.ts`, `src/llm.ts`, `src/session.ts`, `src/cli/commands.ts`).
- **Permissões granulares e hooks bloqueantes (Fase 5)**: `permissions` no `config.json` com regras `allow`/`ask`/`deny` por ferramenta (`edit_file`, globs `write_*`), comando (`command:git *`, `shell:` ou texto exato `command:=...`), caminho (`path:src/**`) e MCP (`mcp:<servidor>/<ferramenta>`), precedência `deny` > `allow` > `ask` e padrão inteligente (destrutivo pergunta, `readOnlyHint` libera); prompt inline na CLI `[S]im / [N]ão / [E]sta sessão / [P]rojeto` ("Projeto" grava a regra no `config.json`, "Esta sessão" memoriza a aprovação) e subagentes obedecem às mesmas regras (sem terminal, `ask` vira recusa); hooks `preTool` e `onCommand` agora bloqueiam a execução quando saem com código diferente de zero ou imprimem `block: <motivo>`, devolvendo o motivo ao modelo (`src/tool-policy.ts`, `src/core/hooks.ts`, `src/session.ts`, `src/tools.ts`, `src/services/subagent.ts`, `src/cli/index.ts`).
- **Snapshots Git por turno, `/undo` e `/diff` (Fase 5)**: antes de cada turno a árvore de trabalho (tracked + untracked não ignorados) vira um objeto tree via `GIT_INDEX_FILE` temporário + `git write-tree`, sem tocar no índice real, no HEAD, branches ou stash; `/undo` restaura os arquivos do último turno (desfazendo criados, restaurando modificados/apagados e modos) e tira o turno do histórico e da tela, e `/diff` mostra o diff unificado colorido acumulado na sessão (`src/services/snapshot.ts`, `src/session.ts`, `src/cli/commands.ts`).
- **Inteligência de código (Fase 4)**: diagnósticos automáticos pós-edição em `edit_file`/`write_file`/`apply_patch` (consulta `lsp_diagnostics` do MCP conectado ou o LSP nativo com timeout de 4 s, anexando só os erros novos), cliente LSP nativo multi-linguagem com spawn sob demanda (`typescript-language-server`, `rust-analyzer`, `clangd`, `pyright`/`basedpyright`, `gopls`) e `didOpen`/`didChange`/`didSave`, desativado por linguagem quando um MCP já cobre o servidor (`src/services/lsp.ts`, `src/services/diagnostics.ts`, `src/tools.ts`, `src/workspace-runtime.ts`, `src/session.ts`).
- `grep_content` usa ripgrep (`rg --json`) quando instalado, com fallback em JS igualmente respeitando `.gitignore`, e aceita `contextLines`, `caseSensitive` e `filesOnly` (`src/grep.ts`, `src/tools.ts`).
- Edição segura com stale-file check por `mtime`/hash (recusa editar arquivo alterado externamente até reler), mini-diff unificado compacto no retorno de `edit_file`/`apply_patch` (colorido em verde/vermelho na CLI) e extração de símbolos C/C++ (`.c`, `.h`, `.cc`, `.cpp`, `.hpp`) no `repo_map` (`src/services/smart-edit.ts`, `src/tools.ts`, `src/services/repomap.ts`, `src/cli/ansi.ts`, `src/cli/index.ts`).
- Skills no padrão moderno: `~/.siliconflower/skills/*.md` (retrocompatível), `~/.siliconflower/skills/<nome>/SKILL.md` e `<projeto>/.agents/skills/<nome>/SKILL.md`, com YAML frontmatter (`name`/`description`) e índice do prompt mostrando nome e descrição (`src/skills.ts`, `src/modes.ts`, `src/session.ts`, `src/services/subagent.ts`).
- Suporte de primeira classe a servidores MCP (como `anvil-unix`): captura e injeção de `instructions` do handshake no system prompt, preservação de `annotations` (`readOnlyHint`/`destructiveHint`) liberando ferramentas MCP somente leitura no modo `plano` e em subagentes `research`/`plan`, acesso a MCP e herança de `reasoning` em subagentes, `timeoutMs`/`cwd`/`enabled` por servidor (padrão 300 s), `notifications/progress` com `resetTimeoutOnProgress`, captura de `stderr` stdio no log e em `/mcp <servidor>`, resolução de nomes curtos não ambíguos (`originalName`), suporte a `structuredContent` e encaminhamento de imagens MCP como mídia (`src/mcp.ts`, `src/tool-policy.ts`, `src/modes.ts`, `src/session.ts`, `src/services/subagent.ts`).
- `LoopGuard` agora reconhece respostas assíncronas de indexação LSP (`"indexing": true` / `"complete": false`) com tolerância maior antes de alertar loop (`src/turn-limits.ts`).
- Protocolo MCP completo no cliente: `roots` (`capabilities.roots` + `roots/list` com a raiz do workspace em `file://`), leitura de `resources` e `prompts`, e reação a `notifications/tools/list_changed` (além de `resources` e `prompts` alterados) atualizando ferramentas e `toolCount` em runtime (`src/mcp.ts`, `src/session.ts`).
- Ferramentas nativas somente leitura `mcp_list_resources` e `mcp_read_resource` (expõem `anvil://skills/*` e anexam imagens como mídia) e `/mcp:<servidor>:<prompt> [arg=valor ...]` na CLI para executar prompts MCP, com validação de argumentos obrigatórios (`src/tools.ts`, `src/cli/commands.ts`, `src/mcp.ts`).
- Carregamento sob demanda (lazy) de ferramentas MCP: acima de 15 ferramentas não-`eager` ou de 8 mil tokens de schema, só um índice compacto vai no prompt e o modelo usa `mcp_describe_tool` e `mcp_activate_tool` (`name` ou `server`); a ativação vale já no próximo passo do mesmo turno (`getTools` em `src/llm.ts`) e `"eager": true` por servidor mantém os schemas sempre enviados (`src/mcp.ts`, `src/session.ts`, `src/modes.ts`, `src/services/subagent.ts`).
- `.mcp.json` por projeto com aprovação explícita: o hash SHA-256 fica em `~/.siliconflower/workspaces/<id>/trusted-mcp.json` e editar o arquivo pede aprovação de novo; expansão de `${VAR}`/`${VAR:-padrão}`, filtros `allowedTools`/`disabledTools`, transporte SSE e OAuth básico (`accessToken` ou `client_credentials`), e servidores do projeto mesclados aos do `config.json` com segredos redigidos (`src/mcp-project.ts`, `src/mcp.ts`, `src/session.ts`, `src/cli/index.ts`).
- `/mcp` interativo na CLI: status com recursos/prompts, `/mcp <servidor>` com ferramentas, recursos, prompts e últimas linhas de `stderr`, além de `reconnect`, `on`/`off` e `resources`/`prompts` sem fechar a sessão (`src/cli/commands.ts`, `src/session.ts`, `src/mcp.ts`).
- **Motor moderno (Fase 3)**: chamadas de ferramenta somente leitura — nativas marcadas `concurrencySafe` e MCP com `annotations.readOnlyHint: true` sem `destructiveHint` — rodam em paralelo num pool de até 6, mantendo a ordem exata dos resultados no histórico; `SessionContext` (`src/session-context.ts`) tira `cwd`, `todos`, tarefas em background e sessões de subagente do escopo global, `ctx.cwd` chega a todas as ferramentas e `run_task` aceita `cwd` para subagentes em worktrees isolados; compactação semântica via LLM a partir de ~80% do orçamento efetivo (resumo estruturado de objetivo, decisões, arquivos modificados, testes e pendências), com `compressHistory` como fallback determinístico e `/compact` manual na CLI; steering de mensagens digitadas durante o turno (injetadas no próximo passo) e wakeup automático quando comando/subagente em background termina, com `WorkspaceRuntime` mantendo os MCPs quentes entre os `ask` do `siliconflower mcp` (`src/llm.ts`, `src/context.ts`, `src/session.ts`, `src/tools.ts`, `src/mcp.ts`, `src/workspace-runtime.ts`, `src/mcp-server.ts`, `src/cli/`).

### Alterado
- **CLI-first e somente Linux x86_64**: removidos o app de desktop em Electron (`desktop/`), a interface web (`src/gui/` e subcomando `siliconflower gui`) e o suporte a Windows (PowerShell, `install.ps1`, CI/release Windows). O comando `siliconflower` volta a abrir diretamente a CLI interativa no terminal em ANSI puro (sem Ink/React), com banner ASCII, Markdown colorido, barra de status, atalhos (`Shift+Tab`, `Ctrl+T`, `Esc`/`Ctrl+C`) e comandos `/` (`src/cli/`, `src/ascii.ts`, `src/shell.ts`, `src/platform.ts`).
- `siliconflower mcp` roda cada `ask` no próprio processo sobre um `WorkspaceRuntime` por pasta, reaproveitando as conexões MCP quentes em vez de dar cold-start a cada pedido; o caminho por subprocesso (`command` explícito) continua disponível (`src/mcp-server.ts`, `src/workspace-runtime.ts`).
- `McpManager` recebe o `cwd` do workspace (usado em `roots/list` e no diretório padrão dos servidores stdio) e `connectAll` fecha as conexões anteriores antes de reconectar com outra configuração (`src/mcp.ts`).

## [0.18.1] - 2026-11-25

### Corrigido
- A interface da conversa não pisca nem pula mais durante o streaming: a resposta em andamento atualiza o Markdown bloco a bloco em vez de reconstruir o DOM inteiro a cada frame, o indicador de atividade permanece montado entre chamadas de ferramentas, os controles e estatísticas do rodapé ficam em linhas fixas sem quebrar de altura, a inserção de cards de ferramentas e o botão "Ir para o fim" não competem mais com o auto-scroll, e o painel de tarefas só redesenha quando a lista muda (`src/gui/client/`).

## [0.18.0] - 2026-11-25

### Adicionado
- Suporte de primeira classe ao DeepSeek em `api.deepseek.com`: cada mensagem `assistant` volta com `reasoning_content` (vazio quando o pensamento foi descartado), que é como o raciocínio anterior continua no contexto deles num pedido com `tools`; `none` desliga o pensamento com `thinking.type: "disabled"`, já que lá ele vem ligado por padrão em `high`; todos os níveis de raciocínio são enviados, sem o rebaixamento para `high` que outros provedores pedem; e o limite de saída sobe de 32768 para 393216 tokens, o teto do modelo (`src/reasoning.ts`, `src/llm.ts`, `src/context.ts`).
- O padrão de `contextTokens` acompanha o modelo: 800 mil para DeepSeek (janela de 1M), 90 mil para os outros. Compactar a cada passo mudava o começo do pedido e derrubava o cache do provedor, que responde a maior parte da entrada (`src/context.ts`).
- Num gateway que hospeda DeepSeek (SiliconFlow, modo compatível da Aliyun...), o modelo é reconhecido pelo nome: ele recebe o limite de saída maior e o `reasoning_content` de volta em cada mensagem `assistant`, como na API oficial, e um pedido recusado por causa de `thinking` ou de `reasoning_content` é repetido sem esse campo em vez de terminar o turno, com o ajuste valendo até o fim do turno (`src/llm.ts`).
- O **Testar conexão** do app e o 🩺 Diagnóstico testam um modelo DeepSeek com `thinking` e `reasoning_effort`, como num turno real, e dizem quando o provedor recusa esses parâmetros em vez de deixar para a primeira mensagem (`src/provider-check.ts`).

### Corrigido
- O parâmetro que liberava áudio e vídeo no pedido era o mesmo que guardava o raciocínio das mensagens: agora são dois, então um provedor novo que precise do raciocínio de volta não ganha suporte a mídia por acidente (`src/llm.ts`).
- O ajuste de `thinking` de um gateway que o recusa era refeito a cada passo do turno (um 400 e um reenvio em todos eles): agora é lembrado até o fim do turno (`src/llm.ts`).
- O raciocínio da mensagem `assistant` com `tool_calls` deixou de ser guardado no Xiaomi MiMo quando o suporte ao DeepSeek entrou; o MiMo exige `reasoning_content` ali, e a regra voltou a valer para ele (`src/llm.ts`).
- `finish_reason` `insufficient_system_resource` e `aborted`, que só o DeepSeek documenta, terminavam o turno em silêncio com a resposta possivelmente incompleta: agora ela termina com o aviso de interrupção (`src/llm.ts`).
- O padrão de `contextTokens` de 800 mil valia para qualquer modelo com "deepseek" no nome, inclusive um `deepseek-chat`/`deepseek-r1` de gateway com janela de 128 mil, que recusava todo turno longo: agora o padrão acompanha a geração (V4 e `flash`, janela de 1M), e o pedido recusado por tamanho é cortado pela metade até três vezes — antes eram duas, e de 800 mil só se chegava a 288 mil (`src/context.ts`, `src/llm.ts`).

### Alterado
- A tag `vX.Y.Z` agora publica a release direto, marcada como "Latest", em vez de deixar um rascunho para revisar à mão (`release.yml`): um rascunho esquecido levava a publicar uma segunda release na mesma tag, e a página da tag passava a mostrar a que estava sem os pacotes.

## [0.17.0] - 2026-11-25

### Corrigido
- `estimateTokens` usava uma única razão de 3,5 caracteres por token: texto CJK, cirílico ou com emoji custa até um token por caractere, então o orçamento estimava menos do que o pedido usava e o provedor recusava a requisição. Agora o cálculo separa ASCII, latino acentuado e caracteres largos (`src/context.ts`).
- Quando o começo da conversa era descartado para caber no contexto, o modelo não sabia: respondia como se aquilo nunca tivesse sido pedido, o que fazia turnos antigos serem refeitos passo a passo. Agora entra uma mensagem de compactação dizendo quantas mensagens saíram e para não refazer o que já está pronto.
- `askAfterTokens` contava cada reenvio do contexto inteiro: o limite parava a resposta em ~89 passos com o contexto cheio (e em ~400 com um contexto pequeno), sem medir custo nenhum. A entrada agora pesa 0,1 (`PREFILL_WEIGHT`), então 8M medem o custo do turno e não o tamanho do contexto.
- O rodapé da página mostrava o tamanho do contexto (`68k`) e a pergunta falava em `8M` sem dizer que eram coisas diferentes: agora aparecem três números, contexto, custo no turno e passos, e a pergunta diz que o valor é o custo.

### Adicionado
- Um pedido recusado por tamanho (`context_length_exceeded` e afins) agora encolhe o histórico e é repetido até duas vezes, em vez de terminar o turno: o `contextTokens` é uma estimativa, e um modelo com janela menor do que a configurada só descobria isso na hora da falha (`src/llm.ts`).
- `429` e `5xx` são repetidos com espera exponencial, respeitando o `Retry-After` do provedor, até três vezes antes de desistir; o retry interno do SDK da OpenAI fica desligado para não multiplicar as tentativas (`src/llm.ts`).
- O plano aberto (`todowrite`) vai na nota de compactação, então o que falta fazer sobrevive a um histórico descartado; itens concluídos e cancelados ficam de fora (`src/context.ts`, `src/session.ts`).
- `turnTokens` (soma bruta do turno), `turnCost` (o mesmo, ponderado) e `cachedTokens` no `run --json`, no estado da sessão e no `run`: dá para ver quanto cada resposta custou de fato.
- `tokenWeights` no `config.json` (`prefill` e `cacheHit`): o peso da entrada e da entrada cacheada no `askAfterTokens`. `{ prefill: 1, cacheHit: 1 }` volta à soma bruta do provedor; os padrões (0,1 e 0,025) medem custo.
- O custo do turno passou a considerar o cache de prompt (`prompt_tokens_details.cached_tokens` ou `prompt_cache_hit_tokens`), em vez de cobrar o prefixo reenviado como entrada nova; o rodapé mostra quanto veio do cache.

## [0.16.0] - 2026-11-19

### Added
- Orçamentos por resposta além dos passos: `askAfterTokens` (padrão 8M, somando todos os pedidos ao modelo) e `askAfterMinutes` (padrão 60) no `config.json`, `0` desliga; no app, ao chegar no limite, a interface pergunta se continua, como em `askAfterSteps` (`src/turn-limits.ts`, `src/llm.ts`, `src/config.ts`).
- Sem ninguém para perguntar (`run` sem terminal, MCP, subagentes), o turno que chega num limite termina com um último pedido sem ferramentas, que resume o que foi feito, o que foi descoberto, o que falta e o próximo passo, em vez de parar só com "[Parado depois de N passos]"; se esse pedido falhar, fica a nota de onde parou (`src/llm.ts`).
- Perto do limite (10% restante), sem ninguém para perguntar, o modelo recebe um aviso para encaminhar o fim, e muitas vezes termina sozinho antes da parada (`src/turn-limits.ts`).
- Detector de loop em três níveis: a mesma chamada com o mesmo resultado (inclusive alternando A, B, A, B) e o mesmo erro de uma ferramenta com argumentos variados recebem aviso na 3ª vez, uma instrução de correção na 5ª e param o turno (ou perguntam, no app) na 8ª; buscas seguidas sem resultado são avisadas na 5ª e na 8ª, sem parar (`src/turn-limits.ts`).
- `siliconflower run --max-steps/--max-tokens/--max-minutes` e, no `ask` do servidor MCP, `max_steps`/`max_tokens`/`max_minutes`: limites só para aquele pedido (`src/index.tsx`, `src/mcp-server.ts`).
- `run --json` traz `stopped` (`reason`: `steps`, `tokens`, `time` ou `loop`, com passos, tokens e segundos) e `turnTokens`, o total do turno; o `ask` diz que a resposta é um resumo parcial e como continuar (`src/run.ts`, `src/mcp-server.ts`).

### Fixed
- O `status` de uma tarefa em background ainda rodando traz `runningForSeconds`: antes, checar um build silencioso devolvia sempre o mesmo texto e parecia um loop (`src/tools.ts`).

## [0.15.0] - 2026-11-16

### Added
- `siliconflower run "mensagem"`: roda uma resposta do agente no terminal, sem janela, e sai; `-c`/`--resume <id>` continuam conversas salvas (as mesmas do app), `-a` anexa arquivos, `--stdin` junta o que veio pelo pipe, `--json` imprime o resultado para scripts e `-q` esconde as ferramentas; sem terminal, `ask_question` volta na resposta e o turno para em `askAfterSteps` (`src/run.ts`, `src/index.tsx`, `src/session.ts`).
- `siliconflower mcp`: o agente como servidor MCP (stdio) para o Claude Code e outros clientes, com as ferramentas `ask` (roda uma resposta em `siliconflower run` próprio na pasta pedida, com progresso por ferramenta, cancelamento e conversas continuáveis), `list_conversations` e `read_conversation` (`src/mcp-server.ts`, `src/index.tsx`).

## [0.14.1] - 2026-11-15

### Security
- As ferramentas de arquivo do modelo não abrem mais o `config.json` da pasta de dados, que guarda a chave de API; um `config.json` de qualquer outra pasta continua acessível (`src/fs-util.ts`).
- `SILICONFLOWER_API_KEY` não chega mais aos comandos de shell, hooks e servidores MCP, para o modelo não ler a chave com `echo $SILICONFLOWER_API_KEY`; um MCP que precise dela a recebe pelo próprio `env` (`src/shell.ts`, `src/mcp.ts`).
- O resultado de toda ferramenta chega ao modelo e à interface com a chave de API e as chaves e headers dos servidores MCP trocados por `***`: um `cat ~/.siliconflower/config.json` no shell não entrega mais a chave (`src/config.ts`, `src/llm.ts`).

## [0.14.0] - 2026-11-14

### Added
- `askAfterSteps` no `config.json` (padrão 150, `0` desliga): a cada tantos passos de ferramentas numa mesma resposta, a interface pergunta se continua, em vez de deixar um loop rodar até alguém apertar **Parar**; subagentes param nesse ponto (`src/llm.ts`, `src/session.ts`, `src/config.ts`).
- A 3ª chamada idêntica no turno (mesma ferramenta, mesmos argumentos e mesmo resultado) chega ao modelo com um aviso para mudar de abordagem (`src/llm.ts`).

### Fixed
- A compactação cortava para 120 caracteres os resultados que o modelo ainda não tinha visto (vários arquivos grandes lidos num único passo): ele relia os mesmos arquivos em loop. Agora esses resultados são os últimos a encolher, dividem o espaço que sobra e terminam com uma nota que diz como ler o resto, e um passo com mais de 20 chamadas não tem os primeiros resultados tratados como antigos (`src/context.ts`).
- Ferramenta MCP chamada sem o sufixo `_<hash>` (`mcp_brave_brave_web_search`) dava "tool not found": agora resolve quando só uma ferramenta tem esse nome, e um nome desconhecido recebe os nomes certos ou os mais parecidos (`src/mcp.ts`, `src/session.ts`).
- Uma resposta que gastava todo o limite de saída só pensando terminava com "Resposta cortada… envie continue": agora o passo é repetido uma vez com o pensamento em `low` e, se ainda assim não vier nada, o aviso diz o que houve, sem guardar o raciocínio no histórico (`src/llm.ts`).
- Uma conexão perdida no meio da resposta (`ECONNRESET`) encerrava o turno com erro: agora o passo é repetido até duas vezes, descartando o texto parcial, e a interface mostra "a conexão caiu; repetindo" (`src/llm.ts`, `src/session.ts`, `src/services/subagent.ts`).

## [0.13.0] - 2026-11-13

### Added
- `siliconflower doctor --json` (o relatório numa linha de JSON) e `--projects [pastas...]` (confere essas pastas no lugar da atual), usados pelo app para rodar o diagnóstico fora de um projeto (`src/index.tsx`, `src/doctor.ts`).

### Changed
- No app, o **🩺 Diagnóstico** saiu da janela do projeto e foi para a tela inicial: funciona antes de abrir uma pasta e confere os hooks e as conversas de todos os projetos recentes de uma vez. No navegador, o botão continua no topo da página (`desktop/src/doctor.ts`, `desktop/src/renderer/`, `src/gui/`).

## [0.12.0] - 2026-11-13

### Added
- Diagnóstico na interface: o botão 🩺 no topo confere configuração, provedor (um pedido mínimo), servidores MCP, shell, git, pasta de dados, hooks, conversas salvas e erros recentes do log, e diz como resolver cada problema; **Corrigir o que der** renomeia conversas danificadas e, no Linux, fecha a pasta de dados para outros usuários, sem apagar nada (`src/doctor.ts`, `src/gui/`).
- Comando `siliconflower doctor`, com as mesmas verificações no terminal, para quando a interface não abre (`--fix`, `--offline`).

### Removed
- Comando `siliconflower run` (execução sem interface para scripts e CI): era a base de um bot para o GitHub que não foi adiante. Com ele saem `src/run.ts`, a configuração só por variáveis de ambiente (sem `config.json`) e a seção correspondente do `SECURITY.md`.

### Changed
- O limite de 50 passos de ferramentas por mensagem acabou: uma tarefa longa segue até o modelo responder, dar erro ou ser cancelada, sem pedir `continue` (`src/llm.ts`, `src/modes.ts`).
- O **Testar conexão** do app e o `doctor` usam o mesmo pedido mínimo ao provedor (`src/provider-check.ts`, `desktop/src/settings.ts`).

## [0.11.0] - 2026-11-13

### Added
- Comando `siliconflower run "<pedido>"`: executa um pedido até o fim sem interface e imprime a resposta, para scripts e CI; lê o pedido da entrada padrão, funciona só com as variáveis `SILICONFLOWER_*` e responde `ask_question` automaticamente (`src/run.ts`).
- `bun run release <versão>` atualiza versão, badge do README e CHANGELOG de uma vez e mostra o que mudou desde a última tag para revisar as docs (`scripts/release.ts`).
- O CI recusa mudança de código sem linha no CHANGELOG e avisa quando nenhuma doc mudou (`scripts/check-changes.ts`).
- A release no GitHub usa a seção do CHANGELOG como descrição (`scripts/release-notes.ts`).
- Templates de PR, com checklist das docs, e de issue (bug e recurso) em `.github/`.
- A descrição da release traz um guia "Qual baixar?" separando o app de desktop do agente portátil (`scripts/release-notes.ts`).
- Níveis de pensamento `max` e `ultra`, no seletor, em `--reasoning` e no `config.json`; se o provedor recusar um deles, o pedido é repetido com `high` em vez de sem `reasoning_effort` (`src/reasoning.ts`, `src/llm.ts`).

### Changed
- A tela de configurações do app não vem mais com o SiliconFlow escolhido nem com o endereço dele preenchido no primeiro uso, e o campo do modelo não sugere mais IDs de um provedor específico (`desktop/src/renderer/`).
- O agente avulso sai na release como `siliconflower-portatil-windows-x64.exe` e `siliconflower-portatil-linux-x64`, para não ser confundido com o instalador (`.github/workflows/release.yml`).
- Documentação: badge de versão do README, compactação só por tokens, revisão `rev` das conversas e mensagens do WebSocket no ARCHITECTURE; `tests/docs-sync.test.ts` falha quando versão, contagem ou lista de ferramentas ou comandos da CLI da doc ficam para trás.

## [0.10.0] - 2026-11-10

### Changed
- Na interface, o modo `programação` aparece como **ultracódigo**, com as letras em arco-íris animado e fonte JetBrains Mono (OFL, embutida e recortada para Latin-1, 7 KB); o valor do modo, os prompts e a config salva não mudam (`src/gui/client/`, `src/gui/server.ts`).

## [0.9.1] - 2026-11-10

### Fixed
- Duas janelas que salvavam a mesma conversa no mesmo milissegundo não percebiam o conflito, e uma gravava por cima da outra: cada gravação leva agora uma revisão aleatória (`rev`), e arquivos antigos seguem comparados por `updatedAt` (`src/services/conversations.ts`, `src/session.ts`).

## [0.9.0] - 2026-11-09

Correções da revisão da 0.8.1 e o que faltava na interface: anexos, edição da última mensagem, tarefas em background, busca e renomeação de conversas. O projeto passa a ser só para Windows e Linux em x86_64.

### Added
- Anexar arquivos pela interface: botão 📎, colar ou arrastar. Imagens em qualquer provedor; áudio e vídeo na API Xiaomi MiMo. Até 4 arquivos e 10 MB por mensagem, guardados em `workspaces/<workspace-id>/uploads/` (`src/session.ts`, `src/gui/`).
- Tarefas em background aparecem na barra lateral, com botão para encerrar cada uma (`src/session.ts`, `src/gui/client/`).
- `manage_background_task` com `status` mostra em `partialOutput` o que um comando ainda em execução já imprimiu (`src/services/background-tasks.ts`).
- Editar e reenviar a última mensagem: o botão **Editar** aparece ao passar o mouse sobre ela; a resposta antiga sai da tela e do histórico, e os anexos vão de novo (`src/session.ts`, `src/gui/`).
- Busca e renomeação de conversas na barra lateral (`src/services/conversations.ts`, `src/gui/client/app.js`).
- Realce de sintaxe nos blocos de código, sem dependências e sem HTML do modelo (`src/gui/client/markdown.js`).
- `contextTokens` no `config.json`: quanto cada pedido pode usar antes de compactar o histórico (padrão 90 mil) (`src/context.ts`).
- Servidores MCP por HTTP: `url` e `headers` em `mcpServers`, também no formulário do app (`src/mcp.ts`, `desktop/src/settings.ts`).
- Hooks `preTool` e `postTool` também rodam para ferramentas MCP (`src/session.ts`).

### Removed
- Suporte a macOS e a ARM: o projeto é só para Windows e Linux em x86_64. `build.ts` recusa outras plataformas, `siliconflower gui` não usa mais `open`, e a documentação e o `package.json` (`os`, `cpu`) deixam de citar macOS.

### Changed
- Workflows de CI e release com `actions/checkout@v7` e `softprops/action-gh-release@v3`, que rodam em Node 24 (o Node 20 nas actions foi descontinuado pelo GitHub).
- `read_file` devolve linhas inteiras até cerca de 28 mil caracteres e diz em que linha continuar, em vez de o começo e o fim com o meio cortado; uma linha acima de 4 mil caracteres é encurtada (`src/tools.ts`).
- O texto de uma resposta em andamento vai para a página em pedaços, não inteiro a cada atualização (`src/gui/server.ts`).
- O limite de uma mensagem da página subiu de 1 MB para 16 MB, para caber os anexos (`src/gui/server.ts`).
- `@modelcontextprotocol/sdk` 1.32.2, que corrige quatro avisos de segurança do próprio SDK.

### Fixed
- Um `hooks.json` em `~/.siliconflower/` só rodava o `onCommand`: `preTool`, `postTool`, `onEdit`, `onSessionStart` e `onSessionEnd` eram ignorados sem aviso, e quem moveu o arquivo do repositório ao atualizar para a 0.8.1 ficou sem eles. Agora cada evento vem do `config.json` ou, na falta, do `hooks.json` (`src/core/hooks.ts`).
- Conversas com mais de 40 mensagens tinham os resultados antigos de ferramentas cortados para 300 caracteres mesmo com o contexto quase vazio, e o modelo esquecia os arquivos que tinha lido; a compactação agora depende só do orçamento de tokens (`src/context.ts`).
- Um erro de rede com "aborted" no texto aparecia como "cancelado pelo usuário", sem mensagem de erro (`src/llm.ts`, `src/session.ts`).
- Uma resposta vazia do provedor deixava a tela sem nada; agora aparece um aviso (`src/session.ts`).
- Um stream que parava de enviar dados no meio da resposta prendia o turno para sempre; agora falha depois de 300 s sem dados (`src/llm.ts`).
- `search_files` e o `include` de `grep_content` falhavam com `*` dentro de chaves (`{*.ts,*.js}`), e o ponto dentro de chaves casava com qualquer caractere (`src/glob-util.ts`).
- `grep_content` com uma regex de repetição aninhada, como `(a+)+`, podia congelar o agente inteiro, inclusive o botão Parar; o padrão agora é recusado (`src/grep.ts`).
- `web_fetch` com `timeoutMs` acima de 60 s era cortado em 60 s pelo limite fixo da ferramenta (`src/tools.ts`).
- `edit_file` regravava com CRLF todas as linhas de um arquivo que tivesse um só `\r\n`; agora só o trecho trocado é reescrito (`src/services/smart-edit.ts`).
- Windows: uma memória chamada `memory` era gravada no arquivo do índice e apagada por ele (`src/services/memory.ts`).
- `~/.siliconflower/outputs/` crescia sem limite; saídas com mais de 7 dias são apagadas (`src/context.ts`).
- Um servidor MCP que morria deixava suas ferramentas falhando até reiniciar o agente; agora é reconectado na chamada seguinte, e uma falha ao listar as ferramentas vai para o log (`src/mcp.ts`).
- Duas janelas no mesmo projeto (navegador e app) gravavam por cima da mesma conversa; a segunda a salvar agora continua numa cópia (`src/services/conversations.ts`).

### Security
- Credenciais em comandos e argumentos (`Bearer ...`, `sk-...`, `token=...`, senha em URL) são mascaradas antes de ir para o log (`src/logger.ts`).

## [0.8.1] - 2026-11-07

Correções de perda de conversas, de turnos interrompidos que o modelo esquecia, de saídas de ferramenta sem corte e do cancelamento, além de uma de segurança: hooks dentro do repositório não rodam mais.

### Changed
- Documentação enxugada: README sem repetições, ARCHITECTURE e PLATAFORMAS sem trechos duplicados, e o README explica o `env` do MCP e o erro de PATH com `npx` do nvm no app.

### Fixed
- Trocar de conversa, começar outra ou apagar a atual enquanto ela era salva fazia o turno seguinte gravar por cima de outra conversa ou trazia a apagada de volta (`src/session.ts`, `src/services/conversations.ts`).
- Um erro do provedor ou um cancelamento no meio do turno apagava da memória do modelo os passos de ferramenta já concluídos, e ele refazia edições e comandos sem saber; agora esses passos ficam no histórico, e as chamadas que não rodaram recebem um resultado dizendo isso (`src/llm.ts`, `src/session.ts`, `src/services/subagent.ts`).
- Resultados de MCP, `manage_background_task`, `find_symbol`, `repo_map`, `list_directory` e subagentes não eram cortados em 32 mil caracteres; o corte agora vale para toda ferramenta (`src/llm.ts`).
- Imagens e áudios devolvidos por servidores MCP chegavam ao modelo como Base64 em texto, megabytes por captura de tela; agora viram uma nota curta (`src/mcp.ts`).
- A compactação do histórico encurtava o pedido atual do usuário antes dos resultados de ferramenta e deixava JSON inválido nos argumentos das chamadas, que faz provedores recusarem os pedidos seguintes (`src/context.ts`).
- Xiaomi MiMo: a compactação removia o `reasoning_content` das mensagens com chamadas de ferramenta, que o MiMo exige; agora ele fica, encurtado (`src/context.ts`).
- Subagentes usavam `todowrite`, que substituía a lista de tarefas do usuário, e `send_subagent_message`, que contornava a proibição de recursão, e executavam ferramentas que não lhes foram oferecidas (`src/services/subagent.ts`).
- `send_subagent_message` para um subagente ainda em execução rodava a mesma sessão duas vezes ao mesmo tempo e embaralhava o histórico dela; agora é recusado.
- **Parar** não interrompia `grep_content`, `search_files`, `repo_map`, `find_symbol` nem os hooks, e uma ferramenta cancelada durante o `preTool` rodava mesmo assim (`src/grep.ts`, `src/glob-util.ts`, `src/services/repomap.ts`, `src/core/hooks.ts`, `src/tools.ts`).
- A consulta DNS do `web_fetch` ficava fora do timeout e do cancelamento, e um DNS lento travava a ferramenta (`src/services/web.ts`).
- Um `config.json` com erro de sintaxe era tratado como inexistente, e o assistente ou o formulário do app gravavam um novo por cima, perdendo hooks e servidores MCP; agora o erro aparece e o arquivo fica como está (`src/config.ts`, `desktop/src/settings.ts`).
- Um `config.json` salvo com BOM (Bloco de Notas) ou com um campo de tipo errado era descartado inteiro (`src/config.ts`).
- Hooks não rodavam para arquivos grandes: o conteúdo inteiro ia em `SILICONFLOWER_TOOL_ARGS` e estourava o limite de variável de ambiente (`E2BIG`); os textos longos agora são encurtados (`src/core/hooks.ts`).
- A conversão de HTML do `web_fetch` levava tempo quadrático em tags sem fechamento e congelava o agente inteiro por segundos ou minutos em algumas páginas (`src/services/web.ts`).
- `grep_content`, `search_files`, `repo_map` e `find_symbol` entravam em `/etc`, `/root`, `/boot`, `System32`, `.ssh` e `.aws` a partir de uma pasta acima delas (`src/fs-util.ts`).
- `find_symbol` com nome vazio devolvia todos os símbolos do repositório.
- `manage_background_task` com `list` trazia a saída inteira de cada tarefa, e uma só com megabytes escondia as outras; agora mostra o começo de cada uma (`src/tools.ts`).
- Uma mensagem acima de 1 MB na GUI fechava a conexão e sumia da caixa de texto; agora ela fica e a página explica o limite (`src/gui/client/app.js`).

### Security
- Um `.siliconflower/hooks.json` dentro do repositório não roda mais: um projeto clonado executava comandos seus a cada `execute_command`, mesmo num `git status`. O arquivo vira um aviso no log e em `show_hooks`, que indica para onde movê-lo (`src/core/hooks.ts`).

## [0.8.0] - 2026-11-05

A interface de terminal (TUI) saiu: as interfaces agora são o app de desktop e a GUI no navegador (`siliconflower gui`). O executável `siliconflower` continua: ele é o motor do app e mantém os subcomandos `gui`, `config`, `show`, `init`, `ensure`, `skills`, `sync` e `logs`.

### Changed
- `siliconflower` sem subcomando mostra a ajuda e indica o app de desktop ou `siliconflower gui`, em vez de abrir a conversa no terminal.
- O modo `plano` pede para trocar de modo pelo seletor Modo da interface, sem citar `Ctrl+O`.

### Removed
- TUI em Ink (`src/App.tsx`, `src/MarkdownText.tsx`, `src/terminal.ts`) e seus testes.
- Logo em ASCII (`src/ascii.ts`) e o teste dele.
- Atalhos de terminal `Ctrl+E`, `Ctrl+O` e `Ctrl+C`; na GUI e no app, os seletores Modo e Pensamento e o botão Parar fazem o mesmo.
- Saída sincronizada (DEC 2026) e a variável `SILICONFLOWER_NO_SYNC_OUTPUT`.
- Dependências `ink`, `ink-text-input`, `react`, `@types/react`, `@xterm/headless` e `chalk`.
- Shim de `react-devtools-core` no `build.ts`.
- Imagem da TUI no README (`assets/preview.png`).

## [0.7.0] - 2026-11-05

Versões Windows (`siliconflower` 0.5.0) e Linux/Unix (`siliconflower-nix` 0.6.0) unificadas num só código e repositório (`siliconflower`), a partir da versão Linux/Unix, que já rodava nos dois sistemas. Agora a GUI e o app de desktop também existem no Linux. O que muda entre os sistemas está em `docs/PLATAFORMAS.md`.

### Unificação
- Repositório único `1155dosilicon/siliconflower`; `siliconflower-nix` deixa de receber mudanças.
- CI em Windows e Linux: typecheck, testes e build do agente a cada push e PR (`.github/workflows/ci.yml`).
- Release por tag `vX.Y.Z`: agente e app de desktop de cada sistema num rascunho de release (`.github/workflows/release.yml`).
- Teste de órfãos no Windows (`Get-CimInstance`) volta a existir, ao lado do de Unix (`tests/regressions.test.ts`).
- `desktop/package.json`: `dist` gera o pacote do sistema atual; `dist:win` e `dist:linux` escolhem; nenhum publica sozinho (`--publish never`).

### Added
- Comando `siliconflower gui`: interface gráfica no navegador, com ferramentas, tarefas, perguntas, cancelamento e conversas salvas por projeto (`src/gui/`, `src/services/conversations.ts`). Abre o navegador com `xdg-open` no Linux e `open` no macOS.
- Opções `gui --port`, `--no-open`, `--managed` e `--resume-latest`.
- App de desktop em Electron (`desktop/`): janela própria por projeto, seletor de pasta, projetos recentes, configurações com teste de conexão e aviso quando o agente para. `bun run desktop:dist` gera um AppImage no Linux e o instalador NSIS no Windows.
- `docs/PLATAFORMAS.md`: as diferenças entre a versão Linux/Unix e a de Windows.

### Changed
- Conversa extraída de `App.tsx` para `AgentSession` (`src/session.ts`), usada pela TUI e pela GUI.
- O modo `plano` cita também o seletor Modo da interface gráfica.
- Barra de status da TUI igual à do Windows: sem a seção `MCPs:`, `Projeto:` com o arquivo do projeto e a contagem de tokens também na linha de status (desfaz o 0.6.0).
- O texto em streaming chega à TUI a cada pedaço recebido, como no Windows, em vez de no máximo a cada 60 ms.

### Linux/Unix
- App de desktop: o agente é `siliconflower` (sem `.exe`), roda em grupo de processos próprio e, se não sair em 8 s, o grupo recebe `SIGKILL` (no Windows, `taskkill /T /F`).
- App de desktop: projetos recentes diferenciam maiúsculas em Linux/Unix.
- GUI: `SIGHUP` também encerra o agente e as tarefas em background.

### Added (pacotes Linux)
- Pacote `.deb` do app de desktop para Debian, Ubuntu, elementary e derivados: instala em `/opt/Siliconflower`, com atalho, ícone e comando `siliconflower-desktop`, sem FUSE.
- `scripts/install-appimage.sh` (`bun run desktop:install`): instala o AppImage só para o usuário, sem senha e sem FUSE, com atalho em `~/.local/share/applications`, ícone e comando em `~/.local/bin`; `--uninstall` remove. Vai junto no release.
- README: requisitos do sistema (arquitetura, glibc, kernel, bibliotecas e distribuições mínimas), medidos nos binários.
- README: aviso para não instalar o pacote `fuse` no Ubuntu 24.04 e derivados, que remove o `fuse3` e parte da área de trabalho.

### Changed (pacotes Linux)
- O `.deb` declara também `libgbm1` e `libasound2`, que o Electron usa e a lista padrão do `electron-builder` não inclui.

## [0.6.0] - 2026-11-05

### Added
- Barra de status: nova seção `MCPs`, que mostra se há servidores MCP ligados e quantos (`on (2)`, `on (1/2)` com falha, `off`).

### Changed
- Barra de status mais curta: `Projeto:` mostra só o nome da pasta ou `nenhum`, e a contagem de tokens não se repete na linha de status.

## [0.5.0] - 2026-11-04

Backport do Siliconflower para Windows (0.3.0 a 0.5.0) para a versão Linux/Unix, sem a GUI e o app de desktop, com as adaptações e correções próprias de Linux/Unix listadas abaixo.

### Added
- Ferramenta `read_media`: o modelo vê imagens em qualquer provedor e ouve áudios e vê vídeos na API Xiaomi MiMo (`src/services/media.ts`).
- Prompt de sistema: regras comuns a todos os modos sobre dados que não são instrução, ações destrutivas, escopo, verificação e escolha de ferramentas, além da data atual e do shell real (`src/modes.ts`).
- Subagentes recebem as instruções do projeto, o índice de memórias, as preferências, as skills, o idioma e o diretório de trabalho; antes, só o papel (`src/services/subagent.ts`).
- Subagentes `research` e `plan` passam a ser somente leitura, com a mesma política do modo `plano`.

### Changed
- `save_memory`, `recall_memory` e `forget_memory` viraram a ferramenta `memory`, com o parâmetro `action`.
- `create_artifact`, `read_artifact`, `list_artifacts` e `delete_artifact` viraram a ferramenta `artifact`, com o parâmetro `action`.
- `manage_hooks` passou a se chamar `show_hooks`: ela só exibe a configuração.
- O prompt de sistema foi reorganizado em seções, e as instruções do projeto entram delimitadas por `<instrucoes_do_projeto>`.
- Cada papel de subagente agora define o formato da resposta final, e `verification` relata sem corrigir.
- Fechar a TUI encerra os comandos em background e o que eles iniciaram; antes, continuavam rodando (`src/App.tsx`, `src/terminal.ts`).
- TUI volta a desenhar a conversa inteira (logo, histórico e resposta completa em streaming) no quadro dinâmico; o `<Static>` e o corte da resposta em andamento (`src/LiveResponse.tsx`) foram removidos. Em terminais sem saída sincronizada (ex.: VTE) a tela pisca ao gerar respostas longas.
- O limite de saída por resposta subiu de 16384 para 32768 tokens; se o provedor recusar o valor, a requisição é repetida com 16384 (`src/llm.ts`).
- A saída do hook `onEdit` agora volta para o modelo junto com o resultado da edição; antes era descartada (`src/tools.ts`).
- A compactação do histórico desconta o prompt de sistema e os schemas do orçamento de 90 mil tokens (`src/llm.ts`).
- A estimativa de tokens passa de 3,8 para 3,5 caracteres por token, e o contador da TUI inclui os schemas das ferramentas (`src/context.ts`, `src/App.tsx`).
- Descrições de `execute_command`, `run_task`, `grep_content`, `edit_file`, `apply_patch`, `read_file` e `read_logs` agora informam limites e comportamento real (`src/tools.ts`).
- Gravação de `config.json` agora é atômica: uma queda no meio não perde a chave de API; links simbólicos são mantidos (`src/config.ts`).

### Fixed
- `config.json` ficava legível por outros usuários em Linux/Unix: agora é gravado com `0600`, e um arquivo antigo é corrigido ao ser lido (`src/config.ts`).
- `killProcessTree` em Unix ignorava filhos que sobreviveram ao shell e não mandava `SIGKILL` se o shell morresse antes; agora espera o grupo acabar (`src/shell.ts`).
- Cancelar uma resposta deixava ferramentas já recebidas executarem e guardava o turno como concluído, com status "pronto": agora o turno é interrompido de verdade (`src/llm.ts`).
- Mudar o modo ou o raciocínio e enviar uma mensagem logo depois fazia o status voltar a "pronto" durante a resposta (`src/App.tsx`).
- HTTP 400 só com "Request failed", que o Xiaomi MiMo devolve às vezes para pedidos válidos, agora é repetido uma vez em vez de virar erro na conversa (`src/llm.ts`).
- Chamada de ferramenta cortada no limite de tokens de saída não executa mais: o modelo recebe o erro e o motivo. Antes, `write_file` criava um arquivo vazio chamado `undefined` e relatava sucesso (`src/llm.ts`).
- `write_file` recusa chamadas sem `path` ou `content`; sem `content`, esvaziava o arquivo existente (`src/tools.ts`).
- Resposta de texto cortada no limite de tokens de saída agora avisa o usuário; antes terminava sem nenhum sinal (`src/llm.ts`).
- Stream encerrado sem `finish_reason`: a chamada de ferramenta incompleta dizia ao modelo para corrigir o JSON, e agora informa que a resposta foi interrompida; um texto interrompido parecia concluído, e agora termina com um aviso (`src/llm.ts`).
- `write_file` informava caracteres como se fossem bytes (`src/tools.ts`).
- O prompt aninhava o rótulo do sistema em parênteses, como `(Linux/Unix (linux, ...))` (`src/modes.ts`).
- O modo `plano` dava a entender que a autorização do usuário liberava edições; agora diz que elas seguem bloqueadas e como trocar de modo (`src/modes.ts`).
- `grep_content` parava em 200 ocorrências sem avisar; agora informa o corte (`src/tools.ts`).
- `edit_file` editava o primeiro trecho quando a correspondência flexível de espaços era ambígua; agora dá o erro previsto, sem alterar o arquivo (`src/services/smart-edit.ts`).
- O texto em streaming é repassado à TUI no máximo a cada 60 ms, em vez de a cada pedaço recebido.
- Cada quadro é enviado entre marcadores de saída sincronizada (DEC 2026), para os terminais com suporte desenharem tudo de uma vez; `SILICONFLOWER_NO_SYNC_OUTPUT=1` desativa.

## [0.2.9] - 2026-10-31

Backport das correções do Siliconflower para Windows (0.2.7 a 0.2.9) para a versão Linux/Unix. Os itens das seções 0.2.7–0.2.9 abaixo valem para todas as plataformas, salvo os marcados como Windows; as adaptações para Linux/Unix estão nesta lista.

### Linux/Unix
- Execução de shell unificada em `src/shell.ts` (`runShell`/`startShell`): PowerShell no Windows, `$SHELL -c` (ou `/bin/bash`) em Unix, não interativo e sem login, então `.bashrc`/`.zshrc`/`.profile` não são carregados (equivalente ao `-NoProfile`).
- Kill de comandos em Unix: o shell roda como líder de um novo grupo de processos e o grupo inteiro recebe `SIGTERM` (e `SIGKILL` após 2 s) em timeout, cancelamento ou estouro de buffer; antes só o shell morria e os filhos ficavam órfãos.
- `killProcessTree`/`shellExecOptions` saíram de `src/platform.ts`; `execute_command`, hooks e tarefas em background passam todos por `src/shell.ts`.
- Testes do executor de shell rodam em Windows e Unix, com regressão para processos órfãos (`tests/regressions.test.ts`).
- Não se aplicam em Unix (código continua só no Windows): UTF-8/CLIXML do PowerShell, `attrib +h` e BOM do `install.ps1`.
- Documentação (README, AGENTS.md, docs/ARCHITECTURE.md, SECURITY.md, CONTRIBUTING.md) adaptada para Windows, Linux e macOS/Unix.

### Fixed
- Logo quebrava em janelas estreitas: agora escolhe a versão completa, "SILICON/FLOWER" empilhado ou texto simples conforme a largura (`src/ascii.ts`).
- Redimensionar a janela deixava pedaços de telas antigas (logos empilhados, linhas duplicadas): depois de 150 ms sem redimensionar, a TUI limpa a tela e redesenha o quadro inteiro (`src/App.tsx`). Teste em emulador de terminal: `tests/tui-resize.test.ts`.

### Changed
- Documentação reorganizada: novo `AGENTS.md` curto (carregado automaticamente por agentes; `CLAUDE.md` aponta para ele), `LLMS.md` virou `docs/ARCHITECTURE.md` (enxuto, sem repetir README e schemas), `WINDOWS_BACKPORT.md` removido (já aplicado e desatualizado), `CONTRIBUTING.md` e `SECURITY.md` em pt-BR.
- `SECURITY.md`: corrigida a descrição da proteção de caminhos em buscas recursivas e o canal de reporte; adicionado o risco de *prompt injection* via `SILICONFLOWER.md`/`AGENTS.md` de repositórios de terceiros.

## [0.2.8] - 2026-10-29

### Added
- Projeto ativado por `SILICONFLOWER.md` ou `AGENTS.md` (na pasta ou acima, nunca em `~`); o conteúdo vira instruções no prompt. Sem o arquivo, a memória de projeto fica desligada (`src/project.ts`).
- Comando `siliconflower init` (`--agents` para `AGENTS.md`); `show` e a barra de status mostram o projeto ativo.

### Changed
- Memória sob demanda: o prompt leva só o índice (nome e descrição); o conteúdo é lido com `recall_memory` (`src/services/memory.ts`).
- Workspace identificado pela raiz do projeto: subpastas compartilham memórias, artefatos e hooks (`src/fs-util.ts`).
- Contador de tokens inclui instruções do projeto e índice de memórias.

### Fixed
- Descrições de memória com quebra de linha quebravam o frontmatter; linhas `name:` no corpo eram lidas como metadado.
- Ler memórias criava diretórios; um arquivo ilegível escondia o diretório inteiro.

## [0.2.7] - 2026-10-29

### Fixed
- `Ctrl+C` fechava o app em vez de cancelar a resposta (Ink `exitOnCtrlC`).
- Subagentes eram mortos após 60 s pelo timeout genérico de ferramentas.
- `web_fetch` cortava o HTML bruto em `maxChars` e devolvia só o menu da página.
- Saída do PowerShell com acentos corrompidos (CP850); comandos carregavam o `$PROFILE` (novo `src/shell.ts`).
- Kill de comandos deixava processos filhos órfãos.
- Histórico não era compactado dentro do loop de ferramentas.
- Modelo esquecia as chamadas de ferramenta entre mensagens.
- `api.openai.com` rejeitava `max_tokens` em modelos de raciocínio.
- SSRF via IPv6 com IPv4 embutido (`[::ffff:127.0.0.1]`).
- `siliconflower config` gravava variáveis de ambiente no `config.json`.
- `--model` não valia para subagentes; ferramentas de subagentes não eram canceláveis.
- MCP: sem cancelamento, `isError` ignorado, falhas escritas no stderr por cima da TUI.
- Hook `onCommand` nunca lia `hooks.json`.
- `edit_file`/`apply_patch` misturavam LF em arquivos CRLF.
- Artefatos: aspas quebravam metadados; trocar o tipo deixava dois arquivos.
- `htmlToMarkdown` decodificava entidades duas vezes e corrompia emojis.
- `grep_content` ignorava pastas `bin/`; `repo_map` gastava vagas com extensões sem extrator.
- `ask_question` não perguntava ao usuário; agora pausa e espera a resposta na TUI.
- `enter_worktree` dizia "ativar" sem mudar o cwd; `.worktrees/` aparecia no `git status`.
- `attrib.exe` rodava a cada mensagem.
- Falha ao carregar memórias travava a TUI.
- Limite de 50 passos terminava em silêncio.
- `run_task`, `save_memory` e `create_artifact` mascaravam erros; `search_files` truncava sem avisar.
- Valores inválidos de `--reasoning`/`--mode` eram ignorados.
- `install.ps1` sem BOM mostrava acentos corrompidos no PowerShell 5.1.
- (de 0.2.6) Spam de log por delta de `tool_call`; `read_skill` indisponível em subagentes; tipagem de `stdout`/`stderr`.

## [0.2.6-nix] - 2026-10-25

### Added
- **Suporte a Linux/Unix (`src/platform.ts` e adaptadores):** O Siliconflower agora roda em Windows, Linux e macOS/Unix. Shell padrão: PowerShell no Windows; `$SHELL` (ou `/bin/bash`) em Unix. `execute_command`, hooks e background tasks usam a plataforma atual. Skills embutidas incluem `unix-backup.md` e `unix-system.md` (as skills `windows-*` só são sincronizadas no Windows).
- **Build e instalação multiplataforma (`build.ts`, `scripts/install.sh`, `scripts/install-bin.js`):** `bun run build` gera `dist/siliconflower` no Linux/macOS ou `dist/siliconflower.exe` no Windows conforme a plataforma. `npm run install:bin` roteia para `scripts/install.sh` (`~/.local/bin`) em Unix e `scripts/install.ps1` no Windows. `package.json` aceita `win32`, `darwin` e `linux`.

### Changed
- **Persona e prompts de modo (`src/modes.ts`):** Identificam o SO e o shell ativos em vez de assumir Windows/PowerShell. O modo `sistema` foca em systemd/pacotes/shell em Unix e mantém PowerShell/registro no Windows.
- **Testes e documentação:** Suíte de testes cross-platform; `README.md`, `LLMS.md` e `SECURITY.md` descrevem Windows, Linux e macOS/Unix.

## [0.2.6] - 2026-10-17

### Added
- **Controle de pensamento Xiaomi MiMo:** Endpoints oficiais `xiaomimimo.com` agora oferecem o pensamento como opção ligado/desligado no assistente e em `Ctrl+E`. As requisições enviam `thinking.type` e preservam `reasoning_content` na continuação de chamadas de ferramentas; os demais endpoints compatíveis com OpenAI mantêm os níveis de `reasoning_effort`.

## [0.2.5] - 2026-08-23

### Removed
- **Anthropic API Support (`src/llm.ts`, `src/config.ts`, `src/types.ts`, `src/wizard.ts`, `src/index.tsx`, `build.ts`):** Dropped the Anthropic provider branch entirely, along with the `@anthropic-ai/sdk` dependency, the `anthropic` preset, the `--provider` CLI flag and the wizard provider prompt. `src/llm.ts` now carries a single OpenAI-compatible streaming adapter.
- **`provider` Config Field (`src/types.ts`, `src/config.ts`, `src/wizard.ts`):** With a single supported API variant the field carried no information and was removed from `AppConfig`. A legacy `"provider"` key in `config.json` is ignored on load and dropped on the next save; `presets()` collapsed into `defaultPreset()`. Users previously on Anthropic must repoint `baseURL`/`model` at an OpenAI-compatible endpoint.

### Added
- **Terminal Viewport & Native Mouse Scroll (`src/terminal.ts`, `src/App.tsx`, `src/index.tsx`):** Added robust terminal viewport clearing (`\x1b[2J\x1b[3J\x1b[H`) and cursor lifecycle management in the primary buffer, matching Claude Code. Starts with a clean screen without initial prompt residue while preserving full native mouse-wheel scrollback throughout the session.

### Fixed
- **Web Fetch SSRF False Positives (`src/services/web.ts`):** Corrected `isPrivateAddress` range check that previously classified all `192.0.x.x` public IPs (e.g. Automattic/WordPress VIP CDN used by TechCrunch, MIT Tech Review) as private. Added exact RFC 6890 / RFC 5737 matching for `192.0.0.0/24` and `192.0.2.0/24` while allowing legitimate public IPs.
- **Web Search Parser & Anti-Bot Protection (`src/services/web.ts`, `src/tools.ts`):** Updated DuckDuckGo HTML parser to support arbitrary attribute ordering (e.g. `rel="nofollow" class="result__a"`), added fallback regex scanning for `uddg=` redirect links, HTTP 202 anti-bot challenge handling, and context cancellation support (`ctx.signal`).
- **Web Fetch HTML to Markdown Formatting (`src/services/web.ts`):** Upgraded `htmlToMarkdown` with cleaner tag stripping (`<noscript>`, `<svg>`, `<canvas>`, `<iframe>`), code blocks formatting (`<pre><code>`), blockquotes (`>`), bold/italics, and comprehensive HTML entity decoding.
- **MCP Command Binary Resolution (`src/mcp.ts`):** Added automatic command binary resolution for Bun on Windows, allowing `bunx` to seamlessly execute MCP packages even when configurations specify `npx`.
- **Context Compaction Protocol Safety (`src/context.ts`):** `compressHistory` could drop only the `assistant` half of a tool-call turn while discarding the oldest messages, leaving an orphan `tool` message at the front of the history and causing HTTP 400 errors from the OpenAI/Anthropic APIs on long tool-heavy sessions. Turns are now discarded as a whole unit.
- **Raw History Truncation Bypassing Compaction (`src/App.tsx`):** The TUI was slicing the last 60 messages before handing history to `streamChat`, silently discarding everything older regardless of token budget and defeating the token-aware compaction in `compressHistory`. The full history is now passed through.
- **`grep_content` Path-Based Include Filters (`src/grep.ts`):** The `include` glob only matched against a bare filename, so patterns with a path segment (e.g. `src/**/*.tsx`) never matched anything. Now reuses the real glob-to-regex engine from `src/glob-util.ts` (also exported for reuse) against the path relative to `basePath`.
- **MCP Connection Leaks and Hangs (`src/mcp.ts`):** A failed MCP server handshake left its child process running (the transport was never closed), and there was no connection timeout, so a hung MCP server blocked app startup indefinitely. Added a 20s connect timeout and transport cleanup on failure.
- **Permanent Logging Disable on Transient I/O Error (`src/logger.ts`):** A single failed attempt to create the log directory (e.g. a transient permission/AV lock) marked logging as "ensured" forever, silently disabling all future logs, including errors. Failures are no longer cached, so logging retries on the next call.
- **Silent Hooks Config Fallback (`src/core/hooks.ts`):** Invalid JSON in a `hooks.json` file was indistinguishable from a missing file and silently fell back to the next source (legacy/global) without any warning. Now logs a warning when a hooks file exists but fails to parse.
- **Overzealous Ctrl-Key Input Suppression (`src/App.tsx`):** The 250ms window that strips a trailing `o`/`e`/`c` character after `Ctrl+O`/`Ctrl+E` (to swallow terminal-echoed shortcut chars) was being armed by *any* Ctrl combination (e.g. `Ctrl+C`, `Ctrl+V`), which could silently eat a legitimately typed character right after an unrelated shortcut.
- **Unhandled CLI Startup Rejection (`src/index.tsx`):** `program.parseAsync()` had no `.catch()`, so a failure during config load/setup produced an unhandled promise rejection instead of a clean error message and exit code.
- **Unbounded Background Task / Subagent Session Growth (`src/services/background-tasks.ts`, `src/services/subagent.ts`):** Finished background tasks and subagent sessions (including full message history) were never removed from their in-memory maps, growing without bound over long-lived sessions. Both are now capped, pruning the oldest finished/least-recent entries.
- **Silent Wrong-Block Edits in Fuzzy Whitespace Matching (`src/services/smart-edit.ts`):** `edit_file`'s fuzzy whitespace-matching strategy applied the edit to the first matching block without checking for other identical blocks elsewhere in the file. It now detects multiple matches and reports an ambiguity error unless `replaceAll: true` is set (which now correctly replaces every occurrence instead of only the first).

### Removed
- **Dead Compatibility Shim (`src/task.ts`):** Removed the unused `runSubagentTask` re-export wrapper around `src/services/subagent.ts` — nothing in the codebase imported it anymore. Updated `LLMS.md` accordingly.

## [0.2.4] - 2026-08-18

### Fixed
- **Anthropic Streaming Tools:** Reconstructed tool arguments from `input_json_delta` events instead of invoking tools with the empty object from `content_block_start`.
- **Plan Mode Isolation:** Replaced the partial mutation blocklist with a closed read-only allowlist; MCP tools, hooks, subagents, persistence and background cancellation can no longer bypass plan mode.
- **Cancellation and Timeouts:** Propagated abort signals to LLM requests, commands, web fetches and subagents. Cancellable operations are actively aborted; filesystem operations without cancellation support are awaited instead of falsely reporting a timeout while continuing silently.
- **Background Task State:** Killing a subagent now aborts its execution, and late completion/error callbacks can no longer overwrite the `killed` state. Subagent failures are reported as failures.
- **MCP Tool Collisions:** Added deterministic qualified MCP tool names and preserved original transport names for dispatch.
- **Context Bounds:** Large single-line outputs and recent oversized messages are bounded by character/token budgets.
- **Scoped Deletion:** Memory and artifact deletion now defaults to project scope and requires explicit `global` or `all` scope for broader removal.
- **Hooks:** Standardized hook execution on PowerShell, added file path context, edit coverage and session lifecycle hooks.
- **Web Fetch:** Applied timeout to response bodies, bounded streaming reads, validated redirects and blocked private/reserved network targets.
- **Worktrees and Launcher:** Removed shell interpolation from Git/attrib operations and from the Node launcher; `tsx` is now a runtime dependency for the documented Node fallback.
- **Hermetic Tests:** Redirected persistent data to a temporary directory during tests and added regression coverage for LLM streaming, plan policy, MCP names, scopes, cancellation, SSRF and context truncation.

### Added
- **Centralized Workspace Data Storage (`~/.siliconflower/workspaces/<workspace-id>/`):** Replaced in-tree `.siliconflower` folder creation inside user project directories with deterministic, centralized workspace data storage located in `~/.siliconflower/workspaces/<workspace-id>/` (mirroring Antigravity and modern AI harness conventions). Project workspaces now remain 100% clean and free of visible config/cache directories.
- **Workspace ID Computation (`src/fs-util.ts`):** Added `getWorkspaceId(cwd)` and `getWorkspaceDataDir(cwd)` helpers generating consistent, filesystem-safe slugs with short SHA-256 hashes.
- **Backward-Compatible Legacy Data Discovery:** Maintained full backward compatibility across `recallMemories`, `forgetMemory`, `listArtifacts`, `readArtifact`, `deleteArtifact`, and `loadHooksConfig` so existing repositories with legacy `.siliconflower` folders continue to resolve seamlessly.

### Changed
- **Windows-Only Focus & Simplification:** Removed Linux and macOS compatibility layers, platform branching, and bash fallback logic across `src/modes.ts`, `src/tools.ts`, `src/fs-util.ts`, `src/services/background-tasks.ts`, and test suites. Siliconflower is now centered exclusively on Windows (PowerShell/Bun/Node).
- **Documentation & CLI:** Updated `README.md`, `LLMS.md`, and `siliconflower show` command to display the active workspace ID and data directory path.

## [0.2.3] - 2026-08-16

### Fixed
- **Anthropic Batch Tool Results Streaming (`src/llm.ts`):** Fixed Anthropic API HTTP 400 Bad Request error caused by parallel tool call results pushing multiple consecutive `{ role: "user" }` messages during streaming loops. Now all tool results are aggregated into a single user message with content blocks, strictly satisfying Anthropic's role alternation protocol.
- **Artifact Exact Matching & Deduplication (`src/services/artifact.ts`):** Fixed prefix collision bug where short artifact IDs matched longer IDs (e.g., `report` matching `report_analysis.md`). Added path deduplication when the workspace is located at user home root.
- **Memory Service Deduplication (`src/services/memory.ts`):** Added directory deduplication in `recallMemories` when project root matches user home.
- **Subagent Session Tracking & Unification (`src/task.ts` & `src/services/subagent.ts`):** Unified subagent invocation by delegating `runSubagentTask` in `src/task.ts` to the comprehensive `src/services/subagent.ts` pipeline, preserving session registration and background tracking. Replaced deprecated `.substr()` usage with `.slice()`.
- **Config & Wizard State Preservation (`src/config.ts` & `src/wizard.ts`):** Fixed `normalize()` dropping `hooks` settings, added normalization for unaccented mode variants (`"programacao"`, `"prog"`), and preserved existing `mode` and `hooks` settings during wizard re-configuration.
- **Plan Mode Modifying Tools Guard (`src/App.tsx`):** Expanded the modification guard in `plano` mode to encompass `move_path`, `create_directory`, `delete_artifact`, `forget_memory`, and `exit_worktree`.

### Added
- **Comprehensive Test Suites:** Added new test suites covering Smart Edit (`tests/smart-edit.test.ts`), RepoMap (`tests/repomap.test.ts`), Persistent Memory (`tests/memory.test.ts`), Subagents (`tests/subagent.test.ts`), and Config Normalization (`tests/config.test.ts`).
- **Complete Native Tools Documentation (`README.md` & `LLMS.md`):** Documented all 34 native tools, subagents architecture, memory scopes, Git worktrees, and lifecycle hooks.

## [0.2.2] - 2026-08-14

### Fixed
- **Artifact Type and Metadata Resolution (`src/services/artifact.ts`):** Fixed a bug in `listArtifacts` where non-markdown artifacts (like `.html`, `.json`, `.txt`) were incorrectly categorized as `"markdown"` because they lacked frontmatter headers. Resolved by dynamically inferring the correct type based on the file extension and parsing `updatedAt` from frontmatter metadata when present.

### Added
- **Artifact Type Verification Tests (`tests/artifact.test.ts`):** Added a new suite of integration tests to verify successful creation, type resolution, and list integration of HTML and JSON artifacts.
- **Git Worktree Testing (`tests/worktree.test.ts`):** Added a new test suite to cover the `listWorktrees` service in any active git repository environment, raising overall test coverage and reliability.

## [0.2.1] - 2026-08-12

### Fixed
- **OpenAI Tool Call History (`src/llm.ts`):** Preserved `toolCalls` metadata on assistant messages during OpenAI API payload conversion, fixing HTTP 400 `tool_call_id` mismatch errors in multi-turn history.
- **Anthropic Message Role Alternation (`src/llm.ts`):** Fixed message role sequence builder for Anthropic API by merging consecutive tool results into the preceding user message to satisfy role alternation requirements.
- **Grep Regex Syntax Error Fallback (`src/grep.ts`):** Added `SyntaxError` fallback to literal string matching when unescaped regex special characters are supplied to `grep_content`.
- **Config Enum Normalization (`src/config.ts`):** Added strict validation against `REASONING_LEVELS` and `MODES` in config normalization.
- **Anthropic Stream Connection Resolution (`src/llm.ts`):** Enhanced connection promise event listeners to prevent hanging on rapid stream completion or early aborts.
- **Event Listener Cleanup (`src/llm.ts`):** Fixed memory leak in `withConnectTimeout` by detaching `abort` signal listeners on Promise completion.
- **Tool Parameter Coercion (`src/tools.ts`):** Coerced stringified numeric arguments for `read_file`, `read_logs`, and `execute_command`.
- **Tool Timeout Alignment (`src/tools.ts`):** Dynamically scaled `runBuiltin` timeout when custom command timeouts are specified for `execute_command`.
- **Empty `oldText` Prevention (`src/tools.ts`):** Guarded `edit_file` and `apply_patch` against empty string replacements.
- **To-Do Status Normalization (`src/tools.ts`):** Added automatic mapping for LLM status/priority synonyms (`done`, `in-progress`, etc.) in `todowrite`.
- **Subagent Context Propagation (`src/task.ts`):** Passed `ToolContext` with app configuration to subagent tool executions.
- **Cross-Platform OS Prompts (`src/modes.ts`):** Dynamically generated system prompts matching the current host operating system (`process.platform`).
- **Log Rotation Concurrency Lock (`src/logger.ts`):** Added rotation lock to prevent file truncation race conditions.
- **MCP Env Type Safety (`src/mcp.ts`):** Sanitized environment variables passed to stdio transport processes.

## [0.2.0] - 2026-08-11

### Added
- **Live Token Counter (`Tokens:` in TUI):** Real-time session token counter in the TUI status bar and execution status (`🧠 pensando...`, `🔨 tool_name...`), combining live local token estimation with official API stream usage metadata (`stream_options: { include_usage: true }`).
- **Context & Token Management (`src/context.ts`):** Added token estimation (`estimateTokens`), message context compression (`compressHistory`), and large output persistence (`processToolOutput`), automatically writing large command/file outputs to `~/.siliconflower/outputs/` to protect LLM context windows.
- **Content Search Tool (`grep_content`):** Native recursive text and regex file content search tool with line numbers (`file:line: content`).
- **Read File Line Ranges (`read_file`):** Added `offset` (start line) and `limit` parameters to `read_file`, formatting lines with numbers (`1: content`).
- **Atomic Patch Applicator (`apply_patch`):** Added support for multi-block text replacement patches.
- **Subagent Task Runner (`run_task` & `src/task.ts`):** Allows delegating sub-tasks to an isolated sub-agent with its own prompt and context, returning a concise summary.
- **To-Do List Tracking (`todowrite` & `src/todo.ts`):** Native tool and interactive TUI panel displaying session task progress (`[✓]`, `[▶]`, `[ ]`).
- **Plan Mode (`plano`):** Added `plano` mode (cycling via `Ctrl+O`: `PROG` -> `SISTEMA` -> `PLANO`), blocking modifying tools until a plan is presented to the user.
- **User Question Tool (`ask_question`):** Tool for requesting decisions or clarifications directly from the user.
- **Markdown & Code Rendering (`src/MarkdownText.tsx`):** Clean Windows-compatible Markdown renderer for headers, code blocks, bold/italic, and bullet lists in the TUI.
- **Log Management & Inspection (`read_logs` & `src/logger.ts`):** Auto-rotation at 200 KB, CLI filtering (`siliconflower logs --level error --search keyword --clear`), and native `read_logs` tool for focused LLM error diagnostics.
- **LLM Agent Guide (`LLMS.md`):** Added a dedicated project architecture and context guide for future LLM agents, detailing what files to read and what directories to ignore.

### Fixed
- **Shortcut Input Handler:** Fixed `Ctrl+O` and `Ctrl+E` keyboard event handling in Windows Terminal / PowerShell to prevent trailing shortcut characters (`'o'`, `'e'`) from polluting the input field.
- **Tool Call Loop Limit:** Expanded step limit from 8 to 25 tool calls per user turn with infinite loop guard protection.

## [0.1.0] - 2026-07-15

### Added

- First public release.
- TUI (ink/React) with transcript, status bar, logo, and animated cursor.
- Native file-system tools: `read_file`, `write_file`, `edit_file`,
  `list_directory`, `create_directory`, `move_path`, `file_info`,
  `search_files`, `delete_path` (with `confirm=true` guard for recursive
  deletes).
- MCP stdio client manager; tools merged with natives, loop of up to 8
  tool-call steps per assistant turn.
- OpenAI-compatible and Anthropic streaming adapters with reasoning
  control (`reasoning_effort` / `thinking` + `budget_tokens`).
- Skills: bundled `.md` examples, `read_skill` tool, `skills sync` command.
- Modes (`programacao` / `sistema`) with system-prompt focus variants.
- Logging with automatic 1 MB rotation; `logs` command to tail history.
- Standalone Windows build via `bun build --compile` (shim for
  `react-devtools-core`, single-binary distribution).
- PowerShell installer (`scripts/install.ps1`) that adds the binary to the
  user PATH without admin.
- First-run wizard with provider presets for SiliconFlow, OpenRouter,
  OpenAI, and Anthropic.

[0.6.0]: https://github.com/1155dosilicon/siliconflower-nix/commits/main
[0.5.0]: https://github.com/1155dosilicon/siliconflower-nix/commit/aa0a483
[0.2.9]: https://github.com/1155dosilicon/siliconflower-nix/commits/main
[0.2.6-nix]: https://github.com/1155dosilicon/siliconflower-nix/commit/84a2e90
[0.2.6]: https://github.com/1155dosilicon/siliconflower/compare/0.2.5...siliconflower-0.2.6
[0.2.5]: https://github.com/1155dosilicon/siliconflower/compare/0.2.4...0.2.5
[0.2.4]: https://github.com/1155dosilicon/siliconflower/compare/0.2.3...0.2.4
[0.2.3]: https://github.com/1155dosilicon/siliconflower/compare/0.2.2...0.2.3
[0.2.2]: https://github.com/1155dosilicon/siliconflower/compare/0.2.1...0.2.2
[0.2.1]: https://github.com/1155dosilicon/siliconflower/compare/0.1.0...0.2.1
[0.1.0]: https://github.com/1155dosilicon/siliconflower/releases/tag/0.1.0
