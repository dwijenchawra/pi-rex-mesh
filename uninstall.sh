#!/bin/sh
set -eu
cd "$(dirname "$0")"
exec node mesh/install.mjs uninstall "$@"
