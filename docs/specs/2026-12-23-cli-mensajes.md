# Etapa 3: que `ask`, `broadcast` y `health` lleguen a las sesiones

Resuelve F3, F12 (solo `ask`), F13, F14 y F30 del [spec funcional](2026-12-23-cli-funcional.md), y V2, V8, V14 y V15 (solo `health`) del [visual](2026-12-23-cli-visual.md). Donde difieran, vale este documento.

**Sesión**: entrada con `entryType === "client"` (Claude Code, Codex, OpenCode…). No tiene URL; se llega por el gateway A2A del registry. **Agente**: el de `oab start`, con URL; sigue como hoy, por HTTP directo.

La parte común está en `src/cli/lib/messages.ts` y en `RegistryClient` (`sendToSession`, `getSessionTask`). Los comandos la usan; no la repiten.

## Reglas comunes

- stdout lleva solo el resultado. Avisos, avance y errores van a stderr.
- El avance (`withProgress`) solo aparece si stderr es una terminal.
- Nunca se elige entre varios destinos: se listan y no se envía nada.
- Los errores usan `fail` / `reportError`. Un error del agente no se presenta como del registry.

## `ask <agent> <message>`

| Caso | stdout | stderr | Código |
|---|---|---|---|
| La sesión contesta | la respuesta | avance | 0 |
| No contesta en `--timeout <seconds>` (300 por defecto) | vacío | `✗ <name> did not answer in <n>s`, que el mensaje ya fue entregado, que reenviarlo abre otro turno y el id de la tarea; y si la sesión se cerró mientras tanto | 1 |
| Sesión sin conexión ahora | igual que arriba | además, antes de esperar: `⚠ <name> is not connected right now. It will see the message when it reconnects` | según responda |
| `--no-wait` | id de la tarea | el mismo aviso si la sesión no está conectada | 0 |
| Ctrl-C mientras espera | vacío | que el mensaje ya se envió | 130 |
| La tarea termina en `failed` | vacío | `✗ <name>: <motivo>` | 1 |
| `--json` | la tarea completa, también si falló o venció | igual | igual |
| `--timeout` no es un número mayor que 0 | vacío | error claro, sin enviar | 1 |
| `--skill` con una sesión, o `--no-wait` con un agente | vacío | error que lo explica, sin enviar | 1 |

- `--timeout` también vale para agentes (`new A2AClient(url, ms)`), hasta 300 s: el `fetch` de Node corta ahí. Un valor mayor da error sin enviar.
- Se borran `--relay` y `--stream`.
- `delegate`: `Delegating to…` pasa a stderr con el mismo avance, y una tarea `failed` va a stderr con código 1. No cambia nada más.

## `broadcast <message>`

- A las sesiones les manda un **aviso** (`expectsResponse: false`) y no espera respuesta. Cada aviso igual abre un turno, que gasta tokens; la descripción del comando lo dice.
- A los agentes, como hoy: espera la tarea.
- Un solo mensaje por sesión: si tiene puente (Codex, OpenCode), va por él, igual que en `ask`. El dashboard no cuenta. Llega a todas las identidades.
- Cada línea sale apenas se conoce: un agente lento no oculta a los demás.
- Una línea por destino, con nombre e ID completo: `✓ <name> (<id>)  sent` para sesiones (con un aviso si no está conectada) y `answered` para agentes; `✗ <name> (<id>)  <motivo>` si falló o si la tarea terminó en `failed`.
- Código 1 si falló alguno. Un fallo no frena a los demás.
- `--json` conserva los campos actuales (`agent`, `agentId`, `status`, `result`, `error`).
- Un mensaje vacío da error sin enviar.

## `health [agent]`

- Sesión: `✓ <name> (<id>)` y `Status: connected`, o `✗` y `Status: not connected`. Sin línea `URL:`.
- Agente: como hoy.
- Sin agentes: `No agents registered`, código 0.
- `health <algo>` acepta lo mismo que `ask`: ID, nombre o parte.
- `--json` conserva los campos; para sesiones, `reachable` es si está conectada y `liveStatus` es `connected` o `disconnected`.
- El código de salida no cambia en esta etapa (F4).

## Fuera de esta etapa

Streaming, cancelar una tarea, `prune` con nombres ambiguos y los códigos de `health`, `status` y `doctor`.
