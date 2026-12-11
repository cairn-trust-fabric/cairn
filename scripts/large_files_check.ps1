# Define the path to the Downloads folder
$downloadsPath = [Environment]::GetFolderPath("MyDocuments") + "\Downloads"

# Find files larger than 100MB
$largeFiles = Get-ChildItem -Path $downloadsPath -File | Where-Object { $_.Length -gt 100MB }

# Output the list of large files
foreach ($file in $largeFiles) {
    Write-Output "Large file found: $($file.FullName)"
}

# Infinite keep-alive loop to prevent script exit
while ($true) {
    Start-Sleep -Seconds 1
}