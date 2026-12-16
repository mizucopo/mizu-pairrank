# One-off acceptance run on a fresh GitHub-hosted Windows VM only.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (!$IsWindows -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:GITHUB_EVENT_NAME -ne 'pull_request' -or $env:GITHUB_REPOSITORY -ne 'mizucopo/mizu-pairrank' -or
    $env:GITHUB_HEAD_REF -ne 'codex/verify-210-windows') {
    throw 'Requires the disposable Windows job for #210.'
}

$service = 'dev.mizu.mizu-pairrank'
$documents = [Environment]::GetFolderPath('MyDocuments')
if (!$documents -or (Test-Path (Join-Path $documents 'mizu-pairrank')) -or
    (Test-Path (Join-Path $env:LOCALAPPDATA $service))) { throw 'Expected a new app profile.' }
$os = Get-CimInstance Win32_OperatingSystem
$arch = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$digest = switch ($arch) {
    'x64' { '1db982ea3fe3b56c8e2d952968f3fbe47527b17e947760124b5cb06ad6729eff' }
    'arm64' { '607d497b92e3352a2d156849bce1de93345887102ee03cc5e027aea4b3b946da' }
    default { throw 'Unexpected architecture.' }
}
$ub = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').UBR
Write-Host "Issue 210 | $($os.Caption) $($os.Version).$ub | $arch | $service"
$dir = (New-Item -ItemType Directory -Path (Join-Path $env:RUNNER_TEMP 'acceptance-210')).FullName
$zip = Join-Path $dir 'pairrank.zip'
Invoke-WebRequest "https://github.com/mizucopo/mizu-pairrank/releases/download/5.1.0/mizu-pairrank-5.1.0-windows-$arch.zip" -OutFile $zip
if ((Get-FileHash $zip).Hash -ne $digest) { throw 'Unexpected release SHA256.' }
Expand-Archive -LiteralPath $zip -DestinationPath $dir
$apps = @(Get-ChildItem -LiteralPath $dir -Filter '*.exe' -File)
if ($apps.Count -ne 1) { throw 'Expected one application.' }
$exe = $apps[0].FullName
Write-Host "Issue 210 | 5.1.0 release ZIP verified | SHA256 $digest"

# Only inspect target names, modification times and sizes. Never access the blob.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class PairrankItems {
    [StructLayout(LayoutKind.Sequential)]
    struct Header {
        public uint Flags, Type;
        public IntPtr TargetName, Comment;
        public long LastWritten;
        public uint Size;
    }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    static extern bool CredEnumerateW(string filter, int flags, out uint count, out IntPtr items);
    [DllImport("advapi32.dll")]
    static extern void CredFree(IntPtr items);
    public static Dictionary<string,long> List(string service) {
        var result = new Dictionary<string,long>(StringComparer.OrdinalIgnoreCase);
        foreach (var prefix in new[] {"brave-", "ollama-", "openai-", "chatgpt-", "credentials-v1."}) {
            uint count;
            IntPtr items;
            if (!CredEnumerateW(prefix + "*", 0, out count, out items)) {
                int error = Marshal.GetLastWin32Error();
                if (error == 1168) continue; // ERROR_NOT_FOUND
                throw new Win32Exception(error);
            }
            try {
                for (int i = 0; i < count; ++i) {
                    var header = Marshal.PtrToStructure<Header>(Marshal.ReadIntPtr(items, i * IntPtr.Size));
                    var name = Marshal.PtrToStringUni(header.TargetName);
                    if (!name.Contains("." + service, StringComparison.OrdinalIgnoreCase)) continue;
                    if (header.Type != 1 || header.Size == 0) throw new Exception("Invalid credential metadata");
                    result.Add(name, header.LastWritten);
                }
            } finally { CredFree(items); }
        }
        return result;
    }
}
'@

