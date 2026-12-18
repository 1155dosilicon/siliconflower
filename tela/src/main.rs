//! Tela nova do siliconflower. O motor é outro processo: veja `motor.rs`.
mod ansi;
mod app;
mod codigo;
mod diff;
mod ferramenta;
mod linha;
mod logo;
mod markdown;
mod menu;
mod motor;
mod painel;
mod pintor;
mod tela;
mod tema;
mod terminal;
mod texto;
mod transferencia;

use anyhow::Result;
use app::Pedido;
use crossterm::event::{Event, KeyCode, KeyEventKind, KeyModifiers};
use motor::{DoMotor, Envia, Motor};
use signal_hook::consts::{SIGCONT, SIGHUP, SIGINT, SIGQUIT, SIGTERM, SIGTSTP};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::time::{Duration, Instant};

/// Tudo que acorda a tela chega pelo mesmo canal.
enum Aviso {
    /// Com a hora em que chegou: se a tela atrasar, a tecla continua sendo de antes.
    Terminal(Event, Instant),
    /// De qual motor veio: depois de religar, o anterior não conta mais.
    Motor(u32, DoMotor),
    Sinal(i32),
    Colado(transferencia::Colado),
    /// A cópia falhou.
    NaoCopiou(String),
    Arquivos(Vec<String>),
    /// O terminal foi fechado.
    Fim,
}

const AJUDA: &str = "siliconflower-tela: tela nova do siliconflower, em teste

Uso: siliconflower-tela [opções] [mensagem]

  -c, --continue            continua a última conversa deste projeto
  --resume <id>             continua a conversa com este número (/conversations mostra)
  -m, --model <id>          troca o modelo
  -r, --reasoning <nível>   troca o raciocínio
  --mode <modo>             programação, sistema ou plano
  --base-url <url>, --api-key <chave>
  --bypass-permissions      não pergunta nada antes de rodar as ferramentas

Na tela, /ajuda mostra as teclas e / abre a lista de comandos.";

/// Tempo entre dois quadros: rajadas de eventos viram um quadro só.
const QUADRO: Duration = Duration::from_millis(16);

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some(terminal::ARG_VIGIA) => {
            terminal::vigiar();
            return ExitCode::SUCCESS;
        }
        Some(motor::ARG_CUIDA) => return ExitCode::from(motor::cuidar(&args[1..])),
        Some("-h" | "--help") => {
            println!("{AJUDA}");
            return ExitCode::SUCCESS;
        }
        Some("-V" | "--version") => {
            println!("siliconflower-tela {}", env!("CARGO_PKG_VERSION"));
            return ExitCode::SUCCESS;
        }
        _ => {}
    }
    let (opcoes, mensagem) = match separar(args) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}\n\n{AJUDA}");
            return ExitCode::from(2);
        }
    };
    if motor::programa().is_none() {
        eprintln!("Este programa é a tela do siliconflower: abra com `siliconflower --tela-nova`.");
        return ExitCode::from(2);
    }
    let res = rodar(opcoes, mensagem);
    terminal::encerrar();
    match res {
        Ok(0) => ExitCode::SUCCESS,
        Ok(sinal) => ExitCode::from(128 + sinal as u8),
        Err(e) => {
            eprintln!("siliconflower-tela: {e:#}");
            ExitCode::FAILURE
        }
    }
}

/// As opções, que são do motor, e a mensagem.
fn separar(args: Vec<String>) -> Result<(Vec<String>, String), String> {
    let (mut opcoes, mut mensagem) = (Vec::new(), Vec::new());
    let mut it = args.into_iter();
    while let Some(a) = it.next() {
        let (nome, valor) = match a.split_once('=') {
            Some((n, v)) if a.starts_with("--") => (n.to_string(), Some(v.to_string())),
            _ => (a.clone(), None),
        };
        match nome.as_str() {
            "-c" | "--continue" if valor.is_none() => opcoes.push("--continue".into()),
            "--bypass-permissions" if valor.is_none() => opcoes.push(nome),
            "--resume" | "-m" | "--model" | "-r" | "--reasoning" | "--mode" | "--base-url" | "--api-key" => {
                let valor = valor.or_else(|| it.next()).ok_or(format!("falta o valor de {nome}"))?;
                opcoes.extend([nome, valor]);
            }
            "--" => mensagem.extend(it.by_ref()),
            _ if a.starts_with('-') => return Err(format!("opção desconhecida: {a}")),
            _ => mensagem.push(a),
        }
    }
    if opcoes.iter().any(|o| o == "--continue") && opcoes.iter().any(|o| o == "--resume") {
        return Err("use --continue ou --resume, não os dois".into());
    }
    Ok((opcoes, mensagem.join(" ")))
}

