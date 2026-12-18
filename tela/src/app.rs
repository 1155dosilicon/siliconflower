//! Estado da tela e teclas. A conversa ainda é falsa: o motor entra na etapa 4.
use crate::texto::{limpar, quebrar};
use crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use std::ops::Range;
use std::time::{Duration, Instant};
use unicode_segmentation::UnicodeSegmentation;

const PASSO: Duration = Duration::from_millis(33);
const AVISO_DURA: Duration = Duration::from_secs(3);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Autor {
    Voce,
    Ia,
    Nota,
}

pub struct Mensagem {
    pub autor: Autor,
    pub texto: String,
    quebra: Option<(u16, Vec<Range<usize>>)>,
}

impl Mensagem {
    fn nova(autor: Autor, texto: impl Into<String>) -> Self {
        Mensagem { autor, texto: texto.into(), quebra: None }
    }

    /// Linhas nesta largura; só recalcula quando o texto ou a largura muda.
    pub fn linhas(&mut self, largura: u16) -> &[Range<usize>] {
        if self.quebra.as_ref().is_none_or(|(w, _)| *w != largura) {
            self.quebra = Some((largura, quebrar(&self.texto, largura)));
        }
        &self.quebra.as_ref().unwrap().1
    }
}

struct Resposta {
    falta: String,
    inicio: Instant,
    proximo: Instant,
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
        [self.resposta.as_ref().map(|r| r.proximo), self.aviso.as_ref().map(|a| a.1)].into_iter().flatten().min()
    }

    /// O tempo passou. Devolve se algo mudou.
    pub fn passo(&mut self, agora: Instant) -> bool {
        let mut mudou = false;
        if self.aviso.as_ref().is_some_and(|a| agora >= a.1) {
            self.aviso = None;
            mudou = true;
        }
        if let Some(r) = self.resposta.as_mut().filter(|r| agora >= r.proximo) {
            r.proximo = agora + PASSO;
            let n = r.falta.grapheme_indices(true).nth(12).map_or(r.falta.len(), |(i, _)| i);
            let m = self.conversa.last_mut().expect("a resposta tem mensagem");
            m.texto.extend(r.falta.drain(..n));
            m.quebra = None;
            if r.falta.is_empty() {
                self.resposta = None;
            }
            mudou = true;
        }
        mudou
    }

    pub fn colar(&mut self, s: &str) {
        self.inserir(&limpar(s));
    }

    fn inserir(&mut self, s: &str) {
        self.entrada.insert_str(self.cursor, s);
        self.cursor += s.len();
    }

    fn antes(&self) -> usize {
        self.entrada[..self.cursor].grapheme_indices(true).next_back().map_or(0, |(i, _)| i)
    }

    fn depois(&self) -> usize {
        self.entrada[self.cursor..].graphemes(true).next().map_or(self.cursor, |g| self.cursor + g.len())
    }

    fn apagar(&mut self, r: Range<usize>) {
        self.cursor = r.start;
        self.entrada.drain(r);
    }

    pub fn tecla(&mut self, k: KeyEvent, agora: Instant) {
        let ctrl = k.modifiers.contains(KeyModifiers::CONTROL);
        match k.code {
            KeyCode::Char('c') if ctrl => return self.ctrl_c(agora),
            KeyCode::Char('d') if ctrl && self.entrada.is_empty() => self.sair = true,
            KeyCode::Char('a') if ctrl => self.cursor = 0,
            KeyCode::Char('e') if ctrl => self.cursor = self.entrada.len(),
            KeyCode::Char('u') if ctrl => self.apagar(0..self.cursor),
            KeyCode::Char('w') if ctrl => {
                let antes = self.entrada[..self.cursor].trim_end();
                let ini = antes.rfind(char::is_whitespace).map_or(0, |i| i + antes[i..].chars().next().unwrap().len_utf8());
                self.apagar(ini..self.cursor);
            }
            KeyCode::Char(c) if !ctrl && !k.modifiers.contains(KeyModifiers::ALT) => self.inserir(c.encode_utf8(&mut [0; 4])),
            KeyCode::Backspace => self.apagar(self.antes()..self.cursor),
            KeyCode::Delete => self.apagar(self.cursor..self.depois()),
            KeyCode::Left => self.cursor = self.antes(),
            KeyCode::Right => self.cursor = self.depois(),
            KeyCode::Home => self.cursor = 0,
            KeyCode::End => self.cursor = self.entrada.len(),
            KeyCode::Esc => {
                self.cancelar();
            }
            KeyCode::Enter => self.enviar(agora),
            _ => {}
        }
        self.aviso = None;
    }

    fn ctrl_c(&mut self, agora: Instant) {
        if self.cancelar() {
            return;
        }
        if !self.entrada.is_empty() {
            self.entrada.clear();
            self.cursor = 0;
            self.aviso = None;
        } else if self.aviso.is_some() {
            self.sair = true;
        } else {
            self.aviso = Some(("Ctrl+C de novo para sair".into(), agora + AVISO_DURA));
        }
    }

    fn cancelar(&mut self) -> bool {
        let havia = self.resposta.take().is_some();
        if havia {
            if self.conversa.last().is_some_and(|m| m.texto.is_empty()) {
                self.conversa.pop();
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
        self.mandar(texto, agora);
    }

    pub fn mandar(&mut self, texto: String, agora: Instant) {
        let falta = match texto.as_str() {
            "/sair" | "/exit" => {
                self.sair = true;
                return;
            }
            "/longa" => resposta_longa(),
            t if t.starts_with('/') => {
                let nota = format!("{t}: ainda não existe. Nesta etapa só há /longa e /sair.");
                self.conversa.push(Mensagem::nova(Autor::Nota, nota));
                return;
            }
            _ => CURTA.to_string(),
        };
        self.conversa.push(Mensagem::nova(Autor::Voce, texto));
        self.conversa.push(Mensagem::nova(Autor::Ia, ""));
        self.resposta = Some(Resposta { falta, inicio: agora, proximo: agora });
    }
}

const CURTA: &str = "Esta é uma resposta de mentira, só para testar a tela. O motor de verdade entra na etapa 4.\n\n\
Ela tem acentos (ação, você, pêssego), emoji 🌸 🚀 👩‍💻 e uma palavra que não cabe em janela estreita: \
anticonstitucionalissimamente.\n\nDigite /longa para ver uma resposta comprida.";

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
    fn outra_tecla_desarma_o_sair() {
        let mut a = App::default();
        ctrl(&mut a, 'c');
        tecla(&mut a, KeyCode::Left);
        ctrl(&mut a, 'c');
        assert!(!a.sair);
    }
}
