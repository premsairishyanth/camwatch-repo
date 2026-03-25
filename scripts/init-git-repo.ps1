# One-time: initialize a local Git repo and first commit.
# Run in YOUR terminal (VS Code / Windows Terminal), not only in restricted sandboxes.
# Then link your GitHub/GitLab remote and push:
#   git remote add origin https://github.com/YOUR_USER/YOUR_REPO.git
#   git branch -M main
#   git push -u origin main

$ErrorActionPreference = "Stop"

# Same PATH as a normal login session (helps if Git was installed but this shell was old)
$env:Path = [System.Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path", "User")

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) {
  foreach ($p in @(
    "${env:ProgramFiles}\Git\cmd\git.exe",
    "${env:ProgramFiles}\Git\bin\git.exe",
    "${env:ProgramFiles(x86)}\Git\cmd\git.exe",
    "${env:LocalAppData}\Programs\Git\cmd\git.exe"
  )) {
    if (Test-Path $p) {
      $git = @{ Source = $p }
      break
    }
  }
}

if (-not $git) {
  Write-Host "Git is not installed or not in PATH. Install from https://git-scm.com/download/win then run this script again."
  exit 1
}

$exe = if ($git.Source) { $git.Source } else { $git.Path }

if (-not (Test-Path (Join-Path $root ".git"))) {
  & $exe -C $root init
} else {
  Write-Host "Repository already initialized (.git exists). Skipping git init."
}

& $exe -C $root add -A
& $exe -C $root status
$porcelain = & $exe -C $root status --porcelain
if ($porcelain) {
  & $exe -C $root commit -m "Initial commit: CamWatch"
} else {
  Write-Host "Nothing new to commit (working tree clean)."
}
Write-Host "Done. Add your remote: git remote add origin <your-repo-url> && git branch -M main && git push -u origin main"
