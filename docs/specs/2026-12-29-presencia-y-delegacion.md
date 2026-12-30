# Velocidad, presencia, delegación y conector

Estado: **aprobado para la etapa 1**; las etapas 2 a 4 muestran su diseño antes de programarse. Base: `main` `11d6880`, 403 pruebas. Patrones, cards y plantillas: [a2a-patrones](2026-12-29-a2a-patrones.md).

## Objetivo

Que un agente sepa qué otros hay, elija al indicado, le delegue una tarea y siga su resultado; y que sumar un programa nuevo sea simple.

## Límites

- **No se reescribe ni se migra nada.** Todo sigue en TypeScript. Go, Rust y Blood quedan en investigación (carpetas `open-agent-bridge-{go,rust,blood}`). Se reabre solo si la memoria por sesión molesta, y para seguir un adapter nativo tendría que usar ≤ 15 MB de PSS, contra 48 MB del empaquetado. Los informes de esas carpetas citan 130 MB, que contaba varias veces la memoria compartida.
- No se cambia de versión de MCP ni de A2A (sigue 0.3.0), ni de base de datos.
- OAB no piensa ni decide el trabajo: informa quién está, entrega y sigue el estado. Coordina un agente.
- Sesiones y registries de versiones anteriores tienen que seguir funcionando juntos con los nuevos.
- Sin dato es `sin datos`: nunca se inventa un estado ni una entrega.

## Etapas

Una rama desde `main` y un PR por etapa. Cada una sirve sola, y se puede parar después de cualquiera.

| Etapa | Rama | Cambios | Depende de |
|---|---|---|---|
| 1. Velocidad y plantillas | `feat/cli-speed` | 1-3 y 12 | — |
| Prueba de coordinación | sin código | ver abajo | etapa 1 |
| 2. Presencia | `feat/presence` | 4-7 | probar antes el hub entre dos máquinas |
| 3. Delegar | `feat/delegation` | 8-11 | etapa 2 |
| 4. Conector | `feat/connector` | 13-15 | etapa 2 |

**Prueba de coordinación, antes de las etapas 2 y 3.** Con lo que hay hoy, una sesión coordina por `oab ask` a otras dos: una ejecuta una tarea pequeña y real, y la otra la revisa, con las plantillas de [a2a-patrones](2026-12-29-a2a-patrones.md). Se anota qué faltó. Si contradice algo de las etapas 2 a 4, se corrige este spec antes de programarlas.

**Primer resultado (2026-12-29):** tres Claude Code reales, en un proyecto de prueba con un error de una línea. Coordinar, arreglar, comprobar y revisar tomó unos 40 s y 0,34 USD, sin tropiezos en los mensajes. A quien revisaba se le negaron 3 comandos por permisos: conviene decirle en el pedido cuáles puede usar. Falta repetirla con una tarea real y con sesiones que una persona esté usando.

**Con tres programas (Claude coordina, OpenCode arregla, Codex revisa):** unos 48 s. La primera vuelta mostró que OpenCode recibía y ejecutaba lo dirigido al bridge de Codex de la misma carpeta; quedó corregido y la segunda salió bien. Un Codex abierto con `oab codex start` solo lee, y donde su sandbox no funciona necesita el diff pegado en el mensaje.

---

## Etapa 1: velocidad

### 1. `ask` muestra la respuesta apenas llega

`waitForReply` (`src/cli/lib/messages.ts:49`) consulta cada 1 s. Pasa a **200 ms**: suma 0,1 s en promedio y es una línea. No se escucha el WebSocket: en un hub con token habría que dar permiso a la terminal para ver esa conversación (`mayReceive`, `src/registry/server.ts:893`). La versión por eventos llega con el cambio 11.

La tolerancia a un registry que se reinicia se mide hoy en consultas (5 fallos). Pasa a medirse en **tiempo**; si no, bajar el intervalo la acortaría.

