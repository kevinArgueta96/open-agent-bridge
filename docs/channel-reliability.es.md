# Confiabilidad del canal — push notifications y estado de la bandeja

> 🌐 [English](./channel-reliability.md) · **Español**

> **Contexto histórico.** Este análisis cubre el push `notifications/claude/channel`, que hoy es solo el **fallback legacy** (Claude Code < 2.1.224 con `--dangerously-load-development-channels`). Claude Code ≥ 2.1.224 recibe los mensajes por su propio inbox socket y Codex ≥ 0.162 por su app-server daemon; ver [Client bridges](../README.md#client-bridges) en el README. Los hallazgos sobre el estado de la bandeja que siguen todavía aplican.

Este documento analiza dos bugs reportados en la capa de canal de `agent-bridge` y las correcciones que se aplicaron para resolverlos. También contrasta nuestra implementación con la spec oficial de channels de Claude Code ([code.claude.com/docs/en/channels-reference](https://code.claude.com/docs/en/channels-reference)) y lista las mejoras que siguen pendientes.

## Síntomas

1. **Las push notifications a veces dejan de llegar**: un mensaje de canal llega al registry pero nunca aparece en la sesión de Claude que lo recibe, y un sync posterior no lo vuelve a entregar.
2. **Mensajes ya resueltos reaparecen al arrancar**: cuando la consola se reinicia, conversaciones que ya estaban respondidas vuelven a aparecer en `channel_inbox` (y como eventos push) como si fueran nuevas.

Los dos bugs comparten la misma superficie de arquitectura — el camino `RegistryServer` → `ChannelClientRuntime` → `McpAgentBridge.deliverChannelMessage` — pero tienen causas raíz distintas.

## Repaso de la spec (channels de Claude Code)

De la referencia oficial, el contrato que este server tiene que cumplir:

- Capability declarada en el constructor del `Server` de MCP: `experimental: { 'claude/channel': {} }`.
- Método de notificación: `notifications/claude/channel` con esta forma:
  ```ts
  { content: string, meta?: Record<string, unknown> }
  ```
- El host envuelve el evento en un tag `<channel source="..." [meta]>...</channel>` dentro del contexto de Claude.
- Los canales de dos vías exponen una capability estándar de MCP `tools: {}` y una tool `reply` (nosotros exponemos `reply` y `message_client_session`).
- La spec **no** define garantías de entrega, dedup ni semántica de replay: eso es responsabilidad total del server del canal. Así que la corrección de la bandeja a través de reconexiones y reinicios corre por nuestra cuenta.

Nuestro `ClaudeClientProfile.mapChannelMessage` (`src/client/profiles/claude-client-profile.ts`) produce exactamente la forma que pide la spec, así que el formato en el cable no es el problema.

## Bug 1 — Las push notifications a veces dejan de llegar

### Causa raíz

`McpAgentBridge.deliverChannelMessage` (`src/mcp/adapter.ts`) tenía dos fallas:

1. **Carrera por marcar antes del push**. El id del mensaje se agregaba a `surfacedInboxMessageIds` *antes* de que corriera `tryPushNotification`. Si el push fallaba de forma permanente (por ejemplo, backpressure transitorio de stdio durante el `initialize` de MCP), el mensaje se registraba como fallido pero igual se consideraba "mostrado". El siguiente `syncRegistryToLocalStore` entonces lo salteaba, y el destinatario nunca lo veía.
2. **Reintentos insuficientes**. `tryPushNotification` reintentaba solo dos veces, con backoff lineal (`500ms × attempt`), lo que daba cerca de 1.5 s de resiliencia total. Eso es muy poco cuando stdio está ocupado o cuando el host está en medio del handshake.

### Corrección

En `src/mcp/adapter.ts`:

- `deliverChannelMessage` ya no marca el messageId por adelantado. El `surfacedInboxMessageIds.add(...)` se movió **adentro** de la rama `if (success)` de la promesa del push. Un push fallido ahora deja el mensaje disponible para el próximo sync.
- `tryPushNotification` subió a **5 intentos** con backoff exponencial con tope (`250, 500, 1000, 2000, 4000 ms`, con tope de 5 s). La resiliencia total ahora es de ~7.5 s, lo que cubre con margen el backpressure transitorio de stdio.

```ts
private async tryPushNotification(notification, channelMessage, maxRetries = 5) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try { await this.server.server.notification(notification); return true; }
    catch (err) { /* log + backoff exponencial con tope */ }
  }
  return false;
}
```

## Bug 2 — Mensajes resueltos reaparecen al arrancar

### Causa raíz

Se combinaron tres problemas independientes:

1. `seedFromSnapshot(messages)` (`src/client/channel-client-runtime.ts`) reproducía solo los **mensajes** del `ChannelConversationSnapshot`, nunca los **acknowledgements**. Entonces, después de un sync, el `ConversationSessionStore` local no tenía `lastAckState` para ninguna conversación: todos los hilos anteriores parecían "abiertos".
2. `surfacedInboxMessageIds` es un `Set` en memoria que se construye en `McpAgentBridge`. Está vacío en cada reinicio.
3. `syncRegistryToLocalStore` filtraba los mensajes solo por `fromAgentId !== self`, `not in surfacedInboxMessageIds`, aceptación del perfil y `expiresAt`. **No se verificaba si el registry ya había registrado un ack terminal** (`displayed_to_client`, `answered`, `failed`).

Resultado final al reiniciar: todo mensaje anterior que no habíamos enviado nosotros y que no había vencido se trataba como una notificación entrante nueva.

### Corrección

En `src/client/channel-client-runtime.ts`:

- `seedFromSnapshot` ahora acepta un parámetro opcional `acks` y los reproduce en orden de timestamp a través de `conversationStore.trackAck()`. Esto reconstruye `lastAckState`, `awaitingReply` y `pendingMessageIds` exactamente como estaban cuando el registry los persistió.

```ts
seedFromSnapshot(messages: ChannelMessage[], acks?: ChannelAck[]): void {
  for (const m of messages) this.conversationStore.trackMessage(m);
  if (acks) {
    const sorted = [...acks].sort((a, b) => a.timestamp - b.timestamp);
    for (const a of sorted) this.conversationStore.trackAck(a);
  }
}
```

En `src/mcp/adapter.ts → syncRegistryToLocalStore`:

- Se pasa `snapshot.acknowledgements` a `seedFromSnapshot` para que el store local refleje el historial de acks.
- Se arma, por conversación, un set de messageIds que ya llegaron a un **estado de ack terminal** (`displayed_to_client | answered | failed`) y se saltean al calcular `unsurfacedMessages`. También se agregan a `surfacedInboxMessageIds` para el dedup en proceso contra cualquier entrega en vivo concurrente.

```ts
const TERMINAL_ACK_STATES = new Set(["displayed_to_client", "answered", "failed"]);
// ...
const handledIds = new Set<string>();
for (const ack of snapshot.acknowledgements ?? []) {
  if (TERMINAL_ACK_STATES.has(ack.state)) handledIds.add(ack.messageId);
}
for (const msg of snapshot.messages) {
  if (msg.fromAgentId === this.clientAgentId) continue;
  if (this.surfacedInboxMessageIds.has(msg.messageId)) continue;
  if (handledIds.has(msg.messageId)) {
    this.surfacedInboxMessageIds.add(msg.messageId);
    continue;
  }
  // ... verificaciones de perfil y vencimiento
  unsurfacedMessages.push(msg);
}
```

Esta es la corrección canónica porque **el registro de acks en el SQLite del registry es la fuente de verdad**: sobrevive a reinicios, reconexiones e incluso a reinicios de la máquina. Ya no dependemos de un set en memoria como oráculo de deduplicación para la corrección entre reinicios.

## Por qué esto también cubre las reconexiones, no solo los reinicios

`syncRegistryToLocalStore` se llama desde dos lugares:

1. Después de la activación del cliente en `setupClientDetection.oninitialized`.
2. En cada `ws.open` (la conexión inicial y después de cada reconexión).

Los dos caminos ahora reconstruyen el historial de acks desde el registry, así que una caída transitoria del WS mientras un usuario escribía una respuesta del otro lado no puede hacer que esa respuesta vuelva a mostrarse como "nueva": su ack `answered` se reproduce primero.

## Bug 5 — Broadcasts duplicados en los reintentos de `POST /channel/messages`

### Síntoma

Si un cliente reintenta `POST /channel/messages` (error de red transitorio, o cualquier política futura de reintentos del lado del cliente) con el mismo `messageId` explícito, el registry volvía a emitir el mensaje. Los receptores tenían que deduplicar en su capa (cosa que ahora hacen, después de los Bugs 1–3), pero el propio registry estaba reemitiendo.

### Corrección

`ChannelStore.createMessage` ahora es idempotente sobre `messageId`:

- Devuelve `{ message, created }`.
- Si el `messageId` ya existe en `channel_messages`, devuelve la fila persistida con `created=false`. Se cambió el `INSERT OR REPLACE` por un `INSERT` simple, ya que los duplicados cortan antes de llegar ahí.
- Los dos handlers de `POST /channel/messages` en `src/registry/server.ts` (el endpoint moderno del canal y el shim legacy `claude.notify`) suprimen el broadcast global, el envío WS dirigido y el evento legacy `claude.notify` cuando `!created`. La respuesta HTTP igual devuelve el mensaje canónico persistido para que el reintento se pueda tratar como éxito; se agrega un flag `deduplicated: true` al body para observabilidad.

El resultado: los remitentes pueden reintentar sin riesgo ante cualquier falla transitoria, sin ensuciar las bandejas de los receptores.

## Bug 6 — `replyWith.agentId` exponía los IDs internos de Codex/Gemini

### Síntoma

`channel_inbox` devolvía `replyWith.agentId = latestInbound.fromAgentId`. Para los pares Codex/Gemini, esa era la identidad del cliente MCP interno (por ejemplo `client-codex-mcp-client-*`). Quienes copiaban el valor tal cual en `reply` disparaban el auto-redirect (corrección del Bug 4), pero la UX que se mostraba seguía filtrando un id que parecía incorrecto.

### Corrección

El handler de `channel_inbox` ahora trae la lista de agentes una sola vez por adelantado, arma un índice `(projectPath → bridge)` y resuelve `replyWith.agentId` al agentId del bridge para cualquier cliente interno de Codex/Gemini. El valor crudo original se conserva en un campo nuevo, `replyWith.originalFromAgentId`, para tener trazabilidad cuando hubo un redirect. Los pares Claude Code y los bridges pasan sin cambios (sin el campo `originalFromAgentId`).

Efecto neto: un LLM que copia `replyWith.agentId` directamente ahora ve el id del bridge desde el principio, el auto-redirect de `reply` no hace nada en ese caso, y la UX coincide con el destino real de la entrega.

## Bug 7 — Sets de dedup en proceso sin límite

### Síntoma

`McpAgentBridge.surfacedInboxMessageIds` y los `injectedMessageIds` de los bridges eran instancias simples de `Set<string>`. Su tamaño crece linealmente con el tráfico durante toda la vida del proceso: un daemon corriendo durante semanas iría perdiendo memoria de a poco, en proporción al volumen de mensajes.

### Corrección

Se introdujo `BoundedIdSet` (`src/client/bounded-id-set.ts`): un set ordenado por inserción con un tope fijo (por defecto 5 000 entradas) que desaloja el id más viejo cuando se desborda. Se aplicó en:

- `src/mcp/adapter.ts` — `surfacedInboxMessageIds`
- `src/client/codex-app-server-bridge.ts` — `injectedMessageIds`
- `src/client/gemini-acp-bridge.ts` — `injectedMessageIds`

El desalojo nunca puede causar una entrega duplicada: el registro de acks persistido en el registry es la fuente autoritativa para "¿ya manejé esto?", y los caminos de sync al arrancar / sync al reconectar reconstruyen el set en proceso desde ahí. Un set acotado solo significa que el mismo mensaje ya manejado podría no pasar una vez el chequeo de dedup en memoria después del desalojo; en ese punto entra el filtro de ack terminal del registry (Bugs 2 y 3) y lo saltea correctamente.

## Bug 8 — Conversaciones pendientes trabadas en `pending` para siempre

### Síntoma

Un mensaje con `expectsResponse=true` cuyo plazo `expiresAt` pasaba sin respuesta quedaba visible para el dashboard / la bandeja como `pending` (o, si el cálculo en el momento de la lectura lo marcaba, `expired`). El registry nunca *escribía* un ack terminal, así que los suscriptores que esperaban sobre la máquina de estados de la conversación no tenían ningún evento al cual reaccionar.

### Corrección

`ChannelStore.findExpiredAwaitingReply(now)` devuelve todos los mensajes con `expectsResponse=true`, `expiresAt <= now` y sin ack terminal (`answered` / `failed`). El server del registry corre un **ack sweeper** cada 60 s (`ACK_SWEEP_INTERVAL_MS`) que:

1. Encuentra los mensajes vencidos que esperan respuesta.
2. Para cada uno, persiste un ack `failed` con `actorId="registry"`, `actorType="registry"` y el detalle `"Expired without reply (registry sweeper)"`.
3. Emite un evento `channel.ack` para que los suscriptores en vivo vean la transición de estado.

Los remitentes que sondean `waitForAcknowledgement` ahora se desbloquean con `failed` en vez de agotar el timeout en silencio, y los dashboards reciben un estado final definitivo. El sweeper se arranca en `RegistryServer.start()` y se limpia en `stop()`.

## Bug 9 — Ventana de "mensaje perdido" en el peor caso después de una falla permanente del push

### Síntoma

Incluso con el backoff exponencial con tope de 5 intentos en `tryPushNotification` (corrección del Bug 1), si el host MCP se mantiene bajo backpressure sostenido durante ~7.5 s, el push falla de forma permanente. El mensaje queda en el registro de acks del registry y la siguiente llamada a `syncRegistryToLocalStore()` lo volvería a entregar, pero esa llamada solo corría en `ws.open` (es decir, en una reconexión) o en el `oninitialized` inicial. En una conexión estable de larga vida, el mensaje podía quedar sin mostrarse indefinidamente.

Lo mismo aplica a los bridges: si se perdía un evento `channel.message` (por ejemplo, por un WS medio abierto que el runtime todavía no marcó) y no hay reconexión, `syncMissedMessages` no volvía a correr.

### Corrección

Las dos capas ahora corren un **re-sync periódico** más, en el caso del adapter, un **sync diferido** que se dispara después de una falla permanente del push.

En `src/mcp/adapter.ts`:

- `periodicSyncTimer` — se arranca en `start()`, corre `syncRegistryToLocalStore()` cada 5 min. No hace nada mientras `clientAgentId` es null (antes del init).
- `delayedSyncTimer` — timer de un solo disparo de 15 s que `tryPushNotification()` programa cuando se rinde. Agrupa las ráfagas: si varias fallas permanentes caen dentro de la ventana, se dispara un solo sync diferido. El siguiente sync trae de una vez todos los mensajes sin mostrar.
- Los dos timers se limpian en `SIGINT` / `SIGTERM` / `beforeExit` (los caminos de limpieza que ya existían).

En `src/client/codex-app-server-bridge.ts` y `src/client/gemini-acp-bridge.ts`:

- `periodicSyncTimer` — se arranca después del `syncMissedMessages()` inicial en `start()`, se dispara cada 5 min. Se limpia en `stop()`.

### Cota sobre la pérdida de datos

La combinación de estos timers limita el peor caso a **15 s después de una falla permanente del push** o **5 min en régimen estable**. Junto con el ack sweeper del lado del registry (Bug 8, cada 60 s) y el dedup del lado del receptor (Bugs 2, 3, 7), ningún mensaje que el registry haya persistido puede quedar invisible para el destinatario indefinidamente.

## Bug 10 — `agentWsMap` podía retener sockets zombis medio abiertos

### Síntoma

`agentWsMap` es la tabla de ruteo que le permite al registry entregar un `channel.message` directamente al WS de su destino. Cuando el socket TCP subyacente de un cliente muere sin un cierre limpio del WS (partición de red, proceso matado por el sistema operativo, timeout por inactividad en un NAT), el keepalive del WS termina detectándolo por los pongs perdidos; pero hasta entonces, `targetWs.readyState` puede seguir reportando `OPEN`. Resultado: el registry llama a `targetWs.send(...)`, los bytes no van a ningún lado, y el destinatario queda invisible en silencio hasta que se dispara el evento `close` natural.

### Corrección

Tres cambios en `src/registry/server.ts`:

1. **Keepalive más rápido.** El intervalo de ping bajó de 25 s a **15 s**. La ventana zombi en el peor caso baja de ~50 s a ~30 s.
2. **Desalojo inmediato al terminar.** Cuando el intervalo de keepalive termina un cliente cuyo flag `_isAlive` sigue en false, ahora también borra de inmediato la entrada correspondiente de `agentWsMap`, en vez de esperar a que suba el evento `close` natural. Cada WS se marca con `_identifiedAgentId` en el momento de identificarse, así que la búsqueda es O(1).
3. **Helper `sendToAgent(agentId, payload)`.** Centraliza todos los puntos de llamada de entrega dirigida (5 en total: 2× POST `/channel/messages`, 1× reintento, 1× `/agents/:id/message`, 1× `agent.message` entrante por WS). Verifica `readyState === OPEN`, envuelve `ws.send` en try/catch y, ante cualquier falla (o un estado que no sea OPEN), borra de inmediato la entrada de `agentWsMap`. Así, un zombi descubierto en el momento del envío se desaloja *ahora*, sin esperar al próximo ciclo de ping.

### Efecto neto

Junto con el re-sync periódico (Bug 9) y el dedup del lado del receptor (Bugs 2/3/7), el registry ya no puede enrutar un mensaje a un WS muerto por más de un intento de envío. Después del desalojo, el tráfico siguiente para ese agente cae al broadcast del eventBus (que todos los clientes WS de dashboard / observadores siguen viendo), y cuando el cliente se reconecta, su handler de identificación marca una entrada nueva en `agentWsMap`. El `syncRegistryToLocalStore` que se dispara en `ws.open` vuelve a entregar entonces todo lo que se haya perdido.

## Bug 11 — SQLite crece para siempre

### Síntoma

`channel_messages` y `channel_acks` no tenían política de retención. Un registry corriendo durante meses acumulaba todos los mensajes enviados alguna vez, haciendo crecer el archivo SQLite linealmente y volviendo más lentas las llamadas a `listConversations` / `getConversation`. Tampoco había forma de descartar conversaciones que al usuario definitivamente no le interesaban.

### Corrección

`ChannelStore.deleteConversationsOlderThan(cutoff)` recorre `channel_messages`, encuentra todas las conversaciones cuyo `created_at` más reciente está por debajo del corte y borra las filas correspondientes de las tres tablas del canal (`channel_messages`, `channel_acks`, `channel_suppressed_conversations`). Devuelve la cantidad de conversaciones borradas para el log.

`RegistryServer.sweepStaleConversations()` corre cada hora (`CONVERSATION_CLEANUP_INTERVAL_MS = 60 * 60_000`) y usa una ventana de retención de 30 días (`CONVERSATION_RETENTION_MS`). Las conversaciones en uso activo mantienen su `created_at` actualizado con cada mensaje entrante nuevo, así que el corte en la práctica mide "tiempo desde la última actividad": los hilos activos nunca se ven afectados. El timer se arranca en `start()` y se limpia en `stop()`.

Los tests cubren: borrado de conversaciones viejas, cascada a las filas de acks/supresión, conservación de conversaciones con mensajes de edades mixtas (cualquier mensaje reciente mantiene vivo el hilo entero) y el caso en que no hay nada que hacer.

## Bug 12 — El `initialize` de Gemini ACP agotaba el timeout a los 30 s

### Síntoma

Quienes arrancaban `agent-bridge gemini start` veían que el bridge lanzaba `gemini --acp`, enviaba el request JSON-RPC `initialize` y después se quedaba colgado 30 s antes de fallar con `Request initialize (id=1) timed out after 30000ms`. El bridge no daba ningún diagnóstico útil.

### Causas raíz (dos distintas, ambas en `src/client/gemini-acp-client.ts`)

**1. Campo `clientCapabilities.auth` no estándar**. El payload anterior incluía un bloque `auth: { terminal: false }` que no existe en la [spec de inicialización de ACP](https://agentclientprotocol.com/protocol/initialization). Algunos builds del CLI de Gemini parsean el request de forma estricta y, en silencio, nunca escriben una respuesta cuando el schema no coincide. Se quitó; la forma nueva es exactamente la que define la spec:

```json
{
  "protocolVersion": 1,
  "clientInfo": { "name": "agent-bridge", "version": "0.1.0" },
  "clientCapabilities": {
    "fs": { "readTextFile": false, "writeTextFile": false },
    "terminal": false
  }
}
```

**2. Faltaba la llamada a `authenticate` cuando el agente la requiere**. La spec de ACP lista `authenticate` como un **método core**, y la respuesta de `initialize` trae `authMethods: []`. Un array vacío significa que el agente ya está autenticado (variable de entorno, caché de OAuth); un array no vacío significa que el cliente **tiene que** llamar a `authenticate({ methodId })` antes de cualquier otro request, o el agente se cuelga en `session/new`.

Antes el bridge descartaba la respuesta de `initialize` e iba directo a `session/new`. Ahora `connect()` corre:

```
spawn gemini --acp
  → performInitialize()           // captura la respuesta
  → maybeAuthenticate(initResult) // llama a authenticate(methodId) si authMethods no está vacío
  → openSession()                 // session/new
```

Las fallas de `authenticate` producen un mensaje de error claro que nombra los métodos disponibles y le dice al operador cómo resolverlo (`export GEMINI_API_KEY=...` o correr `gemini` una vez en una TTY para OAuth).

**3. Defensivo: también se escanea stderr en busca de frames JSON-RPC**. Algunos builds de Gemini mezclan stdout / stderr de forma inconsistente. Cada línea de stderr se reenvía para que sea visible Y, si parsea como JSON-RPC, se despacha por el mismo `handleLine` que stdout. Las versiones que se comportan bien no se ven afectadas.

### Telemetría — variables de entorno de debug oficiales del CLI de Gemini

Cuando `--debug` no alcanza, la [doc de ACP de Gemini](https://geminicli.com/docs/cli/acp-mode/) trae un canal de telemetría estructurada que captura en un archivo cada request y cada respuesta de ACP:

```bash
export GEMINI_TELEMETRY_ENABLED=true
export GEMINI_TELEMETRY_TARGET=local
export GEMINI_TELEMETRY_OUTFILE=/tmp/gemini-acp.log.json

agent-bridge gemini start --project "..." --debug
```

`/tmp/gemini-acp.log.json` pasa a ser la fuente de verdad del lado del agente: sirve cuando los logs del bridge y el agente no coinciden sobre si un frame se envió.

## Tests

Tres suites de tests cubren los caminos críticos:

- `src/__tests__/channel-store-idempotency.test.ts` — `createMessage` devuelve `created=true` en la primera inserción y `created=false` ante un `messageId` duplicado, sin sobrescribir; `findExpiredAwaitingReply` filtra correctamente por `expiresAt`, `expectsResponse` y el último estado de ack.
- `src/__tests__/seed-from-snapshot.test.ts` — `seedFromSnapshot(messages, acks)` reconstruye `lastAckState` y `awaitingReply`; los acks se aplican en orden de timestamp, así que gana el más reciente.
- `src/__tests__/bounded-id-set.test.ts` — capacidad, desalojo FIFO, agregar un duplicado no hace nada, semántica de clear.

`pnpm test` está en verde: 58 tests en 5 suites (las ya existentes `channel-dedup` y `registry-store` más las tres nuevas).

## Mejoras que siguen pendientes

Todavía no están implementadas, pero se desprenden naturalmente:

| Mejora                                                                                           | Por qué                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persistir `surfacedInboxMessageIds` en un archivo sqlite/json chico bajo `.agent-bridge/`        | Doble resguardo para los casos en que un mensaje se envió por push (ack `displayed_to_client` publicado) pero el host se cayó antes de procesarlo. Hoy el siguiente sync lo vuelve a enviar: suele ser inofensivo, pero vale la pena eliminarlo. |
| TTL del lado del server para los acks `queued`                                                   | Si un destinatario nunca devuelve un ack `delivered_to_bridge` dentro de N minutos, el registry puede marcar el mensaje como `failed` y mostrarlo en el dashboard para que actúe el operador. |
| Desalojo de WS viejos guiado por heartbeat                                                       | `agentWsMap` puede retener un WS medio abierto que no dispara `close` de inmediato. El ping sobre `_isAlive` ya existe; hay que acortar el intervalo y desalojar de forma agresiva. |
| Cola de notificaciones que tenga en cuenta el backpressure                                       | Cuando `server.server.notification` falla una y otra vez, encolar las notificaciones en vez de descartarlas después de los reintentos. Vaciar la cola en el siguiente push exitoso. |
| Idempotencia en `POST /channel/messages`                                                         | El transporte ya soporta `messageId` en el body, pero el registry podría responder 200-OK ante duplicados en vez de insertar una fila nueva. Evita broadcasts WS duplicados en los reintentos. |
| Marca de agua de ids mostrados por conversación                                                  | En vez de un Set por mensaje, llevar el `createdAt` más alto que se mostró por conversación. Memoria acotada sin importar el largo de la bandeja.                            |

## Bug 3 — La misma clase de bugs en los bridges de Codex / Gemini

### Contexto

`McpAgentBridge` es el cliente del canal cuando el host es **Claude Code** (un server MCP que habla `notifications/claude/channel`). Para **Codex** y **Gemini** el cliente del canal es un daemon aparte que:

- lanza el proceso del agente subyacente (`codex app-server` / `gemini --acp`),
- mantiene una única sesión ACP/JSON-RPC de larga vida,
- ante cada `channel.message` entrante, **inyecta** el contenido en el agente como el prompt de un turno nuevo.

Estos dos daemons viven en `src/client/codex-app-server-bridge.ts` y `src/client/gemini-acp-bridge.ts`. Los dos se suscriben al mismo stream de eventos WS del registry y usan la misma maquinaria de `ChannelTransport` / `ChannelClientRuntime`, así que heredan la confiabilidad a nivel del registry que ya corregimos para Claude.

Pero tenían dos huecos **propios de los bridges**:

1. **Sin sync al arrancar.** Los bridges solo escuchaban los eventos `channel.message` en vivo. Cualquier mensaje que llegaba al registry mientras el bridge estaba desconectado (reinicio de la máquina, reinicio del daemon, caída transitoria) nunca se inyectaba en el agente subyacente. Desde el punto de vista del usuario, "los mensajes dejaron de llegar", aunque el registry los tenía persistidos.
2. **Sin dedup de los mensajes inyectados.** Como el registry puede emitir el mismo `channel.message` más de una vez (reintentos del remitente, conversaciones que reviven, replays de snapshots que se superponen con eventos en vivo), el bridge podía volver a inyectar el mismo prompt: el agente veía turnos duplicados.

### Corrección

Tanto en `codex-app-server-bridge.ts` como en `gemini-acp-bridge.ts`:

- **`injectedMessageIds: Set<string>`** — se llena con (a) cada inyección exitosa en proceso y (b) los acks terminales que pertenecen a este actor bridge al arrancar/reconectar.
- **`syncMissedMessages()`** — un método nuevo que se llama después de `activateClient(...)` y en cada `ws.open`. Trae todas las conversaciones desde la API HTTP del registry, recorre `acknowledgements` y:
  - Marca en `injectedMessageIds` todo mensaje para el que el registry ya vio un ack de este bridge como `delivered_to_bridge | answered | failed`.
  - Vuelve a pasar por `enqueueOrInject` todo mensaje dirigido a nosotros (o de broadcast) que todavía no fue manejado, que no es nuestro y que no venció.
- **Dedup de `channel.message` en vivo** — el handler ahora corta antes cuando `injectedMessageIds.has(messageId)`.
- **Marcar al tener éxito** — `injectedMessageIds.add(...)` se llama *antes* de publicar el ack `delivered_to_bridge`, para que no se cuele un re-broadcast en el mismo tick.

El contrato pasa a ser: el **registro de acks persistido en el registry** es la única fuente de verdad para "¿este bridge ya inyectó este mensaje?", y sobrevive a reinicios y reconexiones.

### Por qué esto encaja con las superficies de los protocolos

- **Codex app-server**: el app-server de Codex (`codex app-server --listen ws://...`) acepta pedidos de inyección a través del `CodexAppServerClient` del bridge, que habla JSON-RPC sobre WS con el proceso `codex` lanzado. El protocolo expone `turn/start` (etc.) pero no ofrece replay ni una semántica de "qué me perdí": la recuperación tiene que vivir por encima. Eso es exactamente lo que da `syncMissedMessages()`.
- **Gemini ACP**: según la [spec de ACP](https://agentclientprotocol.com/protocol/prompt-turn) (`session/prompt` + notificaciones `session/update` + `session/cancel`), cada prompt es un ciclo de turno completo que termina en un `StopReason`. No existe a nivel de protocolo un "listar los prompts perdidos desde la última vez": el replay vuelve a ser responsabilidad del bridge. Nuestro `syncMissedMessages()` se alinea con esto: hace su propio replay contra el registry y después pasa los prompts uno por uno por `client.sendPrompt(...)`, para que cada uno corra como un turno ACP normal.

Los bridges ya declaraban las capabilities correctas en sus respectivos handshakes de `initialize` (`tui_app_server` del app-server de Codex para la inyección de turnos; `session/new` de Gemini ACP con `cwd` + `mcpServers`), así que el único hueco era la capa de recuperación de más alto nivel, que ahora está cerrado.

## Bug 4 — La trampa de ruteo "trabado en `delivered_to_bridge`" de Codex/Gemini

### Síntoma (de una sesión real)

Una sesión de Claude Code le envió un mensaje a un par Codex y recibió una respuesta. La respuesta llegó como un push `<channel>` con `from_agent=client-codex-mcp-client-*`. Claude después envió un mensaje de seguimiento usando *ese* `fromAgentId` como destinatario. El seguimiento quedó en el estado `delivered_to_bridge` y **nunca avanzó** a `displayed_to_client` ni a `answered`. El agente Codex nunca vio el mensaje.

### Causa raíz

Una sesión de Codex (o de Gemini) que carga `agent-bridge` como plugin MCP registra **dos** entradas en el registry para el mismo proyecto:

- **Daemon bridge** — `client-codex-bridge-*` / `client-gemini-bridge-*`. Inyecta los mensajes como prompts de turnos nuevos vía el protocolo ACP/app-server subyacente. **Puede entregarle al agente.**
- **Cliente MCP interno** — `client-codex-mcp-client-*` / `client-gemini-mcp-client-*`. Corre *dentro* del agente y recibe eventos push `notifications/message`, ante los que Codex/Gemini no reaccionan. **No puede entregarle al agente.**

Cuando el agente interno usa su tool `reply`, el `fromAgentId` resultante es la identidad del **cliente MCP interno**. Ese es el ID que cualquier remitente copiaría naturalmente como siguiente destinatario, pero es el destino equivocado para la entrega, porque solo el bridge puede inyectar un turno.

El resultado es el modo de falla documentado: el mensaje llega al registry, el registry lo emite, el cliente interno recibe un push ante el que no reacciona, el bridge lo ignora (`toAgentId !== bridge.clientAgentId`) y el mensaje se queda para siempre en `delivered_to_bridge`.

### Corrección

Dos cambios en `src/mcp/adapter.ts`:

1. **Helper `resolveDeliverableTarget(target)`.** Dada cualquier entrada del registry, si su `clientName` parece de Codex o de Gemini y su `clientVersion` **no** es una variante bridge (`app-server-bridge` / `acp-bridge`), busca la entrada bridge que corresponde al mismo `projectPath` y devuelve esa. Devuelve la entrada original sin tocar para los pares Claude Code y para las entradas que ya son un bridge.
2. **Se aplica de forma transparente** en los dos caminos de escritura:
   - `handleMessageClientSession` — después de `resolveClientSession(...)`, redirige a través de `resolveDeliverableTarget`. El destinatario que se ve en el cable es el bridge, aunque el usuario haya pasado el agentId de un cliente interno.
   - Handler de `reply` — el mismo redirect sobre el argumento `agentId` antes de pasárselo a `ConversationService.replyAndAcknowledge`. Así, copiar `replyWith.agentId` tal cual desde `channel_inbox` siempre funciona, incluso cuando ese ID es el cliente MCP interno de una sesión de Codex/Gemini.

El redirect se loguea una vez por llamada (`[MCP] Auto-redirect <inner> → <bridge>`), así que es observable pero no le aparece al LLM.

### Reescritura de las descripciones de las tools

Las descripciones de las tools MCP y las `instructions` de nivel superior del constructor de `McpServer` se reescribieron para que cualquier cliente LLM (Claude, Codex, Gemini, otros en el futuro) pueda entender las reglas sin documentación externa:

- **Las `instructions` a nivel del server** ahora dicen explícitamente: bridges vs. clientes internos, qué puede hacer cada uno, que el adapter redirige automáticamente y la señal típica de falla (`delivered_to_bridge` que no avanza).
- **La descripción de `message_client_session`** documenta la semántica de entrega por tipo de destino y aclara que cualquier agentId de cliente interno se redirige automáticamente, así que quien llama puede copiar `from_agent` / `replyWith.agentId` directamente.
- **La descripción de `reply`** le dice explícitamente a quien llama que copie `replyWith.agentId` tal cual y que no intente reemplazarlo a mano por un ID de bridge: el adapter se encarga.

Este es el cambio que evita que el bug reaparezca cada vez que un agente nuevo (o una revisión nueva de un LLM) empieza a usar el CLI.

## Archivos modificados

- `src/client/channel-client-runtime.ts` — `seedFromSnapshot` acepta y reproduce los acks.
- `src/mcp/adapter.ts` — `deliverChannelMessage` posterga `surfacedInboxMessageIds.add` hasta que el push tiene éxito; `tryPushNotification` usa 5 intentos con backoff exponencial con tope; `syncRegistryToLocalStore` saltea los mensajes con acks terminales; **agrega `resolveDeliverableTarget` para el auto-redirect interno→bridge, aplicado en `message_client_session` y `reply`; reescribe las `instructions` del server y las descripciones de las tools para documentar las reglas de ruteo.**
- `src/client/codex-app-server-bridge.ts` — agrega el dedup con `injectedMessageIds`, `syncMissedMessages()` al arrancar y en cada `ws.open`, y deduplica los eventos `channel.message` en vivo.
- `src/client/gemini-acp-bridge.ts` — las mismas correcciones que el bridge de Codex (además ya tenía un hook de re-identificación en `ws.open` de un commit anterior; el sync ahora está enganchado ahí).

## Verificación

`pnpm run build` (es decir, `tsc`) pasa.

La verificación de comportamiento sigue pendiente; prueba manual recomendada:

1. Desde el cliente A, enviá `message_client_session` al cliente B con `expectsResponse=true`.
2. Desde el cliente B, respondé con `reply`. Confirmá `lastAckState=answered` en `channel_inbox`.
3. Reiniciá el cliente B. Abrí una sesión nueva.
4. **Antes de la corrección**: el mensaje reaparece como un ítem pendiente de la bandeja.
5. **Después de la corrección**: `channel_inbox(pendingOnly=true)` devuelve "No pending channel conversations".

Para la corrección de confiabilidad del push, simulá backpressure de stdio escribiendo una respuesta MCP grande justo antes de que llegue un mensaje de canal; con el presupuesto anterior de 2 reintentos el mensaje se perdía, con el presupuesto nuevo de 5 reintentos + exponencial llega.

## Documentos relacionados

- [`channel-messaging-flow.es.md`](./channel-messaging-flow.es.md) — flujo de punta a punta y arquitectura
- [`a2a-and-api.es.md`](./a2a-and-api.es.md) — superficie del protocolo A2A
- [Referencia de channels de Claude Code (externa)](https://code.claude.com/docs/en/channels-reference)
