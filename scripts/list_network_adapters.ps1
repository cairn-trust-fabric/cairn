# Get-NetAdapter | ft Name, Status

function List-Network-Adapters {
    return (Get-NetAdapter)
}

$networkAdapters = List-Network-Adapters
$networkAdapters | Export-Clixml -Path 'list_network_adapters.xml'
Start-Sleep -Seconds 30
Import-Clixml 'list_network_adapters.xml' | Get-Content