### 2 y 3. CLI y adapter empaquetados

- `tsc` sigue generando tipos y archivos; después `esbuild` empaqueta la entrada en partes (`--splitting`). `esbuild` entra como dependencia directa de desarrollo.
- `src/cli/lib/startup.ts` activa la caché de compilación de Node (`module.enableCompileCache`), si existe.
- `dist/cli/index.js` **conserva su ruta**: la usan `oab`, los `.mcp.json` ya escritos y las pruebas.
- El registry incluido en el adapter (`src/mcp/adapter.ts:46`) se carga solo si hace falta.
- Riesgo principal: varios archivos se buscan por ruta relativa al código compilado, y al empaquetar esa ruta cambia: `runtime.ts:32`, `program.ts:34`, `antigravity.ts:119`, `pi.ts:16`, `opencode.ts:24` y el dashboard (`registry/server.ts:41`). Se resuelven desde la raíz del paquete con una sola función.

### Aceptación

| # | Caso | Esperado |
|---|---|---|
| A1 | Respuesta lista en un registry de prueba | `ask` la imprime en ≤ 300 ms |
| A2 | El registry se reinicia durante la espera, menos de 5 s | la respuesta no se pierde |
| A3 | `oab --version`, 10 veces | mediana ≤ 150 ms (hoy ~300) |
| A4 | 10 adapters a la vez, hasta `tools/list` | mediana ≤ 350 ms (hoy 623) y ≤ 52 MB de PSS (hoy 67) |
| A5 | `--version`, `up`, `dashboard`, `opencode install`, `pi install`, plugin de Antigravity, desde el paquete instalado | encuentran sus archivos |
| A6 | Aviso de SQLite y `NO_COLOR` | como hoy |

Se mide en la misma máquina, antes y después. Si empaquetar no cumple A3 o A4, se descarta y queda solo el cambio 1.

---

## Etapa 2: presencia

### 4. Un id por sesión

Hoy el id sale de cliente, carpeta, máquina e identidad (`buildStableClientAgentId`, `src/mcp/adapter.ts:95`), y el registry además borra a la otra sesión del mismo cliente y carpeta. Lo que toca, como mínimo:

| Qué | Dónde |
|---|---|
| Crear el id | `adapter.ts:95` |
| Borrar duplicados | `registry/store.ts:23`, `registry/server.ts:750` |
| Buscar por comienzo del id; dos de ellas toman la primera que coincide | `client/registry-client.ts:76`, `client/codex-tmux-bridge-service.ts:178`, `adapter.ts:1715` y `1741`, `cli/lib/messages.ts:32` |
| Unir una sesión con su puente | `types/messages.ts:135` y `153`; el puente crea su id aparte (`client/codex-app-server-bridge.ts:460`) |
| Dueño del id en un hub | `registry/hub-access.ts` |
| Id de la conversación | `adapter.ts:1203` |

Un puente atiende una carpeta: con dos sesiones de Codex u OpenCode ahí, hay que decidir a cuál representa. Hasta resolverlo, representa solo si hay una.


- **Id nuevo:** `<id actual>-<sesión>`, donde `sesión` sale del pid y la hora de inicio del proceso padre. Se mantiene si el adapter se reconecta o el registry se reinicia. Dos adapters del mismo proceso (OAB configurado dos veces) comparten id, como hoy.
- **El id corto sigue sirviendo** para escribir: si hay una sola sesión, llega a ella; si hay varias, se listan y no se envía, como ya hace `ask`.
- **Mensajes pendientes:** quedan dirigidos al id con sesión. Si esa sesión se cerró, los toma la siguiente del mismo id corto, una sola vez. Sin esto, reiniciar Claude Code perdería su bandeja.
- **Conversaciones:** su id se calcula con los ids de ambos lados (`adapter.ts:1203`), así que una sesión nueva abre una conversación nueva. Las anteriores se conservan. Quien toma un pendiente responde en la conversación original.
- **Versiones viejas:** registran el id corto y se tratan como una sesión más. La regla de borrar duplicados queda solo entre ids cortos.
- **Codex y OpenCode:** un mismo proceso puede atender varias sesiones (el daemon de Codex; el servidor de OpenCode 2), y entonces el proceso padre no las distingue. **Por comprobar antes de programar**; el que no tenga una forma segura conserva el id actual y se documenta.

