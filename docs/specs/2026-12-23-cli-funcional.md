# Spec: mejoras funcionales del CLI `oab`

**Objetivo:** que una persona, un script o un agente puedan confiar en lo que `oab` dice (código de salida y salida), que ningún comando cierre o borre algo que no se le pidió, y que desde la terminal se le pueda escribir a una sesión.

**Fuera de alcance:** tablas, colores, ayuda y tono (spec visual), dashboard, protocolo del canal.

**Cómo se comprobó:** OAB de `main` (0cfeb1b) en el contenedor `oab-cli-func`, con Node 22.23.1 y OpenCode 1.19.5. El JavaScript compilado del contenedor es idéntico al que genera esta rama. "Ejecutado" quiere decir que se corrió ahí; "leído", que solo se miró el código. Las sesiones de Claude Code y Codex se simularon con un cliente MCP propio conectado a `oab mcp start`, o con entradas ficticias registradas por HTTP.

## 1. Cómo funciona hoy

| Grupo | Comandos | De qué depende |
|---|---|---|
| Ciclo de vida del registry | `up`, `down`, `status`, `registry start`, `registry stop`, `registry status`, `start --registry` | Puerto 4999 por defecto; `.open-agent-bridge/registry.json` de la carpeta donde se arrancó y `~/.open-agent-bridge/daemon-<puerto>.json` |
| Preparación | `init`, `mcp config`, `opencode install-plugin`, `pi install-extension`, `antigravity install-plugin`, `prompt` | Archivos del proyecto y del home; para Codex y agy, sus propios binarios |
| Lanzadores | `claude`, `codex start`, `codex app-bridge` | Registry arriba y el binario del cliente |
| Hub compartido | `remote set`, `remote show`, `remote clear` | `~/.config/open-agent-bridge/remote.json` y las variables `AGENT_BRIDGE_*` |
| Consulta | `list`, `find`, `health`, `mcp status`, `doctor`, `dashboard` | Registry; `health` además llama a cada agente por HTTP |
| Mensajes | `ask`, `delegate`, `broadcast` | La `url` HTTP de cada agente. Solo la tienen los de `oab start` |
| Limpieza | `prune` | Registry y `/proc` (Linux) |
| Uso interno | `mcp start`, `mcp server`, `antigravity hook-*`, `attach`, `ls-push`, `codex tmux-*` | Los invoca el cliente, no la persona |

Hay dos clases de entrada en el registry. Los **agentes** (`oab start`) tienen URL y skills. Las **sesiones** (Claude Code, Codex, OpenCode, pi, agy) se registran con `url: ""` y reciben mensajes por el canal. `init` prepara sesiones, pero los comandos de mensajes solo sirven para agentes.

## 2. Hallazgos

Ordenados por impacto. Las rutas son relativas a `src/`, salvo las de `docs/`.

### Impacto alto

