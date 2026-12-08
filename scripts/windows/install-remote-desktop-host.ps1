#Requires -Version 5.1
#Requires -RunAsAdministrator
<#
.SYNOPSIS
Manage the optional Windows host for one LoliCode channel from an elevated console.
.DESCRIPTION
Install explicitly enrolls one local Windows account and enables automatic service
startup. That account must be signed into the active console with an eligible
ordinary token and have enabled the host in LoliCode. Remote control ends on
session lock or sign-out. Lock screens and elevated windows are outside its scope. With UAC
disabled, an administrator desktop is ineligible. A different standard user can
enroll their own desktop without changing machine policy. Stable requires signed
release bits. Dev also accepts an independently verified local build SHA-256.
Install a matching-channel LoliCode build that supports remote desktop host
startup in the nominated account before enrolling its service. Older builds and
portable copies cannot act as this service's interactive worker.
An interruption that leaves the executable and the ownership record mismatched
requires local administrator repair before running automated maintenance again.
.EXAMPLE
.\install-remote-desktop-host.ps1 -Action Install -Channel Stable -WindowsUser 'desktop-owner' -SignerThumbprint $releaseSigner -ExpectedSignedSha256 $publishedHostSha256
.EXAMPLE
.\install-remote-desktop-host.ps1 -Action Status -Channel Stable
.EXAMPLE
.\install-remote-desktop-host.ps1 -Action Uninstall -Channel Stable
#>
[CmdletBinding(SupportsShouldProcess, ConfirmImpact = 'High')]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Install', 'Upgrade', 'Status', 'Start', 'Stop', 'Uninstall')]
    [string] $Action,

    [Parameter(Mandatory)]
    [ValidateSet('Stable', 'Dev')]
    [string] $Channel,

    # Install only: the exact name of the enrolled local Windows account.
    [string] $WindowsUser,

    # Install/Upgrade only: expected Authenticode signer from a trusted channel.
    [ValidatePattern('^[A-Fa-f0-9]{40}$')]
    [string] $SignerThumbprint,

    # Independently published SHA-256 of the exact signed supervisor build.
    [ValidatePattern('^[A-Fa-f0-9]{64}$')]
    [string] $ExpectedSignedSha256,

    # Dev channel only: expected digest of independently verified, locally built bits.
    [ValidatePattern('^[A-Fa-f0-9]{64}$')]
    [string] $ExpectedDevelopmentSha256,

    [string] $HostExecutable
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$administratorSid = 'S-1-5-32-544'
$systemSid = 'S-1-5-18'
$binaryName = 'lolicode-windows-desktop-host.exe'
if (!$HostExecutable) { $HostExecutable = Join-Path $PSScriptRoot $binaryName }
$channelName = $Channel.ToLowerInvariant()
$serviceName = 'LoliCodeRemoteDesktopHost'
$displayName = 'LoliCode Remote Desktop Host'
if ($channelName -eq 'dev') {
    $serviceName += 'Dev'
    $displayName += ' Dev'
}

function Get-ProgramFilesDirectory {
    $machine = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        [Microsoft.Win32.RegistryHive]::LocalMachine,
        [Microsoft.Win32.RegistryView]::Registry64
    )
    try {
        $version = $machine.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion')
        if ($null -eq $version) { throw 'Cannot locate the native Program Files directory.' }
        try {
            $path = $version.GetValue('ProgramFilesDir')
            if ($path -isnot [string] -or $path -notmatch '^[A-Za-z]:\\' -or $path.Contains('"')) {
                throw 'Cannot locate the native Program Files directory.'
            }
            return [IO.Path]::GetFullPath($path)
        } finally {
            $version.Dispose()
        }
    } finally {
        $machine.Dispose()
    }
}

function Assert-PlainPath([string] $Path, [bool] $Directory) {
    $item = Get-Item -LiteralPath $Path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer -ne $Directory) {
        throw "Refusing unexpected path type at $Path."
    }
}

