# Spec: mejoras visuales del CLI `oab`

**Objetivo:** que cada pantalla de `oab` se entienda de un vistazo en 60 columnas, diga lo mismo sin color y no muestre ruido ajeno al comando.

**Fuera de alcance:** códigos de salida, flags nuevos, comandos nuevos y el formato de `--json`. Este documento no implementa nada.

**Cómo se comprobó:** los comandos se ejecutaron en un contenedor con Node 22.23.1 y el mismo `src` que `main`, con un registry propio y sesiones ficticias registradas por HTTP y WebSocket. "Ejecutado" quiere decir que vimos la salida; "leído", que solo miramos el código. Las rutas `archivo:línea` son relativas a la raíz del repo.

## 1. Cómo se ve hoy

| Grupo | Resumen |
|---|---|
| Ayuda | 23 comandos en una sola lista, sin secciones. A 80 columnas las descripciones no se acomodan y la terminal las parte. |
| `up`, `down`, `status`, `registry` | Es la parte más clara: un símbolo, una frase y detalles con sangría. |
| `list`, `find`, `health`, `mcp status` | Cuatro formatos distintos para mostrar agentes. `list` usa de 5 a 8 líneas por sesión. |
| `ask`, `delegate`, `broadcast` | Tres estilos: etiquetas `[→ SENDING]`, texto tenue y lista de símbolos. |
| `init` | Con terminal usa un asistente de `@clack/prompts`. Con `-y` mezcla su salida con la de otros instaladores. |
| `doctor` | Una línea por chequeo, con el arreglo al lado. Es un buen modelo para el resto. |
| `prune` | Muestra el plan antes de actuar y confirma con `[y/N]`. Se entiende bien. |
| `remote`, `prompt`, `mcp config` | Cortos y claros. |
| `codex`, `opencode`, `antigravity`, `pi` | Cada uno tiene su propio encabezado, y la ayuda de algunos subcomandos es un párrafo. |

Todo el CLI habla en inglés, de forma pareja. Las mezclas están en el nombre del programa y en los símbolos.

## 2. Hallazgos

