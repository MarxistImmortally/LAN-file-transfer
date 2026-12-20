# 局域网文件共享（Windows / PowerShell 5.1）
# 用法：
#   .\lan-share.ps1                       # 分享默认收件目录
#   .\lan-share.ps1 D:\a.zip D:\照片      # 额外分享指定文件/目录
#   .\lan-share.ps1 -Port 9000 -NoUpload  # 换端口、关闭手机上传
# 参数由下面的 $args 手工解析：经 .cmd / -File 启动时，PowerShell 对剩余位置参数的处理不一致，
# 手工解析才能保证“把多个文件拖到图标上”这种用法稳定可用。
$Path = @()
$Port = 8791
$Dir = $null
$NoUpload = $false
$NoBrowser = $false
$NoFirewall = $false
$Hotspot = $false

$rest = @($args)
for ($i = 0; $i -lt $rest.Count; $i++) {
  $arg = [string]$rest[$i]
  if ($arg -notmatch '^-{1,2}[A-Za-z]') { $Path += $arg; continue }
  switch ($arg.ToLowerInvariant()) {
    '-port' { $i++; $Port = [int]$rest[$i] }
    '-dir' { $i++; $Dir = [string]$rest[$i] }
    '-noupload' { $NoUpload = $true }
    '-nobrowser' { $NoBrowser = $true }
    '-nofirewall' { $NoFirewall = $true }
    '-hotspot' { $Hotspot = $true }
    default { throw "未知参数：$arg（可用：-Port、-Dir、-NoUpload、-NoBrowser、-NoFirewall、-Hotspot）" }
  }
}

$ErrorActionPreference = 'Stop'
$script:RuleName = "LanShare-$Port"

function Write-Step([string]$text) { Write-Host "  $text" -ForegroundColor DarkGray }

function Resolve-Node {
  # 便携版优先使用脚本目录内的 runtime\node.exe，这样复制整个文件夹到其他电脑即可运行。
  $bundled = Join-Path $PSScriptRoot 'runtime\node.exe'
  if (Test-Path -LiteralPath $bundled) { return $bundled }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  foreach ($candidate in @("$env:ProgramFiles\nodejs\node.exe", "$programFilesX86\nodejs\node.exe", "$env:LOCALAPPDATA\Programs\nodejs\node.exe")) {
    if (Test-Path $candidate) { return $candidate }
  }
  throw '未找到 Node.js。请使用免安装压缩包，或安装 Node.js（https://nodejs.org）。'
}
function Resolve-Inbox {
  param([string]$Requested)
  $candidates = @()
  if ($Requested) { $candidates += $Requested }
  if ($env:SHARE_DIR) { $candidates += $env:SHARE_DIR }
  # 默认共享目录：脚本旁边的 files_shared。放进去的文件会被共享，手机上传也落到这里，删除即从该目录删除。
  $candidates += (Join-Path $PSScriptRoot 'files_shared')
  $candidates += (Join-Path $env:USERPROFILE 'DSHShare')
  foreach ($candidate in ($candidates | Select-Object -Unique)) {
    try {
      if (-not (Test-Path $candidate)) { New-Item -ItemType Directory -Force -Path $candidate | Out-Null }
      # 目录存在不等于可写（例如被沙箱或权限限制），实际写一个探针文件确认。
      $probe = Join-Path $candidate ".lan-share-write-test"
      [System.IO.File]::WriteAllText($probe, 'ok')
      Remove-Item $probe -Force -ErrorAction SilentlyContinue
      return (Resolve-Path $candidate).Path
    } catch { continue }
  }
  throw '无法创建可写的分享目录，请用 -Dir 指定一个可写目录。'
}

function Test-PortFree([int]$port) {
  $listener = $null
  try {
    $listener = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Any, $port)
    $listener.Start()
    return $true
  } catch { return $false } finally { if ($listener) { $listener.Stop() } }
}

function Select-Port([int]$preferred) {
  for ($port = $preferred; $port -lt $preferred + 20; $port++) { if (Test-PortFree $port) { return $port } }
  throw "端口 $preferred 起连续 20 个端口都被占用，请用 -Port 指定。"
}

function Test-FirewallRule([int]$port) {
  $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\SharedAccess\Parameters\FirewallPolicy\FirewallRules'
  $rules = Get-ItemProperty $key -ErrorAction SilentlyContinue
  if (-not $rules) { return $false }
  foreach ($property in $rules.PSObject.Properties) {
    $value = [string]$property.Value
    if ($value -match "LPort=$port(\||$)" -and $value -match 'Dir=In' -and $value -match 'Action=Allow' -and $value -match 'Active=TRUE') { return $true }
  }
  return $false
}

