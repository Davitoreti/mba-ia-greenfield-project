# Follow-up: alinhar a chave do original entre upload e processamento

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
