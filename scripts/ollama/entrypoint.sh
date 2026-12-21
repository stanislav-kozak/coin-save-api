#!/bin/sh
# Starts Ollama and makes sure $OLLAMA_MODEL is downloaded (once: models
# persist in the ollama-models volume). The API reaches it at
# http://ollama:11434 (OLLAMA_BASE_URL).
set -eu

ollama serve &
server=$!

until ollama list >/dev/null 2>&1; do
  sleep 1
done
ollama pull "${OLLAMA_MODEL:?OLLAMA_MODEL is required}"

wait "$server"
