# Instala o binário standalone do Siliconflower no PATH do usuário (sem admin).
# Copia dist/siliconflower.exe para $InstallDir e adiciona ao PATH (User scope).
#
# Uso:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/install.ps1
#   npm run install:bin

[CmdletBinding()]
param(
    [string]$InstallDir = (Join-Path $env:LOCALAPPDATA "Programs\siliconflower"),
    [Alias("Desinstalar")]
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"
$Publisher = "1155dosilicon"
$UninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\1155dosilicon.siliconflower"
$regKey = "HKCU:\Environment"
$InstallDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($InstallDir)
$installDirNorm = $InstallDir.TrimEnd("\")

# O programa e os anteriores (.old), que podem estar abertos em outra janela.
function Get-OwnBinary {
    param([string]$Pattern = '^siliconflower\.exe(\.old(-\w+)?)?$')
    Get-ChildItem -LiteralPath $InstallDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -match $Pattern }
}

# Avisa o Explorer de que o PATH mudou: sem isso, um terminal novo só o vê depois de outro login.
# Remover uma variável que não existe não muda nada, e o .NET manda o aviso.
function Send-EnvironmentChange {
    try { [Environment]::SetEnvironmentVariable("SILICONFLOWER_AVISO", $null, "User") } catch { }
}

function Remove-FromUserPath {
    param([string]$Dir)
    $key = Get-Item -LiteralPath $regKey -ErrorAction SilentlyContinue
    if (-not $key) { return }
    $rawPath = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if (-not $rawPath) { return }
    $parts = $rawPath.Split([char]";", [System.StringSplitOptions]::RemoveEmptyEntries)
    $kept = @($parts | Where-Object { $_.TrimEnd("\") -ine $Dir })
    if ($kept.Count -ne $parts.Count) {
        $kind = "ExpandString"
        try { $kind = $key.GetValueKind("Path") } catch { }
        New-ItemProperty -LiteralPath $regKey -Name "Path" -Value ($kept -join ";") -PropertyType $kind -Force | Out-Null
        Send-EnvironmentChange
        Write-Host "[ok] '$Dir' removido do PATH do usuário." -ForegroundColor Green
    }
}

if ($Uninstall) {
    $own = @(Get-OwnBinary | ForEach-Object { $_.FullName })
    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $own -contains $_.Path } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
    Remove-FromUserPath -Dir $installDirNorm
    if (Test-Path -LiteralPath $UninstallKey) {
        Remove-Item -LiteralPath $UninstallKey -Recurse -Force -ErrorAction SilentlyContinue
    }
    # Só o que este script pôs: a pasta pode ser uma do usuário, com outras coisas.
    Get-OwnBinary | Remove-Item -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $InstallDir "uninstall.ps1") -Force -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $InstallDir) -and -not (Get-ChildItem -LiteralPath $InstallDir -Force)) {
        Remove-Item -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue
    }
    if (Get-OwnBinary) {
        Write-Error "Não consegui apagar tudo em $InstallDir. Feche as janelas do siliconflower e rode de novo."
        exit 1
    }
    Write-Host "[ok] Siliconflower (CLI) desinstalado." -ForegroundColor Green
    return
}

$repoRoot = Split-Path -Parent $PSScriptRoot
$source = Join-Path $repoRoot "dist\siliconflower.exe"

if (-not (Test-Path -LiteralPath $source)) {
    Write-Error "Binário não encontrado em: $source`nRode 'npm run build' primeiro."
    exit 1
}

# Garante o diretório de destino
if (-not (Test-Path -LiteralPath $InstallDir)) {
    New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
}

# Copia o binário (sobrescreve versão anterior) e o script de desinstalação
$exeDest = Join-Path $InstallDir "siliconflower.exe"
# O Windows não deixa escrever sobre um programa aberto, mas deixa mudar o nome dele.
Get-OwnBinary '\.old(-\w+)?$' | Remove-Item -Force -ErrorAction SilentlyContinue
if (Test-Path -LiteralPath $exeDest) {
    $old = "$exeDest.old"
    if (Test-Path -LiteralPath $old) { $old = "$exeDest.old-$PID" }
    Move-Item -LiteralPath $exeDest -Destination $old
}
Copy-Item -LiteralPath $source -Destination $exeDest -Force
Get-OwnBinary '\.old(-\w+)?$' | Remove-Item -Force -ErrorAction SilentlyContinue
$uninstallScript = Join-Path $InstallDir "uninstall.ps1"
if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath)) {
    Copy-Item -LiteralPath $PSCommandPath -Destination $uninstallScript -Force
}
Write-Host "[ok] binário copiado para: $exeDest" -ForegroundColor Green

