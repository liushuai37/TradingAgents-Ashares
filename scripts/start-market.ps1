# Local Windows launcher. Its only pipeline output is the verified market service URL.
[CmdletBinding()]
param([hashtable]$LocalConfig = @{})

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root '.research/services'
$port = 8091
if ($env:MARKET_PORT) {
    if (-not [int]::TryParse($env:MARKET_PORT, [ref]$port) -or $port -lt 1 -or $port -gt 65535) {
        throw 'MARKET_PORT must be between 1 and 65535.'
    }
}
$listenHost = $env:MARKET_BIND_HOST
if (-not $listenHost -or $listenHost -eq '0.0.0.0') { $listenHost = '127.0.0.1' }
if ($listenHost -in '::', '[::]') { $listenHost = '::1' }
if ($listenHost -notin 'localhost', '127.0.0.1', '::1') {
    $localAddresses = [Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
        ForEach-Object { $_.GetIPProperties().UnicastAddresses } | ForEach-Object { $_.Address }
    $probe = [Net.Dns]::GetHostAddresses($listenHost.Trim([char[]]'[]')) |
        Where-Object { [Net.IPAddress]::IsLoopback($_) -or $localAddresses -contains $_ } | Select-Object -First 1
    if (-not $probe) { throw 'MARKET_BIND_HOST must resolve to a local interface to start the local service.' }
    $listenHost = $probe.ToString()
}
$baseUrl = [UriBuilder]::new('http', $listenHost, $port).Uri.GetLeftPart([UriPartial]::Authority)
$headers = @{}
if ($env:MARKET_READ_TOKEN) { $headers.Authorization = 'Bearer ' + $env:MARKET_READ_TOKEN }
$dbUrl = $env:MARKET_DB_URL
if (-not $dbUrl) { $dbUrl = $LocalConfig['MarketDbUrl'] }

function Test-MarketPort([string]$ServerName, [int]$PortNumber) {
    foreach ($address in [Net.Dns]::GetHostAddresses($ServerName.Trim([char[]]'[]'))) {
        $socket = [Net.Sockets.TcpClient]::new($address.AddressFamily)
        try {
            if ($socket.ConnectAsync($address, $PortNumber).Wait(500) -and $socket.Connected) { return $true }
        } catch {
            # Try the next address, e.g. IPv4 after IPv6 for localhost.
        } finally { $socket.Dispose() }
    }
    return $false
}

function Test-MarketService {
    try {
        $health = Invoke-RestMethod "$baseUrl/health" -Headers $headers -MaximumRedirection 0 -TimeoutSec 4
        if ($health.status -ne 'UP') { return $false }
        $page = Invoke-RestMethod "$baseUrl/v1/market/indices?pageSize=1" -Headers $headers -MaximumRedirection 0 -TimeoutSec 5
        return ($page.dataVersion -match '^[a-f0-9-]{36}:[0-9]+$' -and $page.rows -is [array] -and
                $page.unitMappingVersion -eq 'tushare-index-v1')
    } catch {
        if ($_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response -and
            [int]$_.Exception.Response.StatusCode -in 401, 403) {
            throw "Market service on port $port rejected the request. Check MARKET_READ_TOKEN."
        }
        return $false
    }
}

# A duplicate parameter is rejected by the market HTTP layer even when JDBC is down.
function Test-MarketRouteIdentity {
    $request = [Net.HttpWebRequest]::Create("$baseUrl/v1/market/daily-bars?symbols=x&symbols=y")
    $request.AllowAutoRedirect = $false
    $request.Timeout = 3000
    if ($headers.Authorization) { $request.Headers['Authorization'] = $headers.Authorization }
    try {
        $response = $request.GetResponse()
        $response.Close()
        return $false
    } catch {
        $cause = $_.Exception
        while ($cause -and $cause -isnot [Net.WebException]) { $cause = $cause.InnerException }
        if (-not $cause -or -not $cause.Response) { return $false }
        $response = $cause.Response
        try {
            if ([int]$response.StatusCode -ne 400) { return $false }
            $reader = [IO.StreamReader]::new($response.GetResponseStream())
            try { return (($reader.ReadToEnd() | ConvertFrom-Json).code -eq 'INVALID_PARAMETERS') }
            catch { return $false }
            finally { $reader.Dispose() }
        } finally { $response.Close() }
    }
}

function Get-LocalPath([string]$PathName) {
    if ([IO.Path]::IsPathRooted($PathName)) { return [IO.Path]::GetFullPath($PathName) }
    return [IO.Path]::GetFullPath((Join-Path $root $PathName))
}

function Start-ConfiguredPostgres([string]$DbUrl) {
    if (-not $DbUrl -or -not $LocalConfig['PgCtl'] -or $DbUrl -cne $LocalConfig['MarketDbUrl']) { return $false }
    $db = $null
    if (-not $DbUrl.StartsWith('jdbc:postgresql://') -or
        -not [Uri]::TryCreate($DbUrl.Substring(5), [UriKind]::Absolute, [ref]$db) -or
        $db.Host -notin '127.0.0.1', 'localhost') {
        throw 'Managed PgCtl requires a loopback PostgreSQL MarketDbUrl.'
    }
    $dbPort = $db.Port
    if ($dbPort -le 0) { $dbPort = 5432 }
    if ([int]$LocalConfig['PgPort'] -ne $dbPort -or -not $LocalConfig['PgData']) {
        throw 'Configure PgData and a PgPort matching MarketDbUrl before starting the local cluster.'
    }
    if (Test-MarketPort $db.Host $dbPort) { return $false }
    $pgCtl = Get-LocalPath $LocalConfig['PgCtl']
    $pgData = Get-LocalPath $LocalConfig['PgData']
    if (-not (Test-Path -LiteralPath $pgCtl -PathType Leaf) -or
        -not (Test-Path -LiteralPath (Join-Path $pgData 'PG_VERSION') -PathType Leaf)) {
        throw 'The configured PgCtl or existing PostgreSQL data directory could not be found.'
    }
    $log = Join-Path $runtime "postgres-$dbPort.log"
    $controlLog = Join-Path $runtime "pg-ctl-$dbPort.err.log"
    $null = [IO.Directory]::CreateDirectory($runtime)
    Write-Host "Starting configured market PostgreSQL on port $dbPort..."
    $argsLine = "-D `"$pgData`" -l `"$log`" -o `"-h 127.0.0.1 -p $dbPort`" -w -t 60 start"
    $control = Start-Process -FilePath $pgCtl -ArgumentList $argsLine -WindowStyle Hidden -PassThru `
        -RedirectStandardError $controlLog
    # Wait for pg_ctl itself; its postgres child must outlive the launcher.
    try {
        if (-not $control.WaitForExit(65000) -or
            ($control.ExitCode -ne 0 -and -not (Test-MarketPort $db.Host $dbPort))) {
            throw "Market PostgreSQL failed to start. See $controlLog and $log"
        }
    } finally { $control.Dispose() }
    return $true
}

if (Test-MarketPort $listenHost $port) {
    $ready = Test-MarketService
    if (-not $ready -and $LocalConfig['PgCtl'] -and (Test-MarketRouteIdentity) -and (Start-ConfiguredPostgres $dbUrl)) {
        $deadline = [datetime]::UtcNow.AddSeconds(30)
        do {
            $ready = Test-MarketService
            if (-not $ready) { Start-Sleep -Milliseconds 400 }
        } while (-not $ready -and [datetime]::UtcNow -lt $deadline)
    }
    if (-not $ready) { throw "Port $port is occupied but the market API and its database did not pass the readiness check." }
    Write-Host "Market service already ready at $baseUrl"
    return $baseUrl
}

$null = [IO.Directory]::CreateDirectory($runtime)
$saved = @{}
function Set-ChildDefault([string]$Key, [string]$Value) {
    if ($Value -and -not [Environment]::GetEnvironmentVariable($Key)) {
        $saved[$Key] = [Environment]::GetEnvironmentVariable($Key)
        [Environment]::SetEnvironmentVariable($Key, $Value)
    }
}

try {
    if ($LocalConfig['JavaHome']) { Set-ChildDefault 'JAVA_HOME' (Get-LocalPath $LocalConfig['JavaHome']) }
    if ($env:JAVA_HOME) {
        $java = Join-Path $env:JAVA_HOME 'bin/java.exe'
        if (-not (Test-Path -LiteralPath $java -PathType Leaf)) { throw 'JAVA_HOME must point to a JDK 17 or newer.' }
    } else { $java = (Get-Command java.exe -CommandType Application -ErrorAction Stop).Source }

    $module = Join-Path $root 'market-data-service'
    $pom = ([xml][IO.File]::ReadAllText((Join-Path $module 'pom.xml'))).project
    $jar = Join-Path $module ("target/{0}-{1}.jar" -f $pom.artifactId, $pom.version)
    if (-not (Test-Path -LiteralPath $jar -PathType Leaf)) {
        $mvn = (Get-Command mvn.cmd -CommandType Application -ErrorAction Stop).Source
        $buildLog = Join-Path $runtime 'market-build.log'
        Write-Host "Building the market service with Maven (log: $buildLog)..."
        Push-Location -LiteralPath $root
        try {
            & $mvn -B -ntp -f market-data-service/pom.xml '-DskipTests' package | Tee-Object -FilePath $buildLog | Out-Host
            if ($LASTEXITCODE -ne 0) { throw "Market service Maven build failed. See $buildLog" }
        } finally { Pop-Location }
    }

    $null = Start-ConfiguredPostgres $dbUrl
    Set-ChildDefault 'MARKET_DB_URL' $dbUrl
    Set-ChildDefault 'MARKET_DB_USER' $LocalConfig['MarketDbUser']
    if (-not $env:MARKET_DB_PASSWORD -and $LocalConfig['MarketDbPasswordFile']) {
        $passwordFile = Get-LocalPath $LocalConfig['MarketDbPasswordFile']
        Set-ChildDefault 'MARKET_DB_PASSWORD' ([IO.File]::ReadAllText($passwordFile).TrimEnd([char[]] "`r`n"))
    }
    if (-not $env:MARKET_CURSOR_SECRET) {
        if ($LocalConfig['CursorSecretFile']) {
            $keyFile = Get-LocalPath $LocalConfig['CursorSecretFile']
        } else {
            $keyFile = Join-Path $runtime 'cursor.key'
            if (-not (Test-Path -LiteralPath $keyFile)) {
                $bytes = New-Object byte[] 32
                $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
                try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
                $stream = [IO.File]::Open($keyFile, [IO.FileMode]::CreateNew)
                try {
                    $key = [Text.Encoding]::ASCII.GetBytes([Convert]::ToBase64String($bytes))
                    $stream.Write($key, 0, $key.Length)
                } finally { $stream.Dispose() }
            }
        }
        Set-ChildDefault 'MARKET_CURSOR_SECRET' ([IO.File]::ReadAllText($keyFile).TrimEnd([char[]] "`r`n"))
    }
    if ([Text.Encoding]::UTF8.GetByteCount([string]$env:MARKET_CURSOR_SECRET) -lt 32) {
        throw 'MARKET_CURSOR_SECRET or CursorSecretFile must contain at least 32 UTF-8 bytes.'
    }
    if (Test-Path -LiteralPath (Join-Path $root '.research/market-feed.yml') -PathType Leaf) {
        Set-ChildDefault 'SPRING_CONFIG_ADDITIONAL_LOCATION' 'file:.research/market-feed.yml'
    }
    $runJar = Join-Path $runtime "market-$port.jar"
    Copy-Item -LiteralPath $jar -Destination $runJar -Force
    $stdout = Join-Path $runtime "market-$port.out.log"
    $stderr = Join-Path $runtime "market-$port.err.log"
    Write-Host "Starting market service at $baseUrl (log: $stdout)..."
    $process = Start-Process -FilePath $java -ArgumentList "-jar `"$runJar`"" -WorkingDirectory $root -WindowStyle Hidden `
        -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
    try {
        $deadline = [datetime]::UtcNow.AddSeconds(120)
        do {
            if ($process.HasExited) { throw "Market service exited during startup. See $stdout and $stderr" }
            if ((Test-MarketPort $listenHost $port) -and (Test-MarketService)) {
                Write-Host "Market service ready at $baseUrl"
                return $baseUrl
            }
            Start-Sleep -Milliseconds 400
        } while ([datetime]::UtcNow -lt $deadline)
        throw "Market service did not become ready within 120 seconds. See $stdout and $stderr"
    } catch {
        if (-not $process.HasExited) { $process.Kill(); $null = $process.WaitForExit(10000) }
        throw
    } finally { $process.Dispose() }
} finally {
    foreach ($key in $saved.Keys) {
        [Environment]::SetEnvironmentVariable($key, $saved[$key])
    }
}