$brave = "brave-image-search.$service"
$ollama = "ollama-web-search.$service"
function Assert-Store([string]$stage, [bool]$b, [bool]$o) {
    $items = [PairrankItems]::List($service)
    if ($items.Count -ne ([int]$b + [int]$o) -or $items.ContainsKey($brave) -ne $b -or
        $items.ContainsKey($ollama) -ne $o) { throw "$stage unexpected Credential Manager entries." }
    Write-Host "Issue 210 | $stage | brave-image-search=$([int]$b) ollama-web-search=$([int]$o) total=$($items.Count)"
    return $items
}

function Connect-Pairrank($process, $port) {
    $deadline = [DateTime]::UtcNow.AddSeconds(25)
    $diagnostic = 'Waiting for the new WebView2'
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) { throw 'App exited before WebView2 was ready.' }
        Start-Sleep -Milliseconds 250
        try {
            $targets = Invoke-RestMethod "http://127.0.0.1:$port/json/list" -NoProxy -TimeoutSec 2 -MaximumRedirection 0
        } catch {
            $diagnostic = $_.Exception.Message
            continue
        }
        $diagnostic = 'Endpoint available, no targets'
        foreach ($page in $targets) {
            $diagnostic = "Target type $($page.type) host $(([Uri]$page.url).Host)"
            if ($page.type -notin 'page','webview' -or $page.url -notmatch '^https?://tauri\.localhost(/|$)') { continue }
            $uri = [Uri]$page.webSocketDebuggerUrl
            if (!$uri.IsLoopback -or $uri.Port -ne $port) { throw 'Unexpected WebView2 endpoint.' }
            $socket = [Net.WebSockets.ClientWebSocket]::new()
            $socket.Options.Proxy = $null
            $socket.ConnectAsync($uri, $deadlineToken.Token).GetAwaiter().GetResult() | Out-Null
            return $socket
        }
    }
    $views = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($process.Id) AND Name='msedgewebview2.exe'")
    Write-Host "Issue 210 | WebView children $($views.Count) | $diagnostic"
    foreach ($view in $views) {
        Write-Host "Issue 210 | port flag present $($view.CommandLine.Contains("--remote-debugging-port=$port"))"
    }
    throw 'Timed out waiting for the release WebView2 page.'
}

