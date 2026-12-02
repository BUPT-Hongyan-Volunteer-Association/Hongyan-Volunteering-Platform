#!/bin/bash
set -eu
cd "$(dirname "$0")"
umask 077
mkdir -p .local/start-logs
# Concurrent double-clicks must not regenerate clients or restart the same API twice.
if [[ "${1:-}" != --locked ]]; then
  exec /usr/bin/lockf -k .local/start-logs/launcher.lock /bin/bash "./${0##*/}" --locked
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if [[ -f .local/env.sh ]]; then source .local/env.sh; fi
fail() { echo "$1" >&2; if [[ -t 0 ]]; then read -r -p "按回车关闭" || true; fi; exit 1; }
command -v pnpm >/dev/null || fail "未找到 pnpm，请按 README 配置本地开发环境"
[[ -f apps/api/.env ]] || fail "缺少数据库配置 apps/api/.env，请按 README 完成首次初始化"
if [[ -f .local/pgdata/PG_VERSION ]]; then
  command -v pg_ctl >/dev/null || fail "未找到 pg_ctl"
  if ! pg_ctl -D .local/pgdata status >/dev/null; then
    pg_ctl -D .local/pgdata -l .local/postgres.log -o "-h 127.0.0.1 -p 55432" -w start || fail "数据库启动失败，请查看 .local/postgres.log"
  fi
fi
scheme=http
if [[ "${HY_LOCAL_HTTPS:-0}" == 1 ]]; then scheme=https; fi
# Readiness probes only connect to the local development services.
ready() { curl --insecure --noproxy '*' --max-time 2 -fsS "$1" 2>/dev/null | grep -Fq "$2"; }
# lsof escapes Chinese path bytes under the C locale used by some launcher sessions.
process_cwd() { LC_ALL=en_US.UTF-8 lsof -a -p "$1" -d cwd -Fn | sed -n 's/^n//p'; }
frontend_ready() {
  ready "$1" '/src/main.ts' && curl --insecure --noproxy '*' --max-time 4 -fsS "${1}@id/@hongyan/ui/theme.css" -o /dev/null 2>/dev/null
}
start_frontend() {
  local app="$1" port="$2" url="$scheme://localhost:$2/" pid cmd cwd
  if ! frontend_ready "$url" && ready "$url" '/src/main.ts'; then
    pid=$(lsof -nP -tiTCP:"$port" -sTCP:LISTEN)
    cmd=$(ps -p "$pid" -o command=)
    cwd=$(process_cwd "$pid")
    if [[ "$cwd" == "$PWD/apps/$app" && "$cmd" == *"/vite/bin/vite.js" ]]; then
      echo "正在重启样式加载失败的 $app 前端…"
      kill -TERM "$pid"
      for ((i=0;i<20;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
    fi
  fi
  start "dev:$app" "$port" "$url" '/src/main.ts'
  frontend_ready "$url" || fail "$app 前端资源加载失败，请查看 .local/start-logs/dev-$app.log"
}
start() {
  local task="$1" port="$2" url="$3" marker="$4" log=".local/start-logs/${1/:/-}.log"
  shift 4
  if ready "$url" "$marker"; then echo "$task 已就绪"; return; fi
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null; then
    echo "等待端口 $port 上的服务完成启动…"
    for ((i=0;i<20;i++)); do
      if ready "$url" "$marker"; then return; fi
      sleep 1
    done
    fail "端口 $port 上的服务未通过检查，请查看 ${log}"
  fi
  if [[ "$task" == dev:api ]]; then
    local step
    echo "正在生成接口和数据库客户端，并应用待执行的开发库迁移…"
    for step in contracts:generate db:generate db:migrate; do
      pnpm "$step" </dev/null || fail "${step} 失败，请查看上方输出"
    done
  fi
  echo "正在启动 $task …"
  # Keep the service outside the launcher's process group after its terminal closes.
  local pid
  pid=$(node -e '
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    const [log, ...args] = process.argv.slice(1);
    const output = fs.openSync(log, "w", 0o600);
    const child = spawn("pnpm", args, { detached: true, stdio: ["ignore", output, output] });
    fs.closeSync(output);
    child.once("spawn", () => { console.log(child.pid); child.unref(); });
  ' "$log" "$task" "$@") || fail "$task 未能启动，请查看 $log"
  for ((i=0;i<90;i++)); do
    if ready "$url" "$marker"; then return; fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  fail "$task 启动失败，请查看 $PWD/${log}"
}
api_build_id() (
  set -o pipefail
  # Hash build inputs, including local edits. Generated files are recreated on startup.
  find apps/api/src apps/api/prisma apps/api/{package.json,prisma.config.ts,tsconfig.json} \
    packages/contracts/{src,*.yaml,package.json} config/tsconfig.base.json \
    package.json pnpm-lock.yaml pnpm-workspace.yaml \
    -type d -name generated -prune -o -type f -exec shasum -a 256 {} + |
    LC_ALL=C sort | shasum -a 256 | cut -d ' ' -f 1
)
api_process_command() {
  local pid="$1" cwd cmd pattern='(^|/)node --env-file=\.env dist/main\.js( --local-build=[0-9a-f]{64})?$'
  cwd=$(process_cwd "$pid")
  cmd=$(ps -ww -p "$pid" -o command=) || return 1
  [[ "$cwd" == "$(pwd -P)/apps/api" && "$cmd" =~ $pattern ]] || return 1
  printf '%s\n' "$cmd"
}
start_api() {
  local build pid cmd i
  build=$(api_build_id) || fail "无法核对 API 源码与契约"
  pid=$(lsof -nP -tiTCP:3000 -sTCP:LISTEN || true)
  if [[ -n "$pid" ]]; then
    cmd=$(api_process_command "$pid") || fail "端口 3000 由其他进程占用，请核对后重新启动"
    if [[ "$cmd" != *" --local-build=$build" ]]; then
      echo "正在重启本仓库的 API 以加载当前源码和接口契约…"
      kill -TERM "$pid"
      for ((i=0;i<100;i++)); do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.2
      done
      if kill -0 "$pid" 2>/dev/null; then fail "旧 API 尚未退出，请查看 .local/start-logs/dev-api.log"; fi
    fi
  fi
  start dev:api 3000 http://127.0.0.1:3000/api/v1/auth/csrf csrf_token "--local-build=$build"
  pid=$(lsof -nP -tiTCP:3000 -sTCP:LISTEN) || fail "API 启动后没有监听端口 3000"
  [[ "$(api_process_command "$pid")" == *" --local-build=$build" ]] ||
    fail "端口 3000 上的 API 与当前仓库版本不符"
}
start_api
start_frontend web 5173
start_frontend admin 5174
start demo:open 5180 http://127.0.0.1:5180/ 选择测试身份
open http://127.0.0.1:5180/
echo "身份选择页已打开"
