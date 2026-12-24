//! Estado da tela, teclas e o que chega do motor.
use crate::ansi;
use crate::diff;
use crate::ferramenta::Ferramenta;
use crate::linha::{Linha, copiar, dobrar, recorte};
use crate::markdown;
use crate::menu::{self, Escolha, Menu, Tipo};
use crate::motor::{Atalho, Comando, Envia, Estado, Item, Opcao, Recebe};
use crate::painel::Painel;
use crate::tema::{ERRO, MARCA, PERGUNTA, TEXTO, TEXTO_FRACO};
use crate::texto::{largura, limpar, limpar_com_tab, quebrar, revelar};
use crate::transferencia::{Area, Colado};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};
use ratatui::layout::{Position, Rect};
use ratatui::style::{Modifier, Style};
use std::ops::Range;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;

const PASSO: Duration = Duration::from_millis(33);
const AVISO_DURA: Duration = Duration::from_secs(3);
const SAIR_AVISO: &str = "Ctrl+C de novo para sair";
/// Linhas por giro da rodinha.
const GIRO: usize = 3;
/// Ritmo da rolagem quando se arrasta para fora da conversa.
const PUXADA: Duration = Duration::from_millis(40);
const CLIQUE_DUPLO: Duration = Duration::from_millis(400);
/// A bolinha de "respondendo" muda de cor neste ritmo.
const PULSO: Duration = Duration::from_millis(500);
/// Uma pergunta só aceita resposta depois de aparecer e de passar este tempo sem
/// nenhuma tecla: o que já vinha sendo digitado não pode responder por acidente.
const ESPERA: Duration = Duration::from_millis(500);

/// Um comando rápido não chega a aparecer na linha de andamento.
const DEMORA: Duration = Duration::from_millis(300);

/// Os comandos da própria tela; os outros são do motor, que diz quais tem.
const DA_TELA: [(&str, &str); 5] = [
    ("/ajuda", "teclas e mouse"),
    ("/copiar", "copia a última resposta; /copiar codigo, só o último código"),
    ("/detalhes", "mostra ou esconde tudo o que as ferramentas fizeram"),
    ("/painel", "plano, tarefas, o que está ligado e os comandos, numa janelinha"),
    ("/sair", "encerra"),
];
/// Só para testar a tela: funcionam, mas não aparecem no menu.
const DE_TESTE: [&str; 3] = ["/exemplo", "/longa", "/arquivo"];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Autor {
    Voce,
    Ia,
    Nota,
    Erro,
    /// O raciocínio do modelo: só aparece com `/detalhes`.
    Pensamento,
    Ferramenta,
    Pergunta,
    /// O que um `/comando` do motor respondeu.
    Saida,
}

pub struct Mensagem {
    pub autor: Autor,
    pub texto: String,
    chegando: bool,
    detalhes: bool,
    ferramenta: Option<Box<Ferramenta>>,
    /// O comando do motor que foi pedido aqui.
    comando: Option<u64>,
    diff: Option<String>,
    prontas: Option<(u16, Vec<Linha>)>,
}

impl Mensagem {
    pub fn nova(autor: Autor, texto: impl Into<String>) -> Self {
        Mensagem {
            autor,
            texto: texto.into(),
            chegando: false,
            detalhes: false,
            ferramenta: None,
            comando: None,
            diff: None,
            prontas: None,
        }
    }

    /// O símbolo à esquerda da primeira linha.
    pub fn sinal(&self) -> (&'static str, Style) {
        let fraco = Style::new().fg(TEXTO_FRACO);
        match self.autor {
            Autor::Voce => ("›", fraco),
            Autor::Ia => ("●", Style::new().fg(MARCA)),
            Autor::Nota | Autor::Pensamento => ("·", fraco),
            Autor::Erro => ("✗", Style::new().fg(ERRO)),
            Autor::Ferramenta => ("▸", Style::new().fg(self.ferramenta.as_ref().map_or(TEXTO_FRACO, |f| f.cor()))),
            Autor::Saida => ("", fraco),
            Autor::Pergunta => ("?", Style::new().fg(PERGUNTA).add_modifier(Modifier::BOLD)),
        }
    }

    /// Linhas nesta largura; só recalcula quando o texto ou a largura muda.
    pub fn linhas(&mut self, largura: u16) -> &[Linha] {
        if self.prontas.as_ref().is_none_or(|(w, _)| *w != largura) {
            let simples = |st: Style| dobrar(&[(self.texto.clone(), st)], largura as usize);
            let linhas = match self.autor {
                Autor::Ia => markdown::montar(&self.texto, largura, self.chegando),
                Autor::Voce => simples(Style::new().fg(TEXTO).add_modifier(Modifier::BOLD)),
                Autor::Nota => simples(Style::new().fg(TEXTO_FRACO)),
                Autor::Erro => simples(Style::new().fg(ERRO)),
                Autor::Pensamento if !self.detalhes => Vec::new(),
                Autor::Pensamento => simples(Style::new().fg(TEXTO_FRACO).add_modifier(Modifier::ITALIC)),
                Autor::Ferramenta => self.ferramenta.as_ref().map_or(Vec::new(), |f| f.linhas(largura as usize, self.detalhes)),
                Autor::Saida => {
                    let mut l = if self.texto.is_empty() { Vec::new() } else { dobrar(&ansi::trechos(&self.texto), largura as usize) };
                    let logica = l.last().map_or(0, |l| l.logica + 1);
                    if let Some(d) = &self.diff {
                        l.extend(diff::desenhar(d, largura as usize).into_iter().map(|l| Linha { logica: l.logica + logica, ..l }));
                    }
                    l
                }
                Autor::Pergunta => {
                    let i = self.texto.find('\n').unwrap_or(self.texto.len());
                    let st = Style::new().fg(PERGUNTA).add_modifier(Modifier::BOLD);
                    dobrar(&[(self.texto[..i].into(), st), (self.texto[i..].into(), Style::new().fg(TEXTO))], largura as usize)
                }
            };
            self.prontas = Some((largura, linhas));
        }
        &self.prontas.as_ref().unwrap().1
    }
}

/// A resposta do motor que está em andamento.
struct Turno {
    inicio: Instant,
    cancelando: bool,
    fazendo: String,
}

pub struct Pergunta {
    id: u64,
    texto: String,
    opcoes: Vec<String>,
    atalhos: Vec<Atalho>,
    /// Desde quando está na tela sem que se digite nada.
    quieta: Option<Instant>,
    /// Quando passou a aceitar resposta, e o que havia na caixa.
    armada: Option<(Instant, String, usize)>,
    /// A caixa estava vazia quando ela chegou.
    sem_rascunho: bool,
}

/// Resposta de mentira, dos comandos de teste.
struct Resposta {
    falta: String,
    /// Letras por passo: os exemplos chegam rápido, a `/longa` no ritmo de um modelo.
    ritmo: usize,
    inicio: Instant,
    proximo: Instant,
}

/// O que a tela pede para quem cuida do mundo de fora.
#[derive(Debug, PartialEq, Eq)]
pub enum Pedido {
    Copiar(String),
    Colar(Area),
    ListarArquivos,
    Motor(Envia),
}

/// Onde cada coisa ficou no último quadro, para saber o que está sob o mouse.
#[derive(Default, Clone)]
pub struct Lugar {
    /// Texto da conversa, sem a coluna da barra de rolagem.
    pub conversa: Rect,
    pub recuo: u16,
    /// Primeira linha da conversa à mostra, e quantas há.
    pub topo: usize,
    pub total: usize,
    /// Linha em que começa cada mensagem.
    pub inicios: Vec<usize>,
    /// Barra de rolagem: coluna, altura do puxador e linha em que ele está.
    pub barra: Option<(u16, u16, u16)>,
    /// Texto da caixa de digitação e a primeira linha dela à mostra.
    pub caixa: Rect,
    pub caixa_topo: usize,
}

