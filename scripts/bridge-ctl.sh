#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
STATE_DIR="${STATE_DIR:-${ROOT_DIR}/.bridge}"
PID_FILE="${PID_FILE:-${STATE_DIR}/bridge.pid}"
LOG_FILE="${LOG_FILE:-${STATE_DIR}/bridge.log}"

mkdir -p "${STATE_DIR}"

is_running() {
  [[ -f "${PID_FILE}" ]] || return 1
  local pid
  pid="$(cat "${PID_FILE}" 2>/dev/null || true)"
  [[ -n "${pid}" ]] || return 1
  kill -0 "${pid}" 2>/dev/null
}

start_bridge() {
  if is_running; then
    echo "Bridge already running (pid $(cat "${PID_FILE}"))."
    exit 0
  fi

  : > "${LOG_FILE}"
  (
    cd "${ROOT_DIR}"
    exec nohup bash ./scripts/run.sh
  ) >> "${LOG_FILE}" 2>&1 < /dev/null &

  local pid=$!
  echo "${pid}" > "${PID_FILE}"
  sleep 1

  if kill -0 "${pid}" 2>/dev/null; then
    echo "Started bridge (pid ${pid})."
    echo "Log file: ${LOG_FILE}"
    exit 0
  fi

  echo "Bridge failed to start. Recent logs:"
  tail -n 80 "${LOG_FILE}" || true
  rm -f "${PID_FILE}"
  exit 1
}

stop_bridge() {
  if ! is_running; then
    echo "Bridge is not running."
    rm -f "${PID_FILE}"
    exit 0
  fi

  local pid
  pid="$(cat "${PID_FILE}")"
  echo "Stopping bridge (pid ${pid})..."
  kill "${pid}" 2>/dev/null || true
  for _ in {1..20}; do
    if ! kill -0 "${pid}" 2>/dev/null; then
      rm -f "${PID_FILE}"
      echo "Stopped."
      exit 0
    fi
    sleep 0.25
  done

  kill -9 "${pid}" 2>/dev/null || true
  rm -f "${PID_FILE}"
  echo "Killed."
}

status_bridge() {
  if is_running; then
    echo "Bridge is running (pid $(cat "${PID_FILE}"))."
  else
    echo "Bridge is stopped."
  fi
  echo "State dir: ${STATE_DIR}"
  echo "PID file:  ${PID_FILE}"
  echo "Log file:  ${LOG_FILE}"
}

logs_bridge() {
  touch "${LOG_FILE}"
  tail -n 120 -f "${LOG_FILE}"
}

run_foreground() {
  cd "${ROOT_DIR}"
  exec bash ./scripts/run.sh
}

usage() {
  cat <<EOF
Usage: $0 <command>

Commands:
  start     Start bridge in background
  stop      Stop bridge
  restart   Restart bridge
  status    Show status
  logs      Follow logs
  run       Run in foreground
EOF
}

cmd="${1:-status}"
case "${cmd}" in
  start) start_bridge ;;
  stop) stop_bridge ;;
  restart) stop_bridge || true; start_bridge ;;
  status) status_bridge ;;
  logs) logs_bridge ;;
  run) run_foreground ;;
  *) usage; exit 1 ;;
esac
