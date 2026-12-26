@echo off
rem Start the NAS local proxy for the Lampa "NAS Media" plugin.
rem Keep this window open while using the plugin in the browser.
cd /d "%~dp0proxy"
node nas_proxy.js
pause