function Add-FirewallRule([int]$port) {
  $arguments = "advfirewall firewall add rule name=`"LanShare-$port`" dir=in action=allow protocol=TCP localport=$port profile=any"
  try {
    $proc = Start-Process -FilePath "$env:SystemRoot\System32\netsh.exe" -ArgumentList $arguments -Verb RunAs -PassThru -Wait -WindowStyle Hidden
    return ($proc.ExitCode -eq 0)
  } catch { return $false }
}

function Get-LanEndpoints {
  $skip = 'VMware|VirtualBox|Hyper-V|WSL|TAP-|TAP |TUN|Tailscale|ZeroTier|Bluetooth|Loopback Pseudo|VPN|WireGuard'
  $result = @()
  foreach ($nic in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
    if ($nic.OperationalStatus -ne 'Up') { continue }
    if ($nic.NetworkInterfaceType -eq 'Loopback') { continue }
    if ($nic.Description -match $skip) { continue }
    $properties = $nic.GetIPProperties()
    $gateway = @($properties.GatewayAddresses | Where-Object { $_.Address.AddressFamily -eq 'InterNetwork' -and $_.Address.IPAddressToString -ne '0.0.0.0' }).Count -gt 0
    foreach ($unicast in $properties.UnicastAddresses) {
      if ($unicast.Address.AddressFamily -ne 'InterNetwork') { continue }
      $ip = $unicast.Address.IPAddressToString
      if ($ip -like '127.*' -or $ip -like '169.254.*') { continue }
      $result += [pscustomobject]@{ IP = $ip; Name = $nic.Name; Description = $nic.Description; Gateway = $gateway }
    }
  }
  return $result
}

function Start-MobileHotspot {
  try {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime -ErrorAction Stop
    $null = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager, Windows.Networking.NetworkOperators, ContentType = WindowsRuntime]
    $profile = [Windows.Networking.Connectivity.NetworkInformation]::GetInternetConnectionProfile()
    $manager = [Windows.Networking.NetworkOperators.NetworkOperatorTetheringManager]::CreateFromConnectionProfile($profile)
    if ($manager.TetheringOperationalState -eq 'On') { return $true }
    $operation = $manager.StartTetheringAsync()
    $task = [System.WindowsRuntimeSystemExtensions]::AsTask($operation)
    if (-not $task.Wait(25000)) { return $false }
    Start-Sleep -Seconds 2
    return ($manager.TetheringOperationalState -eq 'On')
  } catch {
    return $false
  }
}

# ---------- 准备 ----------
$node = Resolve-Node
$inbox = Resolve-Inbox -Requested $Dir
$extraPaths = @()
foreach ($item in @($Path)) {
  if ([string]::IsNullOrWhiteSpace($item)) { continue }
  if (-not (Test-Path -LiteralPath $item)) { Write-Host "  跳过不存在的路径：$item" -ForegroundColor Yellow; continue }
  $extraPaths += (Resolve-Path -LiteralPath $item).Path
}

if ($Hotspot) {
  Write-Host '正在尝试开启 Windows 移动热点…' -ForegroundColor Cyan
  if (Start-MobileHotspot) { Write-Host '移动热点已开启，手机连接热点后再访问下面的地址。' -ForegroundColor Green }
  else { Write-Host '移动热点未能自动开启（可能不支持或需要管理员），可在 设置 > 网络和 Internet > 移动热点 手动打开。' -ForegroundColor Yellow }
}

$Port = Select-Port $Port

if (-not $NoFirewall) {
  if (Test-FirewallRule $Port) { Write-Step "防火墙已放行 TCP $Port" }
  else {
    Write-Host "首次在端口 $Port 上分享，正在请求管理员权限放行防火墙…" -ForegroundColor Cyan
    if (Add-FirewallRule $Port) { Write-Step "防火墙已放行 TCP $Port" }
    else { Write-Host '未能自动放行防火墙，其他设备可能无法连接；可用管理员身份执行：' -ForegroundColor Yellow; Write-Host "  netsh advfirewall firewall add rule name=`"LanShare-$Port`" dir=in action=allow protocol=TCP localport=$Port" -ForegroundColor Yellow }
  }
}