/// Roda até sair. Devolve o sinal que encerrou a tela, ou 0.
fn rodar(opcoes: Vec<String>, primeira: String) -> Result<i32> {
    let (tx, rx) = channel();
    ouvir_sinais(tx.clone())?;
    terminal::iniciar()?;
    ouvir_terminal(tx.clone());

    let mut app = app::App::default();
    let mut maquina = Maquina { motor: None, opcoes, n: 0, tx: tx.clone() };
    maquina.ligar(&mut app);
    if !primeira.trim().is_empty() {
        app.mandar(texto::limpar(primeira.trim()), Instant::now());
    }
    let copiadora = Copiadora::nova(tx.clone());
    let r = laco(&mut app, &rx, &tx, &copiadora, &mut maquina);
    terminal::soltar();
    copiadora.encerrar();
    if let Some(m) = maquina.motor {
        m.encerrar(|| eprintln!("Salvando a conversa e fechando…"));
    }
    let _ = std::fs::remove_dir_all(pasta_de_anexos());
    r
}

/// O motor de agora, se está ligado.
struct Maquina {
    motor: Option<Motor>,
    opcoes: Vec<String>,
    n: u32,
    tx: Sender<Aviso>,
}

impl Maquina {
    fn ligar(&mut self, app: &mut app::App) {
        self.n += 1;
        let (n, tx) = (self.n, self.tx.clone());
        let avisar = move |a| {
            let _ = tx.send(Aviso::Motor(n, a));
        };
        match Motor::ligar(&motor::opcoes(&self.opcoes, app.motor.as_ref()), avisar) {
            Ok(m) => {
                self.motor = Some(m);
                app.ligou_motor();
            }
            Err(e) => app.motor_acabou(&e.to_string(), Instant::now()),
        }
    }

    /// Com o motor parado, uma mensagem nova o liga de novo.
    fn enviar(&mut self, app: &mut app::App, e: Envia) {
        if self.motor.is_none() && !matches!(e, Envia::Cancel | Envia::Answer { .. }) {
            self.ligar(app);
        }
        if let Some(m) = &self.motor {
            m.enviar(e);
        }
    }
}

