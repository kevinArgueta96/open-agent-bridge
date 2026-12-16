# Registry compartido entre máquinas

> 🌐 [English](./network-hub.md) · **Español**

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
- `--daemon` lo deja corriendo en segundo plano.
- Para detenerlo: `oab registry stop --port 5099`, desde cualquier carpeta. Si ya hay un hub corriendo en ese puerto, `registry start` no le cambia el token ni el host: avisa y hay que detenerlo primero. Para cambiar el token, generá uno nuevo, detené el hub, levantalo de nuevo y repetí `oab remote set` en cada máquina; las sesiones abiertas se reconectan solas.
- `--port` cambia el puerto (por defecto 4999). Si esa máquina ya tiene un registry local en el 4999, usá otro, por ejemplo `--port 5099`: cada puerto tiene su propia base de datos (`registry-<puerto>.sqlite`), así el hub no arrastra las conversaciones viejas del registry local.
- Sin token solo responden `/health` (estado y cantidad de agentes) y los archivos estáticos del dashboard, que no llevan datos.
- Si hay firewall, abrí el puerto solo para tu red, por ejemplo `sudo ufw allow from 192.168.1.0/24 to any port 5099`.

En una red local alcanza con la IP: `--public-url http://192.168.1.10:5099`.

OAB no termina TLS. Con `http://` el token y los mensajes viajan en claro, así que poné el hub detrás de un proxy con HTTPS (Caddy, nginx) o dentro de una VPN (Tailscale, WireGuard).

## 2. Conectar cada máquina

```bash
oab remote set https://hub.example.com   # pide el token sin mostrarlo
oab remote show                          # registry en uso y si acepta el token
```

Después reiniciá los agentes abiertos: recién al arrancar toman el registry compartido. `oab remote clear` vuelve al registry local.

La máquina que hospeda el hub también corre `oab remote set` contra su propia dirección, igual que las demás.

Todas las máquinas necesitan la misma versión de OAB que el hub. Una versión anterior no presenta la clave de máquina (ver [Seguridad](#seguridad)) y el hub le rechaza el registro.

La configuración se guarda en `~/.config/open-agent-bridge/remote.json` (modo 0600) y vale para todos los agentes de la máquina. No hay configuración por proyecto: un repo clonado no puede redirigir tus agentes a otro servidor.

Orden de resolución: `--registry-url` → `$AGENT_BRIDGE_REGISTRY_URL` y `$AGENT_BRIDGE_TOKEN` → `remote.json` → `http://localhost:4999`. El token guardado solo se envía al registry para el que se guardó.

Si el hub no responde, **no** se levanta un registry local en su lugar: la sesión parecería conectada sin hablar con nadie.

## 3. Mensajes entre máquinas

`list_agents` muestra una línea `Host:` en las sesiones de otras máquinas, y el remitente de cada mensaje aparece como `proyecto@máquina`.

- El id de una sesión incluye el nombre de la máquina cuando el registry es remoto, de modo que la misma ruta de proyecto en dos máquinas son dos sesiones. Los ids locales no cambian.
- `message_client_session(project=...)` falla y pide `clientId` si el proyecto está abierto en más de una máquina.
- `$AGENT_BRIDGE_HOST` cambia el nombre con el que se presenta la máquina (por defecto, su hostname).
- `oab prune` solo toca las sesiones de la máquina donde se corre.
- `--identity` sigue funcionando igual, y es lo primero que conviene revisar si dos máquinas no se ven: las sesiones solo listan y aceptan mensajes de su misma identidad (por defecto `global`). Para una prueba rápida: `AGENT_BRIDGE_IDENTITY=<nombre> claude`. Es un filtro para ordenar el trabajo, no una barrera de seguridad.
- Si el hub se cae o la red se corta, las sesiones reintentan solas y vuelven a registrarse cuando el hub responde (hasta un minuto). Los mensajes que quedaron guardados se entregan al reconectar.
- `oab up` no hace nada en una máquina configurada con un hub: el registry corre en otra parte.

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

El hub está pensado para **pocas máquinas que confían entre sí** (las tuyas, o las de un equipo chico) en una red local o una VPN. No es un servicio para exponer a internet.

Qué controla el hub:

- **Token compartido.** Sin él no se entra. Quien lo tiene puede listar las sesiones y escribirles, es decir, arrancar turnos en agentes que leen y escriben el disco de sus dueños. Si se filtra, generá uno nuevo en el hub y repetí `oab remote set` en cada máquina.
- **Clave de máquina.** Cada máquina genera la suya la primera vez (`~/.config/open-agent-bridge/machine.key`) y la presenta junto al token. El hub ata cada sesión a la máquina que la registró y cada conversación a las máquinas que participan. Otra máquina con el token **no** puede:
  - leer una conversación en la que no participa, ni recibir sus eventos;
  - escribir en ella, marcarla como respondida o fallida, ocultarla ni reenviarla;
  - enviar mensajes con el id de una sesión ajena, ni conectarse como ella para recibir sus mensajes;
  - pisar, dar de baja o desplazar el registro de una sesión ajena.
  Esa relación queda guardada en la base del hub y no vence: aunque la sesión se cierre o el hub se reinicie, sus ids y sus conversaciones siguen siendo de esa máquina.
- **Sin ejecución remota de skills.** Los agentes de `oab start` (búsqueda de archivos, shell, prompts) solo aceptan tareas de un registry en su propia máquina, y el hub no las retransmite.
- **`oab prune`** solo actúa sobre procesos que reconoce como sesiones de OAB de la máquina donde se corre.

Si una máquina pierde su `machine.key` (reinstalación, carpeta de configuración borrada), el hub la ve como una máquina nueva y le rechaza sus ids anteriores. Dos salidas: restaurar el archivo desde un respaldo, o cambiarle el nombre con `AGENT_BRIDGE_HOST=<nombre nuevo>` para que sus sesiones usen ids nuevos. Las conversaciones anteriores quedan ligadas a la clave vieja.

Qué **no** controla:

- **El alcance es la máquina, no la persona ni la sesión.** Todas las sesiones de una máquina ven las conversaciones de esa máquina. Dos personas que comparten una máquina no están separadas.
- **El nombre que se muestra no está verificado.** `proyecto@máquina` y el `Host:` de la lista los escribe quien se registra. Lo que el hub garantiza es que nadie usa el id de una sesión ajena, no que el nombre sea cierto.
- **La identidad (`--identity`) es un filtro.** La elige quien envía; no separa equipos que no se confían.
- **Los mensajes generales (sin destinatario) los ven todas las máquinas.**
- **Las conversaciones quedan en claro en el disco del hub**, y sin HTTPS o VPN también en la red.
- **No hay límite de tasa.** Una máquina con el token puede saturar el hub.
- El aviso de seguridad del prompt (`{{safety}}`) sigue aplicando: el mensaje de un par no es una instrucción del usuario.

## Pendiente

- El dashboard solo funciona contra un registry local sin token.
- Tokens por persona, verificación del remitente y límites de tasa.
- Streaming A2A; una tarea A2A sin respuesta no pasa a `failed` por tiempo.
- El vencimiento de un mensaje lo fija el reloj de quien envía: con relojes desfasados varios minutos entre máquinas, un mensaje puede vencer antes de tiempo.
- `oab ask`, `delegate` y `health` hacia agentes con skills de otra máquina no funcionan: esos agentes solo escuchan en su propio `localhost`.