# ---------- 地址 ----------
$endpoints = @(Get-LanEndpoints)
$lan = @($endpoints | Where-Object { $_.Gateway })
$others = @($endpoints | Where-Object { -not $_.Gateway })
# 把局域网地址和用途标签传给服务，页面据此生成“手机能打开”的链接并标清该用哪一条。
$hostEntries = @()
foreach ($item in $lan) { $hostEntries += [pscustomobject]@{ host = "$($item.IP):$Port"; label = '手机连同一个 Wi-Fi 时用这个' } }
foreach ($item in $others) {
  $label = if ($item.IP -like '192.168.137.*') { '手机连电脑热点时用这个' } else { '其他网卡' }
  $hostEntries += [pscustomobject]@{ host = "$($item.IP):$Port"; label = $label }
}
$env:SHARE_HOSTS = ($hostEntries | ConvertTo-Json -Compress)

# ---------- 启动服务 ----------
$env:SHARE_PORT = [string]$Port
$env:SHARE_DIR = $inbox
if ($NoUpload) { $env:SHARE_UPLOAD = '0'; $env:SHARE_DELETE = '0' } else { $env:SHARE_UPLOAD = '1'; $env:SHARE_DELETE = '1' }
$serverPath = Join-Path $PSScriptRoot 'server.mjs'
$extrasFile = Join-Path ([System.IO.Path]::GetTempPath()) "lan-share-extras-$Port.txt"
[System.IO.File]::WriteAllText($extrasFile, ($extraPaths -join "`r`n"), (New-Object System.Text.UTF8Encoding($false)))
$env:SHARE_EXTRAS = $extrasFile
$process = Start-Process -FilePath $node -ArgumentList "`"$serverPath`"" -WorkingDirectory $PSScriptRoot -NoNewWindow -PassThru

$ready = $false
for ($i = 0; $i -lt 100; $i++) {
  Start-Sleep -Milliseconds 100
  try {
    $response = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/health" -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
    if ($response.StatusCode -eq 200) { $ready = $true; break }
  } catch { }
  if ($process.HasExited) { break }
}
if (-not $ready) {
  if (-not $process.HasExited) { $process.Kill() }
  throw "共享服务启动失败（端口 $Port）。"
}

Write-Host ''
Write-Host '=================================================================' -ForegroundColor DarkCyan
Write-Host ' 局域网文件共享已启动' -ForegroundColor Green
Write-Host '=================================================================' -ForegroundColor DarkCyan
Write-Host " 分享目录：$inbox"
Write-Host '   （把文件复制进这个目录即可被共享；手机上传的文件也存到这里；页面上删除就是删除该目录里的文件）' -ForegroundColor DarkGray
if ($extraPaths.Count -gt 0) {
  Write-Host " 额外共享：$($extraPaths.Count) 项"
  foreach ($item in $extraPaths) { Write-Host "   - $item" -ForegroundColor DarkGray }
}
Write-Host " 上传：$(if ($NoUpload) { '已关闭' } else { '已开启（手机可把文件传到分享目录）' })"
Write-Host ''
Write-Host ' 在同一个 Wi-Fi 下的手机 / 平板 / 电脑上打开：' -ForegroundColor Cyan
if ($lan.Count -eq 0) { Write-Host '   ⚠ 没找到带默认网关的局域网地址，检查是否已连上 Wi-Fi，或加 -Hotspot 参数。' -ForegroundColor Yellow }
foreach ($item in $lan) { Write-Host ("   http://{0}:{1}/   手机连同一个 Wi-Fi 时用这个" -f $item.IP, $Port) -ForegroundColor White }
foreach ($item in $others) {
  $purpose = if ($item.IP -like '192.168.137.*') { '手机连电脑热点时用这个' } else { $item.Description }
  Write-Host ("   http://{0}:{1}/   {2}" -f $item.IP, $Port, $purpose) -ForegroundColor DarkGray
}
Write-Host ''
Write-Host ' 本机浏览：' -NoNewline; Write-Host "http://127.0.0.1:$Port/" -ForegroundColor DarkGray
Write-Host ' 把文件拖到本窗口外的分享目录，或用“发送到”把文件作为参数传进来即可共享。' -ForegroundColor DarkGray
Write-Host ' 按 Ctrl+C 停止共享。' -ForegroundColor DarkGray
Write-Host '=================================================================' -ForegroundColor DarkCyan
Write-Host ''

# 优先用局域网地址打开本机页面：这样页面上“复制链接”得到的就是手机能打开的地址。
if (-not $NoBrowser) {
  $browseUrl = if ($lan.Count -gt 0) { "http://$($lan[0].IP):$Port/" } else { "http://127.0.0.1:$Port/" }
  Start-Process $browseUrl | Out-Null
}

try {
  $process.WaitForExit()
} finally {
  if (-not $process.HasExited) { try { $process.Kill() } catch { } }
  Write-Host ''
  Write-Host '共享已停止。' -ForegroundColor DarkGray
}
