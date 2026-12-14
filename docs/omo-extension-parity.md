# Паритет расширений omo → Codex

Дата: 2026-10-29. Источники: `~/.omo/agent/extensions/index.ts` (25 зарегистрированных
расширений), `~/.omo/agent/mcp.json` (8 серверов), `~/.codex/config.toml` (9 серверов),
`~/.codex/personal-marketplace/plugins/` (плагины Codex).

Документ отвечает на один вопрос: что делало каждое расширение omo и чем это поведение
обеспечивается в Codex сейчас. Совпадение проверяется механически — смотри раздел «Как это
перепроверить»; ни одна строка здесь не держится на памяти.

Статусы: `ported` — поведение живёт в Codex своим механизмом; `replaced-by` — тот же результат
дают другие средства; `not-applicable` — свойства нет в Codex-хосте, причина названа; `gap` —
поведение не восстановлено, причина названа.

## Расширения

| Расширение omo | Что делало | Чем в Codex | Как проверено | Статус |
| --- | --- | --- | --- | --- |
| `richCompaction` | управляемое сжатие контекста на уровне провайдера | штатное сжатие Codex | при старте сессии контекст не рвётся; провайдерных патчей нет | not-applicable: provider-layer |
| `taskArtifactCheck` | инструмент `task_artifact_check` для валидации пары CRYSTAL/PLAN | нет прямого аналога; контракт `## Files` проверяют роли `critic`/`planner` | `~/.codex/agents/critic.toml` содержит требование контракта | replaced-by: role contract |
| `applyPatchCompat` | терпимость к формату apply_patch на уровне провайдера | нативный `apply_patch` Codex | обмен правками идёт без прокси | not-applicable: provider-layer |
| `roleBootstrap` | внедрение launch-промпта подчинённому | хук `SubagentStart` в плагине `control-task` (`scripts/subagent-bootstrap-hook.mjs`) | `node --test tests/subagent-bootstrap.test.mjs` → pass | ported |
| `reviewerTools` | набор инструментов ревьюера | роли Codex работают штатным shell/read набором | `~/.codex/agents/*.toml` не требуют omo-инструментов | not-applicable: host toolset |
| `taskRoleContractGuard` | сторож контракта запуска ролей таск-цикла | skill `task` + роль `critic` + генератор ролей | `sync-codex-task-roles --check` → 0 | replaced-by: skill + roles |
| `subagents` | инструмент `subagent` с именованными ролями | нативная поддержка подчинённых агентов в Codex + файлы ролей `~/.codex/agents` | запуск роли идёт по имени установленной роли | replaced-by: native host |
| `controlTask` | якорь задачи: `set`/`add`, дедупликация, пределы | плагин `control-task` 0.2.9: `set`/`add`/`adopt`, нормализованная дедупликация, потолок 32 КиБ | `node --test tests/` → 20 pass; `tools/list` отдаёт все три | ported |
| `agentState` | приватная память микро-навыков | плагин `agent-state` | `node --test tests/` → pass (в архиве — с портируемой блокировкой) | ported |
| `injectionRules` | доставка поведенческих правил | плагин `reasoning-poison` 0.3.0 + каталог `~/.codex/standing-rules` | `node --test tests/` → 43 pass | ported |
| `preplanProbe` | песочница-проба для планировщика | нет хоста в Codex | — | not-applicable: omo extension host |
| `contextFrontier` | обход зависимостей проекта | MCP `codebase-memory-mcp` (`search_code`, `trace_path`, `search_graph`) и `project-graph` | оба сервера есть в `~/.codex/config.toml` | replaced-by: MCP graph |
| `projectStructure` | дерево проекта/контекст | плагин `project-structure` | `find ~/.codex/personal-marketplace/plugins/project-structure -name plugin.json` | ported |
| `webFetch` | загрузка URL | нативный `web_fetch` Codex | инструмент доступен в сессии | replaced-by: native tool |
| `figmaImage` | картинка из Figma в контекст | MCP `figma-bridge` (`figma_fetch_image`) | сервер прописан в `~/.codex/config.toml` | replaced-by: MCP |
| `searxng` | поиск через SearXNG | MCP `searxng` | сервер прописан в конфиге | ported |
| `alibabaOutputRetry` | повтор при сбое ответа провайдера | — | — | not-applicable: provider-layer |
| `ttsrRetry` | повтор при сбое стрима | — | — | not-applicable: provider-layer |
| `systemStatus` | статус машины в контексте | — | — | not-applicable: omo extension host |
| `hwStatus` | статус железа | — | — | not-applicable: omo extension host |
| `probeHook` | диагностический echo | — | — | not-applicable: omo extension host |
| `userProfanityFilter` | фильтр пользовательских сообщений | — | — | gap: хука в Codex нет, поведение не восстановлено |
| `lintInject` | пост-правка линтерами | — | — | gap: линт-инъекция в Codex не перенесена |
| `defaultMinTemperature` | минимальная температура сэмплинга | — | — | not-applicable: provider-layer |
| `seedInjection` | внедрение seed в запрос | — | — | not-applicable: provider-layer |