| ID | Comando | Qué pasa | Cómo reproducirlo | Evidencia | Tipo | Esfuerzo |
|---|---|---|---|---|---|---|
| F1 | `prune` | Un target vacío coincide con **todas** las entradas. `oab prune "$ID" -y` con la variable vacía cierra todas las sesiones locales. | `oab prune "" --dry-run` → plan "kill+remove" con las 8 entradas | Ejecutado con `--dry-run`. `cli/commands/prune.ts:135` | error | chico |
| F2 | `down`, `registry stop` | Si el PID guardado en la carpeta ya es de otro proceso (por ejemplo, tras reiniciar la máquina), le manda `SIGTERM` y dice "Registry stopped". La protección existe solo para el registro por usuario, no para el de la carpeta. | Escribir en `registry.json` el PID de un `sleep`, sin registry arriba, y correr `oab down` → el `sleep` muere | Ejecutado. `cli/lib/runtime.ts:208`, `cli/lib/runtime.ts:214` | error | chico |
| F3 | `ask`, `broadcast`, `health` | No funcionan con sesiones, que son los pares reales. `ask` falla con `Failed to parse URL from`; `broadcast` marca ✗ y sale con 0; `health` las da por `unreachable` aunque estén conectadas. No hay forma de mandarle un mensaje útil a una sesión desde el CLI. | Con una sesión conectada: `oab ask <id> hola` | Ejecutado. `mcp/adapter.ts:1077`, `cli/commands/ask.ts:74`, `cli/commands/broadcast.ts:31`, `cli/commands/health.ts:25` | falta | mediano |
| F4 | `doctor`, `status`, `registry status`, `remote show`, `health` | Un diagnóstico negativo devuelve 0. Un script no puede preguntar "¿está arriba?". `doctor --json` retorna antes de contar los fallos. | Registry caído → los cuatro primeros, código 0. `oab health` con agentes `unreachable` → 0 | Ejecutado. `cli/commands/doctor.ts:203`, `cli/commands/doctor.ts:217`, `cli/commands/up.ts:68`, `cli/commands/registry.ts:90`, `cli/commands/remote.ts:29` | error | chico |
| F5 | Todos los que consultan el registry | No hay timeout. Si algo acepta la conexión y no contesta, el comando queda colgado, incluso `up` y `down`: el límite de `waitForRegistry` no corta un pedido en curso. Con una IP que no responde, `status` tarda 10,8 s. | Un `net.createServer(()=>{})` en 4999 y `oab status` → seguía colgado a los 45 s, cuando lo corté. Con un registry propio congelado, `down` tampoco terminó (20 s) | Ejecutado. `client/remote-config.ts:109`, `client/registry-client.ts:66`, `cli/lib/runtime.ts:128` | error | chico |
| F6 | `mcp config --write`, `init` | Si `.mcp.json` no es JSON estricto (un comentario alcanza), lo reemplaza entero: se pierden los otros servidores MCP, sin aviso ni copia. | `.mcp.json` con otro servidor y un `//` → solo queda OAB, "✓ .mcp.json written", código 0 | Ejecutado. `cli/lib/mcp-config.ts:132`. Un test fija este comportamiento: `__tests__/mcp-config.test.ts:147` | error | chico |
| F7 | `init` | Devuelve 0 y termina con "Next steps" aunque falle el registry o un instalador. Con agy ausente, imprime el error y después "plugin installed: MCP + hooks". | `oab init --yes --client antigravity` sin `agy`; `oab init --yes` con el hub caído | Ejecutado. `cli/commands/init.ts:100`, `cli/commands/init.ts:143`, `cli/commands/init.ts:157` | error | chico |
| F8 | `init --port`, `up --port` | `init --port 5055` levanta el registry en 5055, pero no escribe ese puerto en ningún lado: la sesión, `status` y `list` siguen usando 4999. Quedan dos registries y nadie en el que se pidió. | `oab init --yes --port 5055` y mirar `.mcp.json`: solo tiene `AGENT_BRIDGE_PROJECT` | Ejecutado (archivo generado); que el adapter use 4999 es leído. `cli/commands/init.ts:91`, `cli/lib/mcp-config.ts:44`, `client/remote-config.ts:43` | error | chico |
| F9 | `doctor`, `up` (actualización) | El CLI no detecta código viejo. `/health` no informa versión, y `package.json` dice `0.1.0` tanto en la versión vieja como en la nueva. Un plugin de OpenCode viejo en la estructura de 2.x aparece con ✓. Donde `localhost` resuelve a `::1`, un registry viejo sigue vivo, `status` dice "down" y `up` levanta otro al lado: dos registries en 4999. | Copiar el plugin de la versión anterior a `.opencode/plugins/open-agent-bridge/` y correr `doctor`; arrancar el registry viejo y después `oab up` | Ejecutado. `registry/server.ts:230`, `cli/commands/doctor.ts:159`, `cli/lib/runtime.ts:155` | falta | mediano |

### Impacto medio

