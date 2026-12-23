#!/bin/sh
set -eu
cd /home/bsb
# Only load the packages installed and tested at image build time.
unset BSB_PLUGIN_DIRS BSB_PLUGINS_DIR BSB_PLUGIN_DIR BSB_PLUGINS BSB_PLUGIN_WATCHER BSB_PLUGIN_UPDATE
BSB_CONFIG_FILE="$(gosu node:node node ./prepare-config.mjs)"
export BSB_CONFIG_FILE
unset BP_REGISTRY_TOKEN BP_COMMUNITY_REGISTRY_TOKEN
exec /home/bsb/entrypoint.sh "$@"