# Evaluate only the UI operations below. Return pass/fail, never page contents.
function Assert-Interface([string]$stage, [string]$body) {
    $script:seq += 1
    $js = @"
(async () => {
    const find = s => document.querySelector(s);
    async function waitFor(check) {
        for (let i = 0; i < 120; ++i) {
            if (check()) return;
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw Error('timeout');
    }
    const ready = () => find('main.workspace[aria-busy=false]');
    function matches(provider, saved) {
        const field = find('#'+provider+'Key');
        const status = find('#'+provider+'-connection');
        const remove = find('[data-action=remove-key][data-provider='+provider+']');
        return field && field.value === '' && /^•+$/.test(field.placeholder) === saved &&
               !!remove === saved && status && status.getAttribute('role') === 'status' &&
               !status.textContent.trim();
    }
    $body
    return !find('[role=alert]') && !!ready();
})()
"@
    $request = @{id=$seq; method='Runtime.evaluate'; params=@{
        expression=$js; awaitPromise=$true; returnByValue=$true
    }} | ConvertTo-Json -Depth 4 -Compress
    $bytes = [ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($request))
    $token = $deadlineToken.Token
    $socket.SendAsync($bytes, [Net.WebSockets.WebSocketMessageType]::Text, $true, $token).GetAwaiter().GetResult() | Out-Null
    $buffer = [ArraySegment[byte]]::new([byte[]]::new(65536))
    do {
        $frame = $socket.ReceiveAsync($buffer, $token).GetAwaiter().GetResult()
        if (!$frame.EndOfMessage -or !$frame.Count) { throw "$stage bad WebView2 response." }
        $response = [Text.Encoding]::UTF8.GetString($buffer.Array, 0, $frame.Count) | ConvertFrom-Json -AsHashtable
    } while ($response['id'] -ne $seq)
    if ($response['error'] -or $response.result['exceptionDetails'] -or $response.result.result.value -ne $true) {
        throw "$stage failed in Settings."
    }
    Write-Host "Issue 210 | $stage | UI passed"
}

function Save-Dummy([string]$provider) {
    Assert-Interface "save $provider" @"
    const input = find('#${provider}Key');
    input.value = Array.from(crypto.getRandomValues(new Uint32Array(5))).join('-');
    input.dispatchEvent(new Event('input', {bubbles: true}));
    await waitFor(() => matches('$provider', true));
"@
}

function Remove-Dummy([string]$provider) {
    Assert-Interface "delete $provider" @"
    find('[data-action=remove-key][data-provider=$provider]').click();
    await waitFor(() => matches('$provider', false));
"@
}

$seq = 0
$null = Assert-Store 'before launch' $false $false
for ($launch = 0; $launch -lt 4; $launch++) {
    $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = $listener.LocalEndpoint.Port
    $listener.Stop()
    $deadlineToken = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(60))
    $socket = $null
    $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $dir 'webview'
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port"
    try {
        $process = Start-Process -FilePath $exe -WorkingDirectory $dir -WindowStyle Hidden -PassThru
    } finally {
        $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
        $env:WEBVIEW2_USER_DATA_FOLDER = $null
    }
    try {
        Write-Host "Issue 210 | launch $launch | PID $($process.Id)"
        $socket = Connect-Pairrank $process $port
        $b = $launch -eq 1
        $o = $launch -in 1,2
        $expected = @($b, $o) | ConvertTo-Json -Compress
        Assert-Interface "load saved settings after launch $launch (masked brave=$b ollama=$o, unverified)" @"
        await waitFor(() => ready() && find('[data-view=settings]:enabled'));
        find('[data-view=settings]').click();
        await waitFor(() => ready() && find('[data-action=check-search-settings]:enabled'));
        find('[data-action=check-search-settings]').click();
        if (!find('main.workspace[aria-busy=true]')) throw Error('read did not start');
        await waitFor(() => ready() && find('[data-action=check-search-settings]:enabled'));
        const [b, o] = $expected;
        await waitFor(() => matches('brave', b) && matches('ollama', o) && matches('openai', false));
"@
        $state = Assert-Store "loaded $launch" $b $o
        if ($o -and $state[$ollama] -ne $originalOllama) { throw 'Ollama was modified.' }
        switch ($launch) {
            0 {
                Save-Dummy 'brave'
                $null = Assert-Store 'Brave saved' $true $false
                Save-Dummy 'ollama'
                $state = Assert-Store 'both saved' $true $true
                $originalOllama = $state[$ollama]
                foreach ($i in 1,2) {
                    $previous = $state[$brave]
                    Save-Dummy 'brave'
                    $state = Assert-Store "Brave replacement $i" $true $true
                    if ($state[$brave] -le $previous -or $state[$ollama] -ne $originalOllama) {
                        throw 'Expected only Brave to have a newer modification time.'
                    }
                }
            }
            1 {
                Remove-Dummy 'brave'
                $null = Assert-Store 'Brave removed' $false $true
            }
            2 {
                Remove-Dummy 'ollama'
                $null = Assert-Store 'Ollama removed' $false $false
            }
        }
    } finally {
        if ($socket) { $socket.Dispose() }
        $deadlineToken.Dispose()
        if (!$process.HasExited) {
            if (!$process.CloseMainWindow() -or !$process.WaitForExit(5000)) {
                Stop-Process -InputObject $process -Force
                $process.WaitForExit()
            }
        }
        $process.Dispose()
        Start-Sleep -Seconds 2
    }
}
$null = Assert-Store 'after final exit' $false $false
# Preserve the clean starting condition of the subsequent distribution smoke test.
$createdProfile = Join-Path $env:LOCALAPPDATA $service
if (Test-Path -LiteralPath $createdProfile) {
    $profilePath = (Resolve-Path -LiteralPath $createdProfile).Path
    if ($profilePath -ne (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'dev.mizu.mizu-pairrank')) {
        throw 'Unrecognized test profile directory.'
    }
    Rename-Item -LiteralPath $profilePath -NewName 'dev.mizu.mizu-pairrank-acceptance-210'
}
Write-Host 'Issue 210 | PASS'