| ID | Comando | Qué pasa | Cómo reproducirlo | Evidencia | Tipo | Esfuerzo |
|---|---|---|---|---|---|---|
| F10 | `init` repetido | Sin `--identity`, borra la que había: la sesión pasa a `global` y deja de ver a sus pares. El asistente tampoco propone la actual. | `init --yes --identity dev` y luego `init --yes` | Ejecutado, con y sin terminal. `cli/commands/init.ts:42`, `cli/commands/init.ts:57`, `cli/lib/mcp-config.ts:142` | error | chico |
| F11 | `list`, `find`, `health`, `broadcast`, `prune`, `mcp status` | Cualquier error se muestra como "Registry not available. Start it with…", también un token rechazado (401) o un ID que no existe. Mandan a levantar un registry que ya está arriba. | `oab health nope` con registry arriba; `oab list` con token incorrecto | Ejecutado. `cli/commands/list.ts:79`, `cli/commands/health.ts:45`, `cli/commands/prune.ts:161`, `client/registry-client.ts:17` | error | chico |
| F12 | `ask`, `prune <target>` | `ask` toma la primera coincidencia por nombre parcial, sin avisar que había otras. `prune api` incluye `api`, `api-web`, `tienda-api` y todo lo que tenga "api" en la ruta. `ask ""` termina en un error interno de JavaScript. | Con `tienda` y `tienda-api`: `oab ask tienda hola`; `oab prune api --dry-run` → 4 entradas | Ejecutado. `cli/commands/ask.ts:25`, `cli/commands/prune.ts:136` | error | chico |
| F13 | `ask`, `delegate`, `broadcast` | Una tarea en estado `failed` devuelve 0, y el texto "Task … state: failed" va a stdout como si fuera la respuesta. `broadcast` devuelve 0 aunque fallen todos. | `oab ask <id> hola --skill no-existe` | Ejecutado `ask` y `broadcast`; `delegate` leído. `cli/commands/ask.ts:103`, `cli/commands/delegate.ts:48`, `cli/commands/broadcast.ts:52` | error | chico |
| F14 | `ask --relay` | A una sesión le llega **dos veces** el mismo mensaje, sin `conversation_id`: no puede contestar y no queda guardado. El CLI informa "✓ RELAYED". | Sesión conectada y `oab ask <id> hola --relay` | Ejecutado con una sesión simulada. `registry/server.ts:549`, `registry/server.ts:557` | error | chico |
| F15 | `up`, `registry start`, `registry stop`, `start`, `mcp server`, `dashboard`, `init` | Los puertos no se validan. `up --port abc` espera 10 s y falla con `localhost:NaN`; `up --port ""` arranca un registry en un puerto al azar que queda huérfano; `start --port abc` se registra como `http://localhost:0`; `dashboard --port abc` imprime una URL inválida con código 0. | Los comandos citados | Ejecutado. `cli/commands/up.ts:23`, `cli/commands/registry.ts:17`, `cli/commands/start.ts:13`, `cli/commands/dashboard.ts:12` | error | chico |
| F16 | `registry start`, `start --registry`, `up` | Con el puerto ocupado por otro programa, sale un stack de Node en vez del mensaje previsto: el error se vuelve a emitir en el `WebSocketServer`, que no tiene manejador. `up` espera 10 s aunque el proceso hijo ya haya muerto. | Un servidor HTTP cualquiera en 4999 y `oab registry start`; también `registry start -d --host 0.0.0.0` sin token: 10 s y stack, con el motivo solo en el log | Ejecutado. `registry/server.ts:648`, `registry/server.ts:839`, `cli/lib/runtime.ts:170` | error | chico |
| F17 | `start --registry` | Ignora `--port` y `--registry-url` y usa siempre 4999. Tampoco mira si ya hay un registry: muere con el stack de F16. | `oab start --registry --port 5077` → "started on http://localhost:4999" | Ejecutado. `cli/commands/start.ts:20` | redundancia | chico |
| F18 | `mcp server` | Con el puerto ocupado, anuncia "HTTP server at…" y sigue corriendo sin escuchar. | Otro programa en 6000 y `oab mcp server`; `curl` responde el otro programa | Ejecutado. `mcp/adapter.ts:2005` | error | chico |
| F19 | `up`, `status`, `doctor` | Cualquier servicio que responda JSON pasa por registry, incluso con HTTP 500: "Registry already up", "Agents: undefined". | Servidor en 4999 que devuelve `{}` con 500 | Ejecutado. `client/registry-client.ts:65` | error | chico |
| F20 | `doctor` con OpenCode 1.x | Siempre dice "outdated — run: oab opencode install-plugin", aun recién instalado. En 1.x el instalador copia justo el archivo que `doctor` considera viejo. | `oab opencode install-plugin && oab doctor` con OpenCode 1.19.5 | Ejecutado. `cli/commands/doctor.ts:159`, `cli/commands/opencode.ts:88` | error | chico |
| F21 | `doctor` | Exige `.mcp.json` a quien usa solo Codex, OpenCode, pi o agy, que no lo leen. Con un hub remoto caído recomienda `oab up`, que ahí no hace nada. | Carpeta sin `.mcp.json` → "required check failed"; hub caído → "run: oab up" | Ejecutado. `cli/commands/doctor.ts:102`, `cli/commands/doctor.ts:69` | error | chico |
| F22 | `init` | Acepta clientes y modos que no existen: `--client cloude` termina con ✓ y no configura ninguno; `--mode raro` se ignora. | Los comandos citados | Ejecutado. `cli/commands/init.ts:24`, `cli/commands/init.ts:45` | error | chico |
| F23 | `down` | Ignora el hub configurado, mientras que `up` se niega a actuar. No dice qué puerto detuvo ni cuántas sesiones quedaron sin registry, y no tiene `--port`. Después de `down` y `up`, una sesión abierta tardó 26 s en reaparecer. | Arrancar el hub y correr `down` en la misma carpeta: lo apaga; `up --port 5050`, `up`, `down` deja vivo el de 5050 | Ejecutado. `cli/commands/up.ts:25`, `cli/commands/up.ts:48` | error | chico |
| F24 | `claude` | `-p` es el puerto de OAB, pero en Claude Code es `--print`. `oab claude -p "hola"` falla con `localhost:NaN`, aunque el comando promete pasar las opciones extra. | `oab claude -p "hola"` | Ejecutado. `cli/commands/launch.ts:23`, `cli/commands/launch.ts:28` | error | chico |
| F25 | `claude --identity` | Con un `.mcp.json` que ya tiene otra identity, anuncia "Identity: qa" y no toca el archivo, que sigue en `dev`. Cuál gana dentro de Claude Code no se pudo comprobar. | `mcp config --write --identity dev` y `oab claude --identity qa` | Ejecutado hasta el lanzamiento (sin `claude`). `cli/commands/launch.ts:46`, `cli/commands/launch.ts:66` | error | chico |
| F26 | `registry start --token-file` | Un archivo de token vacío equivale a no tener token: el registry arranca abierto y no lo dice. En una dirección de red sí se niega a arrancar. | Archivo vacío, `registry start -d`, y `curl /agents` sin token → 200 | Ejecutado. `cli/commands/registry.ts:25` | error | chico |
| F27 | `remote set` | Guarda la configuración y devuelve 0 aunque el token sea rechazado, el hub no responda o la URL sea `ftp://`. Desde ahí todos los agentes nuevos quedan apuntando a ella. | `oab remote set ftp://x --token-file t` | Ejecutado. `cli/commands/remote.ts:44`, `cli/commands/remote.ts:56` | error | chico |
| F28 | `prune --json`, `delegate`, `mcp config`, `status`, `remote show` | La salida para máquinas es incompleta. `prune --json` imprime el plan, no el resultado, y si falla un cierre sigue devolviendo 0; `delegate` mezcla "Delegating to…" con la respuesta en stdout; `mcp config` no se puede pasar a `jq`; `status` y `remote show` no tienen `--json`. | `oab mcp config \| jq .` → error | Ejecutado, salvo el cierre fallido (leído). `cli/commands/prune.ts:198`, `cli/commands/prune.ts:261`, `cli/commands/delegate.ts:27`, `cli/commands/mcp.ts:80` | falta | chico |
| F29 | Todo el CLI | Casi no hay tests de comandos. Ninguno ejecuta el CLI ni mira códigos de salida o salida. Con pruebas directas: funciones de `prune`, `runtime`, `mcp-config` y `remote-config`. Sin pruebas: `init`, `up`, `status`, `doctor`, `list`, `find`, `health`, `ask`, `delegate`, `broadcast`, `mcp server`, `remote`, los instaladores y los lanzadores. | `grep "cli/" src/__tests__/*.ts` | Leído. `__tests__/prune.test.ts:3`, `__tests__/cli-runtime.test.ts:17`, `__tests__/remote-config.test.ts:17` | falta | mediano |