function Assert-ProtectedPath([string] $Path, [switch] $ProgramFiles, [switch] $Ancestor) {
    $acl = Get-Acl -LiteralPath $Path
    $trusted = @($administratorSid, $systemSid)
    if ($ProgramFiles -or $Ancestor) {
        # The built-in Windows Modules Installer owns the default Program Files root.
        $trusted += 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    }
    $sidType = [System.Security.Principal.SecurityIdentifier]
    if ($acl.GetOwner($sidType).Value -notin $trusted) {
        throw "Refusing untrusted filesystem owner at $Path."
    }
    $writeRights = [int] [Security.AccessControl.FileSystemRights] 'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    $writeRights = $writeRights -bor 0x40000000 -bor 0x10000000 # GENERIC_WRITE, GENERIC_ALL
    if ($Ancestor) {
        $writeRights = [int] [Security.AccessControl.FileSystemRights] 'Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
        $writeRights = $writeRights -bor 0x10000000
    }
    foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
        if (($ProgramFiles -or $Ancestor) -and ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
        if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $trusted) { continue }
        if ((!$ProgramFiles -and !$Ancestor) -or ($rule.FileSystemRights -band $writeRights)) {
            throw "Refusing access outside the trusted maintenance principals at $Path."
        }
    }
    if (!$ProgramFiles -and !$Ancestor -and !$acl.AreAccessRulesProtected -and (Get-Item -LiteralPath $Path -Force).PSIsContainer) {
        throw "Refusing inherited directory permissions at $Path."
    }
}

function Copy-HostExecutable([string] $Source, [string] $Destination) {
    # Create the staged executable under the protected directory's own ACL.
    $sourceStream = [IO.File]::OpenRead($Source)
    try {
        $output = [IO.File]::Open($Destination, 'CreateNew', 'Write', 'None')
        try { $sourceStream.CopyTo($output) } finally { $output.Dispose() }
    } finally {
        $sourceStream.Dispose()
    }
    Assert-ProtectedPath $Destination
}

