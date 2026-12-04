#!/bin/sh
# SSH_ASKPASS for the one-time password login (migration-ssh.ts): the password is only in this process's environment.
printf '%s\n' "$PF_MIGX_PASSWORD"
