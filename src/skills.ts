import { join, basename, resolve } from "node:path";
import { readdir, readFile, writeFile, stat } from "node:fs/promises";
import { ensureDir, getGlobalDataDir } from "./fs-util.js";
import { isWindows } from "./platform.js";
import { resolveWorkspaceRoot } from "./project.js";

export interface Skill {
  name: string;
  title: string;
  /** Short description from the YAML frontmatter (falls back to the title in the prompt index). */
  description?: string;
  path: string;
  content: string;
  scope?: "user" | "project";
}

const USER_SKILLS_DIR = join(getGlobalDataDir(), "skills");
export const PROJECT_SKILLS_RELATIVE_DIR = join(".agents", "skills");

export function skillsDir(): string {
  return USER_SKILLS_DIR;
}

/** Directories searched for project-scoped skills (`<projeto>/.agents/skills/<nome>/SKILL.md`). */
export function projectSkillsDirs(cwd: string = process.cwd()): string[] {
  const abs = resolve(cwd);
  const dirs: string[] = [];
  try {
    const root = resolveWorkspaceRoot(abs);
    dirs.push(join(root, PROJECT_SKILLS_RELATIVE_DIR));
  } catch {
    /* no project root: only cwd */
  }
  const cwdDir = join(abs, PROJECT_SKILLS_RELATIVE_DIR);
  if (!dirs.includes(cwdDir)) dirs.push(cwdDir);
  return dirs;
}

export interface SkillFrontmatter {
  meta: Record<string, string>;
  body: string;
}

/**
 * Parses the optional YAML frontmatter (`---` ... `---`) of a skill file. Only scalar keys and
 * folded/literal blocks are needed (name, description, ...); anything else stays in the body.
 */
export function parseSkillFrontmatter(raw: string): SkillFrontmatter {
  const text = raw.replace(/^\uFEFF/, "");
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  let blockKey: string | undefined;
  let blockStyle: "|" | ">" | undefined;
  for (const line of match[1]!.split(/\r?\n/)) {
    if (blockKey) {
      if (/^\s+/.test(line) || line.trim() === "") {
        const piece = line.trim();
        if (blockStyle === "|") meta[blockKey] = `${meta[blockKey] ?? ""}${piece ? `${piece}\n` : "\n"}`;
        else if (piece) meta[blockKey] = `${meta[blockKey] ?? ""}${meta[blockKey] ? " " : ""}${piece}`;
        continue;
      }
      blockKey = undefined;
      blockStyle = undefined;
    }
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    let value = kv[2]!.trim();
    if (value === "|" || value === "|-" || value === ">" || value === ">-") {
      blockKey = key;
      blockStyle = value.startsWith("|") ? "|" : ">";
      meta[key] = "";
      continue;
    }
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  return { meta, body: text.slice(match[0].length).replace(/^\r?\n+/, "") };
}

function buildSkill(raw: string, path: string, defaultName: string, scope: "user" | "project"): Skill {
  const { meta, body } = parseSkillFrontmatter(raw);
  const name = (meta.name ?? "").trim() || defaultName;
  const description = (meta.description ?? "").trim() || undefined;
  const title = extractTitle(body) ?? description ?? "";
  return {
    name,
    title,
    ...(description ? { description } : {}),
    path,
    content: body,
    scope,
  };
}

async function findSkillDocument(dir: string): Promise<string | null> {
  for (const fileName of ["SKILL.md", "skill.md"]) {
    const candidate = join(dir, fileName);
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      /* try the next name */
    }
  }
  return null;
}

