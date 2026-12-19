param(
  [ValidateSet('list', 'bridge')]
  [string]$Action = 'list',
  [string]$Port = '',
  [int]$Baud = 115200
)

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8

if ($Action -eq 'list') {
  $ports = [System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object -Unique
  if (-not $ports) { Write-Output '[]'; exit 0 }
  $json = ($ports | ForEach-Object { '"' + ($_ -replace '\\', '\\' -replace '"', '\"') + '"' }) -join ','
  Write-Output "[$json]"
  exit 0
}

if (-not $Port) {
  [Console]::Error.WriteLine('Thieu tham so -Port (vd: COM3)')
  exit 2
}

$sp = New-Object System.IO.Ports.SerialPort $Port, $Baud, 'None', 8, 'One'
$sp.Encoding = [System.Text.Encoding]::UTF8
$sp.NewLine = "`n"
$sp.DtrEnable = $false
$sp.RtsEnable = $false
$sp.ReadTimeout = 50
$sp.WriteTimeout = 1000

try {
  $sp.Open()
  Write-Output ('@USB_OPEN ' + $Port + ' ' + $Baud)
  [Console]::Out.Flush()

  $rxBuf = ''
  $stdinTask = [Console]::In.ReadLineAsync()
  while ($sp.IsOpen) {
    # Doc khong chan bang ReadExisting() de tranh TimeoutException lam ngat dong
    if ($sp.BytesToRead -gt 0) {
      $rxBuf += $sp.ReadExisting()
      while ($true) {
        $idx = $rxBuf.IndexOf("`n")
        if ($idx -lt 0) { break }
        $line = $rxBuf.Substring(0, $idx).TrimEnd("`r")
        $rxBuf = $rxBuf.Substring($idx + 1)
        if ($line.Length -gt 0) {
          Write-Output $line
          [Console]::Out.Flush()
        }
      }
    }

    # Gui lenh tu Node.js xuong USB Serial
    if ($stdinTask.IsCompleted) {
      $cmd = $stdinTask.Result
      if ($null -eq $cmd) { break }
      if ($cmd.Length -gt 0) {
        $sp.WriteLine($cmd)
      }
      $stdinTask = [Console]::In.ReadLineAsync()
    }

    Start-Sleep -Milliseconds 15
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
} finally {
  if ($sp -and $sp.IsOpen) { $sp.Close() }
  if ($sp) { $sp.Dispose() }
}