### 5. Estado

`status`: `idle`, `busy`, `waiting` (espera a la persona) o `unknown`, con la hora del cambio. Vive en memoria en el registry, solo lo cambia la propia sesión y desaparece con ella.

| Programa | De dónde saldría | Certeza |
|---|---|---|
| Codex | estado del hilo en el daemon (ya se lee en `codex-daemon-socket.ts:180`) | alta |
| OpenCode | eventos de la sesión, en el plugin | por comprobar |
| Pi | eventos de la extensión | por comprobar |
| Claude Code | hooks del plugin, al empezar y terminar un turno y al pedir permiso | por comprobar |
| Antigravity | hook `Stop` da el final; falta el inicio | parcial |

El estado es informativo: **nunca impide enviar**. Sin una fuente confiable, `unknown`.

### 6. Si se la puede despertar

`wake`: `yes` o `inbox`. Lo informa el adapter con las mismas condiciones que usa para entregar (`adapter.ts:643-712`), en una sola función para que no se contradigan. Se actualiza si cambia, por ejemplo después del `attach` de Antigravity. Versiones viejas: `unknown`.

### 7. Mostrarlo

`list`, `list_agents` y el dashboard muestran `status` y `wake`. `--json` agrega campos y no cambia los actuales.

### Aceptación

| # | Caso | Esperado |
|---|---|---|
| B1 | Dos Claude Code en la misma carpeta | dos filas; cada una recibe solo lo suyo |
| B1b | Lo mismo con Codex, OpenCode y Pi | igual, o el límite documentado si no se pueden distinguir |
| B2 | Se cierra una | la otra sigue y no recibe sus mensajes ya entregados |
| B3 | Mensaje pendiente y se reinicia la única sesión | lo recibe una vez |
| B4 | Registry reiniciado | mismos ids, sin duplicados |
| B5 | Id corto con dos sesiones | lista ambas y no envía |
| B6 | Adapter viejo con registry nuevo, y al revés | se ven y se escriben |
| B7 | Dos identidades en una carpeta; dos máquinas con la misma ruta | siguen separadas |
| B8 | Una sesión trabaja y termina | `busy` y luego `idle`, en ≤ 2 s, donde haya fuente |
| B9 | Una máquina del hub intenta cambiar el estado de otra | rechazado |

---

## Etapa 3: delegar

**Patrón base:** una sesión coordina, **una sola escribe** y otra revisa. En paralelo, solo la lectura. El patrón va en el texto del mensaje: A2A aporta tareas, estados y referencias, no roles. No se construyen motor de flujos, debate, pizarra ni jerarquías.

### 8. Qué sabe hacer cada sesión

Hoy una sesión no anuncia nada, y el gateway pone solo `chat`. La card pública del gateway lleva:

- `chat`, con el programa y el tipo de proyecto como **etiquetas**. Estar en un repo Java no prueba saber Java.
- Una habilidad por valor de `AGENT_BRIDGE_SKILLS=api,java`, que declara la persona, igual que `AGENT_BRIDGE_IDENTITY`. Codex solo la recibe si su configuración nombra la variable.

Viajan en un campo nuevo del registro, `declaredSkills`, **no en `card.skills`**: con algo ahí, `list_agents` toma la sesión por un agente y deja de mostrar su id completo (`adapter.ts:322` y `330`), también en versiones viejas. El registry valida `[a-z0-9-]`, 32 caracteres y 10 como máximo.