impl Lugar {
    fn fim(&self) -> usize {
        self.total.saturating_sub(self.conversa.height as usize)
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Onde {
    Conversa,
    Caixa,
}

/// Do ponto em que o mouse desceu ao ponto em que está: linha e coluna do texto.
#[derive(Clone, Copy, Debug)]
pub struct Selecao {
    pub onde: Onde,
    de: (usize, usize),
    ate: (usize, usize),
}

impl Selecao {
    /// Colunas selecionadas numa linha.
    pub fn colunas(&self, linha: usize) -> Option<Range<usize>> {
        let (a, b) = (self.de.min(self.ate), self.de.max(self.ate));
        (a.0..=b.0).contains(&linha).then(|| {
            let ini = if linha == a.0 { a.1 } else { 0 };
            ini..if linha == b.0 { b.1 + 1 } else { usize::MAX }
        })
    }

    fn linhas(&self) -> std::ops::RangeInclusive<usize> {
        self.de.0.min(self.ate.0)..=self.de.0.max(self.ate.0)
    }
}

enum Arrasto {
    /// Onde desceu, e onde o mouse está na tela.
    Texto(Onde, (usize, usize), Position),
    /// Linha do puxador em que se pegou.
    Barra(u16),
}

struct Anexo {
    nome: String,
    caminho: std::path::PathBuf,
}

#[derive(Default)]
pub struct App {
    pub conversa: Vec<Mensagem>,
    pub entrada: String,
    /// Posição do cursor na entrada, em bytes.
    pub cursor: usize,
    resposta: Option<Resposta>,
    turno: Option<Turno>,
    /// Comandos pedidos ao motor que ainda não acabaram: número, nome e hora.
    rodando: Vec<(u64, String, Instant)>,
    n_comandos: u64,
    /// Próxima troca de cor da bolinha.
    pulso: Option<Instant>,
    /// Mensagem em que o texto do motor está entrando, e se a próxima parte já é outra.
    atual: Option<usize>,
    atual_fechada: bool,
    pub pergunta: Option<Pergunta>,
    /// O que o motor diz de si; sem valor até ele falar.
    pub motor: Option<Estado>,
    motor_ligado: bool,
    /// O motor de agora tomou o lugar de outro: a conversa já está na tela.
    religado: bool,
    /// Os que o motor tem, sem os da tela.
    pub comandos: Vec<Comando>,
    pub painel: Painel,
    /// Primeira linha à mostra do `/painel`, quando está aberto.
    pub painel_aberto: Option<usize>,
    detalhes: bool,
    aviso: Option<(String, Instant)>,
    pub sair: bool,
    /// Primeira linha à mostra, depois de rolar. Sem valor, acompanha o fim.
    pub topo: Option<usize>,
    pub lugar: Lugar,
    pub selecao: Option<Selecao>,
    arrasto: Option<Arrasto>,
    puxar: Option<Instant>,
    /// Último clique (hora, lugar, quantos seguidos): dois pegam a palavra, três a linha.
    clique: Option<(Instant, Position, u8)>,
    /// Até quando um Ctrl+C ainda é de quem acabou de marcar com o mouse, e não para cancelar.
    copiou: Option<Instant>,
    pub pedidos: Vec<Pedido>,
    pub menu: Option<Menu>,
    /// Entrada em que o menu foi fechado com Esc: não reabre até ela mudar.
    menu_fechado: Option<(String, usize)>,
    /// O `/resume` pediu a lista, e nenhuma tecla veio depois.
    quer_conversas: bool,
    arquivos: Vec<String>,
    arquivos_em: Option<Instant>,
    enviados: Vec<String>,
    /// Posição no histórico e o rascunho que estava na caixa.
    lembrando: Option<(usize, String)>,
    anexos: Vec<Anexo>,
    n_imagens: usize,
}

impl App {
    pub fn aviso(&self) -> Option<&str> {
        self.aviso.as_ref().map(|(t, _)| t.as_str())
    }

    /// Há quanto tempo a resposta de agora está chegando, e o que se passa.
    pub fn respondendo(&self, agora: Instant) -> Option<(Duration, &str)> {
        let falsa = self.resposta.as_ref().map(|r| (r.inicio, "Respondendo"));
        let (inicio, fazendo) = self.turno.as_ref().map(|t| (t.inicio, t.fazendo.as_str())).or(falsa)?;
        Some((agora.saturating_duration_since(inicio), fazendo))
    }

    /// O `/comando` que está demorando.
    pub fn comando_rodando(&self, agora: Instant) -> Option<(Duration, &str)> {
        let (_, nome, inicio) = self.rodando.first()?;
        Some((agora.saturating_duration_since(*inicio), nome.as_str())).filter(|(t, _)| *t >= DEMORA)
    }

    fn ocupado(&self) -> bool {
        self.turno.is_some() || !self.rodando.is_empty()
    }

    /// O motor ainda não está pronto para trabalhar.
    pub fn ligando(&self) -> Option<&'static str> {
        match &self.motor {
            _ if !self.motor_ligado => None,
            None => Some("Ligando o motor…"),
            Some(m) if !m.ready => Some("Conectando as ferramentas…"),
            _ => None,
        }
    }

    /// Quando a tela precisa acordar sozinha. Parada, ela não acorda nunca.
    pub fn proximo(&self) -> Option<Instant> {
        let pulso = self.pulso.filter(|_| self.ocupado());
        let armar = self.pergunta.as_ref().filter(|p| p.armada.is_none()).and_then(|p| p.quieta).map(|q| q + ESPERA);
        let t = [self.resposta.as_ref().map(|r| r.proximo), self.aviso.as_ref().map(|a| a.1), self.puxar, pulso, armar];
        t.into_iter().flatten().min()
    }

    /// O tempo passou. Devolve se algo mudou.
    pub fn passo(&mut self, agora: Instant) -> bool {
        let mut mudou = false;
        if self.aviso.as_ref().is_some_and(|a| agora >= a.1) {
            self.aviso = None;
            mudou = true;
        }
        if self.puxar.is_some_and(|t| agora >= t) {
            self.puxar = None;
            self.puxar_selecao(agora);
            mudou = true;
        }
        if self.ocupado() && self.pulso.is_some_and(|t| agora >= t) {
            self.pulso = Some(agora + PULSO);
            mudou = true;
        }
        mudou |= self.armar(agora);
        if let Some(r) = self.resposta.as_mut().filter(|r| agora >= r.proximo) {
            r.proximo = agora + PASSO;
            let n = r.falta.grapheme_indices(true).nth(r.ritmo).map_or(r.falta.len(), |(i, _)| i);
            let m = self.conversa.last_mut().expect("a resposta tem mensagem");
            m.texto.extend(r.falta.drain(..n));
            m.prontas = None;
            m.chegando = !r.falta.is_empty();
            if !m.chegando {
                self.resposta = None;
            }
            mudou = true;
        }
        mudou
    }

    pub fn avisar(&mut self, t: impl Into<String>, agora: Instant) {
        self.aviso = Some((t.into(), agora + AVISO_DURA));
    }

    /// Texto colado pelo próprio terminal (Ctrl+Shift+V).
    pub fn colar(&mut self, s: &str) {
        (self.selecao, self.copiou) = (None, None); // senão o próximo Ctrl+C ainda seria da cópia
        self.mexeu(Instant::now());
        self.inserir(&limpar(s));
        self.editou();
    }

    /// Chegou o que se pediu à área de transferência. `guardar` grava a imagem.
    pub fn colado(&mut self, c: Colado, agora: Instant, guardar: impl FnOnce(&[u8], &str) -> std::io::Result<std::path::PathBuf>) {
        match c {
            Colado::Texto(t) => self.colar(&t),
            Colado::Imagem(b, ext) => {
                let nome = format!("[Imagem {}]", self.n_imagens + 1);
                match guardar(&b, &format!("imagem-{}.{ext}", self.n_imagens + 1)) {
                    Ok(caminho) => {
                        self.n_imagens += 1;
                        self.inserir(&format!("{nome} "));
                        self.anexos.push(Anexo { nome, caminho });
                        self.avisar(format!("Imagem anexada ({} KB). Apague o nome dela para tirar.", b.len().div_ceil(1024)), agora);
                    }
                    Err(e) => self.avisar(format!("Não consegui guardar a imagem: {e}"), agora),
                }
            }
            Colado::Nada => self.avisar("Nada para colar", agora),
            Colado::Erro(e) => self.avisar(format!("Não consegui colar: {e}"), agora),
        }
    }

    pub fn arquivos(&mut self, a: Vec<String>) {
        self.arquivos = a;
        // a lista chega sozinha: não fecha uma escolha aberta
        if !self.escolhendo() {
            self.atualizar_menu();
        }
    }

    fn inserir(&mut self, s: &str) {
        self.entrada.insert_str(self.cursor, s);
        self.cursor += s.len();
    }

    /// A entrada mudou por digitação: o histórico volta ao fim e o menu se refaz.
    fn editou(&mut self) {
        self.lembrando = None;
        self.atualizar_menu();
    }

    fn atualizar_menu(&mut self) {
        if self.respondivel() {
            self.menu = None; // a caixa é da resposta
            return;
        }
        let fechado = self.menu_fechado.as_ref().is_some_and(|(t, c)| *t == self.entrada && *c == self.cursor);
        if !fechado {
            self.menu_fechado = None;
        }
        self.menu = if fechado { None } else { menu::abrir(&self.entrada, self.cursor, &self.todos_os_comandos(), &self.arquivos) };
        // a lista de arquivos é pedida quando se escreve `@`, e de novo se já tem um tempo
        let palavra = self.entrada[..self.cursor].rsplit([' ', '\n']).next().unwrap_or("");
        if palavra.starts_with('@') && self.arquivos_em.is_none_or(|t| t.elapsed() > Duration::from_secs(10)) {
            self.arquivos_em = Some(Instant::now());
            self.pedidos.push(Pedido::ListarArquivos);
        }
    }

    pub fn todos_os_comandos(&self) -> Vec<Comando> {
        let da_tela = DA_TELA.iter().map(|(n, d)| Comando { name: n.to_string(), hint: d.to_string(), ..Default::default() });
        self.comandos.iter().cloned().chain(da_tela).collect()
    }

    /// O menu aberto é de escolher um valor, não de completar a entrada.
    fn escolhendo(&self) -> bool {
        self.menu.as_ref().is_some_and(|m| matches!(m.tipo, Tipo::Escolha(_)))
    }

    fn fechar_menu(&mut self) {
        self.menu = None;
        self.menu_fechado = Some((self.entrada.clone(), self.cursor));
    }

    /// Troca o que foi digitado pela sugestão. Devolve se mudou algo além do espaço do fim.
    /// Depois de `nome=` não vai espaço: falta o valor.
    fn aceitar(&mut self) -> bool {
        let Some(m) = self.menu.take() else { return false };
        let i = &m.itens[m.atual];
        let novo = if m.tipo == Tipo::Arquivo { format!("@{}", i.rotulo) } else { i.rotulo.clone() };
        let mudou = self.entrada[m.troca.clone()] != novo;
        self.entrada.replace_range(m.troca.clone(), &novo);
        self.cursor = m.troca.start + novo.len();
        if m.tipo != Tipo::Argumento && !self.entrada[self.cursor..].starts_with(' ') {
            self.inserir(" ");
        }
        self.editou();
        mudou
    }

    fn antes(&self) -> usize {
        let t = &self.entrada[..self.cursor];
        // o nome de um anexo sai inteiro
        let anexo = self.anexos.iter().find(|a| t.ends_with(&a.nome)).map(|a| t.len() - a.nome.len());
        anexo.or_else(|| t.grapheme_indices(true).next_back().map(|(i, _)| i)).unwrap_or(0)
    }

    fn depois(&self) -> usize {
        self.entrada[self.cursor..].graphemes(true).next().map_or(self.cursor, |g| self.cursor + g.len())
    }

    fn palavra_antes(&self) -> usize {
        let t = self.entrada[..self.cursor].trim_end();
        t.char_indices().rfind(|(_, c)| c.is_whitespace()).map_or(0, |(i, c)| i + c.len_utf8())
    }

    fn palavra_depois(&self) -> usize {
        let t = &self.entrada[self.cursor..];
        let ini = t.find(|c: char| !c.is_whitespace()).unwrap_or(t.len());
        self.cursor + t[ini..].find(char::is_whitespace).map_or(t.len(), |i| ini + i)
    }

    fn comeco_da_linha(&self) -> usize {
        self.entrada[..self.cursor].rfind('\n').map_or(0, |i| i + 1)
    }

    fn fim_da_linha(&self) -> usize {
        self.entrada[self.cursor..].find('\n').map_or(self.entrada.len(), |i| self.cursor + i)
    }

    fn apagar(&mut self, r: Range<usize>) {
        self.cursor = r.start;
        self.entrada.drain(r);
    }

    fn linhas_da_caixa(&self) -> Vec<Range<usize>> {
        quebrar(&self.entrada, self.lugar.caixa.width)
    }

    /// Sobe ou desce uma linha na caixa. Devolve falso se já estava na borda.
    fn mudar_de_linha(&mut self, desce: bool) -> bool {
        let linhas = self.linhas_da_caixa();
        let atual = linhas.iter().rposition(|r| r.start <= self.cursor).unwrap_or(0);
        let col = largura(&self.entrada[linhas[atual].start..self.cursor]);
        let Some(alvo) = (if desce { atual.checked_add(1) } else { atual.checked_sub(1) }).and_then(|i| linhas.get(i)) else {
            return false;
        };
        let t = &self.entrada[alvo.clone()];
        let mut c = 0;
        let dentro = t.grapheme_indices(true).find(|(_, g)| {
            c += largura(g);
            c > col
        });
        // o fim de uma linha quebrada é o começo da seguinte: fica uma letra antes
        let ultimo = if self.entrada[alvo.end..].starts_with('\n') || alvo.end == self.entrada.len() {
            t.len()
        } else {
            t.grapheme_indices(true).next_back().map_or(0, |(i, _)| i)
        };
        self.cursor = alvo.start + dentro.map_or(ultimo, |(i, _)| i.min(ultimo));
        true
    }

    fn lembrar(&mut self, desce: bool) {
        let n = self.enviados.len();
        let (i, rascunho) = self.lembrando.take().unwrap_or_else(|| (n, self.entrada.clone()));
        let novo = if desce { (i + 1).min(n) } else { i.saturating_sub(1) };
        if novo != i {
            self.entrada = self.enviados.get(novo).unwrap_or(&rascunho).clone();
            self.cursor = self.entrada.len();
        }
        self.lembrando = (novo < n).then_some((novo, rascunho));
        // um `/comando` lembrado não abre o menu, que tomaria as setas
        self.fechar_menu();
    }

    pub fn tecla(&mut self, k: KeyEvent, agora: Instant) {
        self.quer_conversas = false;
        let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
        let alt = k.modifiers.contains(KeyModifiers::ALT);
        if ctrl && k.code == KeyCode::Char('c') {
            return self.ctrl_c(agora);
        }
        if self.pergunta.as_ref().and_then(|p| p.armada.as_ref()).is_some_and(|(t, ..)| agora < *t) && k.code != KeyCode::Esc {
            return; // tecla de antes de a pergunta aceitar resposta, que só agora foi lida
        }
        self.mexeu(agora);
        (self.selecao, self.copiou) = (None, None);
        self.aviso = None;
        let (antes, cursor) = (self.entrada.len(), self.cursor);
        let (mut lembrou, escolhia) = (false, self.escolhendo());
        match k.code {
            // no Windows Terminal o Ctrl+V é dele, e ele só cola texto
            KeyCode::Char('v') if ctrl || cfg!(windows) && alt => self.pedidos.push(Pedido::Colar(Area::Copia)),
            KeyCode::Char('d') if ctrl && self.entrada.is_empty() => self.sair = true,
            KeyCode::Char('d') if ctrl => self.apagar(self.cursor..self.depois()),
            KeyCode::Char('a') if ctrl => self.cursor = self.comeco_da_linha(),
            KeyCode::Char('e') if ctrl => self.cursor = self.fim_da_linha(),
            KeyCode::Char('u') if ctrl => self.apagar(self.comeco_da_linha()..self.cursor),
            KeyCode::Char('k') if ctrl => self.apagar(self.cursor..self.fim_da_linha()),
            KeyCode::Char('w') if ctrl => self.apagar(self.palavra_antes()..self.cursor),
            KeyCode::Backspace if ctrl || alt => self.apagar(self.palavra_antes()..self.cursor),
            KeyCode::Char('j') if ctrl => self.inserir("\n"),
            // muitos terminais mandam Backspace como Ctrl+H
            KeyCode::Char('h') if ctrl => self.apagar(self.antes()..self.cursor),
            KeyCode::Char(c) if !ctrl && !alt => self.inserir(c.encode_utf8(&mut [0; 4])),
            KeyCode::Backspace => self.apagar(self.antes()..self.cursor),
            KeyCode::Delete => self.apagar(self.cursor..self.depois()),
            KeyCode::Left if ctrl || alt => self.cursor = self.palavra_antes(),
            KeyCode::Right if ctrl || alt => self.cursor = self.palavra_depois(),
            KeyCode::Left => self.cursor = self.antes(),
            KeyCode::Right => self.cursor = self.depois(),
            KeyCode::Home => self.cursor = self.comeco_da_linha(),
            KeyCode::End => self.cursor = self.fim_da_linha(),
            KeyCode::Up | KeyCode::Down => {
                let desce = k.code == KeyCode::Down;
                if let Some(m) = &mut self.menu {
                    m.mover(desce);
                    return;
                }
                if !self.mudar_de_linha(desce) && !self.respondivel() {
                    self.lembrar(desce);
                }
                lembrou = true;
            }
            KeyCode::Tab if self.escolhendo() => self.escolher(agora),
            KeyCode::Tab => {
                self.aceitar();
            }
            KeyCode::BackTab => self.alternar_modo(agora),
            KeyCode::Char('t') if ctrl => self.abrir_escolha(Escolha::Raciocinio, agora),
            KeyCode::Char('l') if ctrl => {
                self.limpar_conversa();
            }
            KeyCode::Esc if self.menu.is_some() => self.fechar_menu(),
            KeyCode::Esc if self.painel_aberto.is_some() => self.painel_aberto = None,
            KeyCode::Esc => {
                self.cancelar();
                self.pedir_cancelamento(); // insistir também vale
            }
            KeyCode::Enter if self.escolhendo() => self.escolher(agora),
            KeyCode::Enter => self.enter(!k.modifiers.is_empty(), agora),
            KeyCode::PageUp => self.rolar(self.pagina(), false),
            KeyCode::PageDown => self.rolar(self.pagina(), true),
            _ => {}
        }
        if !escolhia && self.escolhendo() {
            return; // o `/reasoning` esvaziou a caixa e abriu a lista: refazer o menu a fecharia
        }
        if !lembrou && self.entrada.len() != antes {
            self.editou();
        } else if self.cursor != cursor {
            self.atualizar_menu();
        }
    }

    fn enter(&mut self, nova_linha: bool, agora: Instant) {
        // Alt+Enter, Shift+Enter (onde o terminal avisa) ou uma barra no fim: linha nova
        if nova_linha {
            return self.inserir("\n");
        }
        if self.entrada[..self.cursor].ends_with('\\') {
            self.apagar(self.cursor - 1..self.cursor);
            return self.inserir("\n");
        }
        if let Some(m) = &self.menu {
            let nome = &m.itens[m.atual].rotulo;
            let envia = m.tipo == Tipo::Comando && !self.comandos.iter().any(|c| c.name == *nome && c.precisa);
            // arquivo, ou comando que pede mais alguma coisa: o Enter só escolhe; se já
            // estava escrito, envia
            let escolhe = m.tipo != Tipo::Argumento || !m.troca.is_empty() || m.atual > 0;
            if escolhe && self.aceitar() && !envia {
                return;
            }
        }
        self.enviar(agora);
    }

    fn pagina(&self) -> usize {
        (self.lugar.conversa.height as usize).saturating_sub(2).max(1)
    }

    fn rolar(&mut self, passo: usize, desce: bool) {
        if let Some(t) = &mut self.painel_aberto {
            *t = if desce { *t + passo } else { t.saturating_sub(passo) }; // o desenho acerta o fim
            return;
        }
        let fim = self.lugar.fim();
        let agora = self.topo.unwrap_or(fim);
        self.ir_para(if desce { agora + passo } else { agora.saturating_sub(passo) });
    }

    fn ir_para(&mut self, topo: usize) {
        self.topo = (topo < self.lugar.fim()).then_some(topo);
    }

    /// Devolve se algo mudou na tela.
    pub fn mouse(&mut self, m: MouseEvent, agora: Instant) -> bool {
        let p = Position::new(m.column, m.row);
        match m.kind {
            MouseEventKind::ScrollUp | MouseEventKind::ScrollDown => {
                self.rolar(GIRO, m.kind == MouseEventKind::ScrollDown);
                if let Some(Arrasto::Texto(..)) = self.arrasto {
                    self.lugar.topo = self.topo.unwrap_or(self.lugar.fim());
                    self.estender(p);
                }
            }
            MouseEventKind::Down(MouseButton::Right) if self.lugar.caixa.contains(p) => self.pedidos.push(Pedido::Colar(Area::Copia)),
            // fora da caixa ele só desmarca: colar dali punha texto na mensagem sem ninguém pedir
            MouseEventKind::Down(MouseButton::Right) => (self.selecao, self.arrasto, self.puxar) = (None, None, None),
            MouseEventKind::Down(MouseButton::Middle) => self.pedidos.push(Pedido::Colar(Area::Selecao)),
            MouseEventKind::Down(MouseButton::Left) => self.desceu(p, agora),
            MouseEventKind::Drag(MouseButton::Left) => match self.arrasto {
                Some(Arrasto::Barra(pega)) => self.levar_barra(p.y, pega),
                Some(Arrasto::Texto(onde, ..)) => {
                    self.estender(p);
                    let c = self.lugar.conversa;
                    let fora = onde == Onde::Conversa && (p.y < c.top().max(1) || p.y >= c.bottom());
                    self.puxar = fora.then(|| self.puxar.unwrap_or(agora + PUXADA));
                }
                None => return false,
            },
            MouseEventKind::Up(MouseButton::Left) => {
                self.puxar = None;
                if let Some(Arrasto::Texto(..)) = self.arrasto.take()
                    && self.selecao.is_some()
                {
                    self.copiar_selecao(agora);
                    // o aviso já diz que copiou; a marca presa pedia mais um clique
                    if self.selecao.take().is_some() {
                        self.copiou = Some(agora + AVISO_DURA);
                    }
                } else {
                    return false;
                }
            }
            _ => return false,
        }
        true
    }

    fn desceu(&mut self, p: Position, agora: Instant) {
        self.selecao = None;
        self.arrasto = None;
        if self.painel_aberto.is_some() && !self.lugar.caixa.contains(p) {
            return; // a conversa está embaixo dele
        }
        if let Some((x, alto, y)) = self.lugar.barra
            && p.x >= x
            && self.lugar.conversa.top() <= p.y
            && p.y < self.lugar.conversa.bottom()
        {
            // pegou o puxador: ele não pula; clicou na trilha: o meio dele vem para cá
            let pega = p.y.checked_sub(y).filter(|d| *d < alto).unwrap_or(alto / 2);
            self.arrasto = Some(Arrasto::Barra(pega));
            return self.levar_barra(p.y, pega);
        }
        let onde = if self.lugar.caixa.contains(p) {
            Onde::Caixa
        } else if (self.lugar.conversa.top()..self.lugar.conversa.bottom()).contains(&p.y) {
            Onde::Conversa // também na última coluna, quando não há barra
        } else {
            return;
        };
        let ponto = self.ponto(onde, p);
        self.arrasto = Some(Arrasto::Texto(onde, ponto, p));
        let vezes = match self.clique {
            Some((t, q, n)) if q == p && agora.saturating_duration_since(t) < CLIQUE_DUPLO => n % 3 + 1,
            _ => 1,
        };
        self.clique = Some((agora, p, vezes));
        if vezes > 1 {
            self.selecionar_em_volta(onde, ponto, vezes == 3);
        }
    }

    fn levar_barra(&mut self, y: u16, pega: u16) {
        let Some((_, alto, _)) = self.lugar.barra else { return };
        let c = self.lugar.conversa;
        let curso = c.height.saturating_sub(alto).max(1) as usize;
        let y = (y.saturating_sub(c.y).saturating_sub(pega) as usize).min(curso);
        self.ir_para((y * self.lugar.fim() + curso / 2) / curso);
    }

    /// Linha e coluna do texto sob o mouse; fora da área, a borda mais perto.
    fn ponto(&self, onde: Onde, p: Position) -> (usize, usize) {
        let (area, topo) = match onde {
            Onde::Conversa => (self.lugar.conversa, self.lugar.topo),
            Onde::Caixa => (self.lugar.caixa, self.lugar.caixa_topo),
        };
        if p.y < area.top() {
            return (topo, 0);
        }
        let y = p.y.min(area.bottom().saturating_sub(1));
        let x = if p.y > y { area.width } else { p.x.saturating_sub(area.x) };
        let recuo = if onde == Onde::Conversa { self.lugar.recuo } else { 0 };
        (topo + (y - area.top()) as usize, x.saturating_sub(recuo) as usize)
    }

    fn estender(&mut self, p: Position) {
        let Some(Arrasto::Texto(onde, de, _)) = self.arrasto else { return };
        self.arrasto = Some(Arrasto::Texto(onde, de, p));
        let ate = self.ponto(onde, p);
        // sem sair do lugar é só um clique
        if ate != de || self.selecao.is_some() {
            self.clique = None; // arrastou: o clique seguinte não é o segundo de um duplo
            self.selecao = Some(Selecao { onde, de, ate });
        }
    }

    /// O mouse está parado fora da conversa, com o botão apertado: ela anda sozinha.
    fn puxar_selecao(&mut self, agora: Instant) {
        let Some(Arrasto::Texto(Onde::Conversa, _, p)) = self.arrasto else { return };
        self.rolar(1, p.y >= self.lugar.conversa.bottom());
        self.lugar.topo = self.topo.unwrap_or(self.lugar.fim());
        self.estender(p);
        self.puxar = Some(agora + PUXADA);
    }

    fn linha_da_conversa(&self, n: usize) -> Option<(usize, &Linha)> {
        let m = self.lugar.inicios.partition_point(|i| *i <= n).checked_sub(1)?;
        let l = self.conversa.get(m)?.prontas.as_ref()?.1.get(n - self.lugar.inicios[m])?;
        Some((m, l))
    }

    /// Palavra (dois cliques) ou linha inteira do texto (três).
    fn selecionar_em_volta(&mut self, onde: Onde, (n, col): (usize, usize), linha: bool) {
        let separa = |c: char| c.is_whitespace() || "()[]{}<>\"'`,;│".contains(c);
        let palavra = |t: &str, ini: usize| {
            let r = recorte(t, ini, &(col..col + 1));
            if r.is_empty() || t[r.clone()].contains(separa) {
                return None;
            }
            let a = t[..r.start].char_indices().rfind(|(_, c)| separa(*c)).map_or(0, |(i, c)| i + c.len_utf8());
            let b = t[r.end..].find(separa).map_or(t.len(), |i| r.end + i);
            Some((ini + largura(&t[..a]), ini + largura(&t[..b]) - 1))
        };
        let achado = match onde {
            Onde::Caixa => {
                let linhas = self.linhas_da_caixa();
                let Some(r) = linhas.get(n).cloned() else { return };
                if linha { Some(((n, 0), (n, usize::MAX - 1))) } else { palavra(&self.entrada[r], 0).map(|(a, b)| ((n, a), (n, b))) }
            }
            Onde::Conversa => {
                let Some((m, l)) = self.linha_da_conversa(n) else { return };
                if linha {
                    let mesma = |i: &usize| self.linha_da_conversa(*i).is_some_and(|(q, k)| q == m && k.logica == l.logica);
                    let a = (0..n).rev().take_while(mesma).last().unwrap_or(n);
                    let b = (n + 1..).take_while(mesma).last().unwrap_or(n);
                    (!l.pedacos.is_empty()).then_some(((a, 0), (b, usize::MAX - 1)))
                } else {
                    l.pedacos.iter().find_map(|p| palavra(&p.texto, p.col)).map(|(a, b)| ((n, a), (n, b)))
                }
            }
        };
        self.selecao = achado.map(|(de, ate)| Selecao { onde, de, ate });
        // soltar o botão copia; arrastar a partir daqui recomeça do ponto clicado
    }

    pub fn texto_selecionado(&self) -> String {
        let Some(s) = &self.selecao else { return String::new() };
        match s.onde {
            Onde::Conversa => {
                let ultima = self.lugar.total;
                let linhas = s.linhas().take_while(|n| *n < ultima);
                copiar(linhas.filter_map(|n| self.linha_da_conversa(n).map(|(m, l)| (m, l, s.colunas(n).unwrap()))))
            }
            Onde::Caixa => {
                let linhas = self.linhas_da_caixa();
                let trecho = |n: usize| {
                    let r = linhas.get(n)?.clone();
                    let d = recorte(&self.entrada[r.clone()], 0, &s.colunas(n)?);
                    (!d.is_empty()).then(|| r.start + d.start..r.start + d.end)
                };
                let mut partes = s.linhas().take_while(|n| *n < linhas.len()).filter_map(trecho);
                let Some(a) = partes.next() else { return String::new() };
                let fim = partes.last().map_or(a.end, |b| b.end);
                self.entrada[a.start..fim].to_string()
            }
        }
    }

    fn copiar_selecao(&mut self, agora: Instant) {
        let t = self.texto_selecionado();
        if t.trim().is_empty() {
            self.selecao = None;
        } else {
            self.copiar(t, agora);
        }
    }

    fn copiar(&mut self, t: String, agora: Instant) {
        let n = t.graphemes(true).count();
        self.avisar(format!("Copiado: {n} {}", if n == 1 { "letra" } else { "letras" }), agora);
        self.pedidos.push(Pedido::Copiar(t));
    }

    /// A largura mudou: as linhas são outras, e a seleção apontaria para o lugar errado.
    pub fn largura_mudou(&mut self) {
        self.selecao = None;
        self.arrasto = None;
        self.puxar = None;
    }

    fn ctrl_c(&mut self, agora: Instant) {
        if self.copiou.take().is_some_and(|t| agora < t) {
            self.aviso = None; // já está copiado; o próximo cancela
            return;
        }
        if self.selecao.is_some() {
            self.copiar_selecao(agora);
            self.selecao = None;
            return;
        }
        if self.cancelar() {
            return self.pedir_cancelamento();
        }
        if !self.entrada.is_empty() {
            self.entrada.clear();
            self.cursor = 0;
            self.aviso = None;
            self.editou();
        } else if self.aviso() == Some(SAIR_AVISO) {
            self.sair = true;
        } else {
            self.avisar(SAIR_AVISO, agora);
        }
    }

    fn pedir_cancelamento(&mut self) {
        if self.turno.is_some() {
            self.pedir(Envia::Cancel);
        }
    }

    /// Devolve se havia o que cancelar e ainda não estava sendo cancelado.
    fn cancelar(&mut self) -> bool {
        if let Some(t) = &mut self.turno {
            t.fazendo = "Cancelando".into();
            return !std::mem::replace(&mut t.cancelando, true);
        }
        let havia = self.resposta.take().is_some();
        if havia {
            if self.conversa.last().is_some_and(|m| m.texto.is_empty()) {
                self.conversa.pop();
            } else if let Some(m) = self.conversa.last_mut() {
                (m.chegando, m.prontas) = (false, None);
            }
            self.nota("Resposta cancelada.".into());
        }
        havia
    }

    fn enviar(&mut self, agora: Instant) {
        if self.pergunta.is_some() {
            return self.responder(agora);
        }
        if self.resposta.is_some() || self.entrada.trim().is_empty() {
            return;
        }
        if self.turno.is_some() {
            let comando = self.entrada.split_whitespace().next().unwrap_or("");
            let falsa = DE_TESTE.contains(&comando) && !self.tem(comando);
            if falsa || self.anexos.iter().any(|a| self.entrada.contains(&a.nome)) {
                let o_que = if falsa { "Este comando" } else { "Imagem" };
                return self.avisar(format!("{o_que} tem de esperar a resposta acabar"), agora);
            }
        }
        let texto = std::mem::take(&mut self.entrada).trim().to_string();
        self.cursor = 0;
        self.lembrando = None;
        self.menu = None;
        if self.enviados.last() != Some(&texto) {
            self.enviados.push(texto.clone());
        }
        self.mandar(texto, agora);
    }

    pub fn mandar(&mut self, texto: String, agora: Instant) {
        self.topo = None;
        let (comando, resto) = texto.split_once(char::is_whitespace).unwrap_or((&texto, ""));
        let minusculo = comando.to_lowercase();
        let do_motor = self.tem(&minusculo);
        let (falta, ritmo) = match (minusculo.as_str(), resto.trim()) {
            ("/sair" | "/exit" | "/quit" | "/q", _) => {
                self.sair = true;
                return;
            }
            ("/ajuda", _) if cfg!(windows) => {
                return self.nota(
                    AJUDA
                        .replace("vira anexo.", "vira anexo.\n  No Windows Terminal, o Ctrl+V só cola texto: para uma imagem, use Alt+V.")
                        .replace("\n  Ctrl+Z pausa a tela, e fg no shell volta para ela.", ""),
                );
            }
            ("/ajuda", _) => return self.nota(AJUDA.into()),
            ("/copiar", o) => return self.comando_copiar(o, agora),
            ("/detalhes", _) => return self.trocar_detalhes(agora),
            ("/painel", _) => {
                self.painel_aberto = if self.painel_aberto.is_some() { None } else { Some(0) };
                return;
            }
            ("/clear", _) => {
                if !self.limpar_conversa() {
                    self.avisar("Espere a resposta acabar para limpar a tela", agora);
                }
                return;
            }
            ("/reasoning", "") => return self.abrir_escolha(Escolha::Raciocinio, agora),
            ("/resume", "") => return self.abrir_escolha(Escolha::Conversa, agora),
            ("/mode", "") => return self.abrir_escolha(Escolha::Modo, agora),
            // durante uma resposta não dá para trocar, mas o motor ainda diz qual é
            ("/model", "") if self.turno.is_none() => return self.abrir_escolha(Escolha::Modelo, agora),
            _ if do_motor || minusculo.starts_with("/mcp:") => return self.ao_comando(texto, agora),
            ("/longa", _) => (resposta_longa(), 12),
            ("/exemplo", n) => match n.parse::<usize>().ok().and_then(|n| EXEMPLOS.get(n.wrapping_sub(1))) {
                Some((_, t)) => (t.to_string(), 24),
                None => return self.nota(lista_de_exemplos()),
            },
            ("/arquivo", c) => match std::fs::read(c) {
                Ok(b) => {
                    let t = limpar(&String::from_utf8_lossy(&b));
                    let ritmo = (t.len() / 150).max(24);
                    (t, ritmo)
                }
                Err(e) => return self.nota(format!("Não consegui abrir \"{c}\": {e}")),
            },
            // um caminho também começa com barra
            _ if comando.starts_with('/') && !comando[1..].contains('/') && !std::path::Path::new(comando).exists() => {
                return self.ao_comando(texto, agora);
            }
            _ => return self.ao_motor(texto, agora),
        };
        self.por(Mensagem::nova(Autor::Voce, texto));
        self.por(Mensagem { chegando: true, ..Mensagem::nova(Autor::Ia, "") });
        self.resposta = Some(Resposta { falta, ritmo, inicio: agora, proximo: agora });
    }

    /// O motor tem este comando.
    fn tem(&self, nome: &str) -> bool {
        self.comandos.iter().any(|c| c.name.to_lowercase() == nome)
    }

    /// Tira a conversa da tela; ela continua salva, e o modelo continua sabendo dela.
    /// No meio de uma resposta não dá.
    fn limpar_conversa(&mut self) -> bool {
        let pode = self.turno.is_none() && self.resposta.is_none() && self.pergunta.is_none();
        if pode {
            self.assentar();
            self.conversa.clear();
            (self.topo, self.selecao, self.painel_aberto) = (None, None, None);
        }
        pode
    }

    fn alternar_modo(&mut self, agora: Instant) {
        if self.turno.is_some() {
            return self.avisar("Espere a resposta acabar para trocar o modo", agora);
        }
        if self.escolhendo() {
            self.menu = None; // o "atual" da lista deixaria de valer
        }
        self.pedir(Envia::Cycle { what: "mode" });
    }

    /// Abre a lista de valores; se já é ela que está aberta, desce um.
    fn abrir_escolha(&mut self, qual: Escolha, agora: Instant) {
        if let Some(m) = self.menu.as_mut().filter(|m| m.tipo == Tipo::Escolha(qual)) {
            return m.mover(true);
        }
        if self.recusar_troca(qual, agora) {
            return;
        }
        let aviso = match &self.motor {
            Some(_) if qual == Escolha::Conversa => {
                self.quer_conversas = true;
                return self.pedir(Envia::ListConversations);
            }
            Some(e) => match qual.opcoes(e) {
                (opcoes, vale) if opcoes.len() > 1 => {
                    self.menu = Some(menu::escolher(qual, opcoes, vale));
                    return;
                }
                _ => format!("Este modelo não deixa trocar {}", qual.nome()),
            },
            None => format!("Espere o motor ligar para trocar {}", qual.nome()),
        };
        self.avisar(aviso, agora);
    }

    /// Com uma resposta ou uma pergunta em andamento não se troca nada: avisa.
    fn recusar_troca(&mut self, qual: Escolha, agora: Instant) -> bool {
        let antes = match () {
            _ if self.turno.is_some() => "Espere a resposta acabar para",
            _ if self.pergunta.is_some() => "Responda à pergunta antes de",
            _ => return false,
        };
        self.avisar(format!("{antes} trocar {}", qual.nome()), agora);
        true
    }

    /// As conversas que o `/resume` pediu. Quem já voltou a digitar não quer mais a lista.
    fn chegaram_conversas(&mut self, opcoes: Vec<Opcao>, agora: Instant) {
        if !std::mem::take(&mut self.quer_conversas) || self.recusar_troca(Escolha::Conversa, agora) {
            return;
        }
        let vale = self.motor.as_ref().and_then(|e| e.conversation.as_deref()).unwrap_or("");
        if opcoes.iter().any(|o| o.value != vale) {
            self.menu = Some(menu::escolher(Escolha::Conversa, &opcoes, vale));
        } else {
            let outra = if opcoes.is_empty() { "" } else { "outra " };
            self.avisar(format!("Nenhuma {outra}conversa salva neste projeto"), agora);
        }
    }

    /// Confirma o valor marcado na lista.
    fn escolher(&mut self, agora: Instant) {
        let Some(mut m) = self.menu.take() else { return };
        let Tipo::Escolha(qual) = m.tipo else { return };
        // uma tarefa que terminou pode ter começado uma resposta com a lista aberta
        if self.turno.is_some() {
            self.recusar_troca(qual, agora);
            return;
        }
        let value = std::mem::take(&mut m.itens[m.atual].valor);
        if self.motor.as_ref().is_none_or(|e| qual.opcoes(e).1 == value) {
            return;
        }
        let what = match qual {
            Escolha::Raciocinio => "reasoning",
            Escolha::Modelo => "model",
            Escolha::Modo => "mode",
            Escolha::Conversa => return self.mandar(format!("/resume {value}"), agora),
        };
        self.pedir(Envia::Set { what, value });
    }

    fn comando_copiar(&mut self, o: &str, agora: Instant) {
        let Some(m) = self.conversa.iter().rev().find(|m| m.autor == Autor::Ia && !m.texto.is_empty()) else {
            return self.avisar("Ainda não há resposta para copiar", agora);
        };
        // o texto como o modelo escreveu, com as marcas do Markdown
        let t = if o.is_empty() { Some(m.texto.trim().to_string()) } else { markdown::ultimo_codigo(&m.texto) };
        match (o, t) {
            ("" | "codigo" | "código", Some(t)) => self.copiar(t, agora),
            ("" | "codigo" | "código", None) => self.avisar("A última resposta não tem código", agora),
            _ => self.avisar("Use /copiar ou /copiar codigo", agora),
        }
    }

    fn nota(&mut self, t: String) {
        self.por(Mensagem::nova(Autor::Nota, t));
    }

    fn por(&mut self, mut m: Mensagem) {
        m.detalhes = self.detalhes;
        self.conversa.push(m);
    }

    fn trocar_detalhes(&mut self, agora: Instant) {
        self.detalhes = !self.detalhes;
        for m in &mut self.conversa {
            (m.detalhes, m.prontas) = (self.detalhes, None);
        }
        self.avisar(if self.detalhes { "Detalhes à mostra" } else { "Detalhes escondidos" }, agora);
    }
}

/// A conversa com o motor.
impl App {
    fn pedir(&mut self, e: Envia) {
        self.pedidos.push(Pedido::Motor(e));
    }

