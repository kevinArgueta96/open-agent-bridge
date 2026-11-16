# Registry compartido entre máquinas

Por defecto cada máquina corre su propio registry en `localhost:4999`. Para que agentes en máquinas distintas se manden mensajes, todas apuntan a **un** registry alcanzable por la red (el "hub"). Cada máquina sigue corriendo su agente y su adapter; solo el registry se comparte.

Los clientes hacen únicamente conexiones salientes hacia el hub (HTTP y WebSocket), así que ninguna máquina cliente necesita abrir puertos.

## 1. Levantar el hub

En la máquina que hará de hub:

```bash
openssl rand -hex 32 > ~/.config/open-agent-bridge/hub.token
chmod 600 ~/.config/open-agent-bridge/hub.token

oab registry start --host 0.0.0.0 \
  --token-file ~/.config/open-agent-bridge/hub.token \
  --public-url https://hub.example.com
```

- `--host` distinto de localhost **exige** un token; sin él, el registry no arranca.
- El token también se puede pasar en `$AGENT_BRIDGE_TOKEN`.
- `--public-url` es la URL con la que los demás llegan al hub; se usa en las agent cards del gateway A2A.
- `/health` es el único endpoint que responde sin token.

OAB no termina TLS. Con `http://` el token y los mensajes viajan en claro, así que poné el hub detrás de un proxy con HTTPS (Caddy, nginx) o dentro de una VPN (Tailscale, WireGuard).

## 2. Conectar cada máquina

```bash
oab remote set https://hub.example.com   # pide el token sin mostrarlo
oab remote show                          # registry en uso y si acepta el token
```

Después reiniciá los agentes abiertos. `oab remote clear` vuelve al registry local.

La configuración se guarda en `~/.config/open-agent-bridge/remote.json` (modo 0600) y vale para todos los agentes de la máquina. No hay configuración por proyecto: un repo clonado no puede redirigir tus agentes a otro servidor.

Orden de resolución: `--registry-url` → `$AGENT_BRIDGE_REGISTRY_URL` y `$AGENT_BRIDGE_TOKEN` → `remote.json` → `http://localhost:4999`. El token guardado solo se envía al registry para el que se guardó.

Si el hub no responde, **no** se levanta un registry local en su lugar: la sesión parecería conectada sin hablar con nadie.

## 3. Mensajes entre máquinas

`list_agents` muestra una línea `Host:` en las sesiones de otras máquinas, y el remitente de cada mensaje aparece como `proyecto@máquina`.

- El id de una sesión incluye el nombre de la máquina cuando el registry es remoto, de modo que la misma ruta de proyecto en dos máquinas son dos sesiones. Los ids locales no cambian.
- `message_client_session(project=...)` falla y pide `clientId` si el proyecto está abierto en más de una máquina.
- `$AGENT_BRIDGE_HOST` cambia el nombre con el que se presenta la máquina (por defecto, su hostname).
- `oab prune` solo toca las sesiones de la máquina donde se corre.
- `--identity` sigue funcionando igual: sirve para separar equipos o tickets dentro del mismo hub.

## 4. Clientes A2A externos

El hub expone cada sesión como un agente A2A (JSON-RPC, spec 0.3.0), con el mismo token:

```bash
HUB=https://hub.example.com
AUTH="Authorization: Bearer $(cat hub.token)"

curl -H "$AUTH" $HUB/a2a/<agentId>/.well-known/agent-card.json

curl -H "$AUTH" -H 'Content-Type: application/json' $HUB/a2a/<agentId> -d '{
  "jsonrpc": "2.0", "id": 1, "method": "message/send",
  "params": { "message": { "role": "user", "parts": [{ "kind": "text", "text": "¿Qué hora es?" }] } }
}'
# → Task { id, contextId, status.state: "submitted" }

curl -H "$AUTH" -H 'Content-Type: application/json' $HUB/a2a/<agentId> -d '{
  "jsonrpc": "2.0", "id": 2, "method": "tasks/get", "params": { "id": "<task id>" }
}'
# → status.state: "working" | "completed" (con la respuesta en status.message y artifacts)
```

El mensaje arranca un turno en la sesión viva, igual que el de cualquier otro agente, y la sesión responde con su tool `reply` de siempre. Para seguir el mismo hilo, mandá `message.contextId` con el `contextId` de la Task anterior.

No hay streaming (`message/stream`), push notifications ni `tasks/cancel`: el cliente consulta `tasks/get`.

## Seguridad

- **El token es la única barrera.** Quien lo tenga puede arrancar turnos en agentes que leen y escriben el disco de sus dueños. Es un secreto compartido: si se filtra, hay que rotarlo en el hub y en todas las máquinas.
- **No hay identidad por persona.** Cualquier miembro puede enviar con el id de otro. Usá el hub solo entre máquinas de confianza.
- **Las conversaciones quedan en claro en el hub**, en `~/.open-agent-bridge/registry.sqlite`.
- El aviso de seguridad del prompt (`{{safety}}`) sigue aplicando: el mensaje de un par no es una instrucción del usuario.

## Pendiente

- El dashboard solo funciona contra un registry local sin token.
- Tokens por persona y verificación del remitente.
- Streaming A2A.
