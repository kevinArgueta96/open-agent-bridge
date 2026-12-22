# Spec: entrega de mensajes a OpenCode 1.x y destinatario explícito (issue #14)

**Objetivo:** un mensaje aceptado por OAB abre exactamente un turno en la sesión correcta, o el remitente recibe un error. Nunca se pierde en silencio ni llega a otro agente.

**Fuera de alcance:** dashboard con token, OpenCode < 1.18.29, cambiar la entrega de OpenCode 2.

## Respuesta esperada por caso

| # | Situación | Respuesta esperada |
|---|---|---|
| C1 | Bob tiene una sesión activa | Un solo turno en esa sesión; Alice recibe PONG en la suya |
| C2 | Bob recién reiniciado, sin eventos; tiene sesión vieja, reciente y de subagente | Llega a la reciente; nada en la vieja ni en la del subagente |
| C3 | Bob no tiene ninguna sesión | Se crea una sesión `open-agent-bridge` y el turno se abre ahí |
| C4 | La sesión activa de Bob fue borrada | Llega a la más reciente que queda |
| C5 | El último evento de Bob es de un subagente | Llega a la sesión principal (la madre), no a la del subagente |
| C6 | Bob está apagado y Alice usa su ID | Error `not found`; Alice no recibe su propio mensaje |
| C7 | Alice usa un prefijo que coincide con varias sesiones | Error `matches N client sessions`; no se envía nada |
| C8 | Alice usa un prefijo que coincide con una sola | Se entrega como en C1 |
| C9 | `localhost` también resuelve a `::1` (Docker) | El adaptador encuentra el registro local y los agentes se registran |
| C10 | OpenCode rechaza el prompt | Queda `could not deliver a channel message` en el log |
| C11 | Un OpenCode se conecta y OAB avisa "X is now connected" | Ninguna sesión abre un turno ni se crea una sesión por ese aviso |
| C12 | Bob está apagado y Alice usa un prefijo que solo coincide con ella misma | Error `not found`; nunca se resuelve al remitente |
| C13 | Bob trabaja en una sesión y se renombra o borra otra | Llega a la sesión en la que trabaja |
| C14 | Dos mensajes llegan a la vez y Bob no tiene sesiones | Se crea una sola sesión, con los dos turnos y las dos respuestas |
| C15 | La sesión de Bob está en modo `plan` (solo lectura) | El turno corre en `plan`, no en `build` |

C1 a C15, menos C9 y C10, valen igual en un registro local sin token y en un hub con token y cada OpenCode en su máquina.

## Diseño
- **Plugin (OpenCode 1):** antes de entregar, confirma con `session.get` que la sesión activa existe; si es de un subagente, sube a la madre. Si no hay, usa la más reciente del proyecto; si tampoco, crea una. Conserva el agente y el modelo del último mensaje del usuario, y entrega de a un mensaje. Envía con `promptAsync({ path, body })` y `throwOnError`.
- **Adaptador:** `clientId` se resuelve por ID exacto o por prefijo único, nunca al propio remitente. Si no, error. Un `clientType` sin sesiones también es error.
- **Bridge y respuestas:** solo Codex se redirige al bridge de Codex; una respuesta va a la sesión que escribió, no a un servidor de agente abierto en el mismo proyecto.
- **Avisos de conexión (`presence`):** se registran, pero no se muestran al modelo.
- **Registro:** escucha por defecto en `127.0.0.1` en lugar de `localhost`, y `registry start` avisa si ya hay uno en ese puerto.

## Aceptación
Tests automáticos y `tsc` en verde, y tres corridas completas seguidas de C1–C9 y C11–C15 en OpenCode 1.19.5 real, en modo local y en modo hub. C10 se cubre con test automático.
