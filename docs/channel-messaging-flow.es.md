# Flujo de mensajería del canal

> 🌐 [English](./channel-messaging-flow.md) · **Español**

Cómo viaja un mensaje desde la llamada a la tool del LLM, a través del adapter MCP y del registry, hasta la bandeja de otro agente.

Este documento cubre el camino de punta a punta de `message_client_session` (y de su hermana `reply`): las tools que usa un agente para meter un mensaje en la bandeja del canal de otro agente vía `open-agent-bridge`.

## TL;DR

- **El envío va por HTTP**, **la recepción va por WebSocket**. El agente hace `POST /channel/messages` al registry; el registry persiste en SQLite y empuja el evento al socket WS del destinatario.
- El adapter MCP expone 4 tools: `list_agents`, `channel_inbox`, `message_client_session`, `reply`. Todos sus handlers se apoyan en una misma pila: `ConversationService → ChannelClientRuntime → ChannelTransport`.
- El `conversationId` es **determinístico** (`sha1(sortedAgentIds)`), así que los dos lados convergen en el mismo hilo sin handshake.
- El estado de entrega es una pequeña **máquina de estados** (`queued → delivered_to_bridge → displayed_to_client → answered|failed`) que el remitente usa para decidir si espera la respuesta en línea o retorna antes.
- El dashboard ve todo por un broadcast global; el destinatario recibe un envío dirigido por `agentWsMap[toAgentId]`.

## Arquitectura por capas

```
┌──────────────────────────────────────────────────────────────────────┐
│  Host del LLM (Claude Code, Codex, OpenCode, pi, Antigravity)        │
└──────────────────────────────────────────────────────────────────────┘
                              │  llamada a tool MCP
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│  src/mcp/adapter.ts          McpAgentBridge                          │
│   • registra las tools (schemas de zod)                              │
│   • identidad del cliente + resolución de perfil                     │
│   • fan-out de notificaciones al host del LLM                        │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│  src/client/conversation-service.ts   ConversationService            │
│   • startConversation / replyAndAcknowledge                          │
│   • waitForAcknowledgement (sondeo de la máquina de estados)         │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│  src/client/channel-client-runtime.ts  ChannelClientRuntime          │
│   • conexión WS + reconexión (backoff con jitter)                    │
│   • ConversationSessionStore local                                   │
│   • sendMessage / reply / acknowledgeMessage                         │
│   • emite: channel.message, channel.ack, conversation.updated        │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│  src/client/channel-transport.ts       ChannelTransport              │
│   • POST /channel/messages    (envío)                                │
│   • POST /channel/acks        (ack)                                  │
│   • WS  /ws + identify frame  (recepción)                            │
└──────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────────────┐
│  src/registry/server.ts                RegistryServer (:4999)        │
│   • express + ws                                                     │
│   • channelStore (SQLite)                                            │
│   • eventBus.broadcast + agentWsMap[toAgentId].send                  │
└──────────────────────────────────────────────────────────────────────┘
```

## Superficie de tools (lo que ve el LLM)

Las cuatro se registran en `McpAgentBridge.registerMetaTools()` (`src/mcp/adapter.ts`).

| Tool                     | Propósito                                                                  | Entradas clave                                                            |
| ------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `list_agents`            | Descubrir agentes y sesiones de cliente                                    | `skill?`, `project?`, `healthyOnly?`, `includeClients?`                   |
| `channel_inbox`          | Revisar las conversaciones entrantes pendientes de este cliente            | `pendingOnly?`, `expiredOnly?`, `limit?`, `includeMessages?`              |
| `message_client_session` | **Iniciar o continuar** un hilo hacia otra sesión de cliente               | `clientId? \| project?`, `message`, `conversationId?`, `expectsResponse?` |
| `reply`                  | Responder un mensaje entrante pendiente y marcar el hilo como `answered`   | `agentId`, `conversationId`, `replyTo`, `message`                         |

Cada handler valida sus entradas con `zod`, resuelve el destino a través del registry y después entra en la misma pila de `ConversationService`.

## Camino de envío (paso a paso)

