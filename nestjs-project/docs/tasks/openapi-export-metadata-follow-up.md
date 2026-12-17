# Follow-up: estabilizar a exportação OpenAPI com metadados compilados

Observado no fechamento de SI-03.8 em 2026-12-16, fora do contrato de vídeos.

`src/main.ts` carrega `dist/metadata.js` antes de construir o documento Swagger,
mas `src/openapi-export.ts` não carrega os metadados gerados pelo plugin.
Verificar em tarefa própria a equivalência entre o exportador de desenvolvimento
e o documento compilado usado pela aplicação.

A exportação com `SwaggerModule.loadPluginMetadata` reproduz os 17 paths e 23
schemas atuais. Em vídeos, as diferenças são somente ordem de propriedades,
parâmetros e itens `required`. A exportação completa também acrescenta detalhes
em autenticação e GET / (parâmetro token, padrões de validação e schema de
retorno), que não foram incorporados ao contrato durante SI-03.8.

Não alterar contratos de autenticação incidentalmente. Definir um comando
reproduzível com metadados e revisar essa equivalência na tarefa própria.
