#!/bin/bash
set -eu
cd -P "$(dirname "$0")"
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
addresses=$(node --env-file=apps/api/.env apps/api/src/local.ts) || fail "请核对本机地址和端口设置"
read -r api_port api_url web_port web_url admin_port admin_url demo_port demo_url host https db_host db_port <<< "$addresses"
export PORT="$api_port" HY_WEB_PORT="$web_port" HY_ADMIN_PORT="$admin_port" DEMO_LAUNCHER_PORT="$demo_port" HY_LOCAL_HTTPS="$https"
if [[ "$host" != - ]]; then export HY_LOCAL_HOST="$host"; fi
if [[ "$db_host" != - && -f .local/pgdata/PG_VERSION ]]; then
  command -v pg_ctl >/dev/null || fail "未找到 pg_ctl"
  if ! pg_ctl -D .local/pgdata status >/dev/null; then
    pg_ctl -D .local/pgdata -l .local/postgres.log -o "-h $db_host -p $db_port" -w start || fail "数据库启动失败，请查看 .local/postgres.log"
  fi
fi

api_build_id() (
  set -o pipefail
  # Hash build inputs, including local edits. Generated files are recreated on startup.
  find apps/api/src apps/api/prisma apps/api/{package.json,prisma.config.ts,tsconfig.json,.env} \
    packages/contracts/{src,*.yaml,generate.mjs,package.json} config/tsconfig.base.json \
    package.json pnpm-lock.yaml pnpm-workspace.yaml \
    -type d -name generated -prune -o -type f -exec shasum -a 256 {} + |
    LC_ALL=C sort | {
      # 环境变量优先于 .env。只把最终摘要交给进程，避免切换同端口数据库时复用旧 API。
      printf '%s\0' "$api_url" "${DATABASE_URL-}" "${NOTICE_WORKER-unset}"
      cat
    } | shasum -a 256 | cut -d ' ' -f 1
)

launch() {
  # Keep the service outside the launcher's process group after its terminal closes.
  node -e '
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    const [log, ...args] = process.argv.slice(1);
    const output = fs.openSync(log, "w", 0o600);
    const child = spawn("pnpm", args, { detached: true, stdio: ["ignore", output, output] });
    fs.closeSync(output);
    child.once("spawn", () => { console.log(child.pid); child.unref(); });
  ' "$@"
}

listener() { lsof -nP -tiTCP:"$1" -sTCP:LISTEN || true; }
# 中文路径在 C 语言环境下会被 lsof 转义。仅复用或重启当前工作树的已知命令。
owned_command() {
  local task="$1" pid="$2" cwd cmd dir="$PWD/apps/${1#dev:}" pattern
  [[ "$pid" =~ ^[0-9]+$ ]] || return 1
  cwd=$(LC_ALL=en_US.UTF-8 lsof -a -p "$pid" -d cwd -Fn | sed -n 's/^n//p')
  case "$task" in
    dev:api) pattern='(^|/)node --env-file=\.env dist/main\.js( --local-build=[0-9a-f]{64})?$' ;;
    demo:open) dir="$PWD"; pattern='(^|/)node --env-file-if-exists=\.local/demo\.env apps/api/scripts/demo-launcher\.mjs( --local-build=[0-9a-f]{64})?$' ;;
    *) pattern='(^|/)node .*/vite/bin/vite\.js$' ;;
  esac
  [[ "$cwd" == "$dir" ]] || return 1
  cmd=$(ps -ww -p "$pid" -o command=) || return 1
  [[ "$cmd" =~ $pattern ]] || return 1
  printf '%s\n' "$cmd"
}

fetch() { curl --insecure --noproxy '*' --max-time 4 -fsS "$@" 2>/dev/null; }
current_build() {
  if [[ -n "$3" ]]; then [[ "$1" == *" $3" ]]
  else fetch "${2}@id/@hongyan/ui/theme.css" -o /dev/null
  fi
}
start() {
  local task="$1" port="$2" url="$3" marker="$4" build="${5:-}" log=".local/start-logs/${1/:/-}.log"
  local pid cmd i step limit=20
  shift 4
  pid=$(listener "$port")
  if [[ -n "$pid" ]]; then
    cmd=$(owned_command "$task" "$pid") || fail "端口 $port 由其他进程占用，请核对后重新启动"
    # Vite 监听端口不变时，代理的 API 也可能已经换了地址。
    if ! current_build "$cmd" "$url" "$build" ||
       [[ -z "$build" && ( ! -f "$log.target" || "$(<"$log.target")" != "$pid $url $api_url" ) ]]; then
      echo "正在重启本仓库的 $task …"
      kill -TERM "$pid"
      for ((i=0;i<100;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep 0.2; done
      [[ -z "$(listener "$port")" ]] || fail "端口 $port 尚未释放，请查看 $log"
      pid=
    fi
  fi
  if [[ -z "$pid" ]]; then
    if [[ "$task" == dev:api ]]; then
      for step in contracts:generate db:generate db:migrate; do
        pnpm "$step" </dev/null || fail "${step} 失败，请查看上方输出"
      done
    fi
    echo "正在启动 $task …"
    pid=$(launch "$log" "$task" "$@") || fail "$task 未能启动，请查看 $log"
    limit=90
  fi
  if [[ "$task" == dev:api ]]; then
    url+=$(node -p "require('./packages/contracts/src/generated/fields.gen.ts').authPaths.csrf") || fail "无法读取 API 就绪地址"
  fi
  for ((i=0;i<limit;i++)); do
    if fetch "$url" | grep -Fq "$marker"; then
      pid=$(listener "$port")
      cmd=$(owned_command "$task" "$pid") || fail "端口 $port 与本仓库不符"
      current_build "$cmd" "$url" "$build" || fail "$task 版本或资源检查失败，请查看 $log"
      if [[ -z "$build" ]]; then echo "$pid $url $api_url" > "$log.target"; fi
      echo "$task 已就绪"
      return
    fi
    kill -0 "$pid" 2>/dev/null || break
    sleep 1
  done
  fail "$task 启动失败，请查看 $log"
}

api=$(api_build_id) || fail "无法核对 API 源码与契约"
demo=$(set -o pipefail; { echo "$addresses ${HY_BROWSER:-auto}"; shasum -a 256 apps/api/scripts/{demo-*,browser.mjs} apps/api/src/local.ts packages/contracts/openapi.yaml; } | shasum -a 256 | cut -d ' ' -f 1) || fail "无法核对体验入口"
start dev:api "$api_port" "$api_url" csrf_token "--local-build=$api"
start dev:web "$web_port" "$web_url" '/src/main.ts'
start dev:admin "$admin_port" "$admin_url" '/src/main.ts'
start demo:open "$demo_port" "$demo_url" 选择测试身份 "--local-build=$demo"
open "$demo_url"
echo "身份选择页已打开"