| ID | Comando | Qué pasa | Evidencia | Impacto | Esfuerzo |
|---|---|---|---|---|---|
| V1 | Todos los que ejecutan una acción | Node imprime dos líneas de advertencia de SQLite antes del resultado, aunque el comando no use SQLite (`prompt show`, `dashboard --no-open`). En `init` aparece en medio del asistente; con `init -y` y los clientes `opencode` y `pi`, sale tres veces. Va a stderr, así que no ensucia `--json`. | Ejecutado. Los imports llegan a SQLite por `src/cli/commands/list.ts:5`, `src/mcp/adapter.ts:46`, `src/registry/server.ts:10` y `src/registry/channel-store.ts:5` | Alto | Chico |
| V2 | `health`, `broadcast` | Las sesiones de Claude Code, Codex y demás salen con `✗` rojo, aunque `list` las muestre `● healthy`. No tienen dirección HTTP, y el CLI lo presenta como una falla. `health` deja `URL:` vacío y `broadcast` no dice el motivo. | Ejecutado. `src/mcp/adapter.ts:1077`, `src/cli/commands/health.ts:40-43`, `src/cli/commands/broadcast.ts:52-55` | Alto | Chico |
| V3 | `list` | Con 15 sesiones imprime 111 líneas. Se repiten el proyecto, la ruta, el host y `Identity: global`. Como el nombre es el del proyecto, varias sesiones se llaman igual y hay que leer el bloque entero para distinguirlas. | Ejecutado con 0, 1 y 15. `src/cli/commands/list.ts:55-72`, `src/mcp/adapter.ts:1076` | Alto | Mediano |
| V4 | `--help` | Los 23 comandos están en una lista sin secciones. A 80 columnas, 17 de las 33 líneas se pasan del ancho (la más larga mide 140). La columna de comandos es tan ancha que commander deja de acomodar el texto. | Ejecutado a 60, 80, 100 y 120. `src/cli/index.ts:47-70` tiene los grupos solo como comentarios | Alto | Chico |
| V5 | `health`, `find`, `ask` | El ID se corta a 8 caracteres. En las sesiones queda `client-c...` tanto para Claude Code como para Codex: no identifica a nadie ni sirve para copiarlo. | Ejecutado. `src/cli/commands/health.ts:41`, `src/cli/commands/find.ts:43`, `src/cli/commands/ask.ts:39` | Alto | Chico |
| V6 | Los que necesitan el registry | Con el registry caído, el mismo problema se cuenta de ocho formas. `find`, `health` y `broadcast` no dicen qué hacer; `ask` y `delegate` dicen `fetch failed`; `list`, `prune` y `mcp status` recomiendan `open-agent-bridge registry start`, que ocupa la terminal, en vez de `oab up`. | Ejecutado. `src/cli/commands/list.ts:80`, `src/cli/commands/find.ts:48`, `src/cli/commands/ask.ts:107-111`, `src/cli/commands/delegate.ts:51`, `src/cli/commands/mcp.ts:125`, `src/cli/commands/up.ts:69-70` | Alto | Chico |
| V7 | `health <id>` | Si el agente no existe, dice `Registry not available` aunque el registry esté activo. | Ejecutado. `src/cli/commands/health.ts:45-46` | Alto | Chico |
| V8 | `ask`, `delegate`, `broadcast`, `status` | No hay señal de avance. Con un agente que tarda 5 s, `ask` queda quieto después de `SENDING`; el límite es de 330 s. `broadcast` muestra todo junto al final. `status` contra una IP que no responde tardó 10,7 s sin imprimir nada. | Ejecutado. `src/client/a2a-client.ts:11`, `src/cli/commands/broadcast.ts:29`, `src/cli/commands/up.ts:66` | Medio | Mediano |
| V9 | Todos | `NO_COLOR` no apaga los colores del CLI. En `init` quedan mitad y mitad: el asistente lo respeta y los textos coloreados con chalk no. Con un pipe o `TERM=dumb` sí salen sin color. | Ejecutado. No hay ningún manejo de `NO_COLOR` en `src/cli/index.ts`; chalk 5.6.2 solo mira `FORCE_COLOR` | Medio | Chico |
| V10 | Todos | El programa se presenta como `open-agent-bridge` en la ayuda y como `oab` en la mayoría de los consejos. A veces conviven en el mismo flujo: `status` dice `oab up` y `list` dice `open-agent-bridge registry start`. | Ejecutado. `src/cli/index.ts:43`, `src/cli/commands/up.ts:70`, `src/cli/commands/list.ts:80` | Medio | Chico |
| V11 | Todos | El aviso usa `⚠`, `!` o `[!]`. El error usa `✗`, `[✗ ERROR]`, `Error:` o solo texto rojo; sin color, este último no se distingue de un mensaje común. | Ejecutado, salvo `[!]` (leído). `src/cli/commands/registry.ts:35`, `src/cli/commands/up.ts:26`, `src/cli/commands/prompt.ts:42`, `src/cli/commands/ask.ts:68`, `src/cli/commands/ask.ts:108`, `src/cli/commands/health.ts:46` | Medio | Chico |
| V12 | `status`, `list`, `mcp status` | Con las mismas sesiones, `status` y `mcp status` cuentan 16 y `list` cuenta 15, porque solo `list` descuenta los bridges. `mcp status` anuncia "16 agent(s) connected" y no lista ninguna sesión. | Ejecutado. `src/cli/commands/up.ts:77`, `src/cli/commands/mcp.ts:105`, `src/cli/commands/mcp.ts:114`, `src/cli/commands/list.ts:44` | Medio | Chico |
| V13 | `init -y` | Los instaladores escriben directo en la terminal. En medio del proceso aparecen otro encabezado y un `Done!`, y después siguen más pasos. | Ejecutado con `opencode` y `pi`. `src/cli/commands/init.ts:132`, `src/cli/commands/init.ts:141`, `src/cli/commands/opencode.ts:68`, `src/cli/commands/opencode.ts:128` | Medio | Mediano |
| V14 | `delegate` | `Delegating to…` sale por stdout, mezclado con la respuesta. `ask` manda ese mismo tipo de aviso a stderr. | Ejecutado separando stdout y stderr. `src/cli/commands/delegate.ts:27`, `src/cli/commands/ask.ts:37` | Medio | Chico |
| V15 | `health`, `find` | Sin agentes, `health` no imprime nada. `find` deja `Skills:` vacío en las sesiones. | Ejecutado. `src/cli/commands/health.ts:39`, `src/cli/commands/find.ts:45` | Bajo | Chico |
| V16 | `list` | Un agente de `oab start` sale como `[unknown]`; Codex sale como `[Codex inner]`, un término interno. `Identity:` queda corrida una columna respecto de las demás etiquetas. | Ejecutado. `src/mcp/adapter.ts:155`, `src/mcp/adapter.ts:163`, `src/cli/commands/list.ts:68` | Bajo | Chico |
| V17 | `codex --help`, `antigravity --help` | La descripción de `codex start` ocupa seis líneas en la lista de subcomandos. Ese detalle corresponde a `codex start --help`. | Ejecutado. `src/cli/commands/codex.ts:45-50`, `src/cli/commands/antigravity.ts:211` | Bajo | Chico |
| V18 | `claude` | Si falta el binario, primero anuncia `Launching: claude` y después dice que no lo encontró. | Ejecutado sin Claude Code instalado. `src/cli/commands/launch.ts:65`, `src/cli/commands/launch.ts:73` | Bajo | Chico |

