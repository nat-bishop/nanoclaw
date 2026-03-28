#!/bin/bash
# NanoClaw start script for Windows (Git Bash)
cd "$(dirname "$0")"
mkdir -p logs

# Kill any existing instance
if [ -f .nanoclaw.pid ]; then
  OLD_PID=$(cat .nanoclaw.pid)
  if kill -0 "$OLD_PID" 2>/dev/null; then
    echo "Stopping existing NanoClaw (PID: $OLD_PID)..."
    kill "$OLD_PID" 2>/dev/null
    # Wait up to 5 seconds for graceful shutdown
    for i in 1 2 3 4 5; do
      kill -0 "$OLD_PID" 2>/dev/null || break
      sleep 1
    done
    # Force kill if still alive
    if kill -0 "$OLD_PID" 2>/dev/null; then
      echo "Force killing PID $OLD_PID..."
      taskkill //PID "$OLD_PID" //F 2>/dev/null
    fi
  fi
  rm -f .nanoclaw.pid
fi

echo "Starting NanoClaw..."
node dist/index.js >> logs/nanoclaw.log 2>> logs/nanoclaw.error.log &
NANOCLAW_PID=$!
echo $NANOCLAW_PID > .nanoclaw.pid
echo "NanoClaw started (PID: $NANOCLAW_PID)"
echo "Logs: tail -f logs/nanoclaw.log"