async function readUserSkills(): Promise<Skill[]> {
  let names: string[] = [];
  try {
    names = (await readdir(USER_SKILLS_DIR)).sort();
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const name of names) {
    const full = join(USER_SKILLS_DIR, name);
    let st;
    try {
      st = await stat(full);
    } catch {
      continue;
    }
    try {
      if (st.isDirectory()) {
        const doc = await findSkillDocument(full);
        if (!doc) continue;
        out.push(buildSkill(await readFile(doc, "utf8"), doc, name, "user"));
      } else if (st.isFile() && name.toLowerCase().endsWith(".md")) {
        out.push(buildSkill(await readFile(full, "utf8"), full, name.replace(/\.md$/i, ""), "user"));
      }
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

async function readProjectSkills(cwd: string): Promise<Skill[]> {
  const out: Skill[] = [];
  for (const dir of projectSkillsDirs(cwd)) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = join(dir, entry.name);
      const doc = await findSkillDocument(full);
      if (!doc) continue;
      try {
        out.push(buildSkill(await readFile(doc, "utf8"), doc, entry.name, "project"));
      } catch {
        /* skip unreadable */
      }
    }
  }
  return out;
}

// Embedded example skills - these are compiled into the binary
const EMBEDDED_SKILLS: Record<string, string> = {
  "code-review.md": `# Code Review

## Quando aplicar
Use esta skill quando o usuário pedir revisão de código, "review", "analise este código" ou relatar bugs.

## Diretrizes
- Leia o arquivo completo com \`read_file\` antes de opinar.
- Avalie: correção, segurança, performance, legibilidade e aderência às convenções do projeto.
- Comente cada ponto com a severidade: **bloqueante**, **atenção** ou **sugestão**.
- Sugira correções concretas com \`edit_file\` quando apropriado.
- Não reescreva código que já está correto apenas por estilo, a menos que o projeto tenha linter que exija.

## Formato da resposta
1. Resumo (1-3 linhas)
2. Pontos por severidade
3. Ações aplicadas (edições feitas) ou próximas etapas`,
  "windows-backup.md": `# Windows Backup

## Quando aplicar
Use esta skill quando o usuário pedir backup, restore, imagem de sistema, pontos de restauração ou proteção de dados no Windows.

## Diretrizes
- Prefira ferramentas nativas: wbadmin, VSS, Histórico de Arquivos, pontos de restauração.
- Para backup completo de sistema: \`wbadmin start backup -backupTarget:X: -include:C: -allCritical -quiet\`.
- Para arquivos de usuário: Histórico de Arquivos (Configurações > Atualização e Segurança > Backup).
- Sempre verifique espaço no destino antes de iniciar.
- Teste o restore periodicamente — backup não testado não é backup.
- Documente o procedimento de restore para o usuário.

## Avisos
- Operações em disco podem demorar horas.
- Não interrompa um backup em andamento.
- BitLocker: backups de unidade criptografada requerem a chave de recuperação.`,
  "windows-privacy.md": `# Windows Privacy

## Quando aplicar
Use esta skill quando o usuário pedir privacidade, telemetria, diagnóstico, anúncios, Cortana, sugestões, rastreamento ou hardening de privacidade no Windows.

## Diretrizes
- Desative telemetria: \`reg add "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\DataCollection" /v AllowTelemetry /t REG_DWORD /d 0 /f\` (requer Admin).
- Desative experiências personalizadas: Configurações > Privacidade > Geral > desligue tudo.
- Desative ID de publicidade: Configurações > Privacidade > Geral > "Deixar aplicativos usarem minha ID de publicidade".
- Desative Cortana e busca na web: GPO ou registro.
- Use O&O ShutUp10++ ou W10Privacy para GUI completa.
- Crie ponto de restauração antes de alterações no registro.

## Avisos
- Alterações no registro podem quebrar funcionalidades.
- Algumas políticas exigem Windows Pro/Enterprise.
- Reverter pode exigir restore do ponto de restauração.`,
  "unix-backup.md": `# Unix Backup

## Quando aplicar
Use esta skill quando o usuário pedir backup, restore, snapshot ou proteção de dados em Linux/Unix.

## Diretrizes
- Prefira ferramentas nativas: \`rsync\`, \`tar\`, \`borg\`, \`restic\`, snapshots LVM/Btrfs/ZFS, \`timeshift\`.
- Backup incremental com rsync: \`rsync -aHAX --delete --numeric-ids /origem/ /destino/\`.
- Archive completo: \`tar -a -czf backup.tar.gz -C /origem .\`.
- Sempre verifique espaço no destino antes de iniciar.
- Teste o restore periodicamente — backup não testado não é backup.
- Documente o procedimento de restore para o usuário.

## Avisos
- Operações em disco podem demorar horas.
- Não interrompa um backup em andamento.
- Preserve permissões, ownership e ACLs (\`-a\`, \`-p\`, \`-A\`, \`-X\`) quando relevante.`,
  "unix-system.md": `# Unix System

## Quando aplicar
Use esta skill para operações de sistema em Linux/Unix: serviços, pacotes, rede, usuários, logs e hardening.

## Diretrizes
- Serviços: \`systemctl status|restart|enable <serviço>\`; logs via \`journalctl -u <serviço>\`.
- Pacotes: \`apt\`, \`dnf\`, \`pacman\`, \`apk\` conforme a distro — confirme o gerenciador antes.
- Rede: \`ip a\`, \`ss -tulpn\`, \`ping\`, \`curl -I\`.
- Processos: \`ps aux\`, \`top\`/\`htop\`, \`kill <pid>\` (SIGTERM antes de SIGKILL).
- Permissões: \`chmod\`, \`chown\`; prefira o princípio do menor privilégio.
- Em contêineres/WWS: não assuma systemd; use os comandos disponíveis na imagem.

## Avisos
- Não execute \`rm -rf\` em caminhos do sistema sem confirmação explícita do usuário.
- Alterações em \`/etc\`, fstab, boot ou usuários de sistema exigem aviso prévio de impacto.
- Prefira comandos não-destrutivos e reversíveis.`,
};

/** The skills about the system are only for the one they are about. */
function embeddedSkills(): [string, string][] {
  const other = isWindows() ? "unix-" : "windows-";
  return Object.entries(EMBEDDED_SKILLS).filter(([name]) => !name.startsWith(other));
}

export async function syncSkills(): Promise<{ copied: string[]; skipped: string[]; errors: string[] }> {
  await ensureDir(USER_SKILLS_DIR);
  const copied: string[] = [];
  const skipped: string[] = [];
  const errors: string[] = [];

  for (const [name, content] of embeddedSkills()) {
    const dst = join(USER_SKILLS_DIR, name);
    try {
      const dstStat = await stat(dst).catch(() => null);
      if (dstStat) {
        skipped.push(name);
        continue;
      }
      await writeFile(dst, content, "utf8");
      copied.push(name);
    } catch (e) {
      errors.push(`${name}: ${String(e)}`);
    }
  }
  return { copied, skipped, errors };
}

export async function loadSkills(cwd: string = process.cwd()): Promise<Skill[]> {
  await ensureDir(USER_SKILLS_DIR);
  let user = await readUserSkills();
  if (user.length === 0) {
    await syncSkills();
    user = await readUserSkills();
  }
  const project = await readProjectSkills(cwd);
  // Project skills override user skills with the same name.
  const merged = new Map<string, Skill>();
  for (const skill of user) merged.set(skill.name, skill);
  for (const skill of project) merged.set(skill.name, skill);
  return [...merged.values()];
}

function extractTitle(content: string): string | null {
  const lines = content.split(/\r?\n/);
  for (const l of lines) {
    const m = /^#\s+(.+)$/.exec(l.trim());
    if (m) return m[1].trim();
  }
  // fallback: first non-empty line
  for (const l of lines) {
    const t = l.trim();
    if (t) return t.slice(0, 80);
  }
  return null;
}

export async function readSkillContent(name: string, cwd: string = process.cwd()): Promise<string> {
  const wanted = basename(name).replace(/\.md$/i, "").trim();
  if (!wanted) throw new Error("Nome da skill não informado.");
  const skills = await loadSkills(cwd);
  const found =
    skills.find((s) => s.name === wanted) ?? skills.find((s) => s.name.toLowerCase() === wanted.toLowerCase());
  if (found) return found.content;
  // Legacy fallback: keep the original error when a legacy file does not exist.
  const baseName = `${wanted}.md`;
  const path = join(USER_SKILLS_DIR, baseName);
  return readFile(path, "utf8");
}

export const SKILL_TOOL = {
  name: "read_skill",
  description:
    "Lê o conteúdo completo de uma skill (.md) carregada pelo usuário para aplicar suas instruções especializadas.",
  inputSchema: {
    type: "object",
    properties: { name: { type: "string", description: "Nome da skill (sem .md)" } },
    required: ["name"],
  },
  concurrencySafe: true,
};
