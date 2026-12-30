#!/bin/bash
# as-slow-as-production.sh SCRIPT: the shell of CI's browser tests at night (ci.yml). All that the script starts
# shares one and a half processors, about what a session has on production's four slow ones beside the others.
# By day the tests have a fast machine to themselves, and what goes wrong only while a page is busy is not seen
# there: sound that was lost and heard twice went by them for months.
set -euo pipefail
exec sudo -E env "PATH=$PATH" systemd-run --scope --quiet -p CPUQuota=150% \
  --uid="$(id -u)" --gid="$(id -g)" bash --noprofile --norc -eo pipefail "$1"