    pub fn ligou_motor(&mut self) {
        self.motor_ligado = true;
        self.religado = self.motor.is_some();
    }

    fn ao_motor(&mut self, texto: String, agora: Instant) {
        self.por(Mensagem::nova(Autor::Voce, texto.clone()));
        if self.turno.is_some() {
            return self.pedir(Envia::Steer { text: texto });
        }
        let files = self.tirar_anexos(&texto);
        self.comecar(agora);
        self.pedir(Envia::Send { text: texto, files });
    }

    /// Os que o texto ainda cita.
    fn tirar_anexos(&mut self, texto: &str) -> Vec<std::path::PathBuf> {
        std::mem::take(&mut self.anexos).into_iter().filter(|a| texto.contains(&a.nome)).map(|a| a.caminho).collect()
    }

    fn ao_comando(&mut self, text: String, agora: Instant) {
        self.n_comandos += 1;
        let id = self.n_comandos;
        self.por(Mensagem { comando: Some(id), ..Mensagem::nova(Autor::Voce, text.clone()) });
        self.rodando.push((id, text.split_whitespace().next().unwrap_or("").into(), agora));
        self.pulso = Some(agora + PULSO);
        let files = self.tirar_anexos(&text);
        // a coluna da barra, o símbolo e o respiro
        let columns = self.lugar.conversa.width.saturating_sub(self.lugar.recuo + 1).max(20);
        self.pedir(Envia::Command { id, text, files, columns });
    }