### Impacto bajo

| ID | Comando | Qué pasa | Cómo reproducirlo | Evidencia | Tipo | Esfuerzo |
|---|---|---|---|---|---|---|
| F30 | `ask --stream` | La opción no hace nada. Una guía la recomienda y otra dice que no funciona. | `oab ask <id> hola --stream` → misma salida | Ejecutado. `cli/commands/ask.ts:14`, `docs/cli-reference.es.md:415`, `docs/cli-and-operations.es.md:417` | documentación | chico |
| F31 | Casi todos | Con Node 22, stderr trae "ExperimentalWarning: SQLite…", porque el CLI carga el servidor del registry aunque no lo use. | `oab dashboard --no-open` | Ejecutado. `registry/channel-store.ts:5`, `cli/commands/registry.ts:6` | error | chico |
| F32 | `init` con agy | La ayuda de recuperación sugiere `antigravity install-plugin --project …`, opción que no existe. | Correr el comando sugerido → `unknown option '--project'` | Ejecutado. `cli/commands/init.ts:143`, `cli/commands/antigravity.ts:115` | error | chico |
| F33 | `start`, `opencode install-plugin`, `pi install-extension`, `init` | Una ruta mal escrita no se detecta: `start /no/existe` registra un agente, los instaladores crean la carpeta, `init` sale con un stack. | Los comandos citados con `/no/existe` | Ejecutado. `cli/commands/start.ts:38`, `cli/commands/opencode.ts:75`, `cli/commands/pi.ts:41`, `cli/commands/init.ts:92` | error | chico |
| F34 | `status` | No muestra dónde está el log, y el PID solo aparece desde la carpeta donde se arrancó. No hay otra forma de encontrar `registry.log`. | `oab up` en una carpeta y `oab status` en otra | Ejecutado. `cli/commands/up.ts:79`, `cli/lib/runtime.ts:40` | falta | chico |
| F35 | `mcp status` | Lista 4 herramientas fijas y el adapter registra 6; si solo hay sesiones, no las muestra. | `oab mcp status` | Ejecutado. `cli/commands/mcp.ts:107`, `cli/commands/mcp.ts:113` | redundancia | chico |
| F36 | `dashboard` | Imprime una URL de `localhost` con código 0 aunque no haya registry o la máquina use un hub. | `oab dashboard --no-open` con todo apagado | Ejecutado. `cli/commands/dashboard.ts:12` | error | chico |
| F37 | Referencia | No coincide con el código: a `list` le falta `--raw`; `registry stop` no menciona `--port`; dice que el SQLite depende de la carpeta (es por usuario); dice que `.open-agent-bridge/` está ignorado por git (nadie crea ese `.gitignore`); la otra guía dice que el registry no guarda datos. | Comparar con `--help` y el código | Leído y ejecutado. `docs/cli-reference.es.md:382`, `docs/cli-reference.es.md:241`, `docs/cli-reference.es.md:691`, `docs/cli-reference.es.md:680`, `docs/cli-and-operations.es.md:409` | documentación | chico |

