#Requires -Version 5.1
<#
.SYNOPSIS
    Sincroniza este repo con TheNetsky/Microsoft-Rewards-Script (rama v4)
    sin perder las modificaciones locales (Scheduler, RunSummary, etc.).

.DESCRIPTION
    Flujo:
      1. fetch de upstream y listado de commits pendientes
      2. merge de upstream/v4 en una rama sync/upstream-YYYYMMDD
      3. npm install + build + tests
      4. si todo pasa, fast-forward/merge a main y borrado de la rama sync
    Si hay conflictos o fallan los tests, la rama sync queda creada para
    resolverlos a mano; el script imprime los pasos restantes.

    Además avisa si la rama que seguimos lleva meses sin commits y si upstream
    desarrolla ya en una rama mayor (upstream/v5 desde 2026-10-31: reescritura
    completa, no fusionable). Esas ramas solo se listan, nunca se fusionan:
    los fixes que interesen se portan a mano.

.EXAMPLE
    .\scripts\sync-upstream.ps1 -DryRun   # solo muestra qué hay nuevo
    .\scripts\sync-upstream.ps1           # sincroniza de verdad
#>
param(
    [switch]$DryRun
)

$UpstreamUrl = 'https://github.com/TheNetsky/Microsoft-Rewards-Script.git'
$UpstreamRef = 'upstream/v4'
$MainBranch  = 'main'
# Días sin commits en $UpstreamRef a partir de los cuales se considera congelada.
$FrozenAfterDays = 60
# Commits que se listan de cada rama upstream más nueva que la seguida.
$NewerBranchLogLines = 15

function Fail([string]$msg, [int]$code = 1) {
    Write-Host "[ERROR] $msg" -ForegroundColor Red
    exit $code
}

function Show-UpstreamBranchStatus {
    # ¿Sigue viva la rama que seguimos?
    $lastTs = git log -1 --format=%at $UpstreamRef
    if ($LASTEXITCODE -ne 0 -or -not $lastTs) { return }
    $lastDate = [DateTimeOffset]::FromUnixTimeSeconds([long]$lastTs).LocalDateTime
    $idleDays = [int]((Get-Date) - $lastDate).TotalDays
    # Fecha de autor, mismo formato y zona que `git log --date=short`, para poder cruzar fechas.
    $lastDay  = git log -1 --format=%ad --date=short $UpstreamRef
    if ($idleDays -ge $FrozenAfterDays) {
        Write-Host "[AVISO] $UpstreamRef lleva $idleDays días sin commits (último: $lastDay): upstream ya no desarrolla en esta rama." -ForegroundColor Yellow
    } else {
        Write-Host "[INFO] Último commit en ${UpstreamRef}: $lastDay (hace $idleDays días)."
    }

    # ¿Hay ramas upstream/vN con N mayor que la seguida?
    if ($UpstreamRef -notmatch 'v(\d+)$') { return }
    $trackedMajor = [int]$Matches[1]
    $newer = git branch -r --list 'upstream/v*' |
        ForEach-Object { $_.Trim() } |
        Where-Object { $_ -match '^upstream/v(\d+)$' -and [int]$Matches[1] -gt $trackedMajor } |
        Sort-Object { [int][regex]::Match($_, '\d+$').Value }
    foreach ($branch in $newer) {
        $count = [int](git rev-list --count "$UpstreamRef..$branch")
        $branchDay = git log -1 --format=%ad --date=short $branch
        Write-Host ''
        Write-Host "[AVISO] Upstream desarrolla ahora en ${branch}: $count commits que no están en $UpstreamRef (último: $branchDay)." -ForegroundColor Yellow
        Write-Host '        Es una reescritura: este script no la fusiona. Revisa a mano si algún fix conviene portar:'
        git log --format='  %h %ad %s' --date=short "$UpstreamRef..$branch" | Select-Object -First $NewerBranchLogLines
        if ($count -gt $NewerBranchLogLines) {
            Write-Host "  ... y $($count - $NewerBranchLogLines) más (git log --oneline $UpstreamRef..$branch)"
        }
    }
}