    fn comecar(&mut self, agora: Instant) {
        if self.turno.is_none() {
            self.pulso = Some(agora + PULSO);
            self.turno = Some(Turno { inicio: agora, cancelando: false, fazendo: "Respondendo".into() });
        }
    }

    fn fazendo(&mut self, o_que: impl Into<String>) {
        if let Some(t) = self.turno.as_mut().filter(|t| !t.cancelando) {
            t.fazendo = o_que.into();
        }
    }

    /// O texto que estava chegando ficou completo.
    fn assentar(&mut self) {
        if let Some(m) = self.atual.take().and_then(|i| self.conversa.get_mut(i)) {
            (m.chegando, m.prontas) = (false, None);
        }
        self.atual_fechada = false;
    }

    fn chegou_texto(&mut self, autor: Autor, t: &str) {
        let outro = self.atual.is_some_and(|i| self.conversa[i].autor != autor);
        if self.atual.is_none() || outro || self.atual_fechada {
            // o motor separa as partes com linhas em branco, que aqui sobrariam
            let t = t.trim_start_matches('\n');
            if t.trim().is_empty() {
                return;
            }
            self.assentar();
            self.por(Mensagem { chegando: true, ..Mensagem::nova(autor, limpar_com_tab(t)) });
            self.atual = Some(self.conversa.len() - 1);
        } else if let Some(m) = self.atual.and_then(|i| self.conversa.get_mut(i)) {
            m.texto.push_str(&limpar_com_tab(t));
            m.prontas = None;
        }
    }