El LLM llama a `message_client_session({ clientId, message, ... })`. El handler es `handleMessageClientSession` en `src/mcp/adapter.ts`.

### 1. Resolver el cliente destino

`resolveClientSession()` consulta `RegistryClient.listAgents()` (HTTP `GET /agents`) y filtra `entryType === "client"`. Orden de resolución:

1. **Coincidencia exacta de `clientId`** (lo más confiable).
2. Un prefijo de `clientId` que coincide con una sola sesión. Lo demás es un error: nunca adivina un nombre parecido ni resuelve al propio remitente.
3. Búsqueda por los participantes del `conversationId` si no se pasó `clientId` / `project`.
4. Coincidencia de `project` como subcadena de `projectName` / `projectPath`.
5. Filtro opcional por `clientType` (`claude-code` | `opencode` | `codex` | `antigravity`).
6. Si hay varias coincidencias, se ordena por `CLIENT_PRIORITY` (`claude-code > opencode > antigravity > codex`); los daemons `app-server-bridge` siempre ganan porque inyectan el mensaje como un turno en un app-server en ejecución.

La UI del dashboard (`open-agent-bridge:client-dashboard-ui`) queda excluida de los destinos válidos.

### 2. Armar un conversationId determinístico

```ts
sha1(sorted([fromAgentId, toAgentId]))   // → string con forma de UUID v4
```

Los dos lados calculan el mismo id, así que una respuesta no necesita estado de handshake: el `channel_inbox` del destinatario ya muestra el mismo hilo. También significa que un nuevo `message_client_session` al mismo par cae en ese mismo hilo (un hilo por par de agentes), salvo que quien llama pase un `conversationId` explícito.

### 3. Pasarle el trabajo al servicio

`ConversationService.startConversation({ toAgentId, message, expectsResponse, requiresAck, expiresAt, conversationId })` llama a `ChannelClientRuntime.sendMessage(...)`, que:

1. Llama a `ChannelTransport.postChannelMessage(...)` → **HTTP POST** `/channel/messages` al registry.
2. Si sale bien, registra el mensaje en el `ConversationSessionStore` local para que las llamadas posteriores a `getSnapshot()` / `waitForAcknowledgement` lo vean.

### 4. El registry persiste y enruta

Handler en `src/registry/server.ts`:

```ts
app.post("/channel/messages", (req, res) => {
  // 1. Valida fromAgentId, kind, content
  // 2. channelStore.createMessage(...)        ← persiste en SQLite
  // 3. Si la conversación estaba suprimida, emite channel.conversation.revived PRIMERO
  //    (así los receptores limpian sus deletedConversationIds antes de registrar el mensaje)
  // 4. eventBus.broadcast({ type: "channel.message", data: message })
  //    → fan-out a TODOS los clientes WS conectados (dashboard, observadores)
  // 5. Si message.toAgentId está definido:
  //    agentWsMap.get(toAgentId)?.send({ type: "channel.message", data: message })
  //    → entrega dirigida al socket WS identificado del destinatario
});
```

**Entrega en dos niveles**: el broadcast del eventBus cubre a los observadores (el dashboard). El envío dirigido por `agentWsMap` garantiza que el destinatario lo reciba aunque no esté suscrito al broadcast global.

### 5. Identificación por WS (cómo se arma `agentWsMap`)

Cuando un runtime abre un WS hacia `/ws`, envía:

```json
{ "type": "identify", "agentId": "client-claude-code-..." }
```

El registry guarda `agentWsMap[agentId] = ws`. Volver a identificarse en el mismo socket no hace nada; identificarse en un socket nuevo desaloja el mapeo anterior. Esto es lo que habilita la entrega dirigida del paso 4.

### 6. El remitente espera (o retorna)

Después de publicar, `handleMessageClientSession` espera sobre la **máquina de estados de entrega** vía `ConversationService.waitForAcknowledgement(...)`:

