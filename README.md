# Codex configuration

Этот репозиторий хранит авторскую часть `~/.codex`. В нём собраны глобальные инструкции, основная конфигурация Codex, исходники локального marketplace, роли, правила, prompt компакции и тесты.

Конфигурация привязана к этой машине. В [config.toml](config.toml) используются абсолютные пути, список доверенных проектов, `approval_policy = "never"` и `default_permissions = ":danger-full-access"`. Перед переносом на другую машину пересмотрите пути, внешние MCP-сервисы, установленные плагины и разрешения.

Состояние сверено 2026-12-16. Правила работы описаны в [AGENTS.md](AGENTS.md), настройки Codex — в [config.toml](config.toml).

## Состав репозитория

| Путь | Что содержит |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Глобальные инструкции Codex и резидентные правила. |
| [config.toml](config.toml) | Модель, permissions, compaction prompt, MCP-серверы, плагины, доверенные проекты и `[hooks.state.*]`. |
| [personal-marketplace/](personal-marketplace/) | Локальный marketplace и исходники восьми плагинов. |
| [agents/](agents/) | 28 TOML-определений нативных субагентов Codex. |
| [auditors/](auditors/) | 12 JSON-конфигураций и 13 prompt-файлов фонового плагина `auditors`. |
| [standing-rules/](standing-rules/) | 14 активных JSON-правил, 12 архивных файлов и генератор `_port-from-omo.py`. |
| [rules/](rules/) | Два execpolicy-файла Starlark для механических разрешений и запретов команд. |
| [skills/](skills/) | 34 навыка, из которых 7 хранятся локально и 27 подключены симлинками. |
| [prompts/rich-compaction.md](prompts/rich-compaction.md) | Prompt нативной компакции Codex. |
| [tests/rich-compaction-prompt.test.mjs](tests/rich-compaction-prompt.test.mjs) | Корневая проверка compaction prompt и его привязки в `config.toml`. |
| [docs/omo-extension-parity.md](docs/omo-extension-parity.md) и [claude-harness-migration.md](claude-harness-migration.md) | Исторические журналы миграции OMO и Claude harness. |

Git отслеживает только авторские файлы. [.gitignore](.gitignore) устроен как allowlist с исключением `/*` и набором явных исключений, а также отдельно закрывает `.env`, `auth.json`, credentials, ключи, кэши и `__pycache__`. Runtime-состояние остаётся вне репозитория, включая `sessions/`, `plugins/cache/`, `plugins/data/`, `audits/`, SQLite-базы, `.hook-trust/`, `.tmp/` и логи. Каталоги `standing-rules/`, `auditors/` и `docs/` уже отслеживаются, но не перечислены в текущем allowlist. Для новых файлов в них потребуется обновить `.gitignore` или использовать `git add -f`.

## Как подключаются хуки

Codex читает глобальные инструкции из [AGENTS.md](AGENTS.md), а проектные документы по fallback-имени `CLAUDE.md`. Основные параметры собраны в [config.toml](config.toml). Среди них модель, `approval_policy`, `default_permissions`, compaction prompt, секции `[agents]`, `mcp_servers`, `plugins`, `projects` и `hooks.state`.

В корне репозитория нет `hooks.json`, а в `config.toml` нет inline-секции `[hooks]`. Авторские хуки поставляются плагинами из `personal-marketplace/plugins/*/hooks/hooks.json`. Для шести установленных personal-плагинов в `[hooks.state]` есть 30 записей доверия, по одной на каждый handler.

Codex загружает хуки из установленных копий в `plugins/cache`. Каталог `personal-marketplace` служит источником для установки. После правки `hooks.json` или команды хука нужно переустановить плагин, проверить и подтвердить новый hash через `/hooks`, затем открыть новую сессию. Уже запущенная сессия сохраняет прежний snapshot.

Встроенные плагины тоже могут объявлять хуки. В установленном `plugins/cache/openai-bundled` плагины `browser` и `unified-computer-use` объявляют `mcp_tool`-хуки для `Stop`, `SubagentStop` и `Interrupt`. Они вызывают `turn_ended` в `node_repl` и `cua_repl`. Эти манифесты находятся вне этого репозитория.

## Marketplace и локальные плагины