    /// A ferramenta que ainda roda e atende à condição, da mais nova para a mais velha.
    fn com_ferramenta(&mut self, qual: impl Fn(&Ferramenta) -> bool, f: impl FnOnce(&mut Ferramenta)) {
        let achada = self.conversa.iter_mut().rev().find(|m| m.ferramenta.as_ref().is_some_and(|f| f.rodando() && qual(f)));
        if let Some(m) = achada {
            f(m.ferramenta.as_mut().unwrap());
            m.prontas = None;
        }
    }

    pub fn do_motor(&mut self, r: Recebe, agora: Instant) {
        match r {
            Recebe::State(e) => self.motor = Some(e),
            Recebe::Question { id, question, options, shortcuts } => self.perguntar(id, &question, options, shortcuts),
            Recebe::QuestionClosed { id } => {
                if self.pergunta.as_ref().is_some_and(|p| p.id == id) {
                    self.fechar_pergunta("sem resposta");
                }
            }
            Recebe::TurnStart => self.comecar(agora),
            Recebe::TurnEnd { cancelled } => {
                self.terminar("interrompida", agora);
                if cancelled {
                    self.nota("Resposta cancelada.".into());
                }
            }
            Recebe::ResponseEnd => self.atual_fechada = true,
            Recebe::Thinking { text } => {
                self.fazendo("Pensando");
                self.chegou_texto(Autor::Pensamento, &text);
            }
            Recebe::Text { text } => {
                self.fazendo("Escrevendo");
                self.chegou_texto(Autor::Ia, &text);
            }
            Recebe::ToolCall { id, name, args } => {
                self.assentar();
                let f = Ferramenta::nova(id, name, &args, agora);
                self.fazendo(format!("Rodando {}", f.nome));
                self.por(Mensagem { ferramenta: Some(Box::new(f)), ..Mensagem::nova(Autor::Ferramenta, "") });
            }
            Recebe::ToolOutput { name, text } => self.com_ferramenta(|f| f.nome == name, |f| f.saiu(&text)),
            Recebe::ToolProgress { name, progress, total, message } => {
                let conta = total.map_or(format!("{progress}"), |t| format!("{progress} de {t}"));
                let t = message.map_or(conta, |m| revelar(&m).replace('\n', " "));
                self.com_ferramenta(|f| f.nome == name, |f| f.andamento = Some(t));
            }
            Recebe::ToolResult { id, result, is_error, diff } => {
                self.com_ferramenta(|f| f.id == id, |f| f.acabou(&result, is_error, diff.as_deref(), agora));
                self.fazendo("Respondendo");
            }
            Recebe::Retry { message } => {
                // o pedido vai de novo: o que ele tinha escrito não vale
                if let Some(i) = self.atual.take() {
                    self.conversa.remove(i);
                }
                self.atual_fechada = false;
                self.fazendo(revelar(&message).replace('\n', " "));
            }
            Recebe::Compact { dropped } => self.nota(format!("Conversa resumida para caber no modelo ({dropped} mensagens antigas).")),
            Recebe::Error { message } => self.por(Mensagem::nova(Autor::Erro, limpar(message.trim()))),
            Recebe::Note { text } => self.nota(limpar(text.trim())),
            Recebe::Commands { items } => {
                let da_tela = |c: &Comando| DA_TELA.iter().any(|(n, _)| *n == c.name);
                let estranho = |c: &Comando| c.name.contains(|c: char| c.is_control() || c.is_whitespace());
                self.comandos = items.into_iter().filter(|c| !da_tela(c) && !estranho(c)).collect();
                for c in &mut self.comandos {
                    c.hint = revelar(&c.hint).replace('\n', " ");
                    for a in &mut c.args {
                        a.hint = revelar(&a.hint).replace('\n', " ");
                    }
                }
            }
            Recebe::Conversations { items } => self.chegaram_conversas(items, agora),
            Recebe::CommandOutput { id, text, diff } => {
                if !text.trim().is_empty() || diff.is_some() {
                    self.por(Mensagem { comando: Some(id), diff: diff.map(|d| limpar_com_tab(&d)), ..Mensagem::nova(Autor::Saida, text) });
                }
            }
            Recebe::CommandEnd { id } => self.rodando.retain(|(n, ..)| *n != id),
            Recebe::Conversation { id, items } => self.trocar_conversa(id, items, agora),
            Recebe::Panel(p) => self.painel = p,
            Recebe::Outra => {}
        }
    }

    /// Outra conversa foi aberta, ou parte desta foi desfeita. O que veio do comando que
    /// fez isso em diante fica; ao abrir, fica o que já se escreveu.
    fn trocar_conversa(&mut self, comando: Option<u64>, itens: Vec<Item>, agora: Instant) {
        if comando.is_none() && self.religado {
            return; // é a que já está na tela
        }
        self.assentar();
        let fica = comando.and_then(|c| self.conversa.iter().position(|m| m.comando == Some(c))).unwrap_or(0);
        let resto = self.conversa.split_off(fica);
        self.conversa.clear();
        for i in itens {
            match i {
                Item::Message { role, text, reasoning } => {
                    if let Some(r) = reasoning.filter(|r| !r.trim().is_empty()) {
                        self.por(Mensagem::nova(Autor::Pensamento, limpar_com_tab(r.trim())));
                    }
                    let autor = if role == "user" { Autor::Voce } else { Autor::Ia };
                    if !text.trim().is_empty() {
                        self.por(Mensagem::nova(autor, limpar_com_tab(text.trim_matches('\n'))));
                    }
                }
                Item::Note { text } => self.nota(limpar(text.trim())),
                Item::Tool { id, name, args, result, is_error, diff } => {
                    let mut f = Ferramenta::nova(id, name, &args, agora);
                    let parou = result.is_none();
                    f.acabou(&result.unwrap_or("interrompida".into()), is_error || parou, diff.as_deref(), agora);
                    self.por(Mensagem { ferramenta: Some(Box::new(f)), ..Mensagem::nova(Autor::Ferramenta, "") });
                }
            }
        }
        self.conversa.extend(resto);
        (self.topo, self.selecao, self.arrasto) = (None, None, None);
    }

    fn terminar(&mut self, ferramentas: &str, agora: Instant) {
        self.assentar();
        self.fechar_pergunta("sem resposta");
        for f in self.conversa.iter_mut().filter(|m| m.ferramenta.as_ref().is_some_and(|f| f.rodando())) {
            f.ferramenta.as_mut().unwrap().acabou(ferramentas, true, None, agora);
            f.prontas = None;
        }
        self.turno = None;
    }

    /// O motor saiu sem a tela pedir.
    pub fn motor_acabou(&mut self, motivo: &str, agora: Instant) {
        self.terminar("interrompida: o motor parou", agora);
        let motivo = if motivo.is_empty() { String::new() } else { format!(": {motivo}") };
        let abriu = self.motor.is_some();
        let t = if abriu {
            format!("O motor parou{motivo}\nA conversa está salva. Escreva de novo, que eu ligo o motor e continuo dela.")
        } else {
            format!("O motor não abriu{motivo}")
        };
        self.por(Mensagem::nova(Autor::Erro, t));
        self.motor_ligado = false;
        self.rodando.clear();
    }
}

/// As perguntas do motor: escolhas, dúvidas e permissões.
impl App {
    fn perguntar(&mut self, id: u64, texto: &str, opcoes: Vec<String>, atalhos: Vec<Atalho>) {
        self.fechar_pergunta("sem resposta");
        self.assentar();
        let texto = revelar(texto.trim());
        let mut t = format!("{texto}\n");
        for (i, o) in opcoes.iter().enumerate() {
            let permissao = atalhos.len() == 4;
            let dica = match o.as_str() {
                "Esta sessão" if permissao => " (não pergunta mais por este pedido até fechar)",
                "Projeto" if permissao => " (libera para sempre: grava a regra no config.json)",
                _ => "",
            };
            t.push_str(&format!("\n{}. {}{dica}", i + 1, revelar(o).replace('\n', " ")));
        }
        self.por(Mensagem::nova(Autor::Pergunta, if opcoes.is_empty() { texto.clone() } else { t }));
        (self.topo, self.painel_aberto) = (None, None); // ela tem de ser vista
        self.fazendo("Esperando sua resposta");
        let sem_rascunho = self.entrada.trim().is_empty();
        self.pergunta = Some(Pergunta { id, texto, opcoes, atalhos, quieta: None, armada: None, sem_rascunho });
    }

    /// O quadro com a pergunta já está na tela.
    pub fn desenhou(&mut self, agora: Instant) {
        if let Some(p) = &mut self.pergunta {
            p.quieta.get_or_insert(agora);
        }
    }

    /// Enquanto se digita, a pergunta espera.
    fn mexeu(&mut self, quando: Instant) {
        if let Some(q) = self.pergunta.as_mut().and_then(|p| p.quieta.as_mut()) {
            *q = quando.max(*q);
        }
    }

    /// A caixa passa a ser da resposta, e o que havia nela volta depois.
    fn armar(&mut self, agora: Instant) -> bool {
        let Some(p) = self.pergunta.as_mut().filter(|p| p.armada.is_none() && p.quieta.is_some_and(|q| agora >= q + ESPERA)) else {
            return false;
        };
        let mut rascunho = std::mem::take(&mut self.entrada);
        // quem respondeu rápido demais não quer achar o "1" na caixa depois
        if p.sem_rascunho && escolha(p, &rascunho).is_some() {
            rascunho.clear();
        }
        p.armada = Some((agora, rascunho, std::mem::take(&mut self.cursor)));
        (self.menu, self.lembrando, self.selecao) = (None, None, self.selecao.filter(|s| s.onde == Onde::Conversa));
        true
    }

    /// Já dá para responder à pergunta.
    pub fn respondivel(&self) -> bool {
        self.pergunta.as_ref().is_some_and(|p| p.armada.is_some())
    }

    /// O que a caixa pede, quando é da pergunta.
    pub fn instrucao(&self) -> Option<String> {
        let p = self.pergunta.as_ref().filter(|p| p.armada.is_some())?;
        Some(match p.opcoes.len() {
            0 => "Escreva a resposta e Enter".into(),
            n if p.atalhos.is_empty() => format!("Responda de 1 a {n}, ou escreva, e Enter"),
            n => format!("Responda de 1 a {n} e Enter"),
        })
    }

    fn responder(&mut self, agora: Instant) {
        let Some(p) = self.pergunta.as_ref().filter(|p| p.armada.is_some()) else { return };
        let texto = self.entrada.split_whitespace().collect::<Vec<_>>().join(" ");
        if texto.is_empty() {
            return;
        }
        let (id, n) = (p.id, p.opcoes.len());
        let (envia, mostra) = match escolha(p, &texto) {
            Some(i) => ((i + 1).to_string(), p.opcoes[i].clone()),
            // permissão é escolha, não conversa: um texto qualquer não responde
            None if !p.atalhos.is_empty() => return self.avisar(format!("Escolha uma das opções, de 1 a {n}"), agora),
            None => (texto.clone(), texto),
        };
        self.pedir(Envia::Answer { id, text: envia });
        self.fechar_pergunta(&revelar(&mostra));
        self.fazendo("Respondendo");
    }

