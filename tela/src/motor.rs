//! O motor (`siliconflower bridge`): um processo filho que conversa por JSON, uma
//! mensagem por linha. As mensagens estão descritas em `src/bridge.ts`.
//!
//! Entre os dois fica um processo pequeno que cuida do motor: se ele for morto, os
//! comandos que estava rodando sobrariam soltos; se a tela for morta, o motor tem
//! um prazo para salvar e sair.
use crate::painel::Painel;
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

pub use crate::so::motor::cuidar;

const VAR_MOTOR: &str = "SILICONFLOWER_ENGINE";
pub const ARG_CUIDA: &str = "--cuida-do-motor";
/// Uma linha maior que isso não é do motor: algo quebrou.
const LINHA_MAX: u64 = 64 << 20;
/// O motor leva até 5 s para salvar e fechar; depois disto ele é morto.
pub const PRAZO_DO_MOTOR: Duration = Duration::from_secs(8);

#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Envia {
    Send { text: String, files: Vec<PathBuf> },
    Steer { text: String },
    Cancel,
    Answer { id: u64, text: String },
    Command { id: u64, text: String, files: Vec<PathBuf>, columns: u16 },
    Cycle { what: &'static str },
    Set { what: &'static str, value: String },
    ListConversations,
}

/// Um comando que o motor (ou a tela) oferece.
#[derive(Deserialize, Debug, Clone, Default)]
pub struct Comando {
    pub name: String,
    pub hint: String,
    /// Sem argumento não serve: escolher no menu ainda não envia.
    #[serde(default, rename = "needsArgument")]
    pub precisa: bool,
    /// Argumentos que se completam como `nome=`.
    #[serde(default)]
    pub args: Vec<Argumento>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Argumento {
    pub name: String,
    pub hint: String,
}

/// Parte de uma conversa salva.
#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Item {
    Message {
        role: String,
        text: String,
        reasoning: Option<String>,
    },
    Note {
        text: String,
    },
    Tool {
        id: String,
        name: String,
        args: String,
        result: Option<String>,
        #[serde(default, rename = "isError")]
        is_error: bool,
        diff: Option<String>,
    },
}

/// Um valor das listas de escolher.
#[derive(Deserialize, Debug, Clone)]
pub struct Opcao {
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub hint: String,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct Opcoes {
    /// Os níveis que o modelo aceita.
    pub reasoning: Vec<Opcao>,
    pub model: Vec<Opcao>,
    pub mode: Vec<Opcao>,
}

#[derive(Deserialize, Debug, Clone, Default)]
pub struct Estado {
    pub ready: bool,
    pub model: String,
    pub reasoning: String,
    /// Como o `/reasoning` aceita; `reasoning` é como se mostra.
    #[serde(default)]
    pub level: String,
    #[serde(default)]
    pub choices: Box<Opcoes>,
    pub mode: String,
    pub agent: Option<String>,
    pub bypass: bool,
    pub tokens: String,
    pub conversation: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Atalho {
    pub key: String,
    pub value: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Recebe {
    State(Estado),
    Question {
        id: u64,
        question: String,
        #[serde(default)]
        options: Vec<String>,
        #[serde(default)]
        shortcuts: Vec<Atalho>,
    },
    QuestionClosed {
        id: u64,
    },
    TurnStart,
    TurnEnd {
        cancelled: bool,
    },
    ResponseEnd,
    Thinking {
        text: String,
    },
    Text {
        text: String,
    },
    ToolCall {
        id: String,
        name: String,
        args: String,
    },
    ToolOutput {
        name: String,
        text: String,
    },
    ToolProgress {
        name: String,
        progress: f64,
        total: Option<f64>,
        message: Option<String>,
    },
    ToolResult {
        id: String,
        result: String,
        #[serde(rename = "isError")]
        is_error: bool,
        diff: Option<String>,
    },
    Retry {
        message: String,
    },
    Compact {
        dropped: u64,
    },
    Error {
        message: String,
    },
    Note {
        text: String,
    },
    Commands {
        items: Vec<Comando>,
    },
    /// As salvas, da mais nova para a mais antiga.
    Conversations {
        items: Vec<Opcao>,
    },
    CommandOutput {
        id: u64,
        text: String,
        diff: Option<String>,
    },
    CommandEnd {
        id: u64,
    },
    Conversation {
        id: Option<u64>,
        items: Vec<Item>,
    },
    Panel(Painel),
    #[serde(other)]
    Outra,
}

pub enum DoMotor {
    Chegou(Recebe),
    /// Acabou, com o que ele disse ao sair.
    Acabou(String),
}

pub struct Motor {
    fila: Sender<Envia>,
    fim: Receiver<()>,
}

/// Quem abre a tela diz onde está o motor: é o próprio `siliconflower` (`src/screen.ts`).
pub fn programa() -> Option<PathBuf> {
    std::env::var_os(VAR_MOTOR).map(PathBuf::from)
}

/// As opções do motor: as de quem abriu a tela e, se ele está sendo religado, a
/// conversa e as escolhas que estavam valendo (o modo plano não pode se perder).
pub fn opcoes(dadas: &[String], antes: Option<&Estado>) -> Vec<String> {
    let mut v = dadas.to_vec();
    let Some(e) = antes else {
        v.push("bridge".into());
        return v;
    };
    v.retain(|a| a != "--continue");
    if let Some(i) = v.iter().position(|a| a == "--resume") {
        v.drain(i..i + 2);
    }
    if let Some(c) = &e.conversation {
        v.extend(["--resume".into(), c.clone()]);
    }
    let escolhas = serde_json::json!({ "model": e.model, "level": e.level, "mode": e.mode, "agent": e.agent, "bypass": e.bypass });
    v.extend(["bridge".into(), "--restore".into(), escolhas.to_string()]);
    v
}

impl Motor {
    /// `avisar` é chamada de outra linha de execução, na ordem em que o motor fala.
    pub fn ligar(opcoes: &[String], avisar: impl Fn(DoMotor) + Send + 'static) -> std::io::Result<Motor> {
        let mut cmd = crate::so::motor::comando()?;
        cmd.arg(programa().unwrap_or_default()).args(opcoes);
        cmd.env_remove(VAR_MOTOR); // não interessa aos comandos que o modelo rodar
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut filho = cmd.spawn()?;
        let (mut entrada, saida, erros) = (filho.stdin.take().unwrap(), filho.stdout.take().unwrap(), filho.stderr.take().unwrap());

        let (fila, rx) = channel::<Envia>();
        std::thread::spawn(move || {
            for m in rx {
                let mut l = serde_json::to_string(&m).expect("a mensagem vira JSON");
                l.push('\n');
                if entrada.write_all(l.as_bytes()).is_err() {
                    return; // o motor acabou; quem lê a saída dele avisa
                }
            }
        });
        let (tx_erro, rx_erro) = channel();
        std::thread::spawn(move || {
            let _ = tx_erro.send(ultimas(erros));
        });
        let (tx_fim, fim) = channel();
        std::thread::spawn(move || {
            let mut r = BufReader::new(saida);
            let mut l = Vec::new();
            loop {
                l.clear();
                match r.by_ref().take(LINHA_MAX).read_until(b'\n', &mut l) {
                    Ok(_) if l.ends_with(b"\n") => {}
                    _ => break,
                }
                // o que não for mensagem é ignorado
                if let Ok(m) = serde_json::from_slice(&l) {
                    avisar(DoMotor::Chegou(m));
                }
            }
            drop(r);
            let status = filho.wait();
            let disse = rx_erro.recv_timeout(Duration::from_millis(500)).unwrap_or_default();
            avisar(DoMotor::Acabou(motivo(status.ok(), &disse)));
            let _ = tx_fim.send(());
        });
        Ok(Motor { fila, fim })
    }

    pub fn enviar(&self, m: Envia) {
        let _ = self.fila.send(m);
    }

    /// Fecha o canal, que é como o motor sabe que é hora de salvar e sair, e espera.
    pub fn encerrar(self, demorou: impl FnOnce()) {
        drop(self.fila);
        if self.fim.recv_timeout(Duration::from_millis(700)).is_err() {
            demorou();
            let _ = self.fim.recv_timeout(PRAZO_DO_MOTOR + Duration::from_secs(5));
        }
    }
}

/// O fim do que foi escrito, sem guardar o resto.
fn ultimas(mut r: impl Read) -> String {
    let (mut tudo, mut parte) = (Vec::new(), [0; 4096]);
    while let Ok(n @ 1..) = r.read(&mut parte) {
        tudo.extend_from_slice(&parte[..n]);
        let sobra = tudo.len().saturating_sub(4096);
        tudo.drain(..sobra);
    }
    crate::texto::limpar(&String::from_utf8_lossy(&tudo))
}

fn motivo(status: Option<ExitStatus>, disse: &str) -> String {
    let linhas: Vec<&str> = disse.lines().map(str::trim_end).filter(|l| !l.trim().is_empty()).collect();
    let fim = linhas[linhas.len().saturating_sub(4)..].join("\n");
    if !fim.is_empty() {
        return fim;
    }
    match status.and_then(crate::so::motor::codigo) {
        Some(0) | None => String::new(),
        Some(c @ 129..) if cfg!(unix) => format!("ele foi encerrado pelo sinal {}", c - 128),
        Some(c) => format!("código de saída {c}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mensagens_nos_dois_sentidos() {
        let m = Envia::Send { text: "a\nção".into(), files: vec!["/x.png".into()] };
        assert_eq!(serde_json::to_string(&m).unwrap(), r#"{"type":"send","text":"a\nção","files":["/x.png"]}"#);
        assert_eq!(serde_json::to_string(&Envia::Cancel).unwrap(), r#"{"type":"cancel"}"#);
        let m = Envia::Set { what: "reasoning", value: "max".into() };
        assert_eq!(serde_json::to_string(&m).unwrap(), r#"{"type":"set","what":"reasoning","value":"max"}"#);
        let ler = |s: &str| serde_json::from_str::<Recebe>(s).unwrap();
        assert!(matches!(ler(r#"{"type":"question","id":3,"question":"?"}"#), Recebe::Question { id: 3, .. }));
        assert!(matches!(
            ler(r#"{"type":"tool_result","id":"a","name":"b","result":"c","isError":true}"#),
            Recebe::ToolResult { is_error: true, diff: None, .. }
        ));
        assert!(matches!(ler(r#"{"type":"novidade","x":1}"#), Recebe::Outra));
        let e = r#"{"type":"state","ready":true,"model":"m","reasoning":"high","mode":"plano","agent":null,"bypass":false,"tokens":"1.2K","conversation":null}"#;
        assert!(matches!(ler(e), Recebe::State(Estado { ready: true, .. })));
    }

    #[test]
    fn religar_mantem_a_conversa_e_o_que_estava_valendo() {
        let dadas = ["--resume", "velha", "--model", "x", "--bypass-permissions"].map(String::from);
        assert_eq!(opcoes(&dadas, None).last().unwrap(), "bridge");
        let e = Estado {
            model: "y".into(),
            level: "high".into(),
            mode: "plano".into(),
            conversation: Some("abc".into()),
            ..Default::default()
        };
        let v = opcoes(&dadas, Some(&e));
        assert_eq!(v[..7], ["--model", "x", "--bypass-permissions", "--resume", "abc", "bridge", "--restore"]);
        let r: serde_json::Value = serde_json::from_str(&v[7]).unwrap();
        assert_eq!((&r["mode"], &r["bypass"], &r["level"]), (&"plano".into(), &false.into(), &"high".into()));
    }

    #[test]
    fn o_motivo_e_o_que_o_motor_disse() {
        #[cfg(unix)]
        use std::os::unix::process::ExitStatusExt;
        #[cfg(windows)]
        use std::os::windows::process::ExitStatusExt;
        let saiu = |codigo| ExitStatus::from_raw(if cfg!(unix) { codigo << 8 } else { codigo });
        #[cfg(unix)]
        assert_eq!(motivo(Some(ExitStatus::from_raw(9)), ""), "ele foi encerrado pelo sinal 9");
        assert_eq!(motivo(Some(saiu(137)), ""), if cfg!(unix) { "ele foi encerrado pelo sinal 9" } else { "código de saída 137" });
        assert_eq!(motivo(Some(saiu(1)), "Erro: falta configurar\n\n"), "Erro: falta configurar");
        assert_eq!(motivo(Some(saiu(0)), ""), "");
    }
}