| F38 | `codex start` | Sin `codex` instalado sale un stack (`spawn codex ENOENT`). `oab claude` sí da un mensaje claro. | `oab codex start` sin `codex` | Ejecutado. `cli/commands/codex.ts:114`, `cli/commands/launch.ts:72` | error | chico |
| F39 | `registry start`, `remote set` | Un `--token-file` que no existe termina en un stack. | `--token-file /no/hay` | Ejecutado. `cli/commands/registry.ts:25`, `cli/commands/remote.ts:50` | error | chico |
| F40 | `mcp config`, `prune` | Opciones contradictorias se resuelven en silencio: con `--global --local` gana la primera; `prune --all <target>` ignora el target. | Los comandos citados (`prune` con `--dry-run`) | Ejecutado. `cli/commands/mcp.ts:63`, `cli/commands/prune.ts:177` | error | chico |

### Pendientes que ya conocías

| Pendiente | Resultado |
|---|---|
| `findClientSession` toma la primera coincidencia por prefijo | **Confirmado, leído** (`client/registry-client.ts:47`). No afecta a `message_client_session`, que ya rechaza prefijos ambiguos (`mcp/adapter.ts:1744`). La rama por `clientId` solo se alcanza desde el skill `notify-claude` (`skills/builtins/notify-claude.ts:59`). El CLI la usa por proyecto en los hooks de agy (`cli/commands/antigravity.ts:101`), también con la primera coincidencia. |
| `list_agents` muestra un sufijo que no sirve como `clientId` | **Confirmado en parte.** Las sesiones muestran el sufijo y, debajo, el `agentId` completo (`mcp/adapter.ts:357`, `mcp/adapter.ts:358`). Los agentes con skills muestran solo el sufijo (`mcp/adapter.ts:344`). En el CLI el sufijo tampoco sirve: `ask` da "not found" y `prune`, "Nothing to prune". Además, `find`, `health` y `ask` muestran el **prefijo**, que en toda sesión es `client-c` o parecido. |
| `start --registry` no revisa si ya hay un registry | **Confirmado, ejecutado.** Es F17. |

### Comandos solapados

| Tarea | Formas de hacerla hoy | Diferencia real |
|---|---|---|
| Levantar el registry | `up`, `registry start --daemon`, `start --registry` | Solo `registry start` acepta host y token; solo `up` respeta el hub configurado |
| Detenerlo | `down`, `registry stop` | Solo el segundo acepta `--port` |
| Ver su estado | `status`, `registry status`, `remote show` | Solo `remote show` prueba el token |
| Buscar agentes | `list --skill/--project`, `find` | `find` une los dos filtros |
| Mandar una tarea | `ask --skill`, `delegate` | `delegate` usa el primer agente con ese skill, no "el mejor", como dice la ayuda (`cli/commands/delegate.ts:25`) |

### Recorrido de alguien nuevo

1. `doctor` en una carpeta nueva marca dos fallos y dice qué correr. Bien, salvo F21.
2. `init` sin terminal no se cuelga: usa los valores por defecto. Configura solo Claude Code, aunque la máquina tenga únicamente OpenCode instalado.
3. `init --client opencode` instala el plugin, y enseguida `doctor` lo da por viejo (F20).
4. Para el primer mensaje, la persona ve la sesión en `list`, prueba `ask` y recibe `Failed to parse URL from` (F3). Desde el CLI no tiene cómo mandarlo.

## 3. Contrato propuesto

**Códigos de salida.** Solo dos, para no inventar una tabla que nadie recuerde:

| Código | Cuándo |
|---|---|
| 0 | Se hizo lo pedido, o ya estaba hecho (`up` repetido, `down` sin registry, `find` sin resultados) |
| 1 | No se pudo, el diagnóstico es negativo o los argumentos son inválidos (commander ya usa 1) |

- `status`, `registry status`, `remote show`: 1 si el registry no responde o rechaza el token.
- `doctor`: 1 si falla algún control obligatorio, también con `--json`.
- `health`: 1 si alguno de los consultados no responde. `broadcast`: 1 si falla algún envío.
- `ask`, `delegate`: 1 si la tarea termina en `failed` o vence la espera.
- `init`: 1 si no quedó listo el registry o alguno de los clientes pedidos.
- `up` con hub configurado: 0 si el hub responde, 1 si no.

**stdout y stderr.** El resultado va a stdout; progreso, avisos y errores, a stderr. Ningún error esperable muestra un stack.

**`--json`.** stdout trae un solo documento JSON, también cuando el código es 1 por un diagnóstico negativo. Si no se pudo consultar, stdout queda vacío y el error va a stderr. Los campos actuales no se renombran. Se agrega a `status` y `remote show`.

**Confirmaciones.** Cerrar procesos de sesiones pide confirmación; sin terminal o con `--json` exige `-y`, como ya hace `prune`. `down` no pregunta, porque las sesiones se reconectan solas, pero informa el puerto y cuántas quedaron sin registry.

**No interactivo.** Sin terminal nunca se pregunta. Si falta un dato que no se puede suponer, el comando falla y dice qué opción pasar.

**Excepciones.** El stdout de `mcp start` es protocolo MCP. Los hooks `antigravity hook-*` siempre imprimen JSON y devuelven 0, para no frenar al agente.

**Qué puede romper scripts existentes**