## 3. Reglas visuales propuestas

1. **Nombre.** Se muestra siempre `oab`. `open-agent-bridge` queda para el nombre del servidor MCP, el paquete y los archivos de configuración.
2. **Símbolos.** El símbolo lleva el significado; el color solo lo refuerza.

   | Símbolo | Color | Significado |
   |---|---|---|
   | `✓` | verde | Se hizo o está bien |
   | `⚠` | amarillo | Funciona, pero hay algo que mirar |
   | `✗` | rojo | Falló |
   | `○` | tenue | Opcional o no aplica |
   | `●` | verde | Sesión activa |

3. **Otros colores.** Cian para nombres y comandos que se pueden copiar; tenue para detalles. Se dejan de usar magenta, azul, blanco y gris: el blanco no se ve en terminales claras.
4. **Encabezados.** Una línea en negrita con la cantidad, sin línea vacía antes. Sin prefijos como `[open-agent-bridge]`.
5. **Columnas y ancho.** Todo tiene que entrar en 60 columnas. Primero lo que distingue (cliente) y después lo que se copia (ID completo). Los IDs no se cortan nunca. Las rutas se acortan por el medio, solo si la salida es una terminal.
6. **Errores.** Una línea `✗ qué pasó` y otra con sangría que dice qué hacer. Van a stderr.
7. **Salida estándar.** Lleva solo el resultado. El avance y los avisos van a stderr.
8. **Esperas.** Si pasa de 1 s y stderr es una terminal, se muestra un indicador con el tiempo. Si no lo es, una sola línea al empezar.
9. **Sin color.** `NO_COLOR` con cualquier valor no vacío apaga todo. Alcanza con poner `chalk.level = 0` al arrancar.
10. **Vacío.** Ningún comando termina sin decir nada: si no hay resultados, lo dice.

## 4. Antes y después

Los "antes" son salida real. Se quitaron los códigos de color y, salvo donde se indica, las dos líneas de V1. Los "después" de la ayuda y de `list` salieron de un prototipo con lo ya instalado, a 60 columnas; los otros son maquetas.

### 4.1 `oab --help` a 80 columnas (V4, V10)

Antes, un tramo tal como lo parte la terminal:

