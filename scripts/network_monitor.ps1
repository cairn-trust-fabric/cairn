# Import required modules
Import-Module NetConnection

# Define function to monitor network devices
function Monitor-NetworkDevices {
    param (
        [string]$NetworkInterface = "Ethernet"
    )

    # Get initial list of connected devices
    $InitialDeviceList = (Get-NetNeighbor -InterfaceAlias $NetworkInterface).IPAddress

    while ($true) {
        # Get current list of connected devices
        $CurrentDeviceList = (Get-NetNeighbor -InterfaceAlias $NetworkInterface).IPAddress

        # Compare lists and find new connections or disconnections
        $NewConnections = Compare-Object -ReferenceObject $InitialDeviceList -DifferenceObject $CurrentDeviceList | Where-Object { $_.SideIndicator -eq "=>" }
        $Disconnections = Compare-Object -ReferenceObject $InitialDeviceList -DifferenceObject $CurrentDeviceList | Where-Object { $_.SideIndicator -eq "<=" }

        # Log new connections
        if ($NewConnections) {
            foreach ($Connection in $NewConnections.InputObject) {
                Write-Output "New device connected: $Connection"
                # Add any additional actions for new devices here
            }
        }

        # Log disconnections
        if ($Disconnections) {
            foreach ($Disconnection in $Disconnections.InputObject) {
                Write-Output "Device disconnected: $Disconnection"
                # Add any additional actions for disconnected devices here
            }
        }

        # Update initial list of connected devices
        $InitialDeviceList = $CurrentDeviceList

        # Sleep for a specified interval before checking again
        Start-Sleep -Seconds 10
    }
}

# Call the function to monitor network devices on the DecoLodge network
Monitor-NetworkDevices -NetworkInterface "Ethernet"