# Plan: OAB por la red (hub compartido)

Rama: `feat/network-hub`. Estado: plan, sin código todavía.

## Objetivo

Que sesiones de agentes en máquinas distintas se manden mensajes a través de
un registry compartido ("hub"), con la misma experiencia que hoy en local: el
mensaje llega como turno nuevo y se responde con `reply`. Hacia afuera, el hub
habla A2A para que cualquier cliente A2A pueda escribirle a una sesión.

## Supuestos (corregir si no aplican)

1. Los participantes son de confianza: tus máquinas o las de tu equipo. No es
   un servicio público multi-inquilino.
2. El hub corre en una máquina alcanzable por todos (LAN, VPN/Tailscale, o
   internet detrás de un proxy con TLS).
3. Un secreto compartido alcanza para la primera versión. Tokens por persona
   quedan para después.
4. Cada máquina sigue corriendo su agente y su adapter localmente; solo el
   registry se comparte.

## Cómo funciona hoy y por qué ayuda

- Todo pasa por el registry: los adapters se registran por HTTP y reciben por
  un WebSocket **saliente** hacia `/ws` (`src/client/channel-transport.ts`).
  Las máquinas cliente no necesitan abrir puertos: sirve detrás de NAT.
- Casi todos los comandos ya aceptan `--registry-url`.
- El registry escucha solo en `localhost` (`src/registry/server.ts:663`), no
  tiene autenticación y tiene CORS `*`.
- El id de sesión es `sha1(cliente, ruta, identity)`
  (`buildStableClientAgentId`, `src/mcp/adapter.ts:93`): dos máquinas con la
  misma ruta chocan, y `AgentStore.register` expulsa a la otra.
- `ensureRegistry` (`src/cli/lib/runtime.ts`) levanta un daemon local si el
  registry no responde, aunque la URL sea remota.
- El servidor A2A de cada agente (`src/agent/server.ts`) escucha en
  `localhost` y registra URLs `localhost`.

## Diseño

Hub y radios: los clientes solo hacen conexiones salientes al hub. No se
conectan entre sí. El transporte interno cliente↔hub sigue siendo el actual
(HTTP + WebSocket); A2A se expone en el borde del hub (fase 4).

Alternativas descartadas:

- **Peer-to-peer con A2A directo entre máquinas:** cada máquina tendría que
  abrir puertos y gestionar TLS y credenciales; no funciona detrás de NAT.
- **Federación entre registries:** resuelve un problema que todavía no hay
  (varios hubs). Se puede agregar encima de este diseño.

## Fases

Cada fase es un PR que se puede mergear solo. Las fases 1 a 3 dan la función
completa; la 4 agrega A2A hacia afuera.

### Fase 1 — El hub acepta conexiones de red, con autenticación

Componentes:

- `src/registry/server.ts`
  - Opción `host` (por defecto `localhost`).
  - Middleware de token `Authorization: Bearer` en todas las rutas HTTP salvo
    `/health`, y en el upgrade del WebSocket. Comparación con
    `timingSafeEqual`.
  - Sin token configurado: comportamiento actual (solo local).
  - **Se niega a arrancar** con host no local y sin token.
  - CORS: `*` solo sin token; con token, sin cabeceras CORS (el dashboard se
    sirve desde el mismo origen).
  - Límite de tamaño en `express.json` y en el contenido del mensaje.
- `src/cli/commands/registry.ts`, `src/cli/lib/runtime.ts`
  - `oab registry start --host <addr> --token-file <ruta>` (o
    `$AGENT_BRIDGE_TOKEN`). `oab registry token` genera uno
    (`randomBytes(32)`) y lo guarda con permisos 0600.
- `dashboard/`: pide el token una vez y lo manda en cada request.

TLS no se implementa en OAB: se documenta ponerlo detrás de Caddy/nginx o
usar Tailscale. `doctor` avisa si la URL remota es `http://`.

Tests (`src/__tests__/registry-auth.test.ts`):

- Sin token configurado, las rutas responden como hoy.
- Con token: 401 sin cabecera, 401 con token incorrecto, 200 con el correcto.
- `/health` responde sin token.
- El upgrade de `/ws` sin token se rechaza; con token conecta.
- Arrancar con `host: "0.0.0.0"` y sin token lanza error.
- Un cuerpo por encima del límite devuelve 413.

### Fase 2 — Los clientes apuntan a un hub remoto

Componentes:

- `src/client/remote-config.ts` (nuevo): resuelve `{ registryUrl, token }`
  con este orden: flag `--registry-url` → `$AGENT_BRIDGE_REGISTRY_URL` y
  `$AGENT_BRIDGE_TOKEN` → `~/.config/open-agent-bridge/remote.json` (0600) →
  `http://localhost:4999`. Mismo patrón que `prompt-template.ts`. Solo
  global: un repo no puede redirigir tus mensajes a otro servidor.
- `src/client/registry-client.ts`: un único `request()` que agrega la
  cabecera; hoy son `fetch` sueltos.
- `src/client/channel-transport.ts`: token en el handshake del WebSocket.
- `src/cli/lib/runtime.ts`: `ensureRegistry` no levanta daemon si la URL no
  es local; falla con un mensaje claro.
- `src/cli/commands/remote.ts` (nuevo): `oab remote set <url>` (pide el
  token sin eco), `oab remote show`, `oab remote clear`.
- Los comandos que hoy tienen el default `http://localhost:4999` escrito a
  mano pasan a usar el resolvedor.