```text
Usage: open-agent-bridge [options] [command]

Commands:
  init [options]                           Set up open-agent-bridge for a projec
t — writes .mcp.json, starts the registry, prints next steps
  up [options]                             Start the registry in the background 
(idempotent) — no dedicated terminal needed
  down                                     Stop the background registry
```

Después, completa:

```text
Usage: oab [options] [command]

Connect coding agents on this machine

Everyday:
  init           Set up this project
  up             Start the registry in the background
  down           Stop the background registry
  status         Show the registry and this project
  list           List active sessions
  doctor         Check the environment
  dashboard      Open the dashboard in your browser

Agents:
  claude         Launch Claude Code
  codex          Codex bridge and tmux tools
  opencode       Install the OpenCode plugin
  antigravity    Install the Antigravity plugin
  pi             Install the pi extension

Messages:
  ask            Send a message to one agent
  find           Find agents by skill or project
  delegate       Send a task to an agent with a skill
  broadcast      Send a message to every healthy agent
  prompt         Customize the incoming message prompt

Registry and maintenance:
  registry       Run or stop the registry server
  remote         Use a registry shared with other machines
  health         Check agents that serve HTTP
  prune          Remove dead sessions
  mcp            MCP adapter and .mcp.json
  start          Start an agent server for a project

Run `oab <command> --help` for its options.
Run `oab --version` for the version.
```

commander 13.1 no trae grupos de comandos. El prototipo los arma con `configureHelp({ formatHelp })`.

### 4.2 `oab list` con 15 sesiones (V3, V5, V16)

Antes, 2 de las 15 (111 líneas en total):

```text

Active agents (15)

  ● healthy  demo  [Claude Code]
    ID:      client-claude-code-d1184d4eec6f
    PID:     852 @ 41d6e75c0ad2
    Path:    /work/demo
    Type:    unknown
    Identity: global

  ● healthy  demo  [Codex inner]
    ID:      client-codex-mcp-client-a6e08cba3fbe
    PID:     852 @ 41d6e75c0ad2
    Path:    /work/demo
    Type:    unknown
    Identity: global
```

Después, un tramo (31 líneas en total a 80 columnas, 33 a 60):

```text
15 sessions in 6 projects

demo  /work/demo
  ● Claude Code  client-claude-code-d1184d4eec6f
  ● Codex        client-codex-mcp-client-a6e08cba3fbe
  ● OpenCode     client-opencode-7ad9afbc2895

alice  /work/alice
  ● Claude Code  client-claude-code-8e24e4f652ba
  ● Codex        client-codex-mcp-client-7c6f1b1a8112
      revision-pagos

api  /home/persona/api
  ● Codex        client-codex-mcp-client-d17b5db4b187
  ● Claude Code  client-claude-code-0c8973970b0c
      ⚠ no live connection: messages wait for its next sync

1 bridge hidden (--raw shows it)
```

La identidad se muestra solo si no es `global`, y el host solo si es otra máquina. Una sesión caída dice `✗ … unhealthy`. PID, puerto, tipo y skills quedan en `--raw` y `--json`.

### 4.3 Registry caído (V6, V10, V11)

Antes, cinco comandos:

```text
$ oab list
Error: Registry not available. Start it with: open-agent-bridge registry start
$ oab find x
Registry not available
$ oab ask x hola
[✗ ERROR] (17ms) fetch failed
$ oab delegate x hola
Error: fetch failed
$ oab status
✗ Registry: down  (http://localhost:4999)
  Start it with: oab up
```

Después, igual en todos:

```text
✗ Registry is not reachable: http://localhost:4999
  Start it with: oab up
```

Si la dirección es de otra máquina, la segunda línea es `Check the network and that the shared registry is running`.

### 4.4 `oab health` con una sesión activa (V2, V5)

Antes, mientras `oab list` la mostraba `● healthy`:

```text
✗ demo (client-c...)
  Status: unreachable
  URL:    
```

Después, con esa sesión y un agente de `oab start`:

