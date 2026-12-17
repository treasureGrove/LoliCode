param(
    [ValidateSet('Register', 'Unregister')]
    [string]$Action = 'Register',
    [string]$BuildDirectory
)

$ErrorActionPreference = 'Stop'
$taskIdentifier = 'art.treasuregrove.lolicode.dev'
$taskInstallDirectory = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'Programs\LoliCode Dev'))
$taskBinary = Join-Path $taskInstallDirectory 'LoliCode Dev.exe'
$taskManifestPath = Join-Path $taskInstallDirectory 'development-build.json'
$taskRegistryPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$taskIdentifier"
$taskLauncher = Join-Path $taskInstallDirectory 'launch-lolicode-development.ps1'
$taskPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$taskLaunchArguments = '-NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $taskLauncher + '"'

function Test-DevelopmentShortcut($Shortcut) {
    return $Shortcut.TargetPath -eq $taskBinary -or (
        $Shortcut.TargetPath -eq $taskPowerShell -and $Shortcut.Arguments -eq $taskLaunchArguments
    )
}

function Read-DevelopmentManifest([string]$ManifestPath) {
    $taskManifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($taskManifest.identifier -ne $taskIdentifier -or $taskManifest.channel -ne 'development' -or $taskManifest.appName -ne 'LoliCode Dev') {
        throw 'Refusing to manage a directory without a matching development manifest.'
    }
    return $taskManifest
}

function Copy-DevelopmentFile([string]$Source, [string]$Destination, [bool]$VerifyHash = $false) {
    $taskSourceInfo = [IO.FileInfo]::new($Source)
    if (-not $taskSourceInfo.Exists) { throw 'Development source file missing.' }
    $taskDestinationInfo = [IO.FileInfo]::new($Destination)
    if ($taskDestinationInfo.Exists -and $taskSourceInfo.Length -eq $taskDestinationInfo.Length) {
        if ($VerifyHash) {
            $taskHasher = [Security.Cryptography.SHA256]::Create()
            try {
                $taskSourceStream = [IO.File]::OpenRead($Source)
                try { $taskSourceHash = [Convert]::ToBase64String($taskHasher.ComputeHash($taskSourceStream)) }
                finally { $taskSourceStream.Dispose() }
                $taskDestinationStream = [IO.File]::OpenRead($Destination)
                try { $taskDestinationHash = [Convert]::ToBase64String($taskHasher.ComputeHash($taskDestinationStream)) }
                finally { $taskDestinationStream.Dispose() }
                if ($taskSourceHash -eq $taskDestinationHash) { return $false }
            } finally { $taskHasher.Dispose() }
        } elseif ($taskSourceInfo.LastWriteTimeUtc.Ticks -eq $taskDestinationInfo.LastWriteTimeUtc.Ticks) {
            return $false
        }
    }
    $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Destination))
    [IO.File]::Copy($Source, $Destination, $true)
    return $true
}

function Assert-DevelopmentAppClosed {
    $taskRunning = @(Get-Process -Name 'LoliCode Dev' -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and [IO.Path]::GetFullPath($_.Path) -eq $taskBinary
    })
    if ($taskRunning.Count -gt 0) {
        throw 'Close LoliCode Dev, then run pnpm dev:register again. The build is already saved.'
    }
}

