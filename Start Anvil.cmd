@echo off
rem Starts Anvil. It reopens the last folder you used; pass a folder path to open another.
cd /d "%~dp0"
start "" "%~dp0node_modules\electron\dist\electron.exe" "%~dp0." %*