## MCP-серверы

| omo | Codex | Комментарий |
| --- | --- | --- |
| `codebase-memory-mcp` | `codebase-memory-mcp` | совпадает |
| `computer-use-linux` | `computer-use-linux` | совпадает |
| `project-graph` | `project-graph` | совпадает |
| `swatchdog` | `swatchdog` | совпадает |
| `web-inspector` | `web-inspector` | совпадает |
| `figma-console` | `figma-bridge` | переименован и переведён на Desktop Bridge; в этой установке с 2026-10-21 работает через shared-host, локальный лаунчер — только для архива |
| `playwright` | — | отсутствует по решению пользователя от 2026-10-21 |
| `browser-inspector` | — | отсутствует по тому же решению |
| — | `context7` | только в Codex |
| — | `searxng` | только в Codex |
| — | `node_repl` | только в Codex |

## Rules, skills, roles

- Каталог правил: 15 файлов в `~/.codex/standing-rules`, сгенерированы из `~/.omo/agent/rules`
  скриптом `_port-from-omo.py`; расхождения тел перечислены в `source.adaptations` и
  пересчитываются тестом `tests/port-fidelity.test.mjs` (3 проверки, все зелёные).
- Правило `82-verification-scope-bounded` остаётся резидентным текстом в `~/.codex/AGENTS.md`.
- Скиллы: `~/.codex/skills/*` — симлинки на `~/.agents/skills/*`, кроме собственных
  (`basa-project`, `debug-hypotheses`, …).
- Роли: 20 файлов в `~/.codex/agents`; пять ролей таск-цикла генерируются из
  `~/.pi/agent/agents/*.md`, `crystal-reviewer`/`plan-verifier` удалены как устаревшие.

## Как это перепроверить

```bash
# правила: набор, тела, каденции
cd ~/.codex/personal-marketplace/plugins/reasoning-poison && node --test tests/

# control-task: инструменты и жизненный цикл якоря
cd ~/.codex/personal-marketplace/plugins/control-task && node --test tests/

# роли таск-цикла соответствуют источникам
sh ~/harness-lib/bin/sync-codex-task-roles --check

# зарегистрированные MCP-серверы
codex mcp list --json

# кэш плагинов несёт опубликованные версии
ls ~/.codex/plugins/cache/personal/reasoning-poison ~/.codex/plugins/cache/personal/control-task
```

## Известные ограничения

- Какая именно версия плагина будет загружена после публикации в кэш, окончательно подтверждается
  командой `codex plugin add <name>@personal` и просмотром `/hooks`; в этой задаче Codex не
  запускался, поэтому версии `0.3.0`/`0.2.9` опубликованы и проверены по содержимому, но выбор
  загрузчика не наблюдался.
- Два расширения (`userProfanityFilter`, `lintInject`) остаются неперенесёнными: в Codex для них
  нет точки подключения.
