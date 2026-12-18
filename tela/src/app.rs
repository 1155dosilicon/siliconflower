//! Estado da tela e teclas. A conversa ainda é falsa: o motor entra na etapa 4.
use crate::linha::{Linha, copiar, dobrar, recorte};
use crate::markdown;
use crate::menu::{self, Menu};
use crate::tema::{TEXTO, TEXTO_FRACO};
use crate::texto::{limpar, quebrar};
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

pub const COMANDOS: [(&str, &str); 6] = [
    ("/ajuda", "teclas e mouse"),
    ("/arquivo", "mostra um arquivo como se fosse uma resposta"),
    ("/copiar", "copia a última resposta; /copiar codigo, só o último código"),
    ("/exemplo", "exemplos da conversa"),
    ("/longa", "uma resposta comprida"),
    ("/sair", "encerra"),
];

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Autor {
    Voce,
    Ia,
    Nota,
}

pub struct Mensagem {
    pub autor: Autor,
    pub texto: String,
    chegando: bool,
    prontas: Option<(u16, Vec<Linha>)>,
}

impl Mensagem {
    pub fn nova(autor: Autor, texto: impl Into<String>) -> Self {
        Mensagem { autor, texto: texto.into(), chegando: false, prontas: None }
    }

    /// Linhas nesta largura; só recalcula quando o texto ou a largura muda.
    pub fn linhas(&mut self, largura: u16) -> &[Linha] {
        if self.prontas.as_ref().is_none_or(|(w, _)| *w != largura) {
            let simples = |st: Style| dobrar(&[(self.texto.clone(), st)], largura as usize);
            let linhas = match self.autor {
                Autor::Ia => markdown::montar(&self.texto, largura, self.chegando),
                Autor::Voce => simples(Style::new().fg(TEXTO).add_modifier(Modifier::BOLD)),
                Autor::Nota => simples(Style::new().fg(TEXTO_FRACO)),
            };
            self.prontas = Some((largura, linhas));
        }
        &self.prontas.as_ref().unwrap().1
    }
}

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

    /// Há quanto tempo a resposta de agora está chegando.
    pub fn respondendo(&self, agora: Instant) -> Option<Duration> {
        self.resposta.as_ref().map(|r| agora.saturating_duration_since(r.inicio))
    }

    /// Quando a tela precisa acordar sozinha. Parada, ela não acorda nunca.
    pub fn proximo(&self) -> Option<Instant> {
        [self.resposta.as_ref().map(|r| r.proximo), self.aviso.as_ref().map(|a| a.1), self.puxar].into_iter().flatten().min()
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
                if !self.mudar_de_linha(desce) {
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
            return;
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

    fn cancelar(&mut self) -> bool {
        let havia = self.resposta.take().is_some();
        if havia {
            if self.conversa.last().is_some_and(|m| m.texto.is_empty()) {
                self.conversa.pop();
            } else if let Some(m) = self.conversa.last_mut() {
                (m.chegando, m.prontas) = (false, None);
            }
            self.conversa.push(Mensagem::nova(Autor::Nota, "Resposta cancelada."));
        }
        havia
    }

    fn enviar(&mut self, agora: Instant) {
        // com uma resposta chegando, o texto fica na caixa (ajustar no meio é a etapa 4)
        if self.resposta.is_some() || self.entrada.trim().is_empty() {
            return;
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
            (c, _) if c.starts_with('/') => {
                return self.nota(format!("{c}: ainda não existe. Escreva / para ver os que há."));
            }
            _ => (CURTA.to_string(), 12),
        };
        // o motor (etapa 4) recebe os arquivos; por enquanto a resposta só diz que chegaram
        let usados: Vec<String> = std::mem::take(&mut self.anexos)
            .into_iter()
            .filter(|a| texto.contains(&a.nome))
            .map(|a| format!("- {}: `{}`\n", a.nome.trim_matches(['[', ']']), a.caminho.display()))
            .collect();
        let falta = if usados.is_empty() { falta } else { format!("Recebi:\n\n{}\n{falta}", usados.concat()) };
        self.conversa.push(Mensagem::nova(Autor::Voce, texto));
        self.conversa.push(Mensagem { chegando: true, ..Mensagem::nova(Autor::Ia, "") });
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
        self.conversa.push(Mensagem::nova(Autor::Nota, t));
    }
}

fn largura(s: &str) -> usize {
    unicode_width::UnicodeWidthStr::width(s)
}

const AJUDA: &str = "\
Escrever
  Enter envia. Alt+Enter, Ctrl+J ou \\ no fim e Enter: linha nova.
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

const CURTA: &str = "Esta é uma resposta de mentira, só para testar a tela. O motor de verdade entra na etapa 4.\n\n\
Ela tem acentos (ação, você, pêssego), emoji 🌸 🚀 👩‍💻 e uma palavra que não cabe em janela estreita: \
anticonstitucionalissimamente.\n\nDigite `/exemplo` para ver os exemplos da conversa bonita.";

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
        digitar(&mut a, "oi");
        tecla(&mut a, KeyCode::Enter);
        while let Some(t) = a.proximo() {
            a.passo(t);
        }
        assert_eq!(a.conversa.len(), 2);
        assert_eq!(a.conversa[1].texto, CURTA);
    }

    #[test]
    fn ctrl_c_cancela_depois_limpa_depois_sai() {
        let mut a = App::default();
        digitar(&mut a, "oi");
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
        let r = &a.resposta.as_ref().unwrap().falta;
        assert!(r.contains("imagem-1.png") && !r.contains("imagem-2.png"), "{r}");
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

    #[test]
    fn outra_tecla_desarma_o_sair() {
        let mut a = App::default();
        ctrl(&mut a, 'c');
        tecla(&mut a, KeyCode::Left);
        ctrl(&mut a, 'c');
        assert!(!a.sair);
    }
}