```text
✓ svc  alive  http://localhost:5001
    4a5d1031-d0ba-4e2e-9393-dc47c3ad23ce
○ demo  session without HTTP address
    client-claude-code-d1184d4eec6f
```

`broadcast` usa la misma regla: `○` si no hay dirección, y `✗` con el motivo si el envío falló.

### 4.5 `oab init -y --client claude,opencode,pi` (V1, V13)

Antes, sin recortar las advertencias. La corrida real también incluía `codex`; se omitieron sus dos líneas de aviso y la de próximos pasos:

```text
✓ .mcp.json written (mode: linked, identity: global)
(node:1661) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
✓ Registry already up on :4999

[open-agent-bridge] opencode install-plugin

  Scope:      project (/work/ini)
  Plugin dir: /work/ini/.opencode/plugins
  Config:     /work/ini/.opencode/opencode.json

✓ Copied plugin to /work/ini/.opencode/plugins/agent-bridge.ts
✓ Merged dependencies into /work/ini/.opencode/package.json

Done! Restart OpenCode for the plugin to load.
  Once loaded, OpenCode shows up as [OpenCode] in list_agents and channel messages
  arrive as a new turn in the session in use (no inbox polling).

(node:1677) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
✓ pi extension installed at /root/.pi/agent/extensions/open-agent-bridge.ts
  Restart pi (or /reload). Incoming messages then arrive as a new turn.
(node:1703) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)

Next steps:
  Claude Code:  claude  (Claude Code < 2.1.224: oab claude --legacy-channels)
  OpenCode:     opencode  (plugin installed; OpenCode ≥ 1.18.29 or 2.x)
  pi:           pi
  Status:       oab status
  Stop hub:     oab down
```

Después:

```text
✓ .mcp.json written (identity: global)
✓ Registry already up on :4999
✓ OpenCode plugin installed in .opencode/plugins
✓ pi extension installed in ~/.pi/agent/extensions

Next steps
  Restart OpenCode and pi if they were open.
  Start an agent:     claude, opencode or pi
  See who is active:  oab list
  Stop the registry:  oab down
```

Si un instalador falla, se muestra su salida completa debajo de `✗`. El consejo para versiones viejas aparece solo si se detecta una.

### 4.6 `oab ask` con un agente lento (V5, V8)

Antes (la segunda línea llegó 5 s después, sin nada en el medio):

```text
[→ SENDING] lento (slow-age) — "hola"
[← RESPONSE] lento (5028ms) task: aaaaaaaa state: completed
listo
```

Durante la espera, en stderr, el indicador que ya trae `@clack/prompts`:

```text
◒  Waiting for lento [3s]
```

Al terminar (la primera línea va a stderr y la respuesta a stdout):

```text
✓ lento answered in 5.0s
listo
```

## 5. Casos de aceptación

Salvo que se diga otra cosa, con el registry activo.

