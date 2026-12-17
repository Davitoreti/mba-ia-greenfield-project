# Reconciliação de recursos de vídeo

A API executa `UploadReconcilerService` a cada 60 segundos, em lotes de até
20 sessões, ordenados pela última visita. `runOnce()` permite reproduzir uma
passagem. O estado persistido é a intenção durável de recuperação; o lock de
linha é compartilhado com início, autorização, aborto e conclusão. Uma falha
mantém a intenção para a próxima passagem. Reiniciar a API não perde trabalho.
O shutdown cancela o próximo tick e aguarda o lote em andamento.

- `initiating`: adota multipart encontrado pela chave persistida. Sem multipart,
  aguarda retry do cliente ou expiração: o content type original não é persistido
  e a rotina não inventa outro pedido de início.
- `initiating`/`uploading` vencidos: tornam-se `expired`, deixam de ocupar reserva
  e têm multipart e objeto não aceito removidos. O rascunho permanece.
- `aborted`/`expired`/`rejected`: aborta multipart (descoberto pela chave quando o
  identificador não foi gravado) e remove objeto não aceito, repetivelmente.
- `completing`: HEAD com tamanho exato e SHA256 COMPOSITE correspondente recupera
  original aceito, sessão concluída e intenção de processamento em uma única
  transação. Usa a mesma validação/finalização da conclusão HTTP. Evidência
  divergente torna a sessão `rejected` para limpeza na próxima passagem.
  Sem objeto, mantém o claim para retry do cliente: não há manifesto de partes
  persistido para repetir CompleteMultipartUpload automaticamente. A rotina
  nunca expira nem remove uma chave em conclusão.
- `completed`: preservada. A revalidação sob lock protege contra um lote que
  tenha selecionado a sessão antes de a conclusão ganhar a corrida.

O relay existente continua dono da recuperação da outbox: leases vencidos são
reclamados e publicação repetida usa o mesmo eventId/jobId. ACK antigo é cercado
pela tentativa e lease persistidos. Não existe transação distribuída.

No worker, `MediaReconcilerService` executa a cada 60 segundos e compartilha o
advisory lock `video-processing:<videoId>` com o consumidor. Remove artefatos
determinísticos da geração em erro, sem remover original ou referências aceitas.
Vídeos prontos e gerações em processamento permanecem intactos.

Novos workspaces usam `job-<videoId>-<version>-<suffix>`. Sob o mesmo lock,
diretórios sem worker ativo podem ser removidos após interrupção abrupta.
Entradas desconhecidas, symlinks e diretórios legados sem identidade não são
removidos automaticamente; exigem inspeção operacional. O volume temporário
continua dedicado ao worker. Nenhum lifecycle S3 é exigido.

Logs de falha são mensagens fixas; não incluem URL assinada, uploadId, chave,
credencial ou erro cru de fornecedor. Os testes usam bancos/buckets/prefixos de
fila isolados, sem limpar dados de desenvolvimento:

```sh
docker compose exec -e DB_NAME=streamtube_test -e DB_DATABASE=streamtube_test nestjs-api npm test -- --runInBand --testTimeout=30000 --runTestsByPath src/uploads/upload-reconciler.service.spec.ts src/uploads/upload-reconciler.integration-spec.ts src/processing-outbox/processing-recovery.integration-spec.ts
```
