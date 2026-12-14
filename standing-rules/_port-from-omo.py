#!/usr/bin/env python3
"""Перенос каталога правил omo -> Codex.

Читает ~/.omo/agent/rules/*.json (только чтение) и пишет
~/.codex/standing-rules/*.json в форме, которую читает
personal-marketplace/plugins/reasoning-poison/scripts/catalogue.mjs.

Все исходные правила переносятся без правок текста. Шаг OMO соответствует
вызову инструмента в Codex. Без remind правило доставляется один раз.
Устаревшие копии перемещаются в архив, локальные правила сохраняются.

Запуск: python3 ~/.codex/standing-rules/_port-from-omo.py [--check]
"""

import json
import os
import pathlib
import sys
import tempfile

HOME = pathlib.Path.home()
SRC = HOME / ".omo" / "agent" / "rules"
DST = HOME / ".codex" / "standing-rules"

def read_source():
    rules = {}
    for path in sorted(SRC.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        name = data["name"]
        if not name or path.stem != name or not data["body"].strip():
            raise SystemExit(f"invalid source: {path}")
        if name == "84-communication-profile":
            raise SystemExit(f"local rule collision: {name}")
        rules[name] = (path, data)
    if not rules:
        raise SystemExit(f"empty source: {SRC}")
    return rules, []


def build(name, path, data):
    remind = dict(data.get("remind") or {})
    cadence = remind.pop("every_n_turns", None)
    if cadence is not None:
        remind["every_n_tools"] = cadence
    if not remind:
        remind["once"] = True
    return {**data, "remind": remind, "source": {
        "harness": "omo", "file": str(path),
        "every_n_turns": cadence, "adaptations": [],
    }}


def main(argv):
    check_only = "--check" in argv[1:]
    rules, problems = read_source()
    if problems:
        raise SystemExit("source problems: " + "; ".join(problems))

    outputs = {name: build(name, *rules[name]) for name in sorted(rules)}

    # Проверка всех выходов до первой записи: оборванный порт не должен
    # оставить живой каталог в смешанном состоянии.
    for name, payload in outputs.items():
        dumped = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
        json.loads(dumped)
        target = DST / f"{name}.json"
        if check_only:
            if not target.exists() or target.read_text(encoding="utf-8") != dumped:
                print(f"STALE {target}")
                return 1
            continue
        fd, tmp = tempfile.mkstemp(dir=str(DST), prefix=f".{name}.", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(dumped)
            os.replace(tmp, target)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)
        print(f"wrote {target}")

    for old in DST.glob("*.json"):
        if old.stem not in outputs and json.loads(old.read_text()).get("source", {}).get("harness") == "omo":
            if check_only:
                raise SystemExit(f"obsolete rule: {old}")
            archive = DST / "archive"
            archive.mkdir(exist_ok=True)
            target = archive / old.name
            if target.exists():
                raise SystemExit(f"archive collision: {target}")
            old.rename(target)
    print(f"{len(outputs)} rules from {SRC}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