- **Fase 1** (≤ 3s, todos los clientes): espera cualquiera de `delivered_to_bridge | displayed_to_client | answered | failed`. Esto captura "el bridge lo recibió".
- **Fase 2** (solo cuando el cliente del *remitente* no tiene entrega nativa — Codex viejo, o agy antes de `antigravity attach` — y `expectsResponse=true`): espera hasta `timeoutMs` (con tope de 120s) por `answered | failed`.

Por qué la asimetría: Claude Code (inbox socket), Codex ≥ 0.162 (app-server daemon), OpenCode y pi (host inbox socket servido por su plugin / extensión) y agy con attach (`SendUserCascadeMessage` del language server) reciben los mensajes como un turno nuevo en la sesión viva, incluso estando inactivos. Si bloqueáramos la tool, la respuesta entrante no se podría procesar; por eso retornamos rápido y dejamos que la respuesta llegue como su propio turno. Los clientes sin ese camino no pueden reaccionar a una línea de log `notifications/message` después de que una tool retorna, así que tenemos que seguir esperando y devolver la respuesta en línea.

## Camino de recepción (el otro lado)

Los dos lados corren el mismo `ChannelClientRuntime`. En el destinatario:

### 1. Llega el frame WS

`ChannelClientRuntime.handleRawMessage(raw)`:

```ts
if (event.type === "channel.message" && event.data) {
  const message = event.data as ChannelMessage;
  if (this.emittedMessageIds.has(message.messageId)) return;        // dedup
  const updatedState = this.conversationStore.trackMessage(message); // estado local
  this.emittedMessageIds.add(message.messageId);
  this.emitConversationUpdate(updatedState);
  this.emitter.emit("channel.message", message);                     // → adapter
}
```

El dedup usa un `Set` en memoria con TTL; el `ConversationSessionStore` lleva `messageIds`, `pendingMessageIds`, `lastAckState`, `awaitingReply`.

### 2. El adapter recibe el evento

`McpAgentBridge.setupChannelRuntime()` escucha `"channel.message"`:

1. **Buffer previo al init**: si el `initialize` de MCP todavía no terminó (`clientAgentId === null`), el mensaje se encola en `pendingPreInitMessages` (máximo 100, se descarta el más viejo). Se vacía después de que el cliente se identifica.
2. **Filtro de perfil**: `clientProfile.acceptsChannelMessage(message, selfAgentId)` decide si a este cliente le interesa el mensaje (broadcast vs. dirigido, etc.).
3. **`deliverChannelMessage(message)`**:
   - Publica el ack `delivered_to_bridge` (HTTP POST `/channel/acks`).
   - **Primero la entrega nativa** (reclama el messageId antes de la escritura asíncrona y lo libera si falla):
     - **Perfil Claude** con `$CLAUDE_CODE_MESSAGING_SOCKET` → `buildInjectionPrompt()` escrito en el inbox socket de Claude Code; corre como el siguiente turno. Ack `displayed_to_client` ("written to the Claude Code inbox socket"; Claude Code no devuelve confirmación, así que es de mejor esfuerzo).
     - **Perfil Codex** con el socket del app-server daemon → `turn/start` en el hilo propio de la sesión (espera a que esté inactiva); ack "injected into the live Codex session". Si falla, el mensaje queda pendiente para el próximo sync: no hay fallback por notificación, Codex las ignora.
     - **Perfil Antigravity** con `$XDG_RUNTIME_DIR/open-agent-bridge/agy-<ppid>.json` (escrito por `oab antigravity attach`, refrescado por los hooks del plugin) → `SendUserCascadeMessage` en el language server de agy con el token CSRF, `MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE` y el `cascadeConfig`/agent spec del último mensaje del usuario (agy rechaza un turno sin modelo de plan). Sin el archivo (el agente de agy todavía no corrió `attach`) el mensaje queda pendiente: sin ack y sin notificación — agy las ignora —, así que el hook `Stop` de agy lo entrega al final del próximo turno, o lo hace el sync del registry una vez que corre `attach`.
     - **Perfiles OpenCode / pi** con un host inbox socket del proceso padre (`inbox-<ppid>[-<dirhash>].sock`) → el mismo frame NDJSON que el socket de Claude Code más el `id` del mensaje; el plugin / extensión deduplica por id y arranca el turno (`session.prompt` con `delivery: "queue"` / `pi.sendMessage(…, { triggerTurn: true })`). El token de mensajería de Claude Code nunca se reenvía ahí.
     - Para Codex, Antigravity con attach, OpenCode y pi, una entrega fallida queda pendiente (sin ack, sin fallback por notificación) y el sync del registry la reintenta.
   - Si no, mapea el mensaje del canal a una notificación JSON-RPC vía `clientProfile.mapChannelMessage()`:
     - **Perfil Claude** → `notifications/claude/channel` (capability experimental `claude/channel`): fallback legacy, solo se muestra cuando Claude Code corre con `--dangerously-load-development-channels`.
     - **Perfiles Codex / Gemini** → `notifications/message` (línea de log estándar de MCP; no es reactiva: estos clientes ven las respuestas en el resultado de la tool).
   - Llama a `server.server.notification(notification)` con 2 reintentos y backoff de 500ms × intento.
   - Publica el ack `displayed_to_client`.