- `src/cli/commands/doctor.ts`: muestra el hub en uso, si responde, si el
  token es válido y si va sin TLS. Nunca imprime el token.

Tests (`src/__tests__/remote-config.test.ts`):

- Orden de resolución completo, con `XDG_CONFIG_HOME` temporal.
- El archivo se escribe con modo 0600.
- `RegistryClient` manda la cabecera cuando hay token y no la manda si no.
- `ensureRegistry` con URL remota caída no llama a `startDaemon`.

### Fase 3 — Identidad entre máquinas

Componentes:

- `src/mcp/adapter.ts`: `buildStableClientAgentId` incluye el host **solo
  cuando el registry es remoto**, para no cambiar los ids locales existentes.
  `$AGENT_BRIDGE_HOST` permite fijar el nombre (y simular máquinas en tests).
- `src/registry/store.ts`: `sameClientSession` y `sameProjectAgent` comparan
  también `host`.
- `src/mcp/adapter.ts` (`list_agents`, `message_client_session`): muestran
  el host en cada fila; si `project` coincide en más de una máquina, el
  error lista los candidatos y pide `clientId`.
- `src/client/injection-prompt.ts`: `{{header}}` nombra la máquina de origen
  y se agrega el placeholder `{{senderHost}}`.
- `src/cli/commands/prune.ts`: ya filtra por host; solo se agrega el test.
- En modo red, el registry rechaza un mensaje cuyo `fromAgentId` no sea el
  agente registrado en esa conexión. Con secreto compartido no evita la
  suplantación entre miembros, pero sí errores y clientes viejos.

Tests:

- `registry-store.test.ts`: misma ruta y cliente en dos hosts coexisten; en
  el mismo host se siguen reemplazando.
- `stable-agent-id.test.ts`: el id local no cambia; con hub remoto, dos
  hosts dan ids distintos.
- `peer-type-label.test.ts`: la fila incluye el host.
- `prune.test.ts`: no toca entradas de otro host.
- `prompt-template.test.ts`: `{{senderHost}}`.

### Fase 4 — A2A en el borde del hub

Componentes:

- `src/registry/a2a-gateway.ts` (nuevo), montado en el registry:
  - `GET /a2a/:agentId/.well-known/agent-card.json`: la card de la sesión,
    con `url` pública del hub y `securitySchemes` bearer.
  - `POST /a2a/:agentId` con `message/send`: crea el mensaje de canal hacia
    esa sesión y devuelve una `Task` en estado `submitted`.
  - `tasks/get`: devuelve la `Task`; pasa a `completed` con la respuesta
    cuando la sesión contesta con `reply` (se enlaza por `taskId`, que el
    mensaje de canal ya tiene).
- `src/agent/card.ts`: reutilizar el armado de la card.
- `--public-url` en `oab registry start` para las URLs de las cards.

Fuera de alcance: streaming (`message/stream`) y push notifications de A2A.

Tests:

- `a2a-conformance.test.ts` ampliado contra el gateway: card válida,
  `message/send` devuelve una `Task`, `tasks/get` refleja la respuesta,
  agente inexistente devuelve el error JSON-RPC correcto, sin token da 401.

### Fase 5 — Documentación

README (sección "Across machines"), `docs/architecture.md`,
`docs/cli-reference.md` (`registry --host`, `remote`, variables de entorno),
`docs/a2a-and-api.md` (gateway), y una guía corta de despliegue del hub
(systemd + Caddy, o Tailscale).

## Validación de punta a punta

1. **Automática, aislada:** un registry en `:4997` con `--host 0.0.0.0` y
   token, `HOME` temporal, y dos adapters con `AGENT_BRIDGE_HOST` distinto y
   la misma ruta de proyecto. Se verifica registro, ida, vuelta con `reply`
   y que sin token nada entra. Nunca contra `:4999` ni sockets reales.
2. **En vivo:** el hub en el servidor, y dos máquinas (o una máquina y un
   contenedor) con `oab remote set`. Mensaje de Claude en A hacia Codex en
   B, y respuesta. Repetir con un cliente A2A externo (`curl`) contra el
   gateway.
3. **Regresión local:** sin `remote.json`, todo se comporta como hoy
   (`tsc`, 237 tests, lint, build).

## Riesgos

- **Inyección de prompts entre máquinas.** Un mensaje remoto arranca un
  turno en un agente con acceso a tu disco. El aviso de seguridad de la
  plantilla ya existe; el token es la única barrera real. Por eso el
  arranque sin token en red está prohibido.
- **Secreto compartido.** Si se filtra, hay que rotarlo en todos. Tokens
  por persona resuelven esto y la suplantación; se agregan cuando haya más
  de un equipo.
- **El hub guarda las conversaciones en claro.** Quedan en
  `~/.open-agent-bridge/registry.sqlite` de la máquina del hub (sobreviven a
  un reinicio). Quien administre esa máquina puede leerlas.
- **Versiones mezcladas.** Un cliente viejo contra un hub nuevo recibe 401
  sin explicación; `/health` devuelve la versión y `doctor` la compara.

## Orden y tamaño

| Fase | Depende de | Tamaño |
|---|---|---|
| 1. Hub con token | — | chico |
| 2. Clientes remotos | 1 | mediano |
| 3. Identidad entre máquinas | 2 | mediano |
| 4. Gateway A2A | 1 | mediano |
| 5. Documentación | todas | chico |