function New-ProtectedDirectory([string] $Path) {
    [void] [IO.Directory]::CreateDirectory($Path)
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner([System.Security.Principal.SecurityIdentifier]::new($administratorSid))
    foreach ($sid in @($administratorSid, $systemSid)) {
        $principal = [System.Security.Principal.SecurityIdentifier]::new($sid)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new(
            $principal, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'
        )
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
    Assert-ProtectedPath $Path
}

function Get-EligibleOwnerSid([string] $Name) {
    if ([string]::IsNullOrWhiteSpace($Name) -or $Name.IndexOfAny([char[]] '\/*?[]@') -ge 0) {
        throw 'Specify the exact local Windows account name with -WindowsUser.'
    }
    $user = Get-LocalUser -Name $Name
    if ($user.Name -ine $Name -or !$user.Enabled -or [string] $user.PrincipalSource -ne 'Local') {
        throw 'The service requires an enabled local Windows account.'
    }
    $sid = $user.SID.Value
    if ($sid -notmatch '^S-1-5-21-(?:[0-9]+-){3}[0-9]+$' -or $sid -match '-(?:500|501|503|504)$') {
        throw 'The service requires an ordinary local Windows account.'
    }
    $policy = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name EnableLUA
    if ($policy.EnableLUA -ne 1) {
        $localAccountSids = @(Get-LocalUser | ForEach-Object { $_.SID.Value })
        foreach ($member in (Get-LocalGroupMember -SID $administratorSid)) {
            if ($null -eq $member.SID -or $member.SID.Value -notin $localAccountSids) {
                throw 'Cannot verify standard-user enrollment with UAC disabled and a group or unresolved account in Administrators.'
            }
            if ($member.SID.Value -eq $sid) {
                throw 'This administrator account has no ordinary session token while UAC is disabled. Nominate a separate standard local account.'
            }
        }
    }
    return $sid
}

function Get-ServiceRecord {
    Get-CimInstance -ClassName Win32_Service -Filter "Name='$serviceName'"
}

function Get-ImagePath([string] $OwnerSid) {
    '"{0}" --channel {1} --owner-sid {2}' -f $installedBinary, $channelName, $OwnerSid
}

function Read-Ownership {
    Assert-PlainPath $markerPath $false
    Assert-ProtectedPath $markerPath
    $marker = Get-Content -LiteralPath $markerPath -Raw | ConvertFrom-Json
    if ($marker.schema -ne 1 -or $marker.product -cne 'LoliCode Remote Desktop Host' -or
        $marker.serviceName -cne $serviceName -or $marker.channel -cne $channelName -or
        $marker.ownerSid -notmatch '^S-1-5-21-(?:[0-9]+-){3}[0-9]+$' -or
        ($marker.verification -cne 'authenticode' -and ($channelName -ne 'dev' -or $marker.verification -cne 'development-sha256')) -or
        ($marker.verification -ceq 'authenticode' -and $marker.signerThumbprint -notmatch '^[A-Fa-f0-9]{40}$') -or
        $marker.sha256 -notmatch '^[A-Fa-f0-9]{64}$') {
        throw 'The installed ownership record does not match this service and channel.'
    }
    return $marker
}

function Assert-ProtectedRegistration {
    $trusted = @($administratorSid, $systemSid)
    $registry = 'Registry::HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Services'
    $registryWrites = [int] [Security.AccessControl.RegistryRights] 'SetValue, CreateSubKey, CreateLink, Delete, ChangePermissions, TakeOwnership'
    $registryWrites = $registryWrites -bor 0x40000000 -bor 0x10000000
    foreach ($path in @($registry, (Join-Path $registry $serviceName))) {
        $acl = Get-Acl -LiteralPath $path
        $sidType = [Security.Principal.SecurityIdentifier]
        if ($acl.GetOwner($sidType).Value -notin $trusted) { throw "Refusing untrusted service registry owner at $path." }
        foreach ($rule in $acl.GetAccessRules($true, $true, $sidType)) {
            if ($path -eq $registry -and ($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)) { continue }
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted -and
                ($rule.RegistryRights -band $registryWrites)) {
                throw "Refusing writable service registry key at $path."
            }
        }
    }

    $scmTool = Join-Path ([Environment]::GetFolderPath('System')) 'sc.exe'
    $response = & $scmTool sdshow $serviceName
    $sddl = @($response | Where-Object { $_.Trim() -match '^(?:O:|G:|D:|S:)' })
    if ($LASTEXITCODE -ne 0 -or $sddl.Count -ne 1) { throw "Cannot verify the access descriptor for $serviceName." }
    $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($sddl[0].Trim())
    if ($null -eq $descriptor.DiscretionaryAcl -or ($null -ne $descriptor.Owner -and $descriptor.Owner.Value -notin $trusted)) {
        throw "Refusing an uncontrolled access descriptor for $serviceName."
    }
    # SERVICE_CHANGE_CONFIG, DELETE, WRITE_DAC, WRITE_OWNER, GENERIC_WRITE, GENERIC_ALL.
    $serviceWrites = 0x500D0002
    foreach ($entry in $descriptor.DiscretionaryAcl) {
        if ($entry.AceType -ne 'AccessAllowed' -and $entry.AceType -ne 'AccessDenied') {
            throw "Refusing an unsupported access rule for $serviceName."
        }
        if ($entry.AceType -eq 'AccessAllowed' -and $entry.SecurityIdentifier.Value -notin $trusted -and
            ($entry.AccessMask -band $serviceWrites)) {
            throw "Refusing a service configuration writable outside elevated maintenance accounts for $serviceName."
        }
    }
}

