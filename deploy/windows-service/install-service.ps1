# CAIRN Enterprise AI — Windows Service Setup Script (NSSM Wrapper)
# Run as Administrator in PowerShell

param (
    [string]$InstallDir = (Get-Item -Path $PSScriptRoot\..\..).FullName,
    [int]$Port = 3000
)

Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host "       CAIRN Enterprise AI — Windows Background Service Installer   " -ForegroundColor Cyan
Write-Host "====================================================================" -ForegroundColor Cyan
Write-Host " Target Directory: $InstallDir"
Write-Host " Server Port:     $Port"
Write-Host ""

# Check for Administrator privileges
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "ERROR: This script must be run as Administrator." -ForegroundColor Red
    Exit 1
}

# Resolve Node.js binary path
$nodePath = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $nodePath) {
    Write-Host "ERROR: Node.js was not found in System PATH. Please install Node.js 22+." -ForegroundColor Red
    Exit 1
}

# Check for NSSM (Non-Sucking Service Manager)
$nssmPath = (Get-Command nssm -ErrorAction SilentlyContinue).Source
if (-not $nssmPath) {
    Write-Host "NSSM not found in PATH. Downloading NSSM helper executable..." -ForegroundColor Yellow
    $nssmZip = "$env:TEMP\nssm.zip"
    Invoke-WebRequest -Uri "https://nssm.cc/release/nssm-2.24.zip" -OutFile $nssmZip
    Expand-Archive -Path $nssmZip -DestinationPath "$env:TEMP\nssm_extracted" -Force
    $nssmPath = "$env:TEMP\nssm_extracted\nssm-2.24\win64\nssm.exe"
}

$serviceName = "CAIRNHubService"

# Install or reconfigure service
Write-Host "Configuring Windows Service ''..." -ForegroundColor Green
& $nssmPath install $serviceName $nodePath ""\src\server-entry.js""
& $nssmPath set $serviceName AppDirectory """"
& $nssmPath set $serviceName AppEnvironmentExtra "PORT=$Port"
& $nssmPath set $serviceName Start SERVICE_AUTO_START
& $nssmPath set $serviceName Description "CAIRN Enterprise AI Headless Hub Service"

# Start service
Write-Host "Starting CAIRN Windows Service..." -ForegroundColor Green
& $nssmPath start $serviceName

Write-Host ""
Write-Host "✅ CAIRN Service installed and started successfully!" -ForegroundColor Green
Write-Host "Access endpoint: http://localhost:$Port" -ForegroundColor Cyan
