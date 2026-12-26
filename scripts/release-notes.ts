// Prints the CHANGELOG section of a version, used as the body of the GitHub release:
//   npx tsx scripts/release-notes.ts 0.19.0 > notes.md
// Fails when the section is missing or empty, so a release never goes out without notes.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sectionBody } from "./release.js";

const version = (process.argv[2] ?? "").replace(/^v/, "");
const body = sectionBody(readFileSync(join(import.meta.dirname, "..", "CHANGELOG.md"), "utf8"), version);
if (!body) {
  console.error(`CHANGELOG.md nao tem a secao [${version}], ou ela esta vazia.`);
  process.exit(1);
}
console.log(`${body}

### Instalação (Linux x86_64)

- \`siliconflower-linux-x64\`: binário standalone da CLI. Baixe, dê \`chmod +x siliconflower-linux-x64\` e mova para \`~/.local/bin/siliconflower\`.

### Instalação (Windows x86_64)

- \`siliconflower-windows-x64.exe\`: renomeie para \`siliconflower.exe\` e coloque numa pasta do \`PATH\`, por exemplo \`%LOCALAPPDATA%\\Programs\\siliconflower\`.`);