function Assert-Ownership($Service, $Marker) {
    if ($null -eq $Service -or $Service.PathName -cne (Get-ImagePath $Marker.ownerSid) -or
        $Service.StartName -notin @('LocalSystem', 'NT AUTHORITY\SYSTEM') -or
        $Service.DesktopInteract -or $Service.ServiceType -ne 'Own Process') {
        throw "Refusing to manage a service that does not match the owned $serviceName registration."
    }
    Assert-ProtectedRegistration
    Assert-PlainPath $installedBinary $false
    Assert-ProtectedPath $installedBinary
    if ((Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash -ine $Marker.sha256) {
        throw 'The installed executable differs from its protected ownership record. An interrupted upgrade requires local administrator repair.'
    }
}

function Assert-VerifiedPayload([string] $Path) {
    $expectedDigest = if ($ExpectedDevelopmentSha256) { $ExpectedDevelopmentSha256 } else { $ExpectedSignedSha256 }
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ine $expectedDigest) {
        throw 'The executable does not match the independently verified SHA-256.'
    }
    if ($ExpectedDevelopmentSha256) { return }
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or
        $signature.SignerCertificate.Thumbprint -ine $SignerThumbprint) {
        throw 'The desktop host requires a valid Authenticode signature from the explicitly selected publisher.'
    }
}

function Write-Ownership([string] $Path, [string] $OwnerSid, [string] $Payload) {
    $record = [ordered] @{
        schema = 1
        product = 'LoliCode Remote Desktop Host'
        serviceName = $serviceName
        channel = $channelName
        ownerSid = $OwnerSid
        verification = if ($ExpectedDevelopmentSha256) { 'development-sha256' } else { 'authenticode' }
        signerThumbprint = if ($SignerThumbprint) { $SignerThumbprint.ToUpperInvariant() } else { '' }
        sha256 = (Get-FileHash -LiteralPath $Payload -Algorithm SHA256).Hash
    }
    [IO.File]::WriteAllText($Path, ($record | ConvertTo-Json -Compress))
    Assert-ProtectedPath $Path
}

function Set-HostRunning([bool] $Running) {
    $controller = Get-Service -Name $serviceName
    try {
        if ($Running) {
            if ($controller.Status -ne 'Running') { Start-Service -InputObject $controller }
            $controller.WaitForStatus('Running', [TimeSpan]::FromSeconds(20))
        } else {
            if ($controller.Status -ne 'Stopped') { Stop-Service -InputObject $controller }
            $controller.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
        }
    } finally {
        $controller.Dispose()
    }
}

function Clear-OwnedFile([string] $Path) {
    if (Test-Path -LiteralPath $Path) {
        Assert-PlainPath $Path $false
        Assert-ProtectedPath $Path
        Remove-Item -LiteralPath $Path -Force
    }
}

function Remove-HostRegistration {
    $record = Get-ServiceRecord
    if ($null -eq $record) { return }
    $result = Invoke-CimMethod -InputObject $record -MethodName Delete
    if ($result.ReturnValue -notin @(0, 16)) {
        throw "Windows service deletion failed with code $($result.ReturnValue)."
    }
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    while ($null -ne (Get-ServiceRecord)) {
        if ([DateTime]::UtcNow -ge $deadline) {
            throw 'Windows has marked the service for deletion. Close service-management windows and retry after Windows releases it.'
        }
        Start-Sleep -Milliseconds 250
    }
}

if (![Environment]::Is64BitProcess) { throw 'Use a native 64-bit Windows PowerShell console.' }
$programFiles = Get-ProgramFilesDirectory
$parent = [IO.DirectoryInfo]::new($programFiles)
while ($null -ne $parent) {
    Assert-PlainPath $parent.FullName $true
    if ($parent.FullName -ine $programFiles) { Assert-ProtectedPath $parent.FullName -Ancestor }
    $parent = $parent.Parent
}
Assert-ProtectedPath $programFiles -ProgramFiles
$installDirectory = Join-Path $programFiles $displayName
$installedBinary = Join-Path $installDirectory $binaryName
$markerPath = Join-Path $installDirectory 'installation.json'

