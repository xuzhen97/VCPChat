param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Url,

    [Parameter(Position = 1)]
    [string]$Name,

    [Parameter(Position = 2)]
    [string]$Branch,

    [switch]$NoCommit
)

$ErrorActionPreference = "Stop"
$RepoRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Push-Location $RepoRoot

try {
    if (-not $Name) {
        $trimmed = $Url.TrimEnd("/")
        $Name = [System.IO.Path]::GetFileName($trimmed) -replace '\.git$', ''
        if (-not $Name) {
            throw "无法从 URL 推断项目名称，请显式传入 -Name。"
        }
    }

    $RelPath = "refs/$Name"
    $FullPath = Join-Path $RepoRoot $RelPath
    if (Test-Path $FullPath) {
        throw "目标路径已存在: $RelPath"
    }

    if (-not $Branch) {
        $symref = git ls-remote --symref $Url HEAD 2>$null
        if ($LASTEXITCODE -eq 0 -and $symref) {
            $headLine = $symref | Select-String -Pattern '^ref:\s+refs/heads/(\S+)\s+HEAD' | Select-Object -First 1
            if ($headLine) {
                $Branch = $headLine.Matches[0].Groups[1].Value
            }
        }
        if (-not $Branch) {
            $Branch = "main"
            Write-Warning "未能自动识别远端默认分支，回退使用: $Branch"
        }
    }

    Write-Host "Adding submodule '$RelPath' from $Url (branch: $Branch)..." -ForegroundColor Cyan
    git submodule add -b $Branch --depth 1 $Url $RelPath
    if ($LASTEXITCODE -ne 0) { throw "git submodule add 失败 (exit code: $LASTEXITCODE)" }

    git config -f .gitmodules "submodule.$RelPath.shallow" true
    git config -f .gitmodules "submodule.$RelPath.ignore" dirty

    git add .gitmodules $RelPath
    if (-not $NoCommit) {
        git commit -m "chore(refs): add submodule $Name"
        if ($LASTEXITCODE -ne 0) { throw "git commit 失败 (exit code: $LASTEXITCODE)" }
    }

    Write-Host "`nDone! Submodule status:" -ForegroundColor Green
    git submodule status -- $RelPath
    Write-Host "提示：别忘了在 refs/README.md 的「已收录项目」表格里补上 $Name 的用途说明。" -ForegroundColor Yellow
} finally {
    Pop-Location
}
