# Assistente do dono da Zona Nerd

O dono escreve do seu WhatsApp para o número da Zona Nerd. O Klaru entrega essas mensagens a este serviço, que corre o Claude Code, mostra-lhe as respostas propostas e envia só as que ele aprovar.

- O Claude só lê conversas e guarda propostas. Quem envia é `src/assistant.js`, depois de `src/approval.js` reconhecer uma aprovação escrita pelo dono.
- Não abre portas. O Klaru só entrega mensagens do número em `KLARU_ASSISTANT_OWNER_PHONE`.

## Variáveis

| Onde | Nome | Valor |
|---|---|---|
| Klaru (backend) | `KLARU_ASSISTANT_OWNER_PHONE` | número do dono; vazio desliga |
| Assistente | `KLARU_URL` | endereço do frontend do Klaru |
| Assistente | `KLARU_MCP_KEY` | a mesma chave do backend |
| Assistente | `CLAUDE_CODE_OAUTH_TOKEN` | criado com `claude setup-token` (vale um ano) |
| Assistente | `CLAUDE_MODEL` | opcional; por omissão `claude-opus-5-6` |

Não definir `ANTHROPIC_API_KEY`: passaria à frente da subscrição.

## Volume `/data`

`estado.json`, `correccoes.md`, a sessão do Claude e `privado/historico-recente.md` e `privado/historico-antigo.md`. O histórico tem nomes de estudantes e os últimos 4 dígitos: copia-se à mão para o volume e nunca entra no git.

Só pode haver uma cópia do serviço a correr. Testes: `npm test`.

## Actualizar as instruções

Cada mudança que o assistente deva conhecer leva uma entrada nova no topo de `novidades.md` (`## AAAA-MM-DD-n`). No arranque seguinte ele recebe só as que ainda não viu.