Manifest локального marketplace находится в [personal-marketplace/.agents/plugins/marketplace.json](personal-marketplace/.agents/plugins/marketplace.json). Файл `~/.agents/plugins/marketplace.json` — симлинк на него. Поэтому Codex считает корнем marketplace `personal` домашний каталог, а относительные источники `./plugins/<name>` разрешаются в `~/plugins/<name>`.

Для семи из восьми записей `~/plugins/<name>` — обратные симлинки на `~/.codex/personal-marketplace/plugins/<name>`. Плагин `codebase-project-graph` живёт отдельным Git-репозиторием в `~/plugins/codebase-project-graph`, а в `personal-marketplace/plugins/codebase-project-graph` находится симлинк на него. Установленные копии плагинов лежат в `plugins/cache/personal/<name>/<version>`.

| Плагин | Версия | Состояние | Назначение |
| --- | --- | --- | --- |
| [agent-state](personal-marketplace/plugins/agent-state/README.md) | `0.2.4` | установлен и включён | Хранит переиспользуемые микроскиллы, возвращает оригиналы после компакта и показывает токеновую статистику. |
| [auditors](personal-marketplace/plugins/auditors/README.md) | `0.1.9` | установлен и включён | Запускает фоновые проверки корневых сессий и субагентов через `pi_rust`. |
| [codebase-project-graph](personal-marketplace/plugins/codebase-project-graph/README.md) | `0.1.4+codex.20260811184241` | установлен и включён | Кэширует архитектуру и предоставляет read-only граф зависимостей. Исходники находятся в отдельном репозитории. |
| [control-task](personal-marketplace/plugins/control-task/README.md) | `0.3.1` | установлен и включён | Хранит один основной task anchor на сессию и передаёт его субагентам через bootstrap. |
| [project-structure](personal-marketplace/plugins/project-structure/README.md) | `0.1.0+codex.20260802152549` | установлен и включён | Инжектит ограниченное дерево проекта и предоставляет инструмент `project_tree`. |
| [reasoning-poison](personal-marketplace/plugins/reasoning-poison/README.md) | `0.4.1` | установлен и включён | Доставляет три независимых напоминания и каталог правил `standing-rules`. |
| [codex-guardrails](personal-marketplace/plugins/codex-guardrails/README.md) | `0.2.0` | не установлен | 18 semantic-правил injection-rules, lint-inject для 17 языковых планов и runtime guards. Доступен в marketplace. |
| [searxng](personal-marketplace/plugins/searxng/.codex-plugin/plugin.json) | `0.1.0` | не установлен | Пустой scaffold с `.mcp.json`. Рабочий SearxNG настроен напрямую в `config.toml`. |

### Хуки по плагинам

| Плагин | События `hooks.json` | Поведение |
| --- | --- | --- |
| `agent-state` | `SessionStart`, `SubagentStart`, `UserPromptSubmit`, `PostToolUse`, `PreCompact`, `PostCompact`, `SubagentStop` | Отдаёт оригинальные guide-файлы на старте, в prompt, каждые 5 tool calls и после записи guide. Добавляет статистику последнего ответа. `PreCompact` проверяет читаемость файлов, `PostCompact` сбрасывает эпоху восстановления. Хук остаётся advisory и не блокирует задачу, инструменты или компакцию. |
| `auditors` | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, `Interrupt` | Запускает периодические и финальные проверки через `pi_rust` для корня и субагентов. `PostToolUse` возвращает вердикт как `additionalContext`. `Stop` и `SubagentStop` могут вернуть blocking decision после финальной волны до 900 секунд. `Interrupt` отменяет работу. |
| `codebase-project-graph` | `SessionStart`, `SubagentStart`, `PostToolUse` | На старте и в субагенте добавляет ограниченную кэшированную архитектуру. После поддерживаемых read/search/edit tools передаёт компактный dependency context с лимитом 12 000. |
| `control-task` | `SessionStart`, `SubagentStart`, `PreToolUse`, `UserPromptSubmit`, `PostToolUse` | Показывает task anchor на старте, resume, clear, compact, перед пользовательским prompt и каждые 10 `PostToolUse`. Перед `Agent` оборачивает launch-сообщение bootstrap-блоком. `SubagentStart` создаёт отдельное состояние ребёнка. |
| `project-structure` | `SessionStart`, `SubagentStart`, `UserPromptSubmit` | Передаёт дерево проекта на старте, resume, clear, compact и каждому субагенту. На каждом десятом root prompt повторяет инъекцию. Глубина берётся из `pj-tree.conf` в диапазоне 0–30, по умолчанию 2. Лимит hook-контекста равен 12 000 символам. |
| `reasoning-poison` | `SessionStart`, `SubagentStart`, `PostToolUse`, `UserPromptSubmit` | На старте и в субагенте отправляет три независимых напоминания и digest каталога `standing-rules`. В `PostToolUse` ведёт независимые счётчики 5/13/17, каденции правил и выдаёт очередное полное правило. В `UserPromptSubmit` доставляет правила с `every_input`. |
| `codex-guardrails` | `SessionStart` ×2, `SubagentStart` ×2, `UserPromptSubmit` ×2, `PostToolUse` ×3, `PreToolUse`, `Stop`, `SubagentStop`, `PreCompact`, `PostCompact` | Не активен. Включает injection-rules, lint-inject после `apply_patch` и runtime-guards для защиты процессов и восстановления `SKILL.md` после компакта. |