# Registra em Programas e Recursos / Aplicativos Instalados (HKCU)
$ver = (& $exeDest --version | Select-Object -Last 1)
$sizeKb = [int]((Get-ChildItem -LiteralPath $InstallDir -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum / 1KB)
$uninstallCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$uninstallScript`" -Uninstall -InstallDir `"$installDirNorm`""
New-Item -Path $UninstallKey -Force | Out-Null
Set-ItemProperty -Path $UninstallKey -Name "DisplayName" -Value "Siliconflower (CLI)"
if ($ver) { Set-ItemProperty -Path $UninstallKey -Name "DisplayVersion" -Value $ver }
Set-ItemProperty -Path $UninstallKey -Name "Publisher" -Value $Publisher
Set-ItemProperty -Path $UninstallKey -Name "DisplayIcon" -Value "`"$exeDest`",0"
Set-ItemProperty -Path $UninstallKey -Name "InstallLocation" -Value $InstallDir
Set-ItemProperty -Path $UninstallKey -Name "UninstallString" -Value $uninstallCmd
Set-ItemProperty -Path $UninstallKey -Name "QuietUninstallString" -Value $uninstallCmd
Set-ItemProperty -Path $UninstallKey -Name "EstimatedSize" -Type DWord -Value $sizeKb
Set-ItemProperty -Path $UninstallKey -Name "NoModify" -Type DWord -Value 1
Set-ItemProperty -Path $UninstallKey -Name "NoRepair" -Type DWord -Value 1
Write-Host "[ok] registrado em Programas e Recursos ($Publisher)." -ForegroundColor Green

# Adiciona ao PATH do usuário (escopo User, sem admin). Preserva o tipo do
# registro (REG_EXPAND_SZ) para não quebrar entradas com %VARIÁVEL%; faz
# fallback para a API .NET (REG_SZ) se o acesso ao registro falhar.

function Add-ToUserPath {
    param([string]$Dir)
    # Lê o valor bruto (sem expandir) e o tipo original para preservá-lo.
    $key = Get-Item -LiteralPath $regKey
    $rawPath = $key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if (-not $rawPath) { $rawPath = "" }
    $existing = $rawPath.Split([char]";", [System.StringSplitOptions]::RemoveEmptyEntries) |
                ForEach-Object { $_.TrimEnd("\") }
    if ($existing -notcontains $Dir) {
        $newPath = if ($rawPath) { "$rawPath;$Dir" } else { $Dir }
        $kind = "ExpandString"
        try { $kind = $key.GetValueKind("Path") } catch { }
        New-ItemProperty -LiteralPath $regKey -Name "Path" -Value $newPath -PropertyType $kind -Force | Out-Null
        Send-EnvironmentChange
        Write-Host "[ok] '$Dir' adicionado ao PATH do usuário (tipo $kind preservado)." -ForegroundColor Green
        Write-Host "     (abra um NOVO terminal para a alteração ter efeito)" -ForegroundColor Yellow
    } else {
        Write-Host "[skip] '$Dir' já está no PATH do usuário." -ForegroundColor DarkGray
    }
}

try {
    Add-ToUserPath -Dir $installDirNorm
} catch {
    # Fallback: API .NET (escreve REG_SZ; adequado para entradas com caminhos absolutos)
    $userPath = [System.Environment]::GetEnvironmentVariable("Path", "User")
    if (-not $userPath) { $userPath = "" }
    $paths = $userPath.Split([char]";", [System.StringSplitOptions]::RemoveEmptyEntries) |
             ForEach-Object { $_.TrimEnd("\") }
    if ($paths -notcontains $installDirNorm) {
        $newPath = if ($userPath) { "$userPath;$InstallDir" } else { $InstallDir }
        [System.Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Host "[ok] '$InstallDir' adicionado ao PATH do usuário (fallback REG_SZ)." -ForegroundColor Green
        Write-Host "     (abra um NOVO terminal para a alteração ter efeito)" -ForegroundColor Yellow
    } else {
        Write-Host "[skip] '$InstallDir' já está no PATH do usuário." -ForegroundColor DarkGray
    }
}

# Atualiza a sessão atual para validar imediatamente
if (($env:Path.Split(";") | ForEach-Object { $_.TrimEnd("\") }) -notcontains $InstallDir.TrimEnd("\")) {
    $env:Path = "$env:Path;$InstallDir"
}

Write-Host ""
Write-Host "Pronto. Em um novo terminal rode:" -ForegroundColor Cyan
Write-Host "    siliconflower --version"
Write-Host "    siliconflower            # abre a tela (wizard na 1ª vez)"
Write-Host "    siliconflower config     # reconfigurar"
