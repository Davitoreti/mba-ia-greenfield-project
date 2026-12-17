# Follow-up: alinhar a chave do original entre upload e processamento

**Status:** resolvido em 2026-12-16, antes de SI-03.8.

`VideoProcessor` agora passa `Video.originalObjectKey` persistida para
`MediaArtifactsService`; a leitura não recalcula a localização do original.
Ausência de original aceito falha como `MEDIA_INVALID`, sem acessar storage.
As chaves já persistidas e as chaves dos derivados são preservadas.

Regressão real inicia/conclui multipart e processa a chave aceita com PostgreSQL,
Redis, MinIO e FFmpeg. Passaram 26 testes focados, 379 unitários/integração
em 57 suítes e 98 HTTP E2E em 11 suítes, executados sequencialmente no container
com ambos os seletores de banco em `streamtube_test`. TypeScript, lint,
build da aplicação e imagem do worker passaram. Nenhuma migration necessária.

## Diagnóstico original

Observação fora do SI-03.7, encontrada durante a inspeção dos contratos existentes:

- `src/uploads/start-upload.service.ts` reserva `videos/<videoId>/original`.
- `src/uploads/upload-sessions.service.ts` e o repositório persistem essa chave.
- `CompleteUploadService` aceita a chave da sessão em `Video.originalObjectKey`.
- `src/video-processing/media-artifacts.service.ts` calcula o original por
  `storageKey(channelId, videoId, 'original')`, que produz
  `channels/<channelId>/videos/<videoId>/original/1`.

Verificar em tarefa própria o fluxo real completo desde o início do upload até
o consumidor: as duas chaves diferem na implementação atual. Os testes de mídia
que preparam o original diretamente na chave canônica não comprovam essa junção.
Não foi alterado o contrato de chaves de SIs concluídos nesta reconciliação.