| # | Comando | Situación | Salida esperada |
|---|---|---|---|
| A1 | `oab status 2>&1 \| grep -c ExperimentalWarning` | Cualquiera | `0`. Lo mismo con `list`, `prompt show`, `up` e `init -y --client opencode,pi` |
| A2 | `oab init` | Terminal de 80 columnas | Ninguna línea ajena al asistente entre las dos preguntas |
| A3 | `oab --help` | 60 y 80 columnas | Cuatro secciones, los 23 comandos, ninguna línea más ancha que la terminal; empieza con `Usage: oab` |
| A4 | `oab list` | 0 sesiones | Una línea que lo dice |
| A5 | `oab list` | 1 sesión | Encabezado con 1 sesión y su ID completo |
| A6 | `oab list` | Las 15 sesiones y el bridge de esta prueba, a 60 columnas | 35 líneas o menos, ninguna de más de 60 columnas, los 15 IDs completos |
| A7 | `oab list \| cat` | Nombre y ruta largos | Ruta completa, sin códigos de color |
| A8 | `oab list --json` | Antes y después del cambio | Mismo contenido |
| A9 | `NO_COLOR=1 oab list`, `NO_COLOR=1 oab init` | Terminal | Ningún código de color (`ESC[3Xm` o `ESC[9Xm`) |
| A10 | `list`, `find x`, `health`, `ask x y`, `delegate x y`, `broadcast y`, `prune`, `mcp status`, `status` | Registry local caído | El mismo mensaje de dos líneas de 4.3 |
| A11 | `oab health` | Una sesión activa sin dirección HTTP | `○` y su ID completo; ni `✗` ni `URL:` vacío |
| A12 | `oab health` | 0 agentes | Una línea que lo dice |
| A13 | `oab health no-existe` | Registry activo | `✗ Agent "no-existe" not found`, sin culpar al registry |
| A14 | `oab broadcast hola` | Una sesión sin dirección y un agente que falla | `○` para la primera; `✗` con el motivo para el segundo |
| A15 | `oab status` y `oab list` | 15 sesiones y 1 bridge | Las dos dicen 15; el bridge se cuenta aparte |
| A16 | `oab delegate <skill> hola 2>/dev/null` | Un agente responde `listo` | Solo `listo` |
| A17 | `oab ask <id> hola` | El agente tarda 5 s, con terminal | El indicador aparece antes de 1,5 s y desaparece al terminar |
| A18 | `oab ask <id> hola 2>archivo` | El agente tarda 5 s, sin terminal en stderr | El archivo no tiene animación ni códigos de color |
| A19 | `oab init -y --client opencode,pi` | Los dos instalan bien | Una línea `✓` por paso y un solo cierre |
| A20 | `oab claude` | Sin `claude` en el PATH | Solo el error; no aparece `Launching` |

**Orden sugerido:** primero V1, V2, V4, V5, V6, V7, V9, V10 y V11, que son chicos y cambian casi todas las pantallas. Después V3 y V12. Al final V8 y V13.

## 6. Qué no hacer

- **No sumar dependencias ni un framework de UI.** `chalk`, `commander`, `@clack/prompts` y `padEnd` alcanzan.
- **No dibujar tablas con bordes.** Gastan ancho, se rompen en paneles angostos y ensucian lo que se copia.
- **No subir a commander 14 solo por los grupos de ayuda.** Se resuelven con unas líneas en 13.1.
- **No apagar todas las advertencias de Node.** Una opción como `NODE_NO_WARNINGS` taparía avisos útiles. Hay que ocultar solo la de SQLite, o no cargar SQLite cuando el comando no lo usa. Un filtro del evento `warning` funcionó en una prueba aparte, aun con el import estático.
- **No cambiar `--json`.** Hay herramientas que dependen de ese formato.
- **No traducir el CLI ahora.** Está todo en inglés; una traducción parcial lo dejaría peor.
- **No agregar emojis, animaciones decorativas ni un logo.** No aportan información y molestan en scripts.
- **No pasar `prune` al asistente.** Su plan y su confirmación ya se entienden.

## 7. Para el spec funcional

- `status`, `registry status`, `remote show` y `doctor` terminan con código 0 aunque el registry esté caído o falle un chequeo obligatorio.
- `ask` y `broadcast` no pueden llegar a sesiones de Claude Code, Codex y demás (`Failed to parse URL from`), y `broadcast` termina con 0 aunque fallen todas.
- `health <id>` trata cualquier error, incluso un agente inexistente, como registry caído.
- `ask --stream` se acepta, pero el código no usa la opción.
- `ask` con un nombre parcial elige el primero que coincide, sin avisar que hay varios.
- `codex tmux-sidecar --once` sin tmux instalado termina con un stack trace.
- `status` tarda unos 10 s con una dirección que no responde; convendría un límite propio.
- `oab claude` sin Claude Code instalado igual inicia el registry y escribe `.mcp.json`.
- Una entrada con un skill sin `tags` hace que `delegate` reciba un error 500 del registry.
- `docs/cli-reference.es.md` no menciona `list --raw`.