La card **sirve para descartar, no para confiar**: es texto de otro, puede mentir y no dice si la sesión está disponible (eso sale de la etapa 2).

### 9. `delegate` llega a las sesiones

`delegate <skill> <message>` toma hoy el primero de la lista (`delegate.ts:26`). Pasa a elegir entre agentes y sesiones con esa habilidad:

1. Descarta las desconectadas y las que solo tienen bandeja.
2. Prefiere `idle`, luego `unknown`, `busy` y al final `waiting`. En empate, primero la misma máquina y luego la que lleva más tiempo registrada.
3. Dice a quién eligió, avisa si está ocupada y espera con las mismas reglas que `ask`.

El filtro va en el comando, no en `/agents?skill=`: un `delegate` viejo tomaría una sesión, que no tiene URL, y fallaría.

Sin candidatos: error con los que hay y por qué no sirven, sin enviar. Los agentes eligen con `list_agents` y `message_client_session`: no se agrega otra herramienta MCP.

### 10. Límite de cadena

El registry ya sabe qué pedidos están sin responder. Si quien envía tiene uno pendiente, el nuevo está un nivel más abajo. Máximo **3 niveles**, y se rechaza pedirle algo a quien ya está esperando en esa cadena. No depende de que el agente informe nada. Solo cuentan los pedidos **recibidos** sin contestar, así repartir en paralelo no suma niveles. Los avisos sin respuesta y las respuestas no cuentan; un pedido vencido tampoco. Es una regla prudente: un pedido pendiente sin relación también suma un nivel, y el error dice cuál es para poder contestarlo.

### 11. A2A: avances, cancelación y pedidos de información

En `src/registry/a2a-gateway.ts`, que hoy tiene `message/send` y `tasks/get`:

- **`message/stream` y `tasks/resubscribe`** (SSE): envían cada cambio de estado y la respuesta. `ask` los usa y, con un registry viejo, vuelve a consultar.
- **`tasks/cancel`**: retira un pedido que todavía no se mostró. Si el agente ya empezó, devuelve que no se puede cancelar: OAB no puede cortar un turno ajeno y no debe aparentarlo.
- **`input-required`**: la sesión usa `reply` con una marca de pregunta; quien pidió contesta en la misma tarea.

- **`referenceTaskIds`**: una tarea terminada no se reabre; corregir es otra tarea en el mismo `contextId` que nombra a la anterior.
- Se agregan los campos que 0.3.0 exige y faltan en `types/a2a.ts`: `artifactId`, y `kind`, `taskId` y `contextId` en los eventos.

Cada tarea sigue visible solo para la conversación que la creó.

### 12. Plantillas para coordinar (adelantado: va con la etapa 1)

En el código están en inglés, como el resto de la guía; la respuesta empieza con `DONE`, `PARTIAL`, `NEEDS_INFO` o `REJECTED`. Las usa la skill `delegate-work`.

Un tema nuevo, `agent_bridge_guide(topic="delegation")`: es la guía que ya llega a los cinco programas. Queda fuera de `all` para no gastar tokens; la skill `delegate-work` del plugin solo apunta ahí.

- **Cinco plantillas:** orquestador, ejecutor, revisor, investigación en paralelo y traspaso. Están en [a2a-patrones](2026-12-29-a2a-patrones.md), y se ajustan con lo que muestre la prueba de coordinación.
- Todas piden objetivo, contexto, límites, salida, aceptación y parada. 
- Se envían con `expectsResponse=true`: sin eso, frases como "no hace falta" convierten el pedido en aviso (`adapter.ts:186`).
- Un mensaje de otro agente **no es una aprobación de la persona**.
- Quien revisa no escribió el cambio y ejecuta las pruebas; opinar sobre el texto no alcanza.

### Aceptación

