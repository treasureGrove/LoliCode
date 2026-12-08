#Requires -Version 5.1
<#
.SYNOPSIS
Build the standalone Windows supervisor or assemble its optional installer bundle.
.DESCRIPTION
Build prints the locally built executable path and SHA-256. For a Stable bundle,
sign that executable through the release signing pipeline before packaging, then
provide the published signed digest and signer's thumbprint. For a local Dev bundle, provide the
SHA-256 from an independently verified build. Package creates a new directory
with the executable and the expressly invoked install/status/uninstall script.
Neither action registers or starts a Windows service.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('Build', 'Package')]
    [string] $Action,

    [string] $TargetDirectory,

    [ValidateSet('Stable', 'Dev')]
    [string] $Channel,

    [string] $HostExecutable,

    [string] $OutputDirectory,

    [ValidatePattern('^[A-Fa-f0-9]{40}$')]
    [string] $SignerThumbprint,

    [ValidatePattern('^[A-Fa-f0-9]{64}$')]
    [string] $ExpectedSignedSha256,

    [ValidatePattern('^[A-Fa-f0-9]{64}$')]
    [string] $ExpectedDevelopmentSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$binaryName = 'lolicode-windows-desktop-host.exe'

if ($Action -eq 'Build') {
    if (!$TargetDirectory) { $TargetDirectory = Join-Path $root 'dist/windows-desktop-host-target' }
    $workspace = Join-Path $root 'apps/windows-desktop-host/Cargo.toml'
    $target = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TargetDirectory)
    $cargo = Get-Command cargo.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $cargoPath = if ($cargo) { $cargo.Source } else { Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cargo/bin/cargo.exe' }
    if (!(Test-Path -LiteralPath $cargoPath -PathType Leaf)) { throw 'Cargo was not found. Install the Windows Rust toolchain before building.' }
    & $cargoPath build --locked --release --manifest-path $workspace --target-dir $target
    if ($LASTEXITCODE -ne 0) { throw "Building the Windows desktop host failed with exit code $LASTEXITCODE." }
    $binary = Join-Path $target "release/$binaryName"
    [pscustomobject] @{ Path = $binary; Sha256 = (Get-FileHash -LiteralPath $binary -Algorithm SHA256).Hash }
    return
}

if (!$Channel -or !$HostExecutable -or !$OutputDirectory) {
    throw 'Package requires -Channel, -HostExecutable and -OutputDirectory.'
}
if ($ExpectedDevelopmentSha256 -and ($Channel -ne 'Dev' -or $SignerThumbprint -or $ExpectedSignedSha256)) {
    throw '-ExpectedDevelopmentSha256 is exclusive to Dev and cannot be combined with signed artifact verification.'
}
if (!$ExpectedDevelopmentSha256 -and (!$SignerThumbprint -or !$ExpectedSignedSha256)) {
    throw 'Supply the release signer and signed digest, or an independently verified digest for Dev.'
}
$source = Get-Item -LiteralPath $HostExecutable -Force
if ($source.PSIsContainer -or ($source.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $source.Name -ine $binaryName) {
    throw "Expected a regular $binaryName file."
}
$output = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $output) { throw 'Choose a new output directory for the bundle.' }
$parent = Get-Item -LiteralPath ([IO.Path]::GetDirectoryName($output)) -Force
if (!$parent.PSIsContainer -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw 'Choose an existing ordinary parent directory for the bundle.'
}

$stage = Join-Path $parent.FullName ('.lolicode-host-bundle-' + [Guid]::NewGuid().ToString('N'))
$stagedBinary = Join-Path $stage $binaryName
$installerName = 'install-remote-desktop-host.ps1'
$stagedInstaller = Join-Path $stage $installerName
try {
    [void] [IO.Directory]::CreateDirectory($stage)
    [IO.File]::Copy($source.FullName, $stagedBinary)
    $digest = (Get-FileHash -LiteralPath $stagedBinary -Algorithm SHA256).Hash
    $expectedDigest = if ($ExpectedDevelopmentSha256) { $ExpectedDevelopmentSha256 } else { $ExpectedSignedSha256 }
    if ($digest -ine $expectedDigest) { throw 'The payload does not match the independently verified digest.' }
    if (!$ExpectedDevelopmentSha256) {
        $signature = Get-AuthenticodeSignature -LiteralPath $stagedBinary
        if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate -or
            $signature.SignerCertificate.Thumbprint -ine $SignerThumbprint) {
            throw 'The payload does not have a valid Authenticode signature from the expected publisher.'
        }
    }
    [IO.File]::Copy((Join-Path $PSScriptRoot $installerName), $stagedInstaller)
    [IO.Directory]::Move($stage, $output)
    [pscustomobject] @{ Path = $output; Channel = $Channel; Sha256 = $digest }
} finally {
    if ([IO.Directory]::Exists($stage)) {
        [IO.File]::Delete($stagedBinary)
        [IO.File]::Delete($stagedInstaller)
        [IO.Directory]::Delete($stage)
    }
}