    fn fechar_pergunta(&mut self, resposta: &str) {
        let Some(p) = self.pergunta.take() else { return };
        if let Some(m) = self.conversa.iter_mut().rfind(|m| m.autor == Autor::Pergunta) {
            (m.texto, m.prontas) = (format!("{}\n→ {resposta}", p.texto), None);
        }
        if let Some((_, rascunho, cursor)) = p.armada {
            (self.entrada, self.cursor) = (rascunho, 0);
            self.cursor = cursor.min(self.entrada.len());
            self.selecao = self.selecao.filter(|s| s.onde == Onde::Conversa);
            self.atualizar_menu();
        }
    }
}

/// Número, letra do atalho ou a opção escrita por inteiro.
fn escolha(p: &Pergunta, t: &str) -> Option<usize> {
    let t = t.trim().to_lowercase();
    let valor = p.atalhos.iter().find(|a| a.key.to_lowercase() == t).map(|a| a.value.to_lowercase());
    let numero = t.parse::<usize>().ok().and_then(|n| n.checked_sub(1)).filter(|i| *i < p.opcoes.len());
    numero.or_else(|| p.opcoes.iter().position(|o| Some(o.to_lowercase()) == valor || o.to_lowercase() == t))
}

const AJUDA: &str = "\
Escrever
  Enter envia. Ctrl+J, Alt+Enter ou \\ no fim e Enter: linha nova.
  Durante uma resposta, o que você envia ajusta o que está sendo feito.
  / no começo abre os comandos, @ abre os arquivos. Setas escolhem, Tab completa, Esc fecha.
  Seta para cima traz o que você já enviou.
  Ctrl+setas pulam palavra. Ctrl+W, Ctrl+U e Ctrl+K apagam.

Comandos
  / mostra todos, e /help explica cada um. /painel abre a janelinha; Esc fecha.
  Shift+Tab troca o modo. Ctrl+T escolhe o raciocínio. Ctrl+L limpa a tela.
  /model, /mode, /reasoning e /resume (as conversas salvas) abrem a lista para escolher.

Rolar
  Rodinha, PgUp e PgDn, ou arraste a barrinha da direita.

Copiar e colar
  Arraste o mouse: ao soltar, o que estava marcado já está copiado. Dois cliques pegam a palavra, três a linha.
  /copiar copia a última resposta inteira; /copiar codigo, só o último código.
  Ctrl+V cola, e o botão direito dentro da caixa também. Imagem copiada vira anexo.
  Com Shift apertado, o mouse volta a ser o do terminal.

Perguntas e permissões
  Escreva o número da opção e Enter. A pergunta só aceita resposta depois que você para de digitar.

Ferramentas
  Cada uma ocupa uma linha. /detalhes mostra ou esconde tudo o que elas fizeram.

Parar
  Esc ou Ctrl+C cancela a resposta. Ctrl+C duas vezes ou Ctrl+D sai.
  Ctrl+Z pausa a tela, e fg no shell volta para ela.";

const EXEMPLOS: [(&str, &str); 5] = [
    ("texto, listas e citação", include_str!("../exemplos/1-texto.md")),
    ("código colorido", include_str!("../exemplos/2-codigo.md")),
    ("tabelas", include_str!("../exemplos/3-tabela.md")),
    ("diff", include_str!("../exemplos/4-diff.md")),
    ("acentos e emoji", include_str!("../exemplos/5-acentos.md")),
];

fn lista_de_exemplos() -> String {
    let itens = EXEMPLOS.iter().enumerate().map(|(i, (n, _))| format!("  {}. {n}\n", i + 1));
    format!("Exemplos:\n{}Escreva /exemplo e o número. Ex.: /exemplo 2", itens.collect::<String>())
}

fn resposta_longa() -> String {
    let mut s = String::from("Resposta longa de teste. Pode redimensionar a janela à vontade enquanto ela chega.\n");
    for i in 1..=40 {
        s.push_str(&format!(
            "\nParte {i} de 40. O texto vai chegando aos poucos, como numa conversa de verdade, e a tela acompanha o fim. \
Aqui há acentos, cedilha e emoji 🌸 no meio da frase, para conferir se a quebra de linha continua certa em qualquer largura.\n"
        ));
    }
    s.push_str("\nFim da resposta longa.");
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn digitar(a: &mut App, s: &str) {
        for c in s.chars() {
            a.tecla(KeyEvent::new(KeyCode::Char(c), KeyModifiers::NONE), Instant::now());
        }
    }
    fn tecla(a: &mut App, c: KeyCode) {
        a.tecla(KeyEvent::new(c, KeyModifiers::NONE), Instant::now());
    }
    fn ctrl(a: &mut App, c: char) {
        a.tecla(KeyEvent::new(KeyCode::Char(c), KeyModifiers::CONTROL), Instant::now());
    }

    #[test]
    fn edita_por_letra_inteira() {
        let mut a = App::default();
        a.colar("aé👩‍💻");
        tecla(&mut a, KeyCode::Backspace);
        assert_eq!(a.entrada, "aé");
        tecla(&mut a, KeyCode::Left);
        digitar(&mut a, "ç");
        assert_eq!(a.entrada, "açé");
        tecla(&mut a, KeyCode::Delete);
        tecla(&mut a, KeyCode::Delete);
        assert_eq!(a.entrada, "aç");
        digitar(&mut a, " um dois");
        ctrl(&mut a, 'w');
        assert_eq!(a.entrada, "aç um ");
        ctrl(&mut a, 'u');
        assert_eq!((a.entrada.as_str(), a.cursor), ("", 0));
    }

    #[test]
    fn a_resposta_chega_inteira_e_a_tela_para_de_acordar() {
        let mut a = App::default();
        digitar(&mut a, "/exemplo 1");
        tecla(&mut a, KeyCode::Enter);
        while let Some(t) = a.proximo() {
            a.passo(t);
        }
        assert_eq!(a.conversa.len(), 2);
        assert_eq!(a.conversa[1].texto, EXEMPLOS[0].1);
    }

    #[test]
    fn ctrl_c_cancela_depois_limpa_depois_sai() {
        let mut a = App::default();
        digitar(&mut a, "/longa");
        tecla(&mut a, KeyCode::Enter);
        digitar(&mut a, "rascunho");
        ctrl(&mut a, 'c');
        assert!(a.respondendo(Instant::now()).is_none());
        assert_eq!(a.entrada, "rascunho");
        assert_eq!(a.conversa.last().unwrap().autor, Autor::Nota);
        ctrl(&mut a, 'c');
        assert!(a.entrada.is_empty() && !a.sair);
        ctrl(&mut a, 'c');
        assert!(!a.sair && a.aviso().is_some());
        ctrl(&mut a, 'c');
        assert!(a.sair);
    }

    #[test]
    fn rolar_para_no_comeco_e_volta_a_acompanhar_no_fim() {
        let mut a = App::default();
        a.lugar.total = 50;
        a.lugar.conversa.height = 20;
        tecla(&mut a, KeyCode::PageUp);
        assert_eq!(a.topo, Some(12));
        tecla(&mut a, KeyCode::PageUp);
        assert_eq!(a.topo, Some(0));
        tecla(&mut a, KeyCode::PageDown);
        tecla(&mut a, KeyCode::PageDown);
        assert_eq!(a.topo, None);
        a.lugar.total = 5;
        tecla(&mut a, KeyCode::PageUp);
        assert_eq!(a.topo, None);
    }

    #[test]
    fn varias_linhas_e_setas() {
        let mut a = App::default();
        a.lugar.caixa.width = 10;
        digitar(&mut a, "um");
        a.tecla(KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT), Instant::now());
        digitar(&mut a, "dois\\");
        tecla(&mut a, KeyCode::Enter);
        digitar(&mut a, "três e mais um");
        assert_eq!(a.entrada, "um\ndois\ntrês e mais um");
        tecla(&mut a, KeyCode::Home);
        digitar(&mut a, ">");
        assert_eq!(a.entrada, "um\ndois\n>três e mais um");
        for _ in 0..9 {
            tecla(&mut a, KeyCode::Up);
        }
        assert_eq!(a.cursor, 1); // sem histórico, para na primeira linha
        for esperado in ["um\nd", "um\ndois\n>"] {
            tecla(&mut a, KeyCode::Down);
            assert_eq!(&a.entrada[..a.cursor], esperado);
        }
        ctrl(&mut a, 'k');
        ctrl(&mut a, 'j');
        assert_eq!(a.entrada, "um\ndois\n>\n");
    }

