# Kinomi Win32ヘルパーのビルドスクリプト。
# 使い方: PowerShellでこのフォルダを開いて .\build.ps1
# 前提: Visual Studio Build Tools（「C++によるデスクトップ開発」ワークロード）

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

function Find-ClExe {
    $cl = Get-Command cl.exe -ErrorAction SilentlyContinue
    if ($cl) { return $cl.Source }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path $vswhere) {
        $installPath = & $vswhere -latest -products * `
            -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 `
            -property installationPath
        if ($installPath) {
            $vcvars = Join-Path $installPath 'VC\Auxiliary\Build\vcvars64.bat'
            if (Test-Path $vcvars) {
                # vcvars64.bat が設定する環境変数をこのPowerShellへ取り込む
                cmd /c "`"$vcvars`" >nul 2>&1 && set" | ForEach-Object {
                    if ($_ -match '^([^=]+)=(.*)$') {
                        Set-Item -Path "Env:$($matches[1])" -Value $matches[2]
                    }
                }
                $cl = Get-Command cl.exe -ErrorAction SilentlyContinue
                if ($cl) { return $cl.Source }
            }
        }
    }
    return $null
}

$clExe = Find-ClExe
if (-not $clExe) {
    Write-Host 'cl.exe（MSVCコンパイラ）が見つかりません。' -ForegroundColor Red
    Write-Host 'Visual Studio Build Tools をインストールしてください:'
    Write-Host '  winget install Microsoft.VisualStudio.2022.BuildTools'
    Write-Host 'インストール時に「C++によるデスクトップ開発」ワークロードを選択してください。'
    Write-Host '既に入っている場合は、Developer PowerShell for VS からこのスクリプトを実行してください。'
    exit 1
}

Write-Host "cl.exe: $clExe"
& $clExe /nologo /std:c++17 /EHsc /O2 /W3 /DUNICODE /D_UNICODE `
    main.cpp /Fe:kinomi-helper.exe `
    /link user32.lib gdi32.lib ole32.lib windowscodecs.lib
if ($LASTEXITCODE -ne 0) {
    Write-Host "ビルドに失敗しました (exit $LASTEXITCODE)" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host 'ビルド完了: kinomi-helper.exe' -ForegroundColor Green
Write-Host '動作確認: echo {"id":1,"cmd":"ping"} | .\kinomi-helper.exe'