Полные контракты, форматы хранения и параметры окружения описаны в README плагинов. Runtime-состояние `agent-state` хранится в `${XDG_STATE_HOME:-~/.local/state}/codex-agent-state`, `control-task` — в `${XDG_STATE_HOME:-~/.local/state}/codex-control-task`, `auditors` — в `$CODEX_HOME/auditor-state.sqlite` и `$CODEX_HOME/audits`. Эти каталоги не входят в Git.

`agent-state` предоставляет инструменты `agent_state_note`, `agent_state_checkpoint`, `agent_state_history` и `agent_state_read`. `control-task` предоставляет `control_task_set`, `control_task_add` и `control_task_adopt`. `project-structure` предоставляет `project_tree`. `codebase-project-graph` поставляет навык `project-graph`.

## MCP-серверы

В [config.toml](config.toml) явно заданы десять MCP-серверов.

| Сервер | Назначение | Запуск и ограничения |
| --- | --- | --- |
| `web-inspector` | DOM, CSS, геометрия, скриншоты, console и network. | Общий Bun/Rust runtime из `~/projects/mcode-shared-mcp`, флаги `--no-save-session --cdp-port 0`. Для `click`, `evaluate`, `navigate` задан `approval_mode = "approve"`. |
| `figma-bridge` | Figma Desktop Bridge. | Общий Bun/Rust runtime, `required = true`, таймауты 30 и 360 секунд. |
| `figma-console` | Figma Console MCP. | Локальный Node-пакет `figma-console-mcp`, `FIGMA_TOOLSETS = "all"`, whitelist из 17 инструментов. |
| `codebase-memory-mcp` | Read-only поиск и обход графа кода. | Общий Bun facade, `PROJECT_GRAPH_ALLOWED_ROOT` ограничен домашним каталогом, 11 включённых инструментов, 4 требуют approve. Переопределяет сервер из manifest плагина. |
| `project-graph` | Кэшированная архитектура и зависимостный контекст. | Общий Bun runner, `cwd` указывает на каталог установленного `codebase-project-graph`, параллельные вызовы запрещены. Переопределяет сервер из manifest плагина. |
| `computer-use-linux` | Linux accessibility, окна, скриншоты и ввод. | Bun SCENE proxy и общий Rust desktop host. Восемь инструментов требуют approve. |
| `searxng` | Веб-поиск. | Локальный Bun-сервер `~/.claude/mcp/searxng/server.ts`. |
| `context7` | Документация библиотек. | Удалённый HTTPS MCP. Ключ передаётся в заголовке через переменную `CONTEXT7_API_KEY`. |
| `swatchdog` | Проверка design drift. | Удалённый HTTPS MCP-коннектор. |
| `node_repl` | Локальный Node REPL с browser backends. | Системный бинарь `node_repl` из ресурсов ChatGPT, startup timeout 120 секунд. |

Плагины `agent-state`, `control-task` и `project-structure` дополнительно предоставляют MCP-серверы через собственные `.mcp.json`. У них 4, 3 и 1 инструмент соответственно. `codebase-project-graph` объявляет `codebase-memory-mcp` и `project-graph`, но `config.toml` перекрывает оба сервера общими путями развёртывания `mcode-shared-mcp`.

