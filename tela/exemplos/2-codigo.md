A função lia o arquivo inteiro de uma vez. Agora lê linha por linha:

```typescript
import { createReadStream } from "node:fs";

/** Conta as linhas que combinam com o filtro. */
export async function contar(caminho: string, filtro: RegExp): Promise<number> {
  let total = 0;
  for await (const linha of linhas(createReadStream(caminho))) {
    if (filtro.test(linha)) total += 1; // cada linha conta uma vez
  }
  return total;
}
```

O mesmo em Rust, se preferir:

```rust
#[derive(Debug, Clone)]
pub struct Contador<'a> { filtro: &'a str, total: usize }

impl Contador<'_> {
    pub fn linha(&mut self, s: &str) -> Option<usize> {
        if s.contains(self.filtro) { self.total += 1; }
        Some(self.total).filter(|n| *n > 0)
    }
}
```

Para testar:

```bash
# cria um arquivo de exemplo e conta
for i in $(seq 1 100); do echo "linha $i"; done > /tmp/teste.txt
bun run contar.ts /tmp/teste.txt "linha 1" | tee "$HOME/saida.log"
```

E a configuração:

```json
{ "filtro": "erro", "limite": 250, "ativo": true, "pastas": ["src", "tests"] }
```
