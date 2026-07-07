@echo off
REM === 以调试模式启动 TradingView Desktop ===
SET TV_PATH="C:\Program Files\WindowsApps\TradingView.Desktop_3.0.0.7652_x64__n534cwy3pjxzj\TradingView.exe"

echo Starting TradingView Desktop with CDP debugging on port 9222...
echo.

start "" %TV_PATH% --remote-debugging-port=9222
echo TradingView started! CDP port: 9222
echo.
echo Verify: http://localhost:9222/json
pause
