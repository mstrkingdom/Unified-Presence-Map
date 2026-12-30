#!/usr/bin/with-contenv bashio
cd /opt/presence_map || exit 1
exec python3 -m app.server