| # | Caso | Esperado |
|---|---|---|
| C1 | Una sesión libre y otra ocupada con la misma habilidad | elige la libre y lo dice |
| C2 | Solo hay candidatas con bandeja | error que lo explica, sin enviar |
| C3 | A → B → A | rechazado |
| C4 | Cuarto nivel | rechazado, con el motivo |
| C4b | Quien envía tiene un pedido ajeno sin contestar | se envía, un nivel más abajo; si llega al límite, el error nombra ese pedido |
| C4c | Una sesión reparte tres pedidos a la vez | los tres están en el mismo nivel |
| C4d | Sesión con habilidades y un adapter viejo mirando | `list_agents` sigue mostrando su id completo |
| C5 | Cancelar antes y después de mostrarse | cancelada / no se puede |
| C6 | Stream cortado a la mitad | se retoma y la respuesta llega una vez |
| C7 | Otra máquina del hub sigue o cancela una tarea ajena | rechazado |
| C8 | Se repite la prueba de coordinación con `delegate` | termina sin herdr y sin pisarse archivos, y resuelve lo que faltó la primera vez |

---

## Etapa 4: conector común

### 13. Reglas para sumar un programa

Documento público (EN y ES), con dos niveles:

- **Básico:** agregar OAB como servidor MCP `stdio`. Aparece, envía, responde y recibe en la bandeja.
- **Completo:** además, escuchar en el socket que ya existe (`src/client/host-inbox-socket.ts`), abrir un turno por mensaje, ignorar `id` repetidos e informar el estado.

### 14. Confirmación

Por la misma conexión (comprobado: el socket admite contestar después de recibir), el programa contesta una línea: `{"type":"ack","id":"…","state":"accepted|queued|rejected","reason":"…"}`.

- `rejected` deja el mensaje pendiente y guarda el motivo.
- Sin confirmación en 1 s, vale lo de hoy: "escrito, sin confirmar". Un programa viejo sigue funcionando.
- Claude Code no contesta por su socket, así que queda en "sin confirmar".
- El plugin de OpenCode y la extensión de Pi son los ejemplos.

### 15. VS Code

Primero, una **prueba chica**: una extensión mínima que reciba un mensaje y abra un turno con `workbench.action.chat.open`. Sigue solo si despierta un chat en reposo **20 de 20 veces**, sin duplicados. Si no, VS Code queda en nivel básico y se documenta. Publicarla en el Marketplace queda fuera.

### Aceptación

| # | Caso | Esperado |
|---|---|---|
| D1 | Programa de ejemplo hecho solo con el documento | recibe, contesta y confirma |
| D2 | Acepta, encola, rechaza, no contesta | se distinguen los cuatro |
| D3 | El mismo `id` dos veces | un solo turno |
| D4 | Plugin viejo con adapter nuevo, y al revés | se entrega como hoy |

---

## Cómo se valida cada etapa

1. Las pruebas nuevas fallan sin el cambio y pasan con él.
2. Compilación, lint y todas las pruebas, tres veces.
3. Agentes reales contra un registry aislado; nunca el `:4999` ni el hub.
4. Etapas 2 y 3: también con dos máquinas y token.
5. Docs EN y ES en el mismo PR.

## Riesgos

| Riesgo | Qué se hace |
|---|---|
| Perder mensajes al cambiar los ids | B2-B4 y B6 antes que el resto |
| Estado equivocado | `unknown` ante la duda; nunca bloquea |
| Gasto de tokens al delegar | límite de cadena, y los avisos no esperan respuesta |
| Interfaces ajenas que cambian | cada vía cae a la bandeja |

## Decisiones para aprobar

1. `ask` consulta cada 200 ms en la etapa 1, y pasa a eventos en la 3.
2. Un mensaje pendiente de una sesión cerrada lo toma la siguiente del mismo cliente y carpeta.
3. `delegate` puede elegir una sesión ocupada si no hay otra.
4. El límite de cadena es 3.
5. Las habilidades se declaran con una variable de entorno, no con un archivo nuevo.
