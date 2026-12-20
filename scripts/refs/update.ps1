param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Names
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Push-Location $RepoRoot

try {
    if ($Names -and $Names.Count -gt 0) {
        $paths = $Names | ForEach-Object { if ($_ -like "refs/*") { $_ } else { "refs/$_" } }
        Write-Host "Updating submodules: $($paths -join ', ')" -ForegroundColor Cyan
        git submodule update --remote --depth 1 -- @paths
    } else {
        Write-Host "Updating all submodules under refs/..." -ForegroundColor Cyan
        git submodule update --remote --depth 1 -- refs
    }

    Write-Host "`nCurrent submodule status:" -ForegroundColor Green
    git submodule status -- refs
} finally {
    Pop-Location
}
