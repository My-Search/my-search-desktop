@echo off
rem LAN transfer plugin backend launcher (Windows).
rem Keep this file ASCII-only: cmd.exe parses .cmd as GBK on Chinese Windows,
rem UTF-8 comments become fake commands and node never starts.
node "%~dp0index.mjs"