    #[test]
    fn historico_guarda_o_rascunho() {
        let mut a = App::default();
        a.lugar.caixa.width = 40;
        for t in ["/copiar", "dois"] {
            digitar(&mut a, t);
            tecla(&mut a, KeyCode::Enter);
            tecla(&mut a, KeyCode::Esc);
        }
        digitar(&mut a, "rascunho");
        tecla(&mut a, KeyCode::Up);
        assert_eq!(a.entrada, "dois");
        tecla(&mut a, KeyCode::Up);
        assert_eq!(a.entrada, "/copiar ".trim());
        assert!(a.menu.is_none());
        tecla(&mut a, KeyCode::Up);
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Down);
        assert_eq!(a.entrada, "rascunho");
    }

    #[test]
    fn menu_de_comandos_e_de_arquivos() {
        let mut a = App::default();
        digitar(&mut a, "/aj");
        assert_eq!(a.menu.as_ref().unwrap().itens[0].rotulo, "/ajuda");
        tecla(&mut a, KeyCode::Esc);
        assert!(a.menu.is_none());
        digitar(&mut a, "u");
        tecla(&mut a, KeyCode::Tab);
        assert_eq!(a.entrada, "/ajuda ");
        ctrl(&mut a, 'u');
        digitar(&mut a, "/aju");
        tecla(&mut a, KeyCode::Enter);
        assert!(a.conversa[0].texto.contains("Shift+Tab"));

        digitar(&mut a, "veja @ma");
        assert_eq!(a.pedidos, [Pedido::ListarArquivos]);
        a.arquivos(vec!["src/main.rs".into(), "src/markdown.rs".into()]);
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(a.entrada, "veja @src/markdown.rs ");
        // já escrito por inteiro: o Enter envia
        tecla(&mut a, KeyCode::Backspace);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(a.conversa[1].texto, "veja @src/markdown.rs");
    }

    #[test]
    fn imagem_colada_vira_anexo_que_se_apaga_inteiro() {
        let mut a = App::default();
        let guardar = |_: &[u8], n: &str| Ok(std::path::Path::new("/x").join(n));
        a.colado(Colado::Imagem(vec![1], "png"), Instant::now(), guardar);
        a.colado(Colado::Imagem(vec![1], "png"), Instant::now(), guardar);
        assert_eq!(a.entrada, "[Imagem 1] [Imagem 2] ");
        tecla(&mut a, KeyCode::Backspace);
        tecla(&mut a, KeyCode::Backspace);
        assert_eq!(a.entrada, "[Imagem 1] ");
        tecla(&mut a, KeyCode::Enter);
        let e = Envia::Send { text: "[Imagem 1]".into(), files: vec!["/x/imagem-1.png".into()] };
        assert_eq!(a.pedidos, [Pedido::Motor(e)]);
        a.colado(Colado::Texto("a\x1b[31m\tb".into()), Instant::now(), guardar);
        assert_eq!(a.entrada, "a   b");
    }

    #[test]
    fn exemplos_e_arquivo() {
        let mut a = App::default();
        a.mandar("/exemplo".into(), Instant::now());
        assert!(a.conversa[0].texto.contains("3. tabelas"));
        a.mandar("/exemplo 9".into(), Instant::now());
        a.mandar("/arquivo /nao/existe".into(), Instant::now());
        assert!(a.conversa.iter().all(|m| m.autor == Autor::Nota));
        a.mandar("/exemplo 3".into(), Instant::now());
        assert!(a.respondendo(Instant::now()).is_some());
    }

    const MS: Duration = Duration::from_millis(1);

    /// Recebe do motor como ele manda: em JSON.
    fn chega(a: &mut App, json: &str) {
        a.do_motor(serde_json::from_str(json).unwrap(), Instant::now());
    }
    fn textos(a: &App) -> Vec<(Autor, &str)> {
        a.conversa.iter().map(|m| (m.autor, m.texto.as_str())).collect()
    }
    fn pedidos(a: &mut App) -> Vec<Envia> {
        let p = std::mem::take(&mut a.pedidos).into_iter();
        p.filter_map(|p| if let Pedido::Motor(e) = p { Some(e) } else { None }).collect()
    }
    /// Digita numa hora marcada.
    fn em(a: &mut App, quando: Instant, s: &str) {
        for c in s.chars() {
            let c = if c == '\n' { KeyCode::Enter } else { KeyCode::Char(c) };
            a.tecla(KeyEvent::new(c, KeyModifiers::NONE), quando);
        }
    }

    const PERMISSAO: &str = r#"{"type":"question","id":7,"question":"Permitir a execução de execute_command?\ncomando: rm x",
        "options":["Sim","Não","Esta sessão","Projeto"],
        "shortcuts":[{"key":"S","value":"Sim"},{"key":"N","value":"Não"},{"key":"E","value":"Esta sessão"},{"key":"P","value":"Projeto"}]}"#;

    #[test]
    fn uma_conversa_com_o_motor() {
        let mut a = App::default();
        digitar(&mut a, "mude o arquivo\n".trim_end());
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [Envia::Send { text: "mude o arquivo".into(), files: vec![] }]);
        assert_eq!(a.respondendo(Instant::now()).unwrap().1, "Respondendo");
        for j in [
            r#"{"type":"turn_start"}"#,
            r#"{"type":"thinking","text":"hum"}"#,
            r#"{"type":"text","text":"\n\nVou "}"#,
            r#"{"type":"text","text":"mudar."}"#,
            r#"{"type":"response_end"}"#,
            r#"{"type":"tool_call","id":"1","name":"edit_file","args":"{\"path\":\"a\"}"}"#,
            r#"{"type":"tool_result","id":"1","name":"edit_file","result":"ok","isError":false}"#,
            r#"{"type":"text","text":"\n\n"}"#,
            r#"{"type":"text","text":"Feito"}"#,
        ] {
            chega(&mut a, j);
        }
        assert_eq!(a.respondendo(Instant::now()).unwrap().1, "Escrevendo");
        // ajuste no meio: o que já vinha chegando continua na mensagem de cima
        digitar(&mut a, "em inglês");
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [Envia::Steer { text: "em inglês".into() }]);
        chega(&mut a, r#"{"type":"text","text":"."}"#);
        chega(&mut a, r#"{"type":"response_end"}"#);
        chega(&mut a, r#"{"type":"text","text":"\n\nDone"}"#);
        chega(&mut a, r#"{"type":"turn_end","cancelled":false}"#);
        use Autor::*;
        let esperado = [
            (Voce, "mude o arquivo"),
            (Pensamento, "hum"),
            (Ia, "Vou mudar."),
            (Ferramenta, ""),
            (Ia, "Feito."),
            (Voce, "em inglês"),
            (Ia, "Done"),
        ];
        assert_eq!(textos(&a), esperado);
        assert!(a.respondendo(Instant::now()).is_none() && a.proximo().is_none());
        assert!(a.conversa.iter().all(|m| !m.chegando));
    }

    #[test]
    fn pedido_repetido_apaga_so_o_que_nao_valeu() {
        let mut a = App::default();
        a.mandar("oi".into(), Instant::now());
        chega(&mut a, r#"{"type":"text","text":"certo"}"#);
        chega(&mut a, r#"{"type":"tool_call","id":"1","name":"x","args":"{}"}"#);
        chega(&mut a, r#"{"type":"tool_result","id":"1","name":"x","result":"","isError":false}"#);
        chega(&mut a, r#"{"type":"text","text":"pela met"}"#);
        chega(&mut a, r#"{"type":"retry","message":"caiu"}"#);
        assert_eq!(a.respondendo(Instant::now()).unwrap().1, "caiu");
        chega(&mut a, r#"{"type":"text","text":"inteiro"}"#);
        assert_eq!(textos(&a)[1..], [(Autor::Ia, "certo"), (Autor::Ferramenta, ""), (Autor::Ia, "inteiro")]);
    }

    #[test]
    fn cancelar_espera_o_motor_confirmar() {
        let mut a = App::default();
        a.mandar("oi".into(), Instant::now());
        chega(&mut a, r#"{"type":"tool_call","id":"1","name":"x","args":"{}"}"#);
        pedidos(&mut a);
        ctrl(&mut a, 'c');
        assert_eq!(pedidos(&mut a), [Envia::Cancel]);
        assert_eq!(a.respondendo(Instant::now()).unwrap().1, "Cancelando");
        tecla(&mut a, KeyCode::Esc); // insistir vale
        assert_eq!(pedidos(&mut a), [Envia::Cancel]);
        // o motor preso não prende a tela
        ctrl(&mut a, 'c');
        ctrl(&mut a, 'c');
        assert!(a.sair);
        chega(&mut a, r#"{"type":"turn_end","cancelled":true}"#);
        assert_eq!(a.conversa.last().unwrap().texto, "Resposta cancelada.");
        assert!(a.conversa.iter().all(|m| m.ferramenta.as_ref().is_none_or(|f| !f.rodando())));
    }

    #[test]
    fn tecla_de_antes_da_pergunta_nao_responde() {
        let mut a = App::default();
        a.mandar("oi".into(), Instant::now());
        pedidos(&mut a);
        let t = Instant::now();
        em(&mut a, t, "quero a opção ");
        chega(&mut a, PERMISSAO);
        // chegou, mas ainda não foi desenhada; e, desenhada, a frase continua sendo digitada
        em(&mut a, t, "1\n");
        a.desenhou(t);
        for i in 1..30 {
            a.passo(t + i * 100 * MS);
            em(&mut a, t + i * 100 * MS, "1\nS\n");
        }
        assert!(pedidos(&mut a).is_empty() && !a.respondivel());
        // parou de digitar: agora a caixa é da resposta, e o rascunho fica guardado
        let t = t + 2900 * MS;
        assert!(!a.passo(t + 499 * MS) || !a.respondivel());
        a.passo(t + 500 * MS);
        assert!(a.respondivel() && a.entrada.is_empty());
        // uma tecla que estava presa na fila desde antes não vale
        em(&mut a, t + 400 * MS, "1\n");
        assert!(pedidos(&mut a).is_empty());
        em(&mut a, t + 600 * MS, "1\n");
        assert_eq!(pedidos(&mut a), [Envia::Answer { id: 7, text: "1".into() }]);
        assert!(a.entrada.starts_with("quero a opção 1") && a.pergunta.is_none());
        let p = a.conversa.iter().find(|m| m.autor == Autor::Pergunta).unwrap();
        assert!(p.texto.ends_with("comando: rm x\n→ Sim"), "{}", p.texto);
    }

    /// Faz a pergunta e espera ela aceitar resposta.
    fn com_pergunta(json: &str) -> (App, Instant) {
        let mut a = App::default();
        a.mandar("oi".into(), Instant::now());
        pedidos(&mut a);
        chega(&mut a, json);
        let t = Instant::now();
        a.desenhou(t);
        a.passo(t + ESPERA);
        assert!(a.respondivel());
        (a, t + ESPERA)
    }

    #[test]
    fn permissao_so_aceita_uma_das_opcoes() {
        for (digita, envia) in [("1", "1"), ("s", "1"), ("SIM", "1"), ("2", "2"), ("n", "2"), ("não", "2"), ("E", "3"), ("projeto", "4")] {
            let (mut a, t) = com_pergunta(PERMISSAO);
            em(&mut a, t, &format!("{digita}\n"));
            assert_eq!(pedidos(&mut a), [Envia::Answer { id: 7, text: envia.into() }], "{digita}");
        }
        for digita in ["", "0", "5", "ok", "sim, mas cuidado", "1 2", "/sair"] {
            let (mut a, t) = com_pergunta(PERMISSAO);
            em(&mut a, t, &format!("{digita}\n"));
            assert!(pedidos(&mut a).is_empty() && a.pergunta.is_some() && !a.sair, "{digita}");
        }
        // Esc cancela, não libera
        let (mut a, _) = com_pergunta(PERMISSAO);
        tecla(&mut a, KeyCode::Esc);
        assert_eq!(pedidos(&mut a), [Envia::Cancel]);
    }

    #[test]
    fn pergunta_do_modelo_aceita_numero_ou_texto() {
        let q = r#"{"type":"question","id":3,"question":"Qual?","options":["azul","2"]}"#;
        for (digita, envia) in [("1", "1"), ("2", "2"), ("azul", "1"), ("um verde\n", "um verde"), ("/x", "/x")] {
            let (mut a, t) = com_pergunta(q);
            em(&mut a, t, digita);
            assert!(a.menu.is_none());
            em(&mut a, t, "\n");
            assert_eq!(pedidos(&mut a), [Envia::Answer { id: 3, text: envia.into() }], "{digita}");
        }
        let (mut a, _) = com_pergunta(q);
        chega(&mut a, r#"{"type":"question_closed","id":2}"#);
        assert!(a.pergunta.is_some());
        chega(&mut a, r#"{"type":"question_closed","id":3}"#);
        assert!(a.pergunta.is_none() && a.conversa.last().unwrap().texto.ends_with("→ sem resposta"));
    }

    #[test]
    fn responder_rapido_demais_nao_deixa_sobra_na_caixa() {
        let mut a = App::default();
        a.mandar("oi".into(), Instant::now());
        chega(&mut a, PERMISSAO);
        let t = Instant::now();
        a.desenhou(t);
        em(&mut a, t + 100 * MS, "1\n");
        a.passo(t + 600 * MS);
        assert!(a.respondivel());
        em(&mut a, t + 700 * MS, "2\n");
        assert_eq!(a.entrada, "");
    }

    #[test]
    fn o_motor_morre_e_a_conversa_continua() {
        let mut a = App::default();
        a.ligou_motor();
        assert_eq!(a.ligando(), Some("Ligando o motor…"));
        chega(
            &mut a,
            r#"{"type":"state","ready":true,"model":"m","reasoning":"r","mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":"abc"}"#,
        );
        assert_eq!(a.ligando(), None);
        a.mandar("oi".into(), Instant::now());
        chega(&mut a, r#"{"type":"tool_call","id":"1","name":"x","args":"{}"}"#);
        chega(&mut a, PERMISSAO);
        a.motor_acabou("ele foi encerrado pelo sinal 9", Instant::now());
        assert!(a.respondendo(Instant::now()).is_none() && a.pergunta.is_none());
        let u = a.conversa.last().unwrap();
        assert!(u.autor == Autor::Erro && u.texto.contains("sinal 9") && u.texto.contains("Escreva de novo"));
        a.ligou_motor();
        chega(&mut a, r#"{"type":"conversation","items":[{"type":"message","role":"user","text":"repetida"}]}"#);
        assert!(textos(&a).iter().all(|t| t.1 != "repetida"));
        // e quando nem abriu, diz o porquê
        let mut a = App::default();
        a.motor_acabou("Erro: falta configurar", Instant::now());
        assert_eq!(a.conversa[0].texto, "O motor não abriu: Erro: falta configurar");
    }

    #[test]
    fn comando_vai_ao_motor_e_caminho_vai_ao_modelo() {
        let mut a = App::default();
        a.mandar("/undo".into(), Instant::now());
        a.mandar("/nada x".into(), Instant::now()); // quem diz que não existe é o motor
        a.mandar("/mcp:s:p/q a=1".into(), Instant::now());
        let p = pedidos(&mut a);
        assert!(p.iter().all(|p| matches!(p, Envia::Command { .. })) && p.len() == 3, "{p:?}");
        a.mandar("/etc/hosts tem o quê?".into(), Instant::now());
        // uma pasta que existe na raiz: `/tmp`, ou a primeira do caminho deste projeto no Windows
        let raiz = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).components().nth(2).unwrap().as_os_str().to_str().unwrap();
        a.mandar(if cfg!(windows) { format!("/{raiz}") } else { "/tmp".into() }, Instant::now());
        assert!(matches!(&pedidos(&mut a)[..], [Envia::Send { .. }, Envia::Steer { .. }]));
    }

    const LISTA: &str = r#"{"type":"commands","items":[{"name":"/undo","hint":"desfaz"},{"name":"/resume","hint":"","needsArgument":true},
        {"name":"/exemplo","hint":"do usuário"},{"name":"/sair","hint":""},{"name":"/ruim nome","hint":""},
        {"name":"/mcp:tempo:hoje","hint":"a\nb","needsArgument":true,"args":[{"name":"cidade","hint":"obrigatório"}]}]}"#;

    #[test]
    fn os_comandos_do_motor_entram_no_menu() {
        let mut a = App::default();
        chega(&mut a, LISTA);
        let nomes: Vec<String> = a.todos_os_comandos().into_iter().map(|c| c.name).collect();
        assert_eq!(nomes, ["/undo", "/resume", "/exemplo", "/mcp:tempo:hoje", "/ajuda", "/copiar", "/detalhes", "/painel", "/sair"]);
        let enviado = |a: &mut App| {
            pedidos(a).into_iter().map(|p| if let Envia::Command { text, .. } = p { text } else { panic!("{p:?}") }).collect::<Vec<_>>()
        };
        // Enter no menu roda; o que precisa de mais alguma coisa só se completa
        em(&mut a, Instant::now(), "/un\n");
        assert_eq!(enviado(&mut a), ["/undo"]);
        em(&mut a, Instant::now(), "/res\n");
        assert_eq!(a.entrada, "/resume ");
        em(&mut a, Instant::now(), "2\n");
        assert_eq!(enviado(&mut a), ["/resume 2"]);
        em(&mut a, Instant::now(), "/tempo\n");
        assert!(enviado(&mut a).is_empty());
        em(&mut a, Instant::now(), "ci\n");
        assert_eq!(a.entrada, "/mcp:tempo:hoje cidade=");
        em(&mut a, Instant::now(), "Natal\n");
        assert_eq!(enviado(&mut a), ["/mcp:tempo:hoje cidade=Natal"]);
        // um comando do usuário com o nome de um de teste é o dele
        a.mandar("/exemplo".into(), Instant::now());
        assert_eq!(enviado(&mut a), ["/exemplo"]);
    }

    #[test]
    fn a_resposta_do_comando_e_a_espera() {
        let mut a = App::default();
        a.mandar("/compact".into(), Instant::now());
        let Envia::Command { id, .. } = pedidos(&mut a).remove(0) else { panic!() };
        let t = Instant::now();
        assert!(a.comando_rodando(t).is_none()); // se for rápido, nem aparece
        assert_eq!(a.comando_rodando(t + 900 * MS).unwrap().1, "/compact");
        assert!(a.proximo().is_some());
        chega(&mut a, &format!(r#"{{"type":"command_output","id":{id},"text":"\u001b[32mfeito\u001b[0m"}}"#));
        chega(&mut a, &format!(r#"{{"type":"command_end","id":{id}}}"#));
        assert!(a.proximo().is_none());
        let m = a.conversa.last_mut().unwrap();
        assert_eq!((m.autor, m.linhas(40)[0].pedacos[0].texto.as_str()), (Autor::Saida, "feito"));
        // se o motor morrer no meio, não fica rodando para sempre
        a.mandar("/compact".into(), Instant::now());
        a.motor_acabou("", Instant::now());
        assert!(a.proximo().is_none());
    }

    #[test]
    fn abrir_e_desfazer_trocam_a_conversa() {
        let conversa = |id: &str| {
            format!(
                r#"{{"type":"conversation"{id},"items":[{{"type":"message","role":"user","text":"antiga"}},{{"type":"tool","id":"1","name":"ler","args":"{{}}","result":"ok"}},
                {{"type":"note","text":"fim"}},{{"type":"message","role":"assistant","text":"resposta","reasoning":"pensei"}}]}}"#
            )
        };
        use Autor::*;
        let antiga = [(Voce, "antiga"), (Ferramenta, ""), (Nota, "fim"), (Pensamento, "pensei"), (Ia, "resposta")];
        // ao abrir, a mensagem dada na linha de comando fica depois dela
        let mut a = App::default();
        a.mandar("nova".into(), Instant::now());
        chega(&mut a, &conversa(""));
        assert_eq!(textos(&a), [&antiga[..], &[(Voce, "nova")]].concat());
        chega(&mut a, r#"{"type":"turn_end","cancelled":false}"#);
        // por um comando, fica do comando em diante
        a.mandar("/undo".into(), Instant::now());
        chega(&mut a, &conversa(r#","id":1"#));
        assert_eq!(textos(&a), [&antiga[..], &[(Voce, "/undo")]].concat());
        a.mandar("/clear".into(), Instant::now());
        assert!(a.conversa.is_empty());
    }

    #[test]
    fn escolher_o_raciocinio() {
        let estado = |niveis: &str| {
            format!(
                r#"{{"type":"state","ready":true,"model":"m","reasoning":"med","level":"medium","choices":{{"reasoning":[{niveis}],"model":[],"mode":[]}},
                "mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":null}}"#
            )
        };
        let tres = r#"{"value":"none","label":"off"},{"value":"medium","label":"med"},{"value":"max","label":"max"}"#;
        let max = || Envia::Set { what: "reasoning", value: "max".into() };
        let mut a = App::default();
        ctrl(&mut a, 't');
        assert!(a.menu.is_none() && a.aviso().unwrap().contains("motor ligar"));
        chega(&mut a, &estado(r#"{"value":"none","label":"off"}"#));
        ctrl(&mut a, 't');
        assert!(a.menu.is_none() && a.aviso().unwrap().contains("não deixa"));
        chega(&mut a, &estado(tres));

        // abre no atual, e o que estava escrito fica
        a.colar("rascunho\\");
        ctrl(&mut a, 't');
        let m = a.menu.as_ref().unwrap();
        assert_eq!((m.atual, &*m.itens[1].rotulo, &*m.itens[1].dica, &*m.itens[0].dica), (1, "med", "atual", ""));
        a.arquivos(vec!["x".into()]);
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [max()]);
        assert!(a.menu.is_none() && a.entrada == "rascunho\\" && a.conversa.is_empty());

        // Esc sai sem trocar; confirmar o que já vale também não pede nada
        for fim in [KeyCode::Esc, KeyCode::Enter] {
            ctrl(&mut a, 't');
            tecla(&mut a, fim);
            assert!(a.menu.is_none() && pedidos(&mut a).is_empty() && a.entrada == "rascunho\\");
        }
        // escrever fecha a lista
        ctrl(&mut a, 't');
        tecla(&mut a, KeyCode::Char('x'));
        assert!(a.menu.is_none() && a.entrada == "rascunho\\x");

        // pelo comando, a mesma lista; com o nível, vai direto
        tecla(&mut a, KeyCode::Esc);
        (a.entrada, a.cursor) = (String::new(), 0);
        "/reasoning".chars().for_each(|c| tecla(&mut a, KeyCode::Char(c)));
        tecla(&mut a, KeyCode::Enter);
        assert!(a.entrada.is_empty() && a.escolhendo());
        ctrl(&mut a, 't'); // aberta, desce um
        tecla(&mut a, KeyCode::Tab);
        assert_eq!(pedidos(&mut a), [max()]);
        a.mandar("/reasoning max".into(), Instant::now());
        assert!(matches!(&pedidos(&mut a)[..], [Envia::Command { .. }]));

        // uma resposta começou sozinha com a lista aberta
        ctrl(&mut a, 't');
        chega(&mut a, r#"{"type":"turn_start"}"#);
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Enter);
        assert!(a.menu.is_none() && pedidos(&mut a).is_empty() && a.aviso().unwrap().contains("o raciocínio"));
        ctrl(&mut a, 't');
        assert!(a.menu.is_none());
    }

    #[test]
    fn escolher_o_modelo_e_o_modo() {
        let mut a = App::default();
        chega(
            &mut a,
            r#"{"type":"state","ready":true,"model":"m","reasoning":"high","level":"high","choices":{
                "reasoning":[{"value":"none","label":"off"},{"value":"high","label":"high"}],
                "model":[{"value":"m","label":"m"},{"value":"n","label":"n","hint":"perfil: subagentes"}],
                "mode":[{"value":"sistema","label":"sistema"},{"value":"plano","label":"plano","hint":"somente leitura"}]},
                "mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":null}"#,
        );
        let dicas = |a: &App| a.menu.as_ref().unwrap().itens.iter().map(|i| i.dica.clone()).collect::<Vec<_>>();
        let escreve = |a: &mut App, t: &str| {
            t.chars().for_each(|c| tecla(a, KeyCode::Char(c)));
            tecla(a, KeyCode::Enter);
        };
        escreve(&mut a, "/model");
        assert_eq!(dicas(&a), ["atual", "perfil: subagentes"]);
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [Envia::Set { what: "model", value: "n".into() }]);
        escreve(&mut a, "/mode");
        assert_eq!((a.menu.as_ref().unwrap().atual, dicas(&a)), (1, vec!["".into(), "atual · somente leitura".into()]));
        tecla(&mut a, KeyCode::Up);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [Envia::Set { what: "mode", value: "sistema".into() }]);

        // com outra lista aberta: Ctrl+T passa para a do raciocínio, e Shift+Tab fecha e alterna
        escreve(&mut a, "/mode");
        ctrl(&mut a, 't');
        assert_eq!(a.menu.as_ref().unwrap().tipo, Tipo::Escolha(Escolha::Raciocinio));
        tecla(&mut a, KeyCode::BackTab);
        assert!(a.menu.is_none());
        assert_eq!(pedidos(&mut a), [Envia::Cycle { what: "mode" }]);

        // durante uma resposta, /model só mostra qual é, e /mode espera
        chega(&mut a, r#"{"type":"turn_start"}"#);
        escreve(&mut a, "/model");
        assert!(a.menu.is_none() && matches!(&pedidos(&mut a)[..], [Envia::Command { .. }]));
        escreve(&mut a, "/mode");
        assert!(a.menu.is_none() && pedidos(&mut a).is_empty() && a.aviso().unwrap().contains("o modo"));
    }

    #[test]
    fn escolher_a_conversa() {
        let estado = |c: &str| {
            format!(
                r#"{{"type":"state","ready":true,"model":"m","reasoning":"","mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":{c}}}"#
            )
        };
        const SALVAS: &str = r#"{"type":"conversations","items":[{"value":"b2","label":"igual","hint":"hoje"},{"value":"a1","label":"igual\n\u202e","hint":"ontem"}]}"#;
        let mut a = App::default();
        chega(&mut a, &estado(r#""b2""#));
        chega(&mut a, SALVAS); // sem pedir, não abre
        assert!(a.menu.is_none());

        // dois títulos iguais: vai a que foi marcada
        em(&mut a, Instant::now(), "/resume\n");
        assert_eq!(pedidos(&mut a), [Envia::ListConversations]);
        chega(&mut a, SALVAS);
        let m = a.menu.as_ref().unwrap();
        assert_eq!((m.atual, &*m.itens[0].dica, &*m.itens[1].dica), (0, "atual · hoje", "ontem"));
        assert!(!m.itens[1].rotulo.contains(['\n', '\u{202e}']));
        tecla(&mut a, KeyCode::Down);
        tecla(&mut a, KeyCode::Enter);
        assert!(matches!(&pedidos(&mut a)[..], [Envia::Command { text, .. }] if text == "/resume a1"));

        // a atual não se reabre, e quem voltou a digitar não quer mais a lista
        a.mandar("/resume".into(), Instant::now());
        chega(&mut a, SALVAS);
        tecla(&mut a, KeyCode::Enter);
        assert_eq!(pedidos(&mut a), [Envia::ListConversations]);
        a.mandar("/resume".into(), Instant::now());
        tecla(&mut a, KeyCode::Char('x'));
        chega(&mut a, SALVAS);
        assert!(a.menu.is_none() && a.entrada == "x");

        // sem outra para abrir, diz
        for (itens, diz) in [("", "Nenhuma conversa"), (r#"{"value":"b2","label":"x"}"#, "Nenhuma outra")] {
            a.mandar("/resume".into(), Instant::now());
            chega(&mut a, &format!(r#"{{"type":"conversations","items":[{itens}]}}"#));
            assert!(a.menu.is_none() && a.aviso().unwrap().contains(diz));
        }
        // uma só, mas não é a atual
        chega(&mut a, &estado("null"));
        a.mandar("/resume".into(), Instant::now());
        chega(&mut a, r#"{"type":"conversations","items":[{"value":"b2","label":"x"}]}"#);
        assert!(a.menu.is_some());
        tecla(&mut a, KeyCode::Esc);

        pedidos(&mut a);
        chega(&mut a, r#"{"type":"turn_start"}"#);
        a.mandar("/resume".into(), Instant::now());
        assert!(pedidos(&mut a).is_empty() && a.aviso().unwrap().contains("trocar a conversa"));
    }

    #[test]
    fn trocar_modo() {
        let mut a = App::default();
        tecla(&mut a, KeyCode::BackTab);
        assert_eq!(pedidos(&mut a), [Envia::Cycle { what: "mode" }]);
        a.mandar("oi".into(), Instant::now());
        pedidos(&mut a);
        tecla(&mut a, KeyCode::BackTab);
        assert!(pedidos(&mut a).is_empty() && a.aviso().unwrap().contains("o modo"));
        ctrl(&mut a, 'l'); // no meio da resposta, só repinta
        assert_eq!(a.conversa.len(), 1);
    }

    #[test]
    fn a_pergunta_fecha_o_painel() {
        let mut a = App::default();
        a.mandar("/painel".into(), Instant::now());
        assert_eq!(a.painel_aberto, Some(0));
        tecla(&mut a, KeyCode::Esc);
        assert!(a.painel_aberto.is_none());
        a.mandar("/painel".into(), Instant::now());
        chega(&mut a, PERMISSAO);
        assert!(a.painel_aberto.is_none());
    }

    #[test]
    fn outra_tecla_desarma_o_sair() {
        let mut a = App::default();
        ctrl(&mut a, 'c');
        tecla(&mut a, KeyCode::Left);
        ctrl(&mut a, 'c');
        assert!(!a.sair);
    }
}