fn laco(app: &mut app::App, rx: &Receiver<Aviso>, tx: &Sender<Aviso>, copiadora: &Copiadora, maquina: &mut Maquina) -> Result<i32> {
    let no_tmux = ["TMUX", "STY"].iter().any(|v| std::env::var_os(v).is_some());
    let mut pintor = pintor::Pintor::default();
    pintor.emoji_simples = no_tmux;
    let mut sujo = true;
    let mut ultimo: Option<Instant> = None;
    // repintura de garantia depois que a janela para de mudar de tamanho
    let mut assentar: Option<Instant> = None;
    loop {
        let agora = Instant::now();
        if assentar.is_some_and(|t| agora >= t) {
            assentar = None;
            pintor.repintar_tudo();
            sujo = true;
        }
        sujo |= app.passo(agora);
        entregar(app, tx, copiadora, maquina);
        let pode = ultimo.map_or(agora, |u| u + QUADRO);
        if sujo && agora >= pode {
            let (w, h) = terminal::tamanho();
            let bytes = pintor.quadro(tela::desenhar(app, w, h, agora));
            if !bytes.is_empty() {
                terminal::escrever(&bytes)?;
            }
            sujo = false;
            ultimo = Some(agora);
            app.desenhou(Instant::now());
        }
        let acordar = [app.proximo(), assentar, sujo.then_some(pode)].into_iter().flatten().min();
        let primeiro = match acordar {
            Some(t) => rx.recv_timeout(t.saturating_duration_since(Instant::now())),
            None => rx.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        let primeiro = match primeiro {
            Ok(a) => a,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => return Ok(0),
        };
        for aviso in std::iter::once(primeiro).chain(rx.try_iter()) {
            match aviso {
                Aviso::Fim => return Ok(SIGHUP),
                Aviso::Sinal(SIGTSTP) => {
                    terminal::soltar();
                    let _ = signal_hook::low_level::raise(libc::SIGSTOP);
                }
                Aviso::Sinal(SIGCONT) => {
                    terminal::entrar()?;
                    pintor.repintar_tudo();
                }
                Aviso::Sinal(s) => return Ok(s),
                Aviso::Terminal(Event::Resize(..), _) => {
                    // mesmo que o tamanho volte ao que era, o terminal já mexeu na tela
                    pintor.repintar_tudo();
                    assentar = Some(Instant::now() + Duration::from_millis(150));
                }
                Aviso::Terminal(Event::Key(k), quando) if k.kind != KeyEventKind::Release => {
                    if k.code == KeyCode::Char('l') && k.modifiers.contains(KeyModifiers::CONTROL) {
                        terminal::entrar()?;
                        pintor.repintar_tudo();
                    }
                    app.tecla(k, quando);
                }
                Aviso::Terminal(Event::Paste(s), _) => app.colar(&s),
                Aviso::Terminal(Event::Mouse(m), _) => {
                    if !app.mouse(m, Instant::now()) {
                        continue;
                    }
                }
                Aviso::Colado(c) => app.colado(c, Instant::now(), guardar_anexo),
                Aviso::NaoCopiou(e) => app.avisar(format!("Não consegui copiar: {e}"), Instant::now()),
                Aviso::Arquivos(a) => app.arquivos(a),
                Aviso::Motor(n, _) if n != maquina.n => continue,
                Aviso::Motor(_, DoMotor::Chegou(m)) => app.do_motor(m, Instant::now()),
                Aviso::Motor(_, DoMotor::Acabou(motivo)) => {
                    maquina.motor = None;
                    app.motor_acabou(&motivo, Instant::now());
                }
                Aviso::Terminal(..) => continue,
            }
            sujo = true;
            if app.sair {
                entregar(app, tx, copiadora, maquina);
                return Ok(0);
            }
        }
    }
}

fn entregar(app: &mut app::App, tx: &Sender<Aviso>, copiadora: &Copiadora, maquina: &mut Maquina) {
    for p in std::mem::take(&mut app.pedidos) {
        match p {
            Pedido::Motor(e) => maquina.enviar(app, e),
            p => atender(p, tx.clone(), copiadora),
        }
    }
}

/// Copia um texto por vez, na ordem: dois cliques e depois três copiam duas vezes
/// em seguida, e a última é a que vale.
struct Copiadora {
    fila: Sender<String>,
    linha: std::thread::JoinHandle<()>,
}

impl Copiadora {
    fn nova(tx: Sender<Aviso>) -> Copiadora {
        let (fila, rx) = channel::<String>();
        let linha = std::thread::spawn(move || {
            while let Ok(t) = rx.recv() {
                let t = rx.try_iter().last().unwrap_or(t);
                if let Err(e) = transferencia::copiar(&t) {
                    let _ = tx.send(Aviso::NaoCopiou(e));
                }
            }
        });
        Copiadora { fila, linha }
    }

    /// Espera a última cópia terminar: copiar e sair em seguida não pode perder o texto.
    fn encerrar(self) {
        drop(self.fila);
        let _ = self.linha.join();
    }
}

/// Faz fora da linha principal o que pode demorar.
fn atender(p: Pedido, tx: Sender<Aviso>, copiadora: &Copiadora) {
    if let Pedido::Copiar(t) = p {
        let _ = copiadora.fila.send(t);
        return;
    }
    std::thread::spawn(move || {
        let _ = match p {
            Pedido::Copiar(_) | Pedido::Motor(_) => return,
            Pedido::Colar(a) => tx.send(Aviso::Colado(transferencia::colar(a))),
            Pedido::ListarArquivos => tx.send(Aviso::Arquivos(menu::listar(Path::new(".")))),
        };
    });
}

/// Fica na memória (`/run/user`), só o dono lê, e some quando a tela fecha.
fn pasta_de_anexos() -> PathBuf {
    let base = std::env::var_os("XDG_RUNTIME_DIR").map_or_else(std::env::temp_dir, PathBuf::from);
    base.join(format!("siliconflower-tela-{}", std::process::id()))
}

fn guardar_anexo(b: &[u8], nome: &str) -> std::io::Result<PathBuf> {
    let pasta = pasta_de_anexos();
    match std::fs::DirBuilder::new().mode(0o700).create(&pasta) {
        Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e),
        _ => {}
    }
    // `create_new`: nunca escreve por cima nem segue um atalho deixado ali
    let caminho = pasta.join(nome);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&caminho)?;
    std::io::Write::write_all(&mut f, b)?;
    Ok(caminho)
}

fn ouvir_terminal(tx: Sender<Aviso>) {
    std::thread::spawn(move || {
        while let Ok(e) = crossterm::event::read() {
            if tx.send(Aviso::Terminal(e, Instant::now())).is_err() {
                return;
            }
        }
        let _ = tx.send(Aviso::Fim);
    });
}

fn ouvir_sinais(tx: Sender<Aviso>) -> Result<()> {
    let mut sinais = signal_hook::iterator::Signals::new([SIGTERM, SIGHUP, SIGINT, SIGQUIT, SIGTSTP, SIGCONT])?;
    std::thread::spawn(move || {
        for s in sinais.forever() {
            let _ = tx.send(Aviso::Sinal(s));
            if ![SIGTSTP, SIGCONT].contains(&s) {
                // se a tela estiver presa escrevendo num terminal travado, sai
                // assim mesmo; o vigia devolve o terminal
                std::thread::sleep(Duration::from_secs(2));
                std::process::exit(128 + s);
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opcoes_do_motor_e_mensagem() {
        let s = |a: &[&str]| separar(a.iter().map(|a| a.to_string()).collect());
        let (o, m) = s(&["-c", "faça", "--mode=plano", "-m", "x", "isso"]).unwrap();
        assert_eq!((o.join(" ").as_str(), m.as_str()), ("--continue --mode plano -m x", "faça isso"));
        assert_eq!(s(&["--", "-c"]).unwrap().1, "-c");
        for ruim in [&["--nada"][..], &["-m"], &["-c", "--resume", "x"], &["--continue=1"]] {
            assert!(s(ruim).is_err(), "{ruim:?}");
        }
    }
}