$hasPayload = $Action -in @('Install', 'Upgrade')
if ($Action -eq 'Install') {
    $ownerSid = Get-EligibleOwnerSid $WindowsUser
} elseif ($WindowsUser) {
    throw 'Changing the nominated account requires uninstalling and explicitly re-enrolling.'
}
if ($hasPayload) {
    if ($ExpectedDevelopmentSha256 -and ($channelName -ne 'dev' -or $SignerThumbprint -or $ExpectedSignedSha256)) {
        throw '-ExpectedDevelopmentSha256 is exclusive to Dev and cannot be combined with signed artifact verification.'
    }
    if (!$ExpectedDevelopmentSha256 -and (!$SignerThumbprint -or !$ExpectedSignedSha256)) {
        throw 'Supply -SignerThumbprint and -ExpectedSignedSha256 from the trusted release channel, or an independently verified digest for Dev.'
    }
    $payload = (Get-Item -LiteralPath $HostExecutable -Force).FullName
    Assert-PlainPath $payload $false
    if ([IO.Path]::GetFileName($payload) -ine $binaryName) { throw "Expected the payload filename $binaryName." }
    Assert-VerifiedPayload $payload
}

$mutex = [Threading.Mutex]::new($false, "Global\$serviceName-setup")
$locked = $false
try {
    try {
        $locked = $mutex.WaitOne([TimeSpan]::FromSeconds(20))
    } catch [Threading.AbandonedMutexException] {
        $locked = $true
    }
    if (!$locked) { throw 'Another desktop host maintenance action is in progress.' }

    $service = Get-ServiceRecord
    $hasDirectory = Test-Path -LiteralPath $installDirectory
    if ($hasDirectory) {
        Assert-PlainPath $installDirectory $true
        Assert-ProtectedPath $installDirectory
    }
    if ($Action -eq 'Install') {
        if ($null -ne $service -or $hasDirectory) {
            throw 'A service or install directory already exists. Use Status or Upgrade for an owned installation.'
        }
    } elseif ($null -ne $service) {
        $marker = Read-Ownership
        Assert-Ownership $service $marker
        if ($Action -eq 'Upgrade' -and $marker.verification -ceq 'authenticode' -and
            ($ExpectedDevelopmentSha256 -or $SignerThumbprint -ine $marker.signerThumbprint)) {
            throw 'Upgrade requires the same Authenticode publisher. A publisher change requires explicit uninstall and re-enrollment.'
        }
    } elseif ($hasDirectory -and (Test-Path -LiteralPath $markerPath) -and $Action -eq 'Uninstall') {
        # SCM may have finished deletion after an interrupted uninstall.
        $marker = Read-Ownership
        if (Test-Path -LiteralPath $installedBinary) {
            Assert-PlainPath $installedBinary $false
            Assert-ProtectedPath $installedBinary
            if ((Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash -ine $marker.sha256) {
                throw 'The remaining service executable differs from its protected ownership record.'
            }
        }
    } elseif ($Action -in @('Status', 'Uninstall') -and !$hasDirectory) {
        [pscustomobject] @{ Service = $serviceName; State = 'NotInstalled' }
        return
    } else {
        throw 'The owned Windows desktop host installation was not found.'
    }

    if ($Action -eq 'Status') {
        [pscustomobject] @{ Service = $serviceName; State = $service.State; OwnerSid = $marker.ownerSid; Path = $installedBinary }
        return
    }
    if (!$PSCmdlet.ShouldProcess($serviceName, $Action)) { return }

    switch ($Action) {
        'Start' { Set-HostRunning $true }
        'Stop' { Set-HostRunning $false }
        'Uninstall' {
            if ($null -ne $service) {
                Set-HostRunning $false
                Assert-Ownership (Get-ServiceRecord) $marker
                Remove-HostRegistration
            }
            Clear-OwnedFile $installedBinary
            Clear-OwnedFile $markerPath
            # Only the exact empty program directory is removable. Other files are untouched.
            if (@(Get-ChildItem -LiteralPath $installDirectory -Force).Count -eq 0) {
                [IO.Directory]::Delete($installDirectory)
            }
        }
        'Install' {
            New-ProtectedDirectory $installDirectory
            $created = $false
            try {
                Copy-HostExecutable $payload $installedBinary
                Assert-VerifiedPayload $installedBinary
                Write-Ownership $markerPath $ownerSid $installedBinary
                $result = Invoke-CimMethod -ClassName Win32_Service -MethodName Create -Arguments @{
                    Name = $serviceName
                    DisplayName = $displayName
                    PathName = Get-ImagePath $ownerSid
                    ServiceType = [byte] 16
                    ErrorControl = [byte] 1
                    StartMode = 'Manual'
                    DesktopInteract = $false
                    StartName = 'LocalSystem'
                }
                if ($result.ReturnValue -ne 0) { throw "Windows service registration failed with code $($result.ReturnValue)." }
                $created = $true
                Assert-Ownership (Get-ServiceRecord) (Read-Ownership)
                Set-HostRunning $true
                Set-Service -Name $serviceName -StartupType Automatic
            } catch {
                if ($created) {
                    Assert-Ownership (Get-ServiceRecord) (Read-Ownership)
                    Set-HostRunning $false
                    Remove-HostRegistration
                }
                Clear-OwnedFile $installedBinary
                Clear-OwnedFile $markerPath
                if (@(Get-ChildItem -LiteralPath $installDirectory -Force).Count -eq 0) {
                    [IO.Directory]::Delete($installDirectory)
                }
                throw
            }
        }
        'Upgrade' {
            $suffix = [Guid]::NewGuid().ToString('N')
            $nextBinary = Join-Path $installDirectory "$suffix.new.exe"
            $nextMarker = Join-Path $installDirectory "$suffix.new.json"
            $oldBinary = Join-Path $installDirectory "$suffix.previous.exe"
            $oldMarker = Join-Path $installDirectory "$suffix.previous.json"
            $wasRunning = $service.State -eq 'Running'
            if ($service.State -notin @('Running', 'Stopped')) { throw 'Wait until the host is running or stopped before upgrading.' }
            $binaryReplaced = $false
            $markerReplaced = $false
            $committed = $false
            try {
                Copy-HostExecutable $payload $nextBinary
                Assert-VerifiedPayload $nextBinary
                Write-Ownership $nextMarker $marker.ownerSid $nextBinary
                Set-HostRunning $false
                Assert-Ownership (Get-ServiceRecord) $marker
                [IO.File]::Replace($nextBinary, $installedBinary, $oldBinary)
                $binaryReplaced = $true
                [IO.File]::Replace($nextMarker, $markerPath, $oldMarker)
                $markerReplaced = $true
                Assert-Ownership (Get-ServiceRecord) (Read-Ownership)
                if ($wasRunning) { Set-HostRunning $true }
                $committed = $true
            } catch {
                $upgradeFailure = $_
                try {
                    if ($binaryReplaced) { Set-HostRunning $false }
                    if ($markerReplaced) { [IO.File]::Replace($oldMarker, $markerPath, [NullString]::Value) }
                    if ($binaryReplaced) { [IO.File]::Replace($oldBinary, $installedBinary, [NullString]::Value) }
                    Assert-Ownership (Get-ServiceRecord) $marker
                    if ($wasRunning) { Set-HostRunning $true }
                } catch {
                    throw "Upgrade failed: $($upgradeFailure.Exception.Message) Rollback also failed: $($_.Exception.Message)"
                }
                throw $upgradeFailure
            } finally {
                Clear-OwnedFile $nextBinary
                Clear-OwnedFile $nextMarker
                if ($committed) {
                    Clear-OwnedFile $oldBinary
                    Clear-OwnedFile $oldMarker
                }
            }
        }
    }
    $current = Get-ServiceRecord
    $state = if ($null -eq $current) { 'NotInstalled' } else { $current.State }
    [pscustomobject] @{ Service = $serviceName; State = $state; Path = $installedBinary }
} finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