| Cambio | A quién afecta |
|---|---|
| `status`, `doctor`, `remote show`, `health` y `broadcast` pasan a devolver 1 | Scripts con `set -e` o `&&` que los usan solo para mostrar información |
| `init` devuelve 1 si algo falló | Provisión automática que hoy sigue de largo |
| `ask` y `delegate` devuelven 1 con tareas `failed` | Scripts que solo miran el texto |
| `prune` rechaza el target vacío y los nombres parciales ambiguos | Quien cierre varias sesiones con un fragmento de nombre |
| `init` y `claude` pierden `--port` y `-p` | Quien los use; pasa a `oab remote set http://localhost:<puerto>` una sola vez |
| `ask` pierde `--relay` y `--stream` | Quien los pase, incluida la receta de `docs/cli-reference.es.md:415` |
| `ask` falla con un nombre ambiguo, y con una sesión espera la respuesta | Quien dependa de la primera coincidencia |
| `.mcp.json` inválido hace fallar `init` y `mcp config --write` | Quien contaba con que se reescribiera |
| `down` no detiene nada con un hub configurado | Quien apague el hub con `down`; pasa a `registry stop --port` |
| `remote set` y `--token-file` rechazan valores inválidos | Provisión con URL que no es http o con archivo vacío |
| `start --registry` y `mcp status` quedan obsoletos | Quien los invoque; siguen una entrega más, con aviso |
| `delegate` manda "Delegating to…" a stderr | Quien lea esa línea en stdout |

No se rompen los hooks del plugin, que terminan en `|| true` (`plugins/open-agent-bridge/hooks/hooks.json:9`, `plugins/open-agent-bridge/hooks/hooks.json:20`), ni la receta `oab down && oab up` (`docs/cli-reference.es.md:734`), porque `down` sin registry sigue devolviendo 0. El CI no invoca `oab`.

## 4. Mejoras propuestas, en orden

| # | Mejora | Cambio mínimo | Resuelve |
|---|---|---|---|
| 1 | No cerrar ni borrar lo ajeno | `prune`: rechazar targets vacíos; el ID exacto gana, y si un nombre parcial coincide con varias entradas, listar y salir con 1. `stopDaemon`: antes de cerrar un PID, comprobar en `/proc` que su línea de comando sea `registry start`, como ya hace `prune` con las sesiones (`cli/commands/prune.ts:75`); fuera de Linux, exigir que el registry responda. No alcanza con exigir que responda en todos los casos: un registry colgado, o uno viejo en `::1`, quedaría vivo y sin registro. `writeMcpConfig`: si el JSON es inválido, fallar sin escribir, y cambiar el test que fija lo contrario. | F1, F2, F6, parte de F12 |
| 2 | Errores verdaderos y con límite | En `RegistryClient`, `AbortSignal.timeout` de 5 s por pedido (no en `registryFetch`: por ahí pasa la conexión SSE de `/events`, que tiene que quedar abierta). Además, `health()` valida `res.ok` y `status === "ok"`, y los errores distinguen caído, token rechazado e inexistente. Un solo helper del CLI imprime el mensaje y reemplaza los `catch` repetidos. | F5, F11, F19 |
| 3 | Códigos de salida y salida del contrato | `process.exitCode = 1` en los casos de la sección 3; `--json` en `status` y `remote show`; `prune --json` agrega `ok` por entrada; los textos auxiliares pasan a stderr. | F4, F7, F13, F28, F36 |
| 4 | `ask` llega a las sesiones | Si la entrada es una sesión, usar el gateway A2A que el registry ya tiene (`registry/a2a-gateway.ts:101`): enviar a `<registry>/a2a/<id>` y consultar `tasks/get` hasta la respuesta. Probado con `curl` y una sesión simulada, sin token y con token: el mensaje llegó, la sesión contestó con `reply` y `tasks/get` devolvió `completed` con el texto. `A2AClient` tiene que usar `registryFetch` para mandar el token. Agregar `--timeout <s>` y `--no-wait`, que imprime el id. Borrar `--relay` y `--stream`. `broadcast` usa el mismo camino. `health` informa la conexión (`connected`) de las sesiones en vez de llamar a una URL vacía. | F3, F14, F30, resto de F12 |
| 5 | Una sola forma de validar argumentos | Rechazar juntas `--global` y `--local`, y `--all` con targets. Un `parsePort` (entero de 1 a 65535) en todos los `--port`; `.choices()` en `--client` y `--mode`; comprobar que la carpeta del proyecto exista; `remote set` acepta solo `http` y `https`, y devuelve 1 si el hub rechaza el token o no responde (guarda igual, porque el hub puede estar apagado, y lo dice); un `--token-file` vacío o ilegible es un error sin stack. | F15, F22, F26, F27, F33, F39, F40 |
| 6 | `init` repetible | Tomar como valor por defecto la identity que ya está en `.mcp.json`. Quitar `--port` de `init` y de `claude`: el puerto sale del registry configurado, y para usar otro se corre `oab remote set http://localhost:<puerto>`, que ya leen los comandos y el adapter. Falta que respeten el puerto de esa URL `ensureRegistry` y `up` (probado: con 5055 guardado, `init` arranca el de 4999 y `status` dice "down"; `cli/lib/runtime.ts:238`) y el registry que levanta el adapter solo, siempre en 4999 (leído; `mcp/adapter.ts:969`). Mostrar en "Next steps" solo los clientes que quedaron listos. Corregir la sugerencia de agy. | F8, F10, F32 |
| 7 | Arranque y parada claros | `codex start` comprueba antes que `codex` esté en el PATH. Manejar `error` en el `WebSocketServer`; `startDaemon` corta la espera si el hijo termina y muestra la última línea del log. `down` y `registry stop` comparten una función: `down` gana `--port`, nombra el puerto y las sesiones, y con un hub configurado no toca nada salvo que se pase `--port`. `status` lee también el registro por usuario y muestra el log. `mcp server` falla si no pudo escuchar. | F16, F18, F23, F34, F38 |
| 8 | Detectar versiones viejas | `/health` devuelve `version`; `status` y `doctor` avisan si difiere de la del CLI o si falta. Cada sesión registra la versión de su adapter y `doctor` cuenta las viejas. El plugin de OpenCode y la extensión de pi se comparan byte a byte con los que trae el CLI, según la versión mayor de OpenCode. **Condición:** subir `version` en cada entrega; con `0.1.0` fijo no sirve. | F9, F20 |
| 9 | `doctor` según lo instalado | `.mcp.json` obligatorio solo si `claude` está en el PATH; con un hub remoto, sugerir `oab remote show` en vez de `oab up`. | F21 |
| 10 | Quitar duplicados | `start --registry` pasa a llamar a `registry start`, con aviso de obsoleto. `registry status` pasa a ser alias de `status`. `mcp status` avisa que se use `list` y se borra en la entrega siguiente. En `claude`, sin `--port` (mejora 6), `-p` vuelve a ser de Claude Code. | F17, F24, F35 |
| 11 | Identity de `claude` | Si `.mcp.json` tiene otra identity, avisar y salir con 1, sin reescribir el archivo. Comprobar antes cuál gana en Claude Code real. | F25 |
| 12 | Arranque sin ruido | Importar `RegistryServer` y `McpAgentBridge` dentro de las acciones que los usan, no al cargar el CLI. | F31 |
| 13 | Tests del CLI | Un archivo que ejecute el CLI compilado con `HOME` temporal y puerto libre, con los casos de la sección 5. Cada mejora entra con los suyos. El CI ya compila antes de probar. | F29 |
| 14 | Referencia | Corregir las filas de F37 en español e inglés, y documentar los códigos de salida. | F37 |

Las mejoras 1 y 2 son chicas, independientes y evitan daño: conviene entregarlas primero. La 3 cambia códigos de salida, así que necesita una nota de versión.

**Para decidir después de la mejora 4:** ver conversaciones desde la terminal. `RegistryClient` ya tiene `listChannelConversations` y `getChannelConversation` (`client/registry-client.ts:88`, `client/registry-client.ts:97`), y ningún comando del CLI las usa. Sería un comando fino, `oab inbox [conversación] [--json]`. El dashboard cubre el caso local sin token, así que lo dejaría para cuando alguien lo pida en un hub.

## 5. Casos de aceptación

"Registry arriba" es un registry local en el puerto por defecto, sin token.

| # | Situación | Comando | Salida esperada | Código |
|---|---|---|---|---|
| A1 | 3 sesiones vivas | `oab prune "" -y` | stderr: target vacío; no se cierra nada | 1 |
| A2 (pendiente) | `api` y `api-web` vivas | `oab prune ap -y` | stderr: lista las dos con ID completo; no se cierra nada | 1 |
| A3 | `registry.json` con el PID de otro programa, sin registry | `oab down` | "Cleared a stale PID file" con el PID; el otro programa sigue vivo | 0 |
| A4 | `.mcp.json` con un comentario y otro servidor | `oab mcp config --write` | stderr: JSON inválido y la ruta; archivo sin cambios | 1 |
| A5 | Registry caído | `oab status` | Dice que está caído y cómo levantarlo | 1 |
| A6 | Registry caído | `oab doctor --json` | JSON válido con `ok: false` en "Registry reachable" | 1 |
| A7 | Todo en orden | `oab doctor` | Sin controles obligatorios en rojo | 0 |
| A8 | 4999 acepta la conexión y no contesta | `oab status` | Avisa que no responde, en menos de 7 s | 1 |
| A9 | 4999 devuelve `{}` con HTTP 500 | `oab up` | stderr: el puerto lo ocupa otro servicio | 1 |
| A10 | 4999 ocupado por otro programa | `oab registry start` | stderr: "Port 4999 is already in use…", sin stack | 1 |
| A11 | Igual que A10 | `oab up` | El mismo motivo, en menos de 3 s | 1 |
| A12 | Hub con token, token local incorrecto | `oab list` | stderr: token rechazado, `oab remote set`; no sugiere levantar un registry | 1 |
| A13 | Registry arriba | `oab health nope` | stderr: no existe el agente `nope` | 1 |
| A14 | Sesión conectada que contesta | `oab ask <id> "hola"` | stdout: solo la respuesta; la sesión recibió un mensaje | 0 |
| A15 | Sesión conectada que no contesta | `oab ask <id> "hola" --timeout 5` | stderr: sin respuesta en 5 s, e id de la tarea | 1 |
| A16 | Igual que A15 | `oab ask <id> "hola" --no-wait` | stdout: id de la tarea | 0 |
| A17 | Dos sesiones llamadas `tienda` | `oab ask tienda "hola"` | stderr: lista las dos con ID completo; no se envía nada | 1 |
| A18 | Agente de `oab start` | `oab ask <id> hola --skill no-existe` | stderr: tarea `failed`; stdout vacío | 1 |
| A33 | Registry propio colgado, en Linux | `oab down` | Lo detiene en menos de 15 s | 0 |
| A19 | Cualquiera | `oab up --port abc`, `--port ""`, `--port 99999` | stderr: puerto inválido, en menos de 1 s; no queda ningún proceso | 1 |
| A20 | `.mcp.json` con identity `dev` | `oab init --yes` | La identity sigue siendo `dev` | 0 |
| A21 | `agy` no instalado | `oab init --yes --client antigravity` | stderr: el fallo; "Next steps" no dice que el plugin está instalado | 1 |
| A22 | Cualquiera | `oab init --yes --client cloude` | stderr: valores permitidos; no se escribe nada | 1 |
| A23 | `remote set http://localhost:5055` guardado, nada en ese puerto | `oab init --yes && oab status` | El registry arranca en 5055 y `status` lo consulta ahí | 0 |
| A24 | OpenCode 1.x, plugin recién instalado | `oab doctor` | Plugin en ✓ | 0 |
| A25 | OpenCode 1.x o 2.x, plugin de otra versión | `oab doctor` | "outdated" y el comando para actualizarlo | 0 |
| A26 | Registry de una versión anterior | `oab status` | Avisa la diferencia de versión y cómo reiniciarlo | 0 |
| A27 | Hub configurado y activo en esta máquina | `oab down` | Avisa que se usa un hub y no detiene nada | 0 |
| A28 | Registry arriba con 2 sesiones | `oab down` | Puerto detenido y "2 sesiones quedan sin registry" | 0 |
| A29 | Registry apagado | `oab down && oab up` | El registry queda arriba | 0 |
| A30 | Archivo de token vacío | `oab registry start --token-file t` | stderr: token vacío; no arranca | 1 |
| A31 | Cualquiera | `oab mcp config 2>/dev/null \| jq .` | JSON válido | 0 |
| A32 | Una sesión viva | `oab prune <id> --json` | stdout: el plan; stderr: pide `-y`; no se cierra nada | 1 |

