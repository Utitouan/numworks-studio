<# 
.SYNOPSIS
    NumWorks Studio — Install dependencies (Windows)
.DESCRIPTION
    Installs FFmpeg, ARM GCC (arm-none-eabi), Node.js, nwlink, Python + numpy/pillow.
    Uses winget / choco / scoop depending on what's available.
.USAGE
    irm https://raw.githubusercontent.com/Utitouan/numworks-studio/main/install_deps.ps1 | iex
    or: .\install_deps.ps1
#>

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Log {
    param([string]$Message, [string]$Level = 'INFO')
    $colors = @{
        INFO  = 'Cyan'
        OK    = 'Green'
        WARN  = 'Yellow'
        ERR   = 'Red'
    }
    $color = $colors[$Level]
    Write-Host "[$Level] $Message" -ForegroundColor $color
}

function Test-Command { param([string]$Name) Get-Command $Name -ErrorAction SilentlyContinue }

function Get-PackageManager {
    if (Test-Command winget) { return 'winget' }
    if (Test-Command choco)  { return 'choco' }
    if (Test-Command scoop)  { return 'scoop' }
    return $null
}

function Install-FFmpeg {
    param([string]$PM)
    if (Test-Command ffmpeg) {
        Write-Log "ffmpeg déjà présent: $(ffmpeg -version | Select-Object -First 1)" -Level OK
        return
    }
    Write-Log "Installation ffmpeg via $PM..."
    switch ($PM) {
        'winget' { winget install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements }
        'choco'  { choco install ffmpeg -y }
        'scoop'  { scoop install ffmpeg }
        default  { throw "Gestionnaire $PM non supporté pour ffmpeg" }
    }
    $env:PATH = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
    if (-not (Test-Command ffmpeg)) { throw "ffmpeg installation failed" }
    Write-Log "ffmpeg installé: $(ffmpeg -version | Select-Object -First 1)" -Level OK
}

function Install-ARMGCC {
    # ARM GCC 13.2 rel1 for Windows x64
    $version = "13.2.rel1"
    $url = "https://developer.arm.com/-/media/Files/downloads/gnu/13.2.rel1/binrel/arm-gnu-toolchain-${version}-mingw-w64-i686-arm-none-eabi.zip"
    $installDir = "C:\Tools\arm-gnu-toolchain"
    $binDir = Join-Path $installDir "bin"

    if (Test-Command "arm-none-eabi-gcc") {
        $ver = arm-none-eabi-gcc --version | Select-Object -First 1
        if ($ver -like "*13.2*") {
            Write-Log "arm-none-eabi-gcc déjà présent: $ver" -Level OK
            return
        }
    }

    Write-Log "Téléchargement ARM GCC $version..."
    $tmpZip = [IO.Path]::GetTempFileName() + ".zip"
    try {
        Invoke-WebRequest -Uri $url -OutFile $tmpZip -UseBasicParsing
    } catch {
        Write-Log "Échec téléchargement ARM GCC: $_" -Level ERR
        throw $_
    }

    Write-Log "Extraction..."
    if (Test-Path $installDir) { Remove-Item $installDir -Recurse -Force }
    New-Item -ItemType Directory -Path $installDir | Out-Null
    Expand-Archive -Path $tmpZip -DestinationPath $installDir -Force
    Remove-Item $tmpZip

    # The zip extracts to a subfolder like arm-gnu-toolchain-13.2.rel1-mingw-w64-i686-arm-none-eabi
    $extractedDir = Get-ChildItem $installDir -Directory | Select-Object -First 1
    if ($extractedDir -and (Test-Path (Join-Path $extractedDir.FullName "bin"))) {
        # Move contents up one level
        Get-ChildItem $extractedDir.FullName | Move-Item -Destination $installDir -Force
        Remove-Item $extractedDir.FullName -Recurse -Force
    }

    # Add to PATH (machine level for persistence)
    $oldPath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
    if ($oldPath -notlike "*$binDir*") {
        [System.Environment]::SetEnvironmentVariable('Path', $oldPath + ';' + $binDir, 'Machine')
        Write-Log "Ajouté au PATH système: $binDir" -Level OK
    }
    $env:PATH = $env:PATH + ';' + $binDir

    if (Test-Command "arm-none-eabi-gcc") {
        Write-Log "ARM GCC installé: $(arm-none-eabi-gcc --version | Select-Object -First 1)" -Level OK
    } else {
        throw "ARM GCC installation failed - arm-none-eabi-gcc not found in PATH"
    }
}

function Install-NodeNwlink {
    param([string]$PM)
    if (-not (Test-Command node)) {
        Write-Log "Installation Node.js via $PM..."
        switch ($PM) {
            'winget' { winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements }
            'choco'  { choco install nodejs-lts -y }
            'scoop'  { scoop install nodejs-lts }
            default  { throw "Gestionnaire $PM non supporté pour Node.js" }
        }
        $env:PATH = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [System.Environment]::GetEnvironmentVariable('Path', 'User')
    } else {
        Write-Log "Node.js déjà présent: $(node --version)" -Level OK
    }

    if (-not (Test-Command nwlink)) {
        Write-Log "Installation nwlink..."
        npm install -g nwlink
    } else {
        Write-Log "nwlink déjà installé" -Level OK
    }
}

function Install-PythonDeps {
    Write-Log "Installation dépendances Python (numpy, pillow)..."
    python -m pip install --upgrade pip -q 2>$null
    python -m pip install numpy pillow
    Write-Log "Dépendances Python OK" -Level OK
}

function Verify-All {
    Write-Log "Vérification de l'installation..."
    $allOk = $true
    foreach ($cmd in @('ffmpeg', 'arm-none-eabi-gcc', 'node', 'nwlink', 'python')) {
        if (Test-Command $cmd) {
            $ver = & $cmd --version 2>$null | Select-Object -First 1
            Write-Log "$cmd: $ver" -Level OK
        } else {
            Write-Log "$cmd: MANQUANT" -Level ERR
            $allOk = $false
        }
    }
    try {
        python -c "import numpy, PIL" 2>$null
        Write-Log "Python modules: numpy, pillow" -Level OK
    } catch {
        Write-Log "Python modules: numpy/pillow MANQUANTS" -Level ERR
        $allOk = $false
    }
    return $allOk
}

# ===== MAIN =====
Write-Host "=========================================="
Write-Host "  NumWorks Studio — Installation deps (Windows)"
Write-Host "=========================================="
Write-Host ""

$pm = Get-PackageManager
if (-not $pm) {
    Write-Log "Aucun gestionnaire de paquets trouvé (winget, choco, scoop)." -Level ERR
    Write-Log "Installez-en un d'abord : winget (Windows 10/11), choco (chocolatey.org), scoop (scoop.sh)" -Level ERR
    exit 1
}
Write-Log "Gestionnaire détecté: $pm"

Install-FFmpeg -PM $pm
Install-ARMGCC
Install-NodeNwlink -PM $pm
Install-PythonDeps

Write-Host ""
Write-Host "=========================================="
if (Verify-All) {
    Write-Log "TOUTES LES DÉPENDANCES INSTALLÉES AVEC SUCCÈS" -Level OK
    Write-Host ""
    Write-Host "Lancez le serveur local avec :"
    Write-Host "  .\start.sh"
    Write-Host "(depuis Git Bash / WSL / terminal qui supporte bash)"
    Write-Host "Ou manuellement : python server.py"
    Write-Host "Puis ouvrez http://127.0.0.1:8765"
    exit 0
} else {
    Write-Log "CERTAINES DÉPENDANCES MANQUENT — voir ci-dessus" -Level ERR
    exit 1
}