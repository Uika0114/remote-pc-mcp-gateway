#!/usr/bin/env bash
set -euo pipefail

DOMAIN="auto"
GATEWAY_PORT="8787"
SSH_BRIDGE_PORT="22"
HTTP_PORT="80"
HTTPS_PORT="443"
FS_REMOTE_PORT="27618"
CHROME_REMOTE_PORT="27619"
WB_REMOTE_PORT="27623"
GATEWAY_SECRET=""
OAUTH_SIGNING_KEY=""
APPROVAL_KEY=""
FS_TOKEN=""
WB_TOKEN=""
INSTANCE_LABEL="Windows-PC"
WORKSPACE_ROOT="C:/Projects"
GW_MODE="readwrite"
ENABLE_COMMANDS="1"
ENABLE_CHROME="1"
ENABLE_CONTEXT_TOOLS="0"
ENABLE_DELETE_GUARD="1"
VISION_BACKEND="auto"
GEMINI_API_KEY=""
OPENAI_API_KEY=""
ENABLE_CLI_VISION="0"
TLS_INTERNAL="0"
TLS_CERT=""
TLS_KEY=""
NO_SYSTEMD="0"
DEST_ROOT=""
DRY_RUN="0"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/gateway"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --domain) DOMAIN="$2"; shift 2 ;;
    --gateway-port) GATEWAY_PORT="$2"; shift 2 ;;
    --ssh-port) SSH_BRIDGE_PORT="$2"; shift 2 ;;
    --http-port) HTTP_PORT="$2"; shift 2 ;;
    --https-port) HTTPS_PORT="$2"; shift 2 ;;
    --fs-port) FS_REMOTE_PORT="$2"; shift 2 ;;
    --chrome-port) CHROME_REMOTE_PORT="$2"; shift 2 ;;
    --workbench-port) WB_REMOTE_PORT="$2"; shift 2 ;;
    --secret) GATEWAY_SECRET="$2"; shift 2 ;;
    --signing-key) OAUTH_SIGNING_KEY="$2"; shift 2 ;;
    --approval-key) APPROVAL_KEY="$2"; shift 2 ;;
    --fs-token) FS_TOKEN="$2"; shift 2 ;;
    --workbench-token) WB_TOKEN="$2"; shift 2 ;;
    --instance-label) INSTANCE_LABEL="$2"; shift 2 ;;
    --workspace-root) WORKSPACE_ROOT="$2"; shift 2 ;;
    --mode) GW_MODE="$2"; shift 2 ;;
    --enable-commands) ENABLE_COMMANDS="$2"; shift 2 ;;
    --enable-chrome) ENABLE_CHROME="$2"; shift 2 ;;
    --enable-context-tools) ENABLE_CONTEXT_TOOLS="$2"; shift 2 ;;
    --enable-delete-guard) ENABLE_DELETE_GUARD="$2"; shift 2 ;;
    --vision-backend) VISION_BACKEND="$2"; shift 2 ;;
    --gemini-api-key) GEMINI_API_KEY="$2"; shift 2 ;;
    --openai-api-key) OPENAI_API_KEY="$2"; shift 2 ;;
    --enable-cli-vision) ENABLE_CLI_VISION="$2"; shift 2 ;;
    --tls-internal) TLS_INTERNAL="1"; shift ;;
    --tls-cert) TLS_CERT="$2"; shift 2 ;;
    --tls-key) TLS_KEY="$2"; shift 2 ;;
    --no-systemd) NO_SYSTEMD="1"; shift ;;
    --src-dir) SRC_DIR="$2"; shift 2 ;;
    --dest-root) DEST_ROOT="$2"; shift 2 ;;
    --dry-run) DRY_RUN="1"; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ -n "$DEST_ROOT" && "$DRY_RUN" != "1" ]]; then
  [[ "$DEST_ROOT" == /* && "$DEST_ROOT" != "/" && "$DEST_ROOT" != *".."* ]] || { echo "An absolute isolated destination is required." >&2; exit 2; }
  NO_SYSTEMD="1"
  command -v node >/dev/null && command -v caddy >/dev/null && command -v npm >/dev/null || { echo "Isolated deployment requires existing Node.js, npm and Caddy." >&2; exit 2; }
fi
if [[ -n "$TLS_CERT" || -n "$TLS_KEY" ]]; then
  [[ -f "$TLS_CERT" && -f "$TLS_KEY" ]] || { echo "TLS certificate/key not found." >&2; exit 2; }
fi

if [[ "$DRY_RUN" != "1" && "$(id -u)" != "0" ]]; then
  echo "install-vps.sh must run as root (or pass --dry-run --dest-root <dir>)" >&2
  exit 2
fi

REQUIRED_FILES=(package.json server.mjs oauth.mjs policy.mjs context-tools.mjs inspect-image.mjs recovery.mjs service-lanes.mjs task-journal.mjs workbench-adapter.mjs diagnostics.mjs)
for f in "${REQUIRED_FILES[@]}"; do
  [[ -f "$SRC_DIR/$f" ]] || { echo "Missing gateway file: $SRC_DIR/$f" >&2; exit 3; }
done

if [[ "$DOMAIN" == "auto" || -z "$DOMAIN" ]]; then
  if [[ "$DRY_RUN" == "1" ]]; then
    PUB_IP="203.0.113.10"
  else
    PUB_IP="$(curl -4 -fsS --max-time 5 https://api.ipify.org || hostname -I | awk '{print $1}')"
  fi
  DOMAIN="mcp.${PUB_IP//./-}.sslip.io"
fi

if [[ "$VISION_BACKEND" == "cli-auto" || "$VISION_BACKEND" == "codex-cli" || "$VISION_BACKEND" == "gemini-cli" ]]; then
  ENABLE_CLI_VISION="1"
fi

PORT_SUFFIX=""
if [[ "$HTTPS_PORT" != "443" ]]; then
  PORT_SUFFIX=":${HTTPS_PORT}"
fi
PUBLIC_ORIGIN="https://${DOMAIN}${PORT_SUFFIX}"

rand_hex() { openssl rand -hex "$1"; }
rand_b64url() { openssl rand -base64 24 | tr '+/' '-_' | tr -d '='; }

[[ -n "$GATEWAY_SECRET" ]] || GATEWAY_SECRET="$(rand_hex 24)"
[[ -n "$OAUTH_SIGNING_KEY" ]] || OAUTH_SIGNING_KEY="$(rand_hex 32)"
[[ -n "$APPROVAL_KEY" ]] || APPROVAL_KEY="$(rand_b64url)"
[[ -n "$FS_TOKEN" ]] || FS_TOKEN="$(rand_hex 32)"
[[ -n "$WB_TOKEN" ]] || WB_TOKEN="$(rand_hex 32)"

APP_DIR="${DEST_ROOT}/opt/remote-pc-mcp-gateway"
CONF_DIR="${DEST_ROOT}/etc/remote-pc-mcp-gateway"
LOG_DIR="${DEST_ROOT}/var/log/remote-pc-mcp-gateway"
STATE_DIR="${DEST_ROOT}/var/lib/remote-pc-mcp-gateway"
BIN_DIR="${DEST_ROOT}/usr/local/sbin"
SYSTEMD_DIR="${DEST_ROOT}/etc/systemd/system"
CADDY_DIR="${DEST_ROOT}/etc/caddy"
CADDY_CONFD="${CADDY_DIR}/conf.d"

if [[ "$DRY_RUN" != "1" && -z "$DEST_ROOT" ]]; then
  export DEBIAN_FRONTEND=noninteractive
  APT_INSTALL=(apt-get install -y -o Dpkg::Options::="--force-confdef" -o Dpkg::Options::="--force-confold")
  if ! command -v node >/dev/null 2>&1 || [[ "$(node -v | sed 's/^v//' | cut -d. -f1)" -lt 20 ]]; then
    apt-get update
    "${APT_INSTALL[@]}" ca-certificates curl gnupg openssl procps
    curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
    "${APT_INSTALL[@]}" nodejs
  elif ! command -v pgrep >/dev/null 2>&1; then
    apt-get update
    "${APT_INSTALL[@]}" procps
  fi
  if ! command -v caddy >/dev/null 2>&1; then
    apt-get update
    "${APT_INSTALL[@]}" caddy
  fi
fi

mkdir -p "$APP_DIR" "$CONF_DIR" "$LOG_DIR" "$STATE_DIR" "$BIN_DIR" "$SYSTEMD_DIR" "$CADDY_CONFD"
chmod 0700 "$CONF_DIR" "$STATE_DIR"

for f in "${REQUIRED_FILES[@]}"; do
  cp "$SRC_DIR/$f" "$APP_DIR/$f"
done
[[ -f "$SRC_DIR/package-lock.json" ]] && cp "$SRC_DIR/package-lock.json" "$APP_DIR/package-lock.json"

if [[ "$DRY_RUN" != "1" ]]; then
  (cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund)
fi

ENV_FILE="$CONF_DIR/secret.env"
umask 077
while IFS='=' read -r key value; do printf '%s=%q\n' "$key" "$value"; done > "$ENV_FILE" <<EOF
MCP_GATEWAY_HOST=127.0.0.1
MCP_GATEWAY_PORT=$GATEWAY_PORT
MCP_GATEWAY_SECRET=$GATEWAY_SECRET
MCP_GATEWAY_MCP_PATH=/$GATEWAY_SECRET/mcp
MCP_GATEWAY_MODE=$GW_MODE
MCP_GATEWAY_ENABLE_COMMANDS=$ENABLE_COMMANDS
MCP_GATEWAY_ENABLE_CHROME=$ENABLE_CHROME
MCP_GATEWAY_ENABLE_CONTEXT_TOOLS=$ENABLE_CONTEXT_TOOLS
MCP_GATEWAY_ENABLE_DELETE_GUARD=$ENABLE_DELETE_GUARD
MCP_GATEWAY_VISION_BACKEND=$VISION_BACKEND
MCP_GATEWAY_ENABLE_CLI_VISION=$ENABLE_CLI_VISION
MCP_GATEWAY_GEMINI_API_KEY=$GEMINI_API_KEY
MCP_GATEWAY_OPENAI_API_KEY=$OPENAI_API_KEY
MCP_GATEWAY_OAUTH_ENABLED=1
MCP_GATEWAY_OAUTH_ISSUER=$PUBLIC_ORIGIN
MCP_GATEWAY_OAUTH_SIGNING_KEY=$OAUTH_SIGNING_KEY
MCP_GATEWAY_OAUTH_APPROVAL_KEY=$APPROVAL_KEY
MCP_GATEWAY_OAUTH_CLIENT_STORE=$STATE_DIR/oauth-clients.json
MCP_GATEWAY_TASK_DIR=$STATE_DIR/tasks
MCP_GATEWAY_AUDIT_LOG=$LOG_DIR/audit.jsonl
MCP_GATEWAY_INSTANCE_LABEL=$INSTANCE_LABEL
MCP_GATEWAY_WORKSPACE_ROOT=$WORKSPACE_ROOT
LOCAL_FS_MCP_URL=http://127.0.0.1:$FS_REMOTE_PORT/mcp
LOCAL_FS_MCP_TOKEN=$FS_TOKEN
LOCAL_CHROME_MCP_URL=http://127.0.0.1:$CHROME_REMOTE_PORT/mcp
AI_WORKBENCH_URL=http://127.0.0.1:$WB_REMOTE_PORT/mcp
AI_WORKBENCH_TOKEN=$WB_TOKEN
EOF
chmod 0600 "$ENV_FILE"

cat > "$BIN_DIR/mcp-gateway-run" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
set -a
[[ -f /root/.remote-pc-mcp-bridge.env ]] && source /root/.remote-pc-mcp-bridge.env
source /etc/remote-pc-mcp-gateway/secret.env
set +a
exec /usr/bin/env node /opt/remote-pc-mcp-gateway/server.mjs
EOF
chmod 0750 "$BIN_DIR/mcp-gateway-run"

cat > "$BIN_DIR/mcp-gateway-status" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
CONF=/etc/remote-pc-mcp-gateway/secret.env
path="$(sed -n 's/^MCP_GATEWAY_MCP_PATH=//p' "$CONF" | head -n 1)"
origin="$(sed -n 's/^MCP_GATEWAY_OAUTH_ISSUER=//p' "$CONF" | head -n 1)"
port="$(sed -n 's/^MCP_GATEWAY_PORT=//p' "$CONF" | head -n 1)"
if [[ -d /run/systemd/system ]]; then
  active="$(systemctl is-active remote-pc-mcp-gateway.service 2>/dev/null || true)"
  caddy="$(systemctl is-active caddy.service 2>/dev/null || true)"
else
  active="$(pgrep -f '/opt/remote-pc-mcp-gateway/server.mjs' >/dev/null 2>&1 && echo active || echo inactive)"
  caddy="$(pgrep -x caddy >/dev/null 2>&1 && echo active || echo inactive)"
fi
health="$(curl -fsS --max-time 3 "http://127.0.0.1:${port:-8787}/healthz" 2>/dev/null || printf '{"ok":false}')"
access=false
if [[ "$active" == "active" && "$caddy" == "active" && "$health" == *'"ok":true'* ]]; then access=true; fi
printf '{"service":"remote-pc-mcp-gateway.service","gateway":"%s","caddy":"%s","access":%s,"url":"%s%s","health":%s}\n' "$active" "$caddy" "$access" "$origin" "$path" "$health"
EOF
chmod 0750 "$BIN_DIR/mcp-gateway-status"

cat > "$BIN_DIR/mcp-gateway-uninstall" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ -d /run/systemd/system ]]; then
  systemctl disable --now remote-pc-mcp-gateway.service 2>/dev/null || true
  rm -f /etc/systemd/system/remote-pc-mcp-gateway.service
  systemctl daemon-reload || true
else
  pkill -f '/opt/remote-pc-mcp-gateway/server.mjs' 2>/dev/null || true
fi
rm -f /etc/caddy/conf.d/remote-pc-mcp-gateway.caddy
if command -v caddy >/dev/null 2>&1; then
  if [[ -d /run/systemd/system ]]; then
    systemctl reload caddy.service >/dev/null 2>&1 || true
  else
    caddy reload --config /etc/caddy/Caddyfile >/dev/null 2>&1 </dev/null || true
  fi
fi
rm -rf /opt/remote-pc-mcp-gateway /etc/remote-pc-mcp-gateway /var/lib/remote-pc-mcp-gateway
rm -f /usr/local/sbin/mcp-gateway-run /usr/local/sbin/mcp-gateway-status /usr/local/sbin/mcp-gateway-uninstall
printf '{"uninstalled":true}\n'
EOF
chmod 0750 "$BIN_DIR/mcp-gateway-uninstall"

cat > "$SYSTEMD_DIR/remote-pc-mcp-gateway.service" <<EOF
[Unit]
Description=Remote PC MCP Gateway (ChatGPT & Gemini)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/remote-pc-mcp-gateway
ExecStart=/usr/local/sbin/mcp-gateway-run
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF

TLS_DIRECTIVE=""
if [[ "$TLS_INTERNAL" == "1" ]]; then
  TLS_DIRECTIVE="  tls internal"
fi
if [[ -n "$TLS_CERT" ]]; then
  TLS_DIRECTIVE="  tls $TLS_CERT $TLS_KEY"
fi

SITE_ADDR="$DOMAIN"
if [[ "$HTTPS_PORT" != "443" ]]; then
  SITE_ADDR="https://${DOMAIN}:${HTTPS_PORT}"
fi

cat > "$CADDY_CONFD/remote-pc-mcp-gateway.caddy" <<EOF
$SITE_ADDR {
$TLS_DIRECTIVE
  encode gzip
  @oauth path /.well-known/* /oauth/*
  handle @oauth {
    reverse_proxy 127.0.0.1:$GATEWAY_PORT
  }
  @mcp path_regexp mcp ^/[^/]+/mcp/?$
  handle @mcp {
    reverse_proxy 127.0.0.1:$GATEWAY_PORT
  }
  handle {
    respond "not found" 404
  }
}
EOF

IMPORT_TARGET="/etc/caddy/conf.d/*.caddy"
if [[ -n "$DEST_ROOT" ]]; then
  IMPORT_TARGET="${CADDY_CONFD}/*.caddy"
fi

if [[ -n "$DEST_ROOT" && "$DRY_RUN" != "1" ]]; then
  cat > "$CADDY_DIR/Caddyfile" <<EOF
{
  admin off
  http_port $HTTP_PORT
  https_port $HTTPS_PORT
}
import $IMPORT_TARGET
EOF
elif [[ -f "$CADDY_DIR/Caddyfile" ]]; then
  if ! grep -Fq "conf.d/*.caddy" "$CADDY_DIR/Caddyfile"; then
    cp -a "$CADDY_DIR/Caddyfile" "$CADDY_DIR/Caddyfile.bak.$(date +%Y%m%d%H%M%S)"
    if [[ ( "$HTTP_PORT" != "80" || "$HTTPS_PORT" != "443" ) ]] && ! grep -Eq '^[[:space:]]*\{' "$CADDY_DIR/Caddyfile"; then
      TMP_CADDY="$(mktemp)"
      printf '{\n  http_port %s\n  https_port %s\n}\n\n' "$HTTP_PORT" "$HTTPS_PORT" > "$TMP_CADDY"
      cat "$CADDY_DIR/Caddyfile" >> "$TMP_CADDY"
      printf '\nimport %s\n' "$IMPORT_TARGET" >> "$TMP_CADDY"
      mv "$TMP_CADDY" "$CADDY_DIR/Caddyfile"
    else
      printf '\nimport %s\n' "$IMPORT_TARGET" >> "$CADDY_DIR/Caddyfile"
    fi
  fi
else
  if [[ "$HTTP_PORT" != "80" || "$HTTPS_PORT" != "443" ]]; then
    cat > "$CADDY_DIR/Caddyfile" <<EOF
{
  http_port $HTTP_PORT
  https_port $HTTPS_PORT
}

import $IMPORT_TARGET
EOF
  else
    cat > "$CADDY_DIR/Caddyfile" <<EOF
import $IMPORT_TARGET
EOF
  fi
fi

if [[ -n "$DEST_ROOT" ]]; then
  # Generated helpers must address only this installation, including at runtime.
  for helper in "$BIN_DIR/mcp-gateway-run" "$BIN_DIR/mcp-gateway-status" "$BIN_DIR/mcp-gateway-uninstall" "$SYSTEMD_DIR/remote-pc-mcp-gateway.service"; do
    sed -i "s|/opt/remote-pc-mcp-gateway|$APP_DIR|g; s|/etc/remote-pc-mcp-gateway|$CONF_DIR|g; s|/var/lib/remote-pc-mcp-gateway|$STATE_DIR|g; s|/usr/local/sbin/|$BIN_DIR/|g" "$helper"
  done
  sed -i '/remote-pc-mcp-bridge.env/d' "$BIN_DIR/mcp-gateway-run"
  cat > "$BIN_DIR/mcp-gateway-status" <<EOF
#!/usr/bin/env bash
set -euo pipefail
gateway=inactive
caddy=inactive
if [[ -f "$STATE_DIR/gateway.pid" ]] && kill -0 "\$(cat "$STATE_DIR/gateway.pid")" 2>/dev/null; then gateway=active; fi
if [[ -f "$STATE_DIR/caddy.pid" ]] && kill -0 "\$(cat "$STATE_DIR/caddy.pid")" 2>/dev/null; then caddy=active; fi
health="\$(curl -fsS --max-time 3 http://127.0.0.1:$GATEWAY_PORT/healthz 2>/dev/null || printf '{"ok":false}')"
printf '{"gateway":"%s","caddy":"%s","health":%s}\\n' "\$gateway" "\$caddy" "\$health"
EOF
  chmod 0750 "$BIN_DIR/mcp-gateway-status"
  # Isolated installations have their own PID files and never use shared service names.
  cat > "$BIN_DIR/mcp-gateway-uninstall" <<EOF
#!/usr/bin/env bash
set -euo pipefail
for file in "$STATE_DIR/gateway.pid" "$STATE_DIR/caddy.pid"; do
  if [[ -f "\$file" ]]; then
    pid="\$(cat "\$file")"
    if [[ -r "/proc/\$pid/cmdline" ]] && tr '\\0' ' ' < "/proc/\$pid/cmdline" | grep -Fq "$DEST_ROOT/"; then
      kill "\$pid"
    fi
  fi
done
printf 'Stopped isolated gateway and Caddy. Files retained under %s\\n' '$DEST_ROOT'
EOF
  chmod 0750 "$BIN_DIR/mcp-gateway-uninstall"
fi

if [[ "$DRY_RUN" != "1" && -n "$DEST_ROOT" ]]; then
  export XDG_DATA_HOME="$STATE_DIR/caddy-data"
  export XDG_CONFIG_HOME="$STATE_DIR/caddy-config"
  caddy validate --config "$CADDY_DIR/Caddyfile" >"$LOG_DIR/caddy.out.log" 2>&1 </dev/null
  "$BIN_DIR/mcp-gateway-uninstall"
  nohup "$BIN_DIR/mcp-gateway-run" >"$LOG_DIR/gateway.out.log" 2>&1 </dev/null &
  echo "$!" > "$STATE_DIR/gateway.pid"
  nohup caddy run --config "$CADDY_DIR/Caddyfile" >>"$LOG_DIR/caddy.out.log" 2>&1 </dev/null &
  echo "$!" > "$STATE_DIR/caddy.pid"
  for _ in $(seq 1 30); do
    curl -fsS --max-time 2 "http://127.0.0.1:$GATEWAY_PORT/healthz" >/dev/null 2>&1 && break
    sleep 0.3
  done
  curl -fsS --max-time 3 "http://127.0.0.1:$GATEWAY_PORT/healthz" >/dev/null
  kill -0 "$(cat "$STATE_DIR/caddy.pid")"
elif [[ "$DRY_RUN" != "1" ]]; then
  if [[ -f /etc/ssh/sshd_config ]] && grep -q '^#*GatewayPorts' /etc/ssh/sshd_config 2>/dev/null; then
    sed -i 's/^#*GatewayPorts.*/GatewayPorts no/' /etc/ssh/sshd_config
  fi
  caddy validate --config /etc/caddy/Caddyfile >/var/log/remote-pc-mcp-gateway/caddy.out.log 2>&1 </dev/null
  if [[ -d /run/systemd/system && "$NO_SYSTEMD" != "1" ]]; then
    systemctl daemon-reload
    systemctl enable --now remote-pc-mcp-gateway.service
    systemctl enable --now caddy.service
    systemctl reload caddy.service
  else
    pkill -f '/opt/remote-pc-mcp-gateway/server.mjs' 2>/dev/null || true
    nohup /usr/local/sbin/mcp-gateway-run >/var/log/remote-pc-mcp-gateway/gateway.out.log 2>&1 </dev/null &
    if pgrep -x caddy >/dev/null 2>&1; then
      caddy reload --config /etc/caddy/Caddyfile >>/var/log/remote-pc-mcp-gateway/caddy.out.log 2>&1 </dev/null
    else
      caddy start --config /etc/caddy/Caddyfile >>/var/log/remote-pc-mcp-gateway/caddy.out.log 2>&1 </dev/null
    fi
    for _ in $(seq 1 30); do
      if curl -fsS --max-time 2 "http://127.0.0.1:${GATEWAY_PORT}/healthz" >/dev/null 2>&1; then
        break
      fi
      sleep 0.3
    done
  fi
  if command -v ufw >/dev/null 2>&1 && [[ -d /run/systemd/system && "$NO_SYSTEMD" != "1" ]]; then
    ufw allow "${SSH_BRIDGE_PORT}/tcp" >/dev/null || true
    ufw allow "${HTTP_PORT}/tcp" >/dev/null || true
    ufw allow "${HTTPS_PORT}/tcp" >/dev/null || true
  fi
fi

printf '{"installed":true,"dryRun":%s,"domain":"%s","httpsPort":%s,"mcpUrl":"%s/%s/mcp"}\n' "$([[ "$DRY_RUN" == "1" ]] && echo true || echo false)" "$DOMAIN" "$HTTPS_PORT" "$PUBLIC_ORIGIN" "$GATEWAY_SECRET"