Кроме personal-плагинов, `config.toml` включает 14 официальных плагинов: `browser`, `code-review`, `codex-app-tools`, `documents`, `gmail`, `google-calendar`, `google-drive`, `pdf`, `presentations`, `spreadsheets`, `superpowers`, `template-creator`, `unified-computer-use` и `visualize`. Их код находится в `plugins/cache/openai-*` вне этого репозитория.

## Роли, аудиторы и навыки

### Нативные роли Codex

В [agents/](agents/) лежат 28 TOML-определений. Двадцать пять файлов генерируются командой `sh ~/harness-lib/bin/sync-codex-task-roles` из OMO. Пять ролей task-цикла берутся из `~/.omo/agent/agents`, ещё двадцать вспомогательных ролей — из `~/.omo/omo.jsonc`. Три файла поддерживаются отдельно: `code-simplifier.toml`, `task.toml` и `verifier.toml`.

В `config.toml` нативные субагенты включены. Лимит составляет 3 одновременных потока, максимальная глубина вложенности равна 2. Проверка `sync-codex-task-roles --check` подтверждает соответствие всех 25 сгенерированных файлов источникам.

### Фоновые аудиторы

Каталог [auditors/](auditors/) содержит 12 JSON-конфигураций и 13 Markdown-prompt для плагина `auditors`. Активны четыре роли. `goal` запускается каждые 3 хода, `intent` — каждые 5, `rules` — каждые 6, `result` — каждые 6. Для всех четырёх заданы `on_turn_end = true`, `on_agent_end = true`, `every_n_agent_ends = 1`, модель `opencode-go/subq-savant-1.4-free`, `thinking = "low"` и `timeout_min = 10`.

Восемь остальных ролей выключены: `architecture`, `locker`, `memory`, `phase`, `reality`, `rules-toggle`, `unlocker` и `verify`. Файл `auditors/eoq.md` не привязан ни к одному JSON. Плагин ищет бинарь через `PI_AUDITOR_BIN`, по умолчанию использует `~/.local/bin/pi_rust` и хранит состояние в `$CODEX_HOME/auditor-state.sqlite`.

### Навыки

В [skills/](skills/) находится 34 записи и отдельный игнорируемый каталог `.system`. Семь навыков хранятся локально: `basa-project`, `brief-person`, `debug-hypotheses`, `goclaw-memory-dual-track`, `goclaw-publish`, `goclaw-sandbox-architecture` и `tdai-recall-mechanics`. Ещё 27 подключены симлинками. Большинство ведёт в `~/.agents/skills`, а `task` — в `~/harness-lib/skills/task`.

Симлинк `skills/dispatch-task-subagent` на момент проверки ведёт в отсутствующий путь `~/.agents/skills/dispatch-task-subagent`. Плагин `codebase-project-graph` дополнительно поставляет навык `project-graph` из собственного каталога `skills/`.

## Инструкции, правила и компакция

[AGENTS.md](AGENTS.md) содержит глобальные резидентные правила Codex. Он загружается при старте сессии, поэтому правки вступают в силу в новой сессии. В `config.toml` также включён fallback `project_doc_fallback_filenames = ["CLAUDE.md"]`.

В [standing-rules/](standing-rules/) находятся 14 активных JSON-правил. Тринадцать файлов перенесены из `~/.omo/agent/rules`, а `84-communication-profile.json` поддерживается локально. Двенадцать устаревших правил лежат в `standing-rules/archive/`. Генератор [_port-from-omo.py](standing-rules/_port-from-omo.py) копирует тела правил без изменений, переводит `every_n_turns` в `every_n_tools` и поддерживает `--check`.

`reasoning-poison` читает каталог `~/.codex/standing-rules`. При старте приходит digest, затем полные тексты правил доставляются по одному на tool call, пока не будут выданы все 14. Повторяющиеся каденции заданы в самих JSON. Правило `70-reasoning-poison` приходит каждые 7 вызовов, `89-context-windows` — каждые 6, а `84-communication-profile` — на каждом пользовательском сообщении.

[prompts/rich-compaction.md](prompts/rich-compaction.md) подключён через `experimental_compact_prompt_file`. Он задаёт структуру нативного summary с разделами `Session Narrative`, `Done`, `In Progress`, `Verbatim User Requests`, `Key Decisions`, `Files & Code`, `Next Steps` и `Critical Context`. Сам prompt не добавляет собственных хуков и работает через нативную компакцию Codex.

