#!/bin/sh
# LAN transfer plugin backend launcher (macOS / Linux).
# The host prefers backend.command (node backend/index.mjs) when present;
# this file is only used by hosts that fall back to backend.entry.
exec node "$(dirname "$0")/index.mjs"
