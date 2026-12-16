using namespace System.Windows.Automation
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

# Drive the packaged app using Windows UI Automation. Only inspect its own window.
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
function Get-Controls([string]$kind) {
    $condition = [PropertyCondition]::new([AutomationElement]::ControlTypeProperty, [ControlType]::$kind)
    $window.FindAll([TreeScope]::Descendants, $condition)
}

function Get-Buttons([string]$pattern) {
    Get-Controls Button | Where-Object { $_.Current.Name -match $pattern }
}

function Wait-ForControl([string]$label, [scriptblock]$query) {
    $end = [DateTime]::UtcNow.AddSeconds(20)
    while ([DateTime]::UtcNow -lt $end) {
        if ($process.HasExited) { throw 'Application exited unexpectedly.' }
        Start-Sleep -Milliseconds 350
        try {
            $element = & $query
            if ($element) { return $element }
        } catch [ElementNotAvailableException] { continue }
    }
    if ($window) {
        Write-Host "Issue 210 | buttons $(@(Get-Controls Button).Count) | edits $(@(Get-Controls Edit).Count) | password fields $(@(Get-Fields).Count)"
    }
    throw "Timed out waiting for $label."
}

function Get-Fields {
    Get-Controls Edit | Where-Object { $_.Current.IsPassword }
}

$readPattern = '^(保存済みの設定を読み込む|Load saved settings)$'
$removePattern = '^(キーを削除|Delete key)$'
$testPattern = '^(疎通テスト|Test connection)$'
function Invoke-Control([string]$pattern) {
    $button = Wait-ForControl $pattern {
        Get-Buttons $pattern | Where-Object { $_.Current.IsEnabled } | Select-Object -First 1
    }
    $button.GetCurrentPattern([InvokePattern]::Pattern).Invoke()
    Start-Sleep -Milliseconds 800
}

function Assert-Settings([bool]$b, [bool]$o) {
    $null = Wait-ForControl 'loaded settings' {
        $buttons = @(Get-Buttons $testPattern)
        $fields = @(Get-Fields)
        $remove = @(Get-Buttons $removePattern)
        $read = @(Get-Buttons $readPattern)
        if ($fields.Count -ne 3 -or $buttons.Count -ne 3 -or $read.Count -ne 1 -or !$read[0].Current.IsEnabled) { return }
        if ($buttons[0].Current.IsEnabled -ne $b -or $buttons[1].Current.IsEnabled -ne $o -or $buttons[2].Current.IsEnabled) { return }
        if ($remove.Count -ne ([int]$b + [int]$o)) { return }
        if (@(Get-Controls Text | Where-Object { $_.Current.Name -match '^(接続できました|Connection successful)$' }).Count) {
            throw 'Unexpected verified provider.'
        }
        return $true
    }
    $fields = @(Get-Fields)
    foreach ($i in 0,1) {
        $saved = @($b,$o)[$i]
        $placeholder = $fields[$i].Current.HelpText
        if ($placeholder -match '^(•+|APIキーを入力|Enter an API key)$' -and ($placeholder -match '^•+$') -ne $saved) {
            throw 'Unexpected password placeholder.'
        }
    }
    Write-Host "Issue 210 | settings loaded | password fields | Brave=$b Ollama=$o | unverified"
}

function Save-Dummy([string]$provider) {
    $i = if ($provider -eq 'brave') { 0 } else { 1 }
    $fields = @(Get-Fields)
    if ($fields.Count -ne 3) { throw 'Expected three password fields.' }
    $fields[$i].GetCurrentPattern([ValuePattern]::Pattern).SetValue([Guid]::NewGuid().ToString('N'))
    Start-Sleep -Milliseconds 1800
}

function Remove-Dummy([string]$provider) {
    $expected = if ($provider -eq 'brave') { 2 } else { 1 }
    if (@(Get-Buttons $removePattern).Count -ne $expected) { throw 'Unexpected removal controls.' }
    # After Brave is removed only Ollama has a removal button.
    Invoke-Control $removePattern
    Start-Sleep -Milliseconds 800
}

$null = Assert-Store 'before launch' $false $false
for ($launch = 0; $launch -lt 4; $launch++) {
    $window = $null
    $process = Start-Process -FilePath $exe -WorkingDirectory $dir -WindowStyle Hidden -PassThru
    try {
        Write-Host "Issue 210 | launch $launch | PID $($process.Id)"
        $condition = [PropertyCondition]::new([AutomationElement]::ProcessIdProperty, $process.Id)
        $window = Wait-ForControl 'app window' {
            [AutomationElement]::RootElement.FindFirst([TreeScope]::Children, $condition)
        }
        Invoke-Control '^(設定|Settings)$'
        Invoke-Control $readPattern
        $b = $launch -eq 1
        $o = $launch -in 1,2
        Assert-Settings $b $o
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
