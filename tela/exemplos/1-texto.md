# Como ficou o backup

O script agora copia só o que mudou, com **verificação de integridade** no fim. O primeiro backup leva uns *12 minutos*; os seguintes, menos de um.

## O que eu mudei

- Troquei `cp -r` por `rsync --archive`, que mantém dono, data e permissões
- O destino é conferido **antes** de começar:
  - se o HD não estiver montado, o script para e avisa
  - se faltar espaço, ele diz quanto falta
- ~~O log ia para `/tmp`~~ O log fica em `~/.local/state/backup.log`

### Para usar

1. Monte o HD externo
2. Rode `./backup.sh --testar` para ver o que seria copiado
3. Se a lista estiver certa, rode sem o `--testar`

> Atenção: a primeira execução apaga do destino o que não existe mais na origem.
> Se quiser guardar arquivos antigos, use `--manter`.

- [x] Testado com 3 GB de fotos
- [ ] Falta testar com o HD cheio

Mais detalhes na [página do rsync](https://rsync.samba.org/documentation.html).

---

Quer que eu agende para rodar toda noite?