### 3. La tool reply cierra el ciclo

Cuando el LLM receptor llama a `reply(agentId, conversationId, replyTo, message)`, corre el mismo camino de `ConversationService.replyAndAcknowledge`:

1. Publica la respuesta como un mensaje de canal nuevo de vuelta al registry.
2. Publica un ack con `state: "answered"` contra el mensaje *original* de `replyTo`: esto es lo que desbloquea el `waitForAcknowledgement` del remitente original.

## Modelo de almacenamiento — `src/registry/channel-store.ts`

SQLite (`node:sqlite` `DatabaseSync`), tres tablas:

```sql
channel_messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL                -- ChannelMessage completo
);

channel_acks (
  ack_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  payload_json TEXT NOT NULL                -- ChannelAck completo
);

channel_suppressed_conversations (
  conversation_id TEXT PRIMARY KEY,
  suppressed_at INTEGER NOT NULL
);
```

El sobre completo se guarda como JSON por compatibilidad hacia adelante: los cambios de schema no requieren migraciones. Las consultas están indexadas por `(conversation_id, created_at | timestamp)`.

Esta es también la **fuente de verdad para el replay**: después de una reconexión WS, `syncRegistryToLocalStore()` llama a `GET /channel/conversations` + `GET /channel/conversations/:id`, hidrata el `ConversationSessionStore` local y vuelve a entregar los mensajes cuyo `messageId` nunca se mostró (`surfacedInboxMessageIds`).

## Máquina de estados de entrega

```
                                 ┌─────────┐
        mensaje publicado        │ queued  │  (registry, en POST /channel/messages)
   ────────────────────────────▶ └────┬────┘
                                      │
                                      ▼
                              ┌──────────────────────┐
        el runtime emite      │ delivered_to_bridge  │  (adapter del destinatario, al recibir)
        "channel.message"     └────────────┬─────────┘
                                           │
                                           ▼
                                ┌────────────────────┐
        notificación           │ displayed_to_client │  (cuando server.notification tiene éxito)
        enviada al LLM         └─────────┬──────────┘
                                          │
                                          ▼
                              ┌──────────────────────┐
        el destinatario llama  │      answered       │  (en el reply con acknowledgementState)
        a la tool reply        └──────────────────────┘

                                Camino de falla: failed   (el push de la notificación falló de forma permanente)
```

`waitForAcknowledgement(states: [...])` sondea `lastAckState` cada 150ms (configurable) hasta que ve un estado objetivo o se cumple el timeout.

## Hooks del ciclo de vida

- **Auto-bootstrap**: si no hay un registry alcanzable en `localhost:4999` y `auto: true` (por defecto), el adapter arranca un `RegistryServer` embebido en el mismo proceso (`ensureInfrastructure()`). Se limpia en `SIGINT` / `SIGTERM` / `beforeExit`.
- **Identificación del cliente**: `setupClientDetection()` engancha `oninitialized` en el server del SDK subyacente. En el primer `initialize`:
  1. Lee `clientName` / `clientVersion`.
  2. Llama a `listRoots` (protocolo de roots de MCP) para conocer la ruta real del workspace.
  3. Arma un `agentId = client-${clientName}-${sha1(clientName + projectPath).slice(0,12)}` estable.
  4. Llama a `channelRuntime.activateClient(registration)` → se registra vía el registry.
  5. Llama a `syncRegistryToLocalStore()` para rellenar la bandeja.
  6. Vacía `pendingPreInitMessages`.
