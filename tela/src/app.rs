//! Estado da tela, teclas e o que chega do motor.
use crate::ferramenta::Ferramenta;
use crate::linha::{Linha, copiar, dobrar, recorte};
use crate::markdown;
use crate::menu::{self, Menu};
use crate::motor::{Atalho, Envia, Estado, Recebe};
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

pub const COMANDOS: [(&str, &str); 7] = [
    ("/ajuda", "teclas e mouse"),
    ("/arquivo", "mostra um arquivo como se fosse uma resposta"),
    ("/copiar", "copia a última resposta; /copiar codigo, só o último código"),
    ("/detalhes", "mostra ou esconde tudo o que as ferramentas fizeram"),
    ("/exemplo", "exemplos da conversa"),
    ("/longa", "uma resposta comprida"),
    ("/sair", "encerra"),
];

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
}

pub struct Mensagem {
    pub autor: Autor,
    pub texto: String,
    chegando: bool,
    detalhes: bool,
    ferramenta: Option<Box<Ferramenta>>,
    prontas: Option<(u16, Vec<Linha>)>,
}

impl Mensagem {
    pub fn nova(autor: Autor, texto: impl Into<String>) -> Self {
        Mensagem { autor, texto: texto.into(), chegando: false, detalhes: false, ferramenta: None, prontas: None }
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
    pulso: Instant,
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
    /// Mensagem em que o texto do motor está entrando, e se a próxima parte já é outra.
    atual: Option<usize>,
    atual_fechada: bool,
    pub pergunta: Option<Pergunta>,
    /// O que o motor diz de si; sem valor até ele falar.
    pub motor: Option<Estado>,
    motor_ligado: bool,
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
    pub pedidos: Vec<Pedido>,
    pub menu: Option<Menu>,
    /// Entrada em que o menu foi fechado com Esc: não reabre até ela mudar.
    menu_fechado: Option<(String, usize)>,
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
        let pulso = self.turno.as_ref().map(|t| t.pulso);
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
        if let Some(t) = self.turno.as_mut().filter(|t| agora >= t.pulso) {
            t.pulso = agora + PULSO;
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
        self.selecao = None; // senão o próximo Ctrl+C ainda seria dela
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
        self.atualizar_menu();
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
        self.menu = if fechado { None } else { menu::abrir(&self.entrada, self.cursor, &COMANDOS, &self.arquivos) };
        // a lista de arquivos é pedida quando se escreve `@`, e de novo se já tem um tempo
        let palavra = self.entrada[..self.cursor].rsplit([' ', '\n']).next().unwrap_or("");
        if palavra.starts_with('@') && self.arquivos_em.is_none_or(|t| t.elapsed() > Duration::from_secs(10)) {
            self.arquivos_em = Some(Instant::now());
            self.pedidos.push(Pedido::ListarArquivos);
        }
    }

    fn fechar_menu(&mut self) {
        self.menu = None;
        self.menu_fechado = Some((self.entrada.clone(), self.cursor));
    }

    /// Troca o que foi digitado pela sugestão. Devolve se mudou algo além do espaço do fim.
    fn aceitar(&mut self) -> bool {
        let Some(m) = self.menu.take() else { return false };
        let i = &m.itens[m.atual];
        let novo = if m.comando { i.rotulo.clone() } else { format!("@{}", i.rotulo) };
        let mudou = self.entrada[m.troca.clone()] != novo;
        self.entrada.replace_range(m.troca.clone(), &novo);
        self.cursor = m.troca.start + novo.len();
        if !self.entrada[self.cursor..].starts_with(' ') {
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
        let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
        let alt = k.modifiers.contains(KeyModifiers::ALT);
        if ctrl && k.code == KeyCode::Char('c') {
            return self.ctrl_c(agora);
        }
        if self.pergunta.as_ref().and_then(|p| p.armada.as_ref()).is_some_and(|(t, ..)| agora < *t) && k.code != KeyCode::Esc {
            return; // tecla de antes de a pergunta aceitar resposta, que só agora foi lida
        }
        self.mexeu(agora);
        self.selecao = None;
        self.aviso = None;
        let (antes, cursor) = (self.entrada.len(), self.cursor);
        let mut lembrou = false;
        match k.code {
            KeyCode::Char('v') if ctrl => self.pedidos.push(Pedido::Colar(Area::Copia)),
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
            KeyCode::Tab => {
                self.aceitar();
            }
            KeyCode::Esc if self.menu.is_some() => self.fechar_menu(),
            KeyCode::Esc => {
                self.cancelar();
                self.pedir_cancelamento(); // insistir também vale
            }
            KeyCode::Enter => self.enter(!k.modifiers.is_empty(), agora),
            KeyCode::PageUp => self.rolar(self.pagina(), false),
            KeyCode::PageDown => self.rolar(self.pagina(), true),
            _ => {}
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
            let comando = m.comando;
            // arquivo: o Enter escolhe, e a mensagem continua; se já estava escrito, envia
            if self.aceitar() && !comando {
                return;
            }
        }
        self.enviar(agora);
    }

    fn pagina(&self) -> usize {
        (self.lugar.conversa.height as usize).saturating_sub(2).max(1)
    }

    fn rolar(&mut self, passo: usize, desce: bool) {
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
            MouseEventKind::Down(MouseButton::Right) => self.pedidos.push(Pedido::Colar(Area::Copia)),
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
            let falsa = ["/exemplo", "/longa", "/arquivo"].iter().any(|c| self.entrada.trim_start().starts_with(c));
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
        let (comando, resto) = texto.split_once(' ').unwrap_or((&texto, ""));
        let (falta, ritmo) = match (comando, resto.trim()) {
            ("/sair" | "/exit", _) => {
                self.sair = true;
                return;
            }
            ("/ajuda", _) => return self.nota(AJUDA.into()),
            ("/copiar", o) => return self.comando_copiar(o, agora),
            ("/detalhes", _) => return self.trocar_detalhes(agora),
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
            (c, _) if c.starts_with('/') && !c[1..].contains('/') && !std::path::Path::new(c).exists() => {
                return self.nota(format!("{c}: ainda não existe nesta tela (os comandos chegam na etapa 5). Escreva / para ver os que há."));
            }
            _ => return self.ao_motor(texto, agora),
        };
        self.por(Mensagem::nova(Autor::Voce, texto));
        self.por(Mensagem { chegando: true, ..Mensagem::nova(Autor::Ia, "") });
        self.resposta = Some(Resposta { falta, ritmo, inicio: agora, proximo: agora });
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
    }

    fn ao_motor(&mut self, texto: String, agora: Instant) {
        self.por(Mensagem::nova(Autor::Voce, texto.clone()));
        if self.turno.is_some() {
            return self.pedir(Envia::Steer { text: texto });
        }
        let files = std::mem::take(&mut self.anexos).into_iter().filter(|a| texto.contains(&a.nome)).map(|a| a.caminho).collect();
        self.comecar(agora);
        self.pedir(Envia::Send { text: texto, files });
    }

    fn comecar(&mut self, agora: Instant) {
        if self.turno.is_none() {
            self.turno = Some(Turno { inicio: agora, pulso: agora + PULSO, cancelando: false, fazendo: "Respondendo".into() });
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
            Recebe::Outra => {}
        }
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
    }

    /// Conversa a retomar quando o motor é ligado de novo.
    pub fn conversa_aberta(&self) -> Option<String> {
        self.motor.as_ref().and_then(|m| m.conversation.clone())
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
        self.topo = None; // ela tem de ser vista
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
  Enter envia. Alt+Enter, Ctrl+J ou \\ no fim e Enter: linha nova.
  Durante uma resposta, o que você envia ajusta o que está sendo feito.
  / no começo abre os comandos, @ abre os arquivos. Setas escolhem, Tab completa, Esc fecha.
  Seta para cima traz o que você já enviou.
  Ctrl+setas pulam palavra. Ctrl+W, Ctrl+U e Ctrl+K apagam.

Rolar
  Rodinha, PgUp e PgDn, ou arraste a barrinha da direita.

Copiar e colar
  Arraste o mouse: o que fica marcado já está copiado. Dois cliques pegam a palavra, três a linha.
  /copiar copia a última resposta inteira; /copiar codigo, só o último código.
  Ctrl+V ou botão direito colam. Imagem copiada vira anexo.
  Com Shift apertado, o mouse volta a ser o do terminal.

Perguntas e permissões
  Escreva o número da opção e Enter. A pergunta só aceita resposta depois que você para de digitar.

Ferramentas
  Cada uma ocupa uma linha. /detalhes mostra ou esconde tudo o que elas fizeram.

Parar
  Esc ou Ctrl+C cancela a resposta. Ctrl+C duas vezes ou Ctrl+D sai.";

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
        digitar(&mut a, "/ex");
        assert_eq!(a.menu.as_ref().unwrap().itens[0].rotulo, "/exemplo");
        tecla(&mut a, KeyCode::Esc);
        assert!(a.menu.is_none());
        digitar(&mut a, "e");
        tecla(&mut a, KeyCode::Tab);
        assert_eq!(a.entrada, "/exemplo ");
        ctrl(&mut a, 'u');
        digitar(&mut a, "/exe");
        tecla(&mut a, KeyCode::Enter);
        assert!(a.conversa[0].texto.contains("3. tabelas"));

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
        chega(&mut a, r#"{"type":"state","ready":true,"model":"m","reasoning":"r","mode":"plano","agent":null,"bypass":false,"tokens":"1","conversation":"abc"}"#);
        assert_eq!(a.ligando(), None);
        a.mandar("oi".into(), Instant::now());
        chega(&mut a, r#"{"type":"tool_call","id":"1","name":"x","args":"{}"}"#);
        chega(&mut a, PERMISSAO);
        a.motor_acabou("ele foi encerrado pelo sinal 9", Instant::now());
        assert!(a.respondendo(Instant::now()).is_none() && a.pergunta.is_none());
        let u = a.conversa.last().unwrap();
        assert!(u.autor == Autor::Erro && u.texto.contains("sinal 9") && u.texto.contains("Escreva de novo"));
        assert_eq!(a.conversa_aberta().as_deref(), Some("abc"));
        // e quando nem abriu, diz o porquê
        let mut a = App::default();
        a.motor_acabou("Erro: falta configurar", Instant::now());
        assert_eq!(a.conversa[0].texto, "O motor não abriu: Erro: falta configurar");
    }

    #[test]
    fn comando_que_nao_existe_nao_vai_ao_modelo_mas_caminho_vai() {
        let mut a = App::default();
        a.mandar("/undo".into(), Instant::now());
        assert!(a.pedidos.is_empty() && a.conversa[0].texto.contains("etapa 5"));
        a.mandar("/etc/hosts tem o quê?".into(), Instant::now());
        assert_eq!(pedidos(&mut a).len(), 1);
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
