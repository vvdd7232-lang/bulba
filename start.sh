#!/usr/bin/env bash
# 🥔 Запуск Бульбы одной командой (Linux / macOS).
# Сам проверит Node.js, поставит зависимости, проверит config.json,
# пинганёт Minecraft-сервер и Ollama — и запустит бота.
#
#   ./start.sh                        обычный запуск
#   ./start.sh --server 192.168.1.10:25565 --nick Bulba
#   ./start.sh --doctor               только диагностика
#   ./start.sh --help                 все флаги

set -uo pipefail
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "  ✖ Node.js не найден."
  echo "    Установи LTS-версию: https://nodejs.org/ru"
  echo "    Ubuntu/Debian: sudo apt install nodejs npm"
  echo "    macOS (Homebrew): brew install node"
  echo ""
  exit 1
fi

exec node scripts/launch.js "$@"
