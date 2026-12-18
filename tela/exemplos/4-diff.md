Corrigi o cálculo do desconto e acrescentei o limite:

```diff
--- a/src/preco.ts
+++ b/src/preco.ts
@@ -12,9 +12,12 @@ export interface Pedido {
 const LIMITE = 0.5;
 
 export function desconto(pedido: Pedido): number {
-  const taxa = pedido.itens.length > 10 ? 0.1 : 0.5;
-  return pedido.total * taxa;
+  const taxa = pedido.itens.length > 10 ? 0.1 : 0.05;
+  const valor = pedido.total * taxa;
+  // nunca passa da metade do pedido
+  return Math.min(valor, pedido.total * LIMITE);
 }
 
-export const versao = "1.4.0";
+export const versao = "1.4.1";
```

Os 12 testes de preço passam.
