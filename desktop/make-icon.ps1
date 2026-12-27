Add-Type -AssemblyName System.Drawing

$param_out = $args[0]
if (-not $param_out) {
  $param_out = Join-Path $PSScriptRoot "aero-network.ico"
}
$rootDir = Split-Path -Parent $PSScriptRoot
$publicDir = Join-Path $rootDir "public"

function New-AeroPngBytes([int]$size) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)

  $pad = [float]([Math]::Max(0.5, $size * 0.04))
  $rectSize = [float]($size - $pad * 2)
  $r = [float]([Math]::Max(2.0, $size * 0.22))
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $path.AddArc($pad, $pad, $d, $d, 180, 90)
  $path.AddArc($pad + $rectSize - $d, $pad, $d, $d, 270, 90)
  $path.AddArc($pad + $rectSize - $d, $pad + $rectSize - $d, $d, $d, 0, 90)
  $path.AddArc($pad, $pad + $rectSize - $d, $d, $d, 90, 90)
  $path.CloseFigure()

  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 11, 15, 23))
  $g.FillPath($bgBrush, $path)

  if ($size -ge 32) {
    $borderPen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 38, 49, 67), [Math]::Max(1.0, $size * 0.032))
    $g.DrawPath($borderPen, $path)
    $borderPen.Dispose()
  }

  $strokeW = if ($size -le 24) { [Math]::Max(1.8, $size * 0.11) } else { [Math]::Max(2.0, $size * 0.078) }

  $penBlue = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 10, 132, 255), $strokeW)
  $penBlue.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $penBlue.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawArc($penBlue, [float]($size * 0.16), [float]($size * 0.25), [float]($size * 0.68), [float]($size * 0.68), 222, 96)

  $penGreen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 74, 222, 128), $strokeW)
  $penGreen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $penGreen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawArc($penGreen, [float]($size * 0.29), [float]($size * 0.40), [float]($size * 0.42), [float]($size * 0.42), 222, 96)

  $dotR = [float]([Math]::Max(1.5, $size * 0.088))
  $dotBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 74, 222, 128))
  $g.FillEllipse($dotBrush, [float]($size * 0.5 - $dotR), [float]($size * 0.69 - $dotR), $dotR * 2, $dotR * 2)

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $bytes = $ms.ToArray()

  $ms.Dispose()
  $g.Dispose()
  $bmp.Dispose()
  $bgBrush.Dispose()
  $penBlue.Dispose()
  $penGreen.Dispose()
  $dotBrush.Dispose()
  $path.Dispose()
  return ,$bytes
}

# Full Windows multi-resolution icon: 16, 24, 32, 48, 64, 128, 256 px (PRD §5.5)
$sizes = @(16, 24, 32, 48, 64, 128, 256)
$pngList = @()
foreach ($s in $sizes) {
  $pngList += ,(New-AeroPngBytes -size $s)
}

$fs = [System.IO.File]::Create($param_out)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)
$bw.Write([UInt16]1)
$bw.Write([UInt16]$sizes.Count)

$offset = 6 + (16 * $sizes.Count)
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $w = $sizes[$i]
  $data = $pngList[$i]
  $dimByte = if ($w -ge 256) { [Byte]0 } else { [Byte]$w }
  $bw.Write($dimByte)
  $bw.Write($dimByte)
  $bw.Write([Byte]0)
  $bw.Write([Byte]0)
  $bw.Write([UInt16]1)
  $bw.Write([UInt16]32)
  $bw.Write([UInt32]$data.Length)
  $bw.Write([UInt32]$offset)
  $offset += $data.Length
}
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $bw.Write($pngList[$i])
}
$bw.Flush()
$bw.Close()
$fs.Close()
Write-Output ("Generated multi-res ICO (16..256px): " + $param_out)

# Also generate PNG PWA / iOS touch icons (180, 192, 512)
if (Test-Path $publicDir) {
  foreach ($pSize in @(180, 192, 512)) {
    $pngBytes = New-AeroPngBytes -size $pSize
    $pOut = Join-Path $publicDir ("icon-" + $pSize + ".png")
    [System.IO.File]::WriteAllBytes($pOut, $pngBytes)
  }
  Write-Output "Generated PWA PNG icons: icon-180.png, icon-192.png, icon-512.png"
}
