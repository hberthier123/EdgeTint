#!/bin/zsh
# Make EdgeTint start in EVERY user's GUI session.
# Run with:  sudo ~/EdgeTint/packaging/install-all-users.sh [--uninstall]
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run with sudo"; exit 1; }

LABEL="local.edgetint.allusers"
PLIST="/Library/LaunchAgents/$LABEL.plist"
APP="/Applications/EdgeTint.app"
[[ -n ${SUDO_USER:-} ]] || { echo "run with sudo as a normal user"; exit 1; }
SRC_USER="$SUDO_USER"
SRC_CFG="/Users/$SRC_USER/Library/Application Support/EdgeTint/config.json"

if [[ ${1:-} == --uninstall ]]; then
  for u in $(dscl . list /Users UniqueID | awk '$2>=500{print $2}'); do
    launchctl bootout "gui/$u/$LABEL" 2>/dev/null || true
  done
  rm -f "$PLIST"; echo "removed $PLIST"; exit 0
fi

[[ -x $APP/Contents/MacOS/applet ]] || { echo "$APP not found"; exit 1; }

# 1. system-wide login item (loads in every user's Aqua session at login)
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$APP/Contents/MacOS/applet</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
EOF
chown root:wheel "$PLIST"; chmod 644 "$PLIST"

# 2. disable the per-user agent so you don't get two copies in your own session
sudo -u "$SRC_USER" launchctl bootout "gui/$(id -u "$SRC_USER")/local.edgetint" 2>/dev/null || true
mv -f "/Users/$SRC_USER/Library/LaunchAgents/local.edgetint.plist" \
      "/Users/$SRC_USER/Library/LaunchAgents/local.edgetint.plist.disabled" 2>/dev/null || true

# 3. seed other users' settings from yours (only if they have none yet)
for h in /Users/*; do
  u=${h:t}; [[ $u == Shared || $u == $SRC_USER || ! -d $h/Library ]] && continue
  dst="$h/Library/Application Support/EdgeTint"
  if [[ -f $SRC_CFG && ! -f $dst/config.json ]]; then
    mkdir -p "$dst"; cp "$SRC_CFG" "$dst/config.json"; chown -R "$u" "$dst"
    echo "seeded config for $u"
  fi
done

# 4. start it now in every session that is already logged in
for u in $(dscl . list /Users UniqueID | awk '$2>=500{print $2}'); do
  launchctl bootstrap "gui/$u" "$PLIST" 2>/dev/null && echo "started in gui/$u" || true
done
echo "✓ EdgeTint now runs for every user. Undo: sudo $0 --uninstall"