В [rules/](rules/) лежат два файла Starlark execpolicy. `rules/default.rules` содержит 49 накопленных allow-правил с конкретными локальными путями и URL. `rules/claude-import.rules` содержит 8 forbidden-правил, включая запрет `git reset --hard`, `git clean -fd`, force push и удаления Docker volumes. Это машинно-специфичная механика команд и она не заменяет semantic rules из `standing-rules`.

Файлы [docs/omo-extension-parity.md](docs/omo-extension-parity.md) и [claude-harness-migration.md](claude-harness-migration.md) являются историческими журналами миграции. Они содержат промежуточные версии и старые количества сущностей. Актуальная карта находится в текущем README и в исходниках компонентов.

## Установка и обслуживание

В текущем окружении Codex уже видит marketplace `personal` с корнем в домашнем каталоге. Проверить это можно командами:

```bash
codex plugin marketplace list --json
codex plugin list --marketplace personal --available --json
```

Установка или обновление плагина выполняется командой:

```bash
codex plugin add <name>@personal --json
```

Порядок обновления локального плагина выглядит так. Измените исходники в `personal-marketplace/plugins/<name>`. Поднимите версию в `.codex-plugin/plugin.json`. Выполните `codex plugin add <name>@personal --json`. Просмотрите изменившиеся хуки через `/hooks` и подтвердите новый trust. Откройте новую сессию Codex. Каталог `plugins/cache/personal` считается установленной копией и вручную не редактируется.

Для `codebase-project-graph` исходники находятся в отдельном репозитории `~/plugins/codebase-project-graph`. Изменения там не попадают в Git-историю `~/.codex`.

Синхронизация внешних источников проверяется командами:

```bash
python3 standing-rules/_port-from-omo.py --check
sh ~/harness-lib/bin/sync-codex-task-roles --check
```

Запуск этих команд без `--check` перезаписывает сгенерированные файлы. `sync-codex-task-roles` обновляет 25 ролей, `_port-from-omo.py` обновляет 13 правил из OMO и архивирует устаревшие OMO-правила. Локальные правила и файлы, не входящие в генерацию, сохраняются.

## Проверки и зависимые компоненты

Проверки плагинов запускаются из их каталогов:

```bash
node --test tests/*.test.mjs
```

Для `codex-guardrails` дополнительно запускаются Python-тесты:

```bash
python3 -m unittest discover -s tests -p 'test_*.py' -v
```

Проверка `codebase-project-graph` находится в отдельном репозитории:

```bash
npm --prefix ~/plugins/codebase-project-graph test
```

Полный запуск требует внешних компонентов. Часть parity-тестов читает файлы из `~/.pi/agent/extensions`, поэтому без исходников из этого каталога тесты `tests/rich-compaction-prompt.test.mjs` и `project-structure` падают по `ENOENT` или `ERR_MODULE_NOT_FOUND`. `codebase-project-graph` требует Node.js 22 или новее. Локальные плагины используют Node.js, Python 3.11+ для `tomllib`, а также `flock` из util-linux. `codex-guardrails` использует Linux, Python и `pgrep`.

Тест `agent-state` для порога компакции читает CLI-флаги родительского процесса `codex`. При запуске внутри Codex с флагом `-c model_catalog_json=...` синтетический fixture теста может быть перекрыт родительской настройкой.

Плагин `codex-guardrails` сейчас не установлен. В его `rules/layout-skills-hint.json` осталось имя `mcp__browser_inspector__browser_inspect`, хотя этот MCP удалён. Перед включением плагина правило нужно актуализировать.

Внешние зависимости конфигурации и плагинов расположены в `~/projects/mcode-shared-mcp`, `~/.claude/mcp/searxng`, `~/.local/lib/node_modules/figma-console-mcp`, `~/.local/bin/pi_rust`, `~/.omo`, `~/harness-lib` и системных ресурсах ChatGPT.

самостоятельный чек: `python3 -c "import re,pathlib; p=pathlib.Path('README.md'); bad=[t for t in re.findall(r'\]\(([^)]+)\)', p.read_text()) if not t.startswith(('http://','https://','#')) and not (p.parent/t.split('#',1)[0]).exists()]; print('README local links: OK' if not bad else 'MISSING: '+', '.join(bad)); raise SystemExit(bool(bad))"` + ожидаемый вывод: `README local links: OK`, exit code `0`.