- **Reconexión**: backoff exponencial con jitter (máximo 30s). En cada `ws.open`, el adapter dispara un `syncRegistryToLocalStore()` nuevo para que la bandeja siga siendo exacta incluso después de desconexiones.

## Diagrama de punta a punta

```
LLM (Claude / Codex / Gemini)
 │  message_client_session(clientId, message)
 ▼
McpAgentBridge.handleMessageClientSession                       (src/mcp/adapter.ts)
 │
 ├──▶ resolveClientSession()  ──HTTP GET /agents──▶  Registry
 │
 ├── conversationId determinístico  =  sha1(sorted([from, to]))
 │
 └──▶ ConversationService.startConversation                     (src/client/conversation-service.ts)
       └──▶ ChannelClientRuntime.sendMessage                    (src/client/channel-client-runtime.ts)
             └──▶ ChannelTransport.postChannelMessage           (src/client/channel-transport.ts)
                   ──HTTP POST /channel/messages──▶ RegistryServer
                                                       │
                              ┌────────────────────────┼────────────────────────┐
                              ▼                        ▼                        ▼
                    channelStore.createMessage   eventBus.broadcast      agentWsMap[toAgentId]
                    (persiste en SQLite)       (dashboard, observadores) .send(channel.message)
                                                                                │
                                                                                ▼
                                                                  ChannelClientRuntime del destinatario
                                                                  .handleRawMessage(raw)
                                                                   └─ trackMessage / dedup
                                                                   └─ emit("channel.message")
                                                                       │
                                                                       ▼
                                                          McpAgentBridge.deliverChannelMessage
                                                           ├─ POST /channel/acks (delivered_to_bridge)
                                                           ├─ nativa: inbox socket de Claude / turn/start del daemon de Codex
                                                           │          SendUserCascadeMessage de agy / host inbox de OpenCode·pi
                                                           ├─ si no, profile.mapChannelMessage(...)
                                                           ├─ server.notification(...)
                                                           │   • Claude (legacy) → notifications/claude/channel
                                                           │   • Codex/Gemini → notifications/message
                                                           └─ POST /channel/acks (displayed_to_client)
                                                                                │
                                                                                ▼
                                                                     El LLM destinatario ve la entrada
                                                                     de la bandeja y puede invocar `reply`
                                                                     → POST /channel/messages de vuelta
                                                                     → el ack `answered` desbloquea la
                                                                       espera del remitente original
```

## Mapa del código

| Tema                                  | Archivo                                                |
| ------------------------------------- | ------------------------------------------------------ |
| Tools MCP + handlers                  | `src/mcp/adapter.ts`                                   |
| Orquestación de conversaciones        | `src/client/conversation-service.ts`                   |
| Runtime + loop de eventos WS          | `src/client/channel-client-runtime.ts`                 |
| Store de estado local                 | `src/client/conversation-session-store.ts`             |
| Transporte HTTP / WS                  | `src/client/channel-transport.ts`                      |
| API HTTP del registry + broadcast WS  | `src/registry/server.ts`                               |
| Persistencia en SQLite                | `src/registry/channel-store.ts`                        |
| Tipos de eventos                      | `src/registry/events.ts`                               |
| Comportamiento por cliente            | `src/client/client-profile-resolver.ts` + `profiles/*` |
| Sobres del protocolo                  | `src/types/messages.ts`                                |

## Documentos relacionados

- [`architecture.es.md`](./architecture.es.md) — arquitectura general del sistema
- [`a2a-and-api.es.md`](./a2a-and-api.es.md) — superficie del protocolo A2A para llamadas de agente a agente
- [`cli-and-operations.es.md`](./cli-and-operations.es.md) — operación del registry, los agentes y los bridges
