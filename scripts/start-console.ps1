# Run from any working directory. Personal SSH targets and credentials stay outside Git.
[CmdletBinding()]
param(
    [ValidatePattern('^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*$')]
    [string]$SshTarget,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$baseUrl = 'http://127.0.0.1:8000'

function Test-LocalPort([int]$Port) {
    $socket = New-Object System.Net.Sockets.TcpClient
    try {
        $connect = $socket.ConnectAsync('127.0.0.1', $Port)
        return ($connect.Wait(500) -and $socket.Connected)
    } catch {
        return $false
    } finally {
        $socket.Dispose()
    }
}

function Test-ConsoleIdentity {
    try {
        $schema = Invoke-RestMethod "$baseUrl/openapi.json" -TimeoutSec 3
        return ($schema.paths.PSObject.Properties.Name -contains '/api/research/tasks/{task_id}/report' -and
                $schema.paths.PSObject.Properties.Name -contains '/api/data/ashares/market/{kind}')
    } catch {
        return $false
    }
}

function Connect-DatabaseTunnel {
    $connection = $env:RESEARCH_DATABASE_URL
    $config = Join-Path $root '.research/database-url'
    if (-not $connection -and (Test-Path -LiteralPath $config)) {
        $connection = (Get-Content -LiteralPath $config -Raw -Encoding UTF8).Trim()
    }
    if ($connection -notmatch '^postgres(?:ql)?(?:\+[^:]+)?://') { return }
    $database = $null
    if (-not [Uri]::TryCreate($connection, [UriKind]::Absolute, [ref]$database)) {
        throw 'Invalid PostgreSQL connection configuration. See docs/ashares-console.md.'
    }
    if ($database.Host -notin '127.0.0.1', 'localhost') { return }
    $port = $database.Port
    if ($port -le 0) { $port = 5432 }
    if (Test-LocalPort $port) { return }
    if (-not $SshTarget) {
        throw "PostgreSQL on local port $port is unreachable. Start its tunnel or supply -SshTarget user@host."
    }
    $ssh = (Get-Command ssh.exe -CommandType Application).Source
    $forward = "127.0.0.1:${port}:127.0.0.1:5432"
    $arguments = @('-N', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
                   '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=10',
                   '-o', 'ServerAliveInterval=30', '-L', $forward, $SshTarget)
    $tunnel = Start-Process -FilePath $ssh -ArgumentList $arguments -WindowStyle Hidden -PassThru
    $deadline = [datetime]::UtcNow.AddSeconds(15)
    while ([datetime]::UtcNow -lt $deadline -and -not $tunnel.HasExited) {
        if (Test-LocalPort $port) { return }
        Start-Sleep -Milliseconds 250
    }
    throw 'The database SSH tunnel did not start. Check the SSH key, known host and network connection.'
}

$mutex = New-Object System.Threading.Mutex($false, 'Local\TradingAgents-Ashares-Console-8000')
$ownsMutex = $false
try {
    try { $ownsMutex = $mutex.WaitOne(90000) } catch [System.Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (-not $ownsMutex) { throw 'Another launcher is still waiting for the console.' }
    if (-not (Test-Path -LiteralPath (Join-Path $root 'web/dist/index.html') -PathType Leaf)) {
        throw 'Web assets are missing. Run npm --prefix web ci and npm --prefix web run build in the project.'
    }
    $running = Test-LocalPort 8000
    if ($running -and -not (Test-ConsoleIdentity)) {
        throw 'Port 8000 is in use and the research console could not be identified.'
    }
    Connect-DatabaseTunnel
    if (-not $running) {
        $python = Join-Path $root '.venv/Scripts/python.exe'
        if (-not (Test-Path -LiteralPath $python -PathType Leaf)) {
            throw 'Project Python environment is missing. Follow docs/ashares-console.md.'
        }
        $server = Start-Process -FilePath $python -WorkingDirectory $root -WindowStyle Hidden -PassThru `
                  -ArgumentList @('-m', 'uvicorn', 'server.api:app', '--host', '127.0.0.1', '--port', '8000')
        $deadline = [datetime]::UtcNow.AddSeconds(60)
        do {
            if ($server.HasExited) { throw 'The console exited during startup. Check the database and project dependencies.' }
            if ((Test-LocalPort 8000) -and (Test-ConsoleIdentity)) { break }
            Start-Sleep -Milliseconds 350
        } while ([datetime]::UtcNow -lt $deadline)
        if (-not (Test-ConsoleIdentity)) { throw 'The research console did not become ready within 60 seconds.' }
    }
    try {
        $history = Invoke-RestMethod "$baseUrl/api/research/tasks?limit=1" -TimeoutSec 10
        if ($history.PSObject.Properties.Name -notcontains 'tasks') { throw 'Invalid response' }
    } catch {
        throw 'The console is running but its research database is unavailable. Check PostgreSQL and the SSH tunnel.'
    }
    Write-Host "Research console ready at $baseUrl/"
    if (-not $NoBrowser) { Start-Process "$baseUrl/" }
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
}