$root = git rev-parse --show-toplevel
if ($LASTEXITCODE -ne 0) { Fail 'Esto no es un repositorio git.' }
Set-Location $root

if (git status --porcelain --untracked-files=no) {
    Fail 'Working tree con cambios sin commitear. Haz commit o stash antes de sincronizar.'
}

$current = git rev-parse --abbrev-ref HEAD
if ($current -ne $MainBranch) { Fail "Debes estar en '$MainBranch' (estás en '$current')." }

if ((git remote) -notcontains 'upstream') {
    git remote add upstream $UpstreamUrl
    Write-Host "[INFO] Remote 'upstream' añadido: $UpstreamUrl"
}

Write-Host '[INFO] Descargando upstream...'
git fetch upstream --quiet
if ($LASTEXITCODE -ne 0) { Fail 'git fetch upstream falló (¿sin red?).' }

Show-UpstreamBranchStatus
Write-Host ''

$pending = [int](git rev-list --count "$MainBranch..$UpstreamRef")
if ($pending -eq 0) {
    Write-Host "[OK] Ya estamos al día con $UpstreamRef." -ForegroundColor Green
    exit 0
}

Write-Host "[INFO] $pending commits nuevos en ${UpstreamRef}:" -ForegroundColor Cyan
git log --oneline "$MainBranch..$UpstreamRef" | Select-Object -First 30
if ($pending -gt 30) { Write-Host "  ... y $($pending - 30) más" }

if ($DryRun) {
    Write-Host '[DRY-RUN] No se hace merge. Ejecuta sin -DryRun para sincronizar.'
    exit 0
}

$syncBranch = "sync/upstream-$(Get-Date -Format 'yyyyMMdd')"
git checkout -b $syncBranch $MainBranch
if ($LASTEXITCODE -ne 0) { Fail "No se pudo crear la rama $syncBranch (¿ya existe de un intento anterior?)." }

git merge $UpstreamRef --no-edit
if ($LASTEXITCODE -ne 0) {
    Write-Host '[CONFLICTO] Ficheros a resolver a mano:' -ForegroundColor Yellow
    git diff --name-only --diff-filter=U
    Write-Host ''
    Write-Host 'Pasos para terminar:' -ForegroundColor Yellow
    Write-Host '  1. Resuelve los conflictos (conserva Scheduler/RunSummary y adopta los cambios upstream)'
    Write-Host '  2. git add <ficheros>; git commit --no-edit'
    Write-Host '  3. npm install; npm run build; npm test'
    Write-Host "  4. git checkout $MainBranch; git merge $syncBranch; git branch -d $syncBranch"
    exit 2
}

Write-Host '[INFO] Merge limpio. Instalando dependencias y verificando...'
npm install
if ($LASTEXITCODE -ne 0) { Fail "npm install falló. La rama $syncBranch queda para revisar." 3 }
npm run build
if ($LASTEXITCODE -ne 0) { Fail "La compilación falló. La rama $syncBranch queda para revisar." 3 }
npm test
if ($LASTEXITCODE -ne 0) { Fail "Los tests fallaron. La rama $syncBranch queda para revisar." 3 }

if (git status --porcelain -- package-lock.json) {
    git add package-lock.json
    git commit -m 'chore: refresh package-lock after upstream merge'
}

git checkout $MainBranch
git merge $syncBranch --no-edit
if ($LASTEXITCODE -ne 0) { Fail "El merge final a $MainBranch falló." }
git branch -d $syncBranch

Write-Host "[OK] Sincronizado: $pending commits de upstream integrados en $MainBranch." -ForegroundColor Green

if ((git remote) -contains 'origin') {
    git push origin $MainBranch
    if ($LASTEXITCODE -eq 0) {
        Write-Host '[OK] Cambios subidos a origin.' -ForegroundColor Green
    } else {
        Write-Host "[AVISO] No se pudo hacer push a origin. Sube a mano con: git push origin $MainBranch" -ForegroundColor Yellow
    }
}
if (Get-Command graphify -ErrorAction SilentlyContinue) {
    Write-Host '[INFO] Actualizando grafo de conocimiento (graphify update .)...'
    graphify update .
}