**A2 queda pendiente.** La etapa 1 no cambió las coincidencias parciales de `prune`: cerrar varias sesiones por nombre de proyecto está documentado, así que pasar a rechazarlas es una decisión aparte.

## 6. Qué no hacer

- **No agregar `oab send`.** `ask` ya es "mandale un mensaje a este agente"; con dos verbos nadie sabría cuál usar.
- **No crear una tabla larga de códigos de salida.** Nadie necesita distinguir seis fallos; para el detalle están stderr y `--json`.
- **No pedir confirmación en `down`.** Las sesiones se reconectan solas y rompería `oab down && oab up`. Alcanza con informar.
- **No agregar `oab logs`.** Mostrar la ruta del log en `status` resuelve lo mismo.
- **No reparar `.mcp.json` ni sumar un lector de JSON con comentarios.** Es un archivo de la persona: si no se entiende, se avisa y no se toca.
- **No reiniciar ni actualizar sesiones automáticamente.** Podría cortar un turno a la mitad. `doctor` avisa y la persona decide.
- **No implementar streaming en `ask`.** El gateway no lo soporta y nadie lo usa: se borra la opción.
- **No hacer que `prune` actúe sobre otras máquinas.** La regla actual es correcta.
- **No resolver nombres ambiguos eligiendo "el más probable".** Un error se reintenta; un mensaje al agente equivocado, no.

## 7. Para el spec visual

- `find`, `health` y `ask` muestran los primeros 8 caracteres del ID, que en las sesiones son siempre `client-c`: no distinguen nada.
- `list` muestra `[unknown]` como tipo de los agentes de `oab start`.
- `broadcast` lista solo nombres: dos sesiones del mismo proyecto se ven iguales.
- `health` deja `URL:` vacío en las sesiones.
- `install-plugin` dentro de `init` imprime su propio encabezado y "Done!" en medio de los pasos.
- Se mezclan `oab` y `open-agent-bridge` en los comandos sugeridos.
- Tras "All required checks passed", `doctor` sugiere `oab init` aunque el proyecto ya esté configurado.
- Al cancelar `prune` no se dice que no se cerró nada: solo "Aborted."
