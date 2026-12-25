@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title Kinomi リリース配置

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js が見つかりません。https://nodejs.org/ からインストールしてください。
  pause
  exit /b 1
)

where gh >nul 2>nul
if errorlevel 1 (
  if "%GITHUB_TOKEN%"=="" if "%GH_TOKEN%"=="" (
    echo gh CLI が見つかりません。
    echo   winget install GitHub.cli
    echo を実行し、その後 gh auth login でログインしてから再実行してください。
    pause
    exit /b 1
  )
)

node tools\release.mjs %*
set EXIT_CODE=%ERRORLEVEL%

echo.
if "%EXIT_CODE%"=="0" (
  echo リリース配置が完了しました。
) else (
  echo リリース配置は完了しませんでした（終了コード %EXIT_CODE%）。上の表示を確認してください。
)
pause
exit /b %EXIT_CODE%
