Comparei os três modelos no mesmo pedido:

| Modelo | Tempo | Custo | Observação |
|:-------|------:|------:|:-----------|
| `qwen-max` | 41 s | R$ 0,38 | Acertou de primeira |
| `deepseek-v3` | 28 s | R$ 0,09 | Esqueceu um teste, mas **corrigiu sozinho** quando o teste falhou |
| `glm-4.6` | 35 s | R$ 0,12 | Acertou, com um comentário em inglês 🇧🇷 |

E o resumo por tipo de tarefa:

| Tarefa | Melhor |
|---|:-:|
| Código | qwen-max |
| Texto | deepseek-v3 |
| Dúvida rápida | glm-4.6 |