function Remove-EmptyDevelopmentRuntimeDirectories([string]$Directory) {
    $taskRoot = [IO.Path]::GetFullPath($Directory)
    $taskRuntime = $taskRoot
    foreach ($taskPart in @('', 'agent', 'harness-runtime', 'node_modules')) {
        if ($taskPart) { $taskRuntime = Join-Path $taskRuntime $taskPart }
        $taskEntry = Get-Item -LiteralPath $taskRuntime -Force -ErrorAction SilentlyContinue
        if (-not $taskEntry) { return }
        if (-not $taskEntry.PSIsContainer -or ($taskEntry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Unsafe development runtime cleanup root.'
        }
    }
    $null = Read-DevelopmentManifest (Join-Path $taskRoot 'development-build.json')
    # A previous update may already have advanced its file-only manifest.
    # Scan only npm dependencies, never application/user data or linked trees.
    $taskPrune = {
        param([IO.DirectoryInfo]$Current)
        $Current.Refresh()
        if (-not $Current.Exists -or ($Current.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        foreach ($taskChild in $Current.GetDirectories()) {
            if (-not ($taskChild.Attributes -band [IO.FileAttributes]::ReparsePoint)) { & $taskPrune $taskChild }
        }
        if ($Current.FullName -eq $taskRuntime -or @($Current.EnumerateFileSystemInfos()).Count -gt 0) { return }
        $Current.Refresh()
        if ($Current.Exists -and -not ($Current.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            # Deliberately non-recursive: concurrent or unknown files are preserved.
            [IO.Directory]::Delete($Current.FullName, $false)
        }
    }
    & $taskPrune ([IO.DirectoryInfo]::new($taskRuntime))
}

function Development-ShortcutPaths([string]$ShortcutName) {
    if ([IO.Path]::GetFileName($ShortcutName) -ne $ShortcutName) { throw 'Invalid shortcut name.' }
    return @(
        (Join-Path ([Environment]::GetFolderPath('Desktop')) ($ShortcutName + '.lnk')),
        (Join-Path ([Environment]::GetFolderPath('Programs')) ($ShortcutName + '.lnk'))
    )
}

if ($Action -eq 'Unregister') {
    if (-not (Test-Path -LiteralPath $taskManifestPath)) {
        if ((Test-Path -LiteralPath $taskInstallDirectory) -or (Test-Path -LiteralPath $taskRegistryPath)) {
            throw 'Development ownership manifest missing; existing files were preserved.'
        }
        Write-Output 'No development installation is registered.'
        exit 0
    }
    $taskManifest = Read-DevelopmentManifest $taskManifestPath
    Assert-DevelopmentAppClosed
    if (Test-Path -LiteralPath $taskRegistryPath) {
        $taskExistingRegistry = Get-ItemProperty -LiteralPath $taskRegistryPath
        if ($taskExistingRegistry.InstallLocation -ne $taskInstallDirectory) { throw 'Unexpected development registration; preserved.' }
    }
    $taskShell = New-Object -ComObject WScript.Shell
    foreach ($taskShortcutPath in (Development-ShortcutPaths $taskManifest.shortcutName)) {
        if (Test-Path -LiteralPath $taskShortcutPath) {
            $taskShortcut = $taskShell.CreateShortcut($taskShortcutPath)
            if (Test-DevelopmentShortcut $taskShortcut) { Remove-Item -LiteralPath $taskShortcutPath }
        }
    }
    if (Test-Path -LiteralPath $taskRegistryPath) {
        Remove-Item -LiteralPath $taskRegistryPath -Recurse
    }
    # Remove only files recorded by our installer; preserve unknown files and user data.
    foreach ($taskRelativeFile in @($taskManifest.files) + @('development-build.json')) {
        $taskOwnedFile = [IO.Path]::GetFullPath((Join-Path $taskInstallDirectory $taskRelativeFile))
        if (-not $taskOwnedFile.StartsWith($taskInstallDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe managed file path.' }
        if (Test-Path -LiteralPath $taskOwnedFile -PathType Leaf) { Remove-Item -LiteralPath $taskOwnedFile }
    }
    Write-Output 'Development shortcuts, application registration and managed files removed. User data preserved.'
    exit 0
}

if (-not $BuildDirectory) { throw 'BuildDirectory is required.' }
$taskSourceDirectory = [IO.Path]::GetFullPath($BuildDirectory)
$taskSourceManifest = Join-Path $taskSourceDirectory 'development-build.json'
$taskManifest = Read-DevelopmentManifest $taskSourceManifest
$taskPreviousManifest = $null
if (-not (Test-Path -LiteralPath (Join-Path $taskSourceDirectory 'LoliCode Dev.exe') -PathType Leaf)) { throw 'Development executable missing.' }
if (Test-Path -LiteralPath $taskInstallDirectory) {
    if (Test-Path -LiteralPath $taskManifestPath) { $taskPreviousManifest = Read-DevelopmentManifest $taskManifestPath }
    elseif (@(Get-ChildItem -LiteralPath $taskInstallDirectory -Force -Recurse -File).Count -gt 0) {
        throw 'Existing development folder is not managed by this script; files preserved.'
    }
}
Assert-DevelopmentAppClosed

$taskShell = New-Object -ComObject WScript.Shell
foreach ($taskShortcutPath in (Development-ShortcutPaths $taskManifest.shortcutName)) {
    if (Test-Path -LiteralPath $taskShortcutPath) {
        $taskOldShortcut = $taskShell.CreateShortcut($taskShortcutPath)
        if (-not (Test-DevelopmentShortcut $taskOldShortcut)) { throw 'A different app owns the development shortcut; preserved.' }
    }
}
if (Test-Path -LiteralPath $taskRegistryPath) {
    $taskExistingRegistry = Get-ItemProperty -LiteralPath $taskRegistryPath
    if ($taskExistingRegistry.InstallLocation -ne $taskInstallDirectory) { throw 'Unexpected development registration; preserved.' }
}
$taskCopiedFiles = 0
foreach ($taskRelativeFile in @($taskManifest.files) + @('development-build.json')) {
    $taskSourceFile = [IO.Path]::GetFullPath((Join-Path $taskSourceDirectory $taskRelativeFile))
    $taskDestinationFile = [IO.Path]::GetFullPath((Join-Path $taskInstallDirectory $taskRelativeFile))
    if (-not $taskSourceFile.StartsWith($taskSourceDirectory + '\', [StringComparison]::OrdinalIgnoreCase) -or
        -not $taskDestinationFile.StartsWith($taskInstallDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe managed file path.' }
    if (-not (Test-Path -LiteralPath $taskSourceFile -PathType Leaf)) { throw 'Managed source file missing.' }
}

$null = New-Item -ItemType Directory -Path $taskInstallDirectory -Force
if ($taskPreviousManifest) {
    $taskCurrentFiles = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($taskRelativeFile in $taskManifest.files) { $null = $taskCurrentFiles.Add($taskRelativeFile) }
    foreach ($taskRelativeFile in $taskPreviousManifest.files) {
        if ($taskCurrentFiles.Contains($taskRelativeFile)) { continue }
        $taskOwnedFile = [IO.Path]::GetFullPath((Join-Path $taskInstallDirectory $taskRelativeFile))
        if (-not $taskOwnedFile.StartsWith($taskInstallDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe managed file path.' }
        if (Test-Path -LiteralPath $taskOwnedFile -PathType Leaf) { Remove-Item -LiteralPath $taskOwnedFile }
    }
}
foreach ($taskRelativeFile in @($taskManifest.files) + @('development-build.json')) {
    $taskSourceFile = [IO.Path]::GetFullPath((Join-Path $taskSourceDirectory $taskRelativeFile))
    $taskDestinationFile = [IO.Path]::GetFullPath((Join-Path $taskInstallDirectory $taskRelativeFile))
    if (-not $taskSourceFile.StartsWith($taskSourceDirectory + '\', [StringComparison]::OrdinalIgnoreCase) -or
        -not $taskDestinationFile.StartsWith($taskInstallDirectory + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unsafe managed file path.' }
    $taskVerifyHash = $taskRelativeFile -match '\.(exe|dll|node|ps1)$' -or
        $taskRelativeFile -match '(^|[\\/])[^\\/]+\.mjs$' -and $taskRelativeFile -notmatch 'node_modules' -or
        $taskRelativeFile -match '(^|[\\/])(development-build|runtime-manifest)\.json$' -or
        $taskRelativeFile -match 'node_modules[\\/]@deepseek-ai[\\/]dsh[\\/](lib[\\/]bin\.js|package\.json)$' -or
        $taskRelativeFile -match 'node_modules[\\/]@deepseek-ai[\\/]dsh-deepseek-chat-import[\\/](lib[\\/]index\.js|package\.json)$'
    if (Copy-DevelopmentFile $taskSourceFile $taskDestinationFile $taskVerifyHash) { $taskCopiedFiles++ }
}
Remove-EmptyDevelopmentRuntimeDirectories $taskInstallDirectory

foreach ($taskShortcutPath in (Development-ShortcutPaths $taskManifest.shortcutName)) {
    $taskShortcut = $taskShell.CreateShortcut($taskShortcutPath)
    if ($taskManifest.files -contains 'launch-lolicode-development.ps1') {
        $taskShortcut.TargetPath = $taskPowerShell
        $taskShortcut.Arguments = $taskLaunchArguments
    } else {
        $taskShortcut.TargetPath = $taskBinary
        $taskShortcut.Arguments = ''
    }
    $taskShortcut.WorkingDirectory = $taskInstallDirectory
    $taskShortcut.IconLocation = "$taskBinary,0"
    $taskShortcut.Description = "LoliCode development - $($taskManifest.developmentBuildNumber) - $($taskManifest.revision)"
    $taskShortcut.Save()
}

$taskUninstaller = Join-Path $taskInstallDirectory 'register-lolicode-development.ps1'
$taskUninstallCommand = '"' + $taskPowerShell + '" -NoLogo -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $taskUninstaller + '" -Action Unregister'
$null = New-Item -Path $taskRegistryPath -Force
$taskRegistryValues = @{
    DisplayName = $taskManifest.shortcutName
    DisplayVersion = "$($taskManifest.productVersion) $($taskManifest.developmentBuildNumber) ($($taskManifest.revision))"
    Publisher = 'LoliCode Development'
    InstallLocation = $taskInstallDirectory
    DisplayIcon = "$taskBinary,0"
    UninstallString = $taskUninstallCommand
    QuietUninstallString = $taskUninstallCommand
    URLInfoAbout = 'https://github.com/treasureGrove/LoliCode'
}
foreach ($taskValueName in $taskRegistryValues.Keys) {
    $null = New-ItemProperty -LiteralPath $taskRegistryPath -Name $taskValueName -Value $taskRegistryValues[$taskValueName] -PropertyType String -Force
}
foreach ($taskValueName in @('NoModify', 'NoRepair')) {
    $null = New-ItemProperty -LiteralPath $taskRegistryPath -Name $taskValueName -Value 1 -PropertyType DWord -Force
}
Write-Output "Registered $($taskManifest.shortcutName): $taskBinary"
Write-Output "Updated $taskCopiedFiles managed files; unchanged resources reused."
