#!/bin/sh
# A stand-in for gh in the GitHub tests (github.ts): it answers the commands the service runs, the way gh 2.106 does.
# Files in $HOME/.fake-gh steer it: version (what --version reports), approve (the login a waiting
# `auth login` completes with), deny (the error it fails with instead), no-code (it never prints a code),
# revoke-fails (logout without --no-revoke fails as gh does when GitHub cannot revoke), setup-git-fails,
# status-fails. Each call's arguments are appended to calls; a waiting login writes its pid to login.pid.
ctl="$HOME/.fake-gh"
mkdir -p "$ctl"
conf="${GH_CONFIG_DIR:-}"
if [ -z "$conf" ] && [ -n "${XDG_CONFIG_HOME:-}" ]; then conf="$XDG_CONFIG_HOME/gh"; fi
conf="${conf:-$HOME/.config/gh}"
printf '%s\n' "$*" >> "$ctl/calls"
version=2.106.0
if [ -f "$ctl/version" ]; then version=$(cat "$ctl/version"); fi

case "$1 ${2:-}" in
  "--version "*)
    printf 'gh version %s (2026-11-25)\nhttps://github.com/cli/cli/releases/tag/v%s\n' "$version" "$version"
    ;;
  "auth status")
    if [ -f "$ctl/status-fails" ]; then echo 'failed to read configuration: fixture' >&2; exit 1; fi
    if [ -f "$conf/fake-login" ]; then
      printf '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"%s","tokenSource":"%s/hosts.yml","scopes":"gist, read:org, repo, workflow","gitProtocol":"https"}]}}\n' \
        "$(cat "$conf/fake-login")" "$conf"
    else
      echo '{"hosts":{}}'
    fi
    ;;
  "auth login")
    echo "$$" > "$ctl/login.pid"
    echo >&2
    echo '! Failed to copy one-time code to clipboard' >&2
    if [ ! -f "$ctl/no-code" ]; then
      echo '! First copy your one-time code: ABCD-1234' >&2
      echo 'Open this URL to continue in your web browser: https://github.com/login/device' >&2
    fi
    while :; do
      if [ -f "$ctl/approve" ]; then
        mkdir -p "$conf"
        cat "$ctl/approve" > "$conf/fake-login"
        echo '✓ Authentication complete.' >&2
        echo "✓ Logged in as $(cat "$conf/fake-login")" >&2
        exit 0
      fi
      if [ -f "$ctl/deny" ]; then cat "$ctl/deny" >&2; exit 1; fi
      sleep 0.05
    done
    ;;
  "auth setup-git")
    if [ -f "$ctl/setup-git-fails" ]; then echo 'failed to set up git credential helper: fixture' >&2; exit 1; fi
    git config --global --replace-all credential.https://github.com.helper "!$HOME/.local/bin/gh auth git-credential"
    ;;
  "auth logout")
    user=$(cat "$conf/fake-login" 2>/dev/null)
    case " $* " in
      *" --no-revoke "*) ;;
      *)
        if [ -f "$ctl/revoke-fails" ]; then
          printf 'failed to revoke GitHub CLI OAuth token: HTTP 404 (Not Found)\nLocal credentials were kept.\nRetry, or log out locally without revoking:\n  gh auth logout --hostname github.com --user %s --no-revoke\n' "$user" >&2
          exit 1
        fi
        ;;
    esac
    rm -f "$conf/fake-login"
    echo "✓ Logged out of github.com account $user" >&2
    ;;
  *)
    echo "unknown command: $*" >&2
    exit 1
    ;;
esac
