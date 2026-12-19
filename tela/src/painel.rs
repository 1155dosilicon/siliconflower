//! O `/painel`: o plano, as tarefas, o que está ligado e os comandos, numa janelinha.
use crate::ansi;
use crate::linha::{Linha, dobrar};
use crate::motor::{Comando, Estado};
use crate::tema::*;
use crate::texto::revelar;
use ratatui::style::{Modifier, Style};
use serde::Deserialize;
use unicode_width::UnicodeWidthStr;

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Painel {
    pub todos: Vec<Item>,
    pub tasks: Vec<Tarefa>,
    pub tools: u64,
    pub skills: u64,
    pub mcp_active: u64,
    pub mcp_total: u64,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Item {
    pub content: String,
    pub status: String,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Tarefa {
    pub id: String,
    #[serde(rename = "type")]
    pub tipo: String,
    pub description: String,
}

pub fn linhas(p: &Painel, motor: Option<&Estado>, comandos: &[Comando], largura: usize) -> Vec<Linha> {
    let (fraco, normal) = (Style::new().fg(TEXTO_FRACO), Style::new().fg(TEXTO));
    let mut out: Vec<Linha> = Vec::new();
    let titulo = |out: &mut Vec<Linha>, t: &str| {
        if !out.is_empty() {
            out.push(Linha::em_branco());
        }
        out.push(Linha::enfeite(t, Style::new().fg(MARCA).add_modifier(Modifier::BOLD)));
    };
    // o texto que não cabe continua alinhado embaixo dele mesmo
    let item = |out: &mut Vec<Linha>, marca: &str, st: Style, texto: &str, st_texto: Style| {
        let recuo = marca.width();
        for (i, mut l) in
            dobrar(&[(revelar(texto).replace('\n', " "), st_texto)], largura.saturating_sub(recuo).max(1)).into_iter().enumerate()
        {
            l.antes(if i == 0 { marca.to_string() } else { " ".repeat(recuo) }, st, None);
            out.push(l);
        }
    };

    titulo(&mut out, "Plano");
    for t in &p.todos {
        let (marca, st, st_texto) = match t.status.as_str() {
            "completed" => ("✓ ", Style::new().fg(SUCESSO), fraco),
            "in_progress" => ("▸ ", Style::new().fg(MARCA), normal.add_modifier(Modifier::BOLD)),
            "cancelled" => ("✗ ", fraco, fraco),
            _ => ("○ ", fraco, normal),
        };
        item(&mut out, marca, st, &t.content, st_texto);
    }
    if p.todos.is_empty() {
        item(&mut out, "", fraco, "Nenhum passo. Em trabalhos maiores, os passos aparecem aqui.", fraco);
    }

    titulo(&mut out, "Tarefas em segundo plano");
    for t in &p.tasks {
        item(&mut out, "▸ ", Style::new().fg(MARCA), &format!("{} ({}) {}", t.id, t.tipo, t.description), normal);
    }
    let t = if p.tasks.is_empty() {
        "Nenhuma rodando. /tasks mostra as que já acabaram."
    } else {
        "/tasks <id> mostra a saída; /tasks stop <id> encerra."
    };
    item(&mut out, "", fraco, t, fraco);

    titulo(&mut out, "O que está ligado");
    let mut ligado = Vec::new();
    if let Some(m) = motor {
        ligado.push(("/model", m.model.clone()));
        ligado.push(("/reasoning", m.reasoning.clone()));
        ligado.push(("/mode", m.mode.clone()));
        ligado.push(("/agent", m.agent.clone().unwrap_or("nenhum".into())));
        ligado.push((
            "/permissions",
            if m.bypass {
                "execução livre: o agente não pergunta nada".into()
            } else {
                "execução restrita: ações de risco pedem aprovação".into()
            },
        ));
    }
    ligado.push(("/mcp", format!("{} de {} servidores, {} ferramentas ao todo", p.mcp_active, p.mcp_total, p.tools)));
    ligado.push(("/skills", format!("{} carregadas", p.skills)));
    for (c, v) in ligado {
        item(&mut out, &format!("{c:<14}"), Style::new().fg(CODIGO), &v, normal);
    }

    titulo(&mut out, "Comandos");
    let nomes = comandos.iter().map(|c| c.name.width()).max().unwrap_or(0).min(largura / 2);
    for c in comandos {
        let nome = format!("{}{}  ", c.name, " ".repeat(nomes.saturating_sub(c.name.width())));
        if nome.width() + 10 > largura {
            out.extend(dobrar(&ansi::trechos(&format!("\x1b[36m{}\x1b[90m {}", c.name, c.hint)), largura));
        } else {
            item(&mut out, &nome, Style::new().fg(CODIGO), &c.hint, fraco);
        }
    }
    out
}
