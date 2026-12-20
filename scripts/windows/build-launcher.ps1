# Builds Expenses.exe: double-click it to open the Expenses app like a desktop app.
#
#   powershell -ExecutionPolicy Bypass -File scripts\windows\build-launcher.ps1              # build only
#   powershell -ExecutionPolicy Bypass -File scripts\windows\build-launcher.ps1 -Shortcuts   # also add shortcuts
#
# Uses the C# compiler that ships with Windows (.NET Framework 4), so nothing is downloaded.
# The result is Expenses.exe in the project folder (it must stay there: it starts the app from it).
# -Shortcuts adds "Expenses" to your desktop and Start menu, and "Stop Expenses" to the Start menu.

param([switch]$Shortcuts)
$ErrorActionPreference = "Stop"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$source = Join-Path $PSScriptRoot "launcher\Expenses.cs"
$icon = Join-Path $root "static\icons\expenses.ico"
$exe = Join-Path $root "Expenses.exe"

$csc = @(
    (Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
    (Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) { throw "The .NET Framework 4 C# compiler (csc.exe) wasn't found. It comes with Windows 10 and 11." }

& $csc /nologo /target:winexe /optimize+ /platform:anycpu "/out:$exe" "/win32icon:$icon" /reference:System.Windows.Forms.dll $source
if ($LASTEXITCODE -ne 0) { throw "Compiling Expenses.exe failed (see the messages above)." }
Write-Host "Built $exe"

if ($Shortcuts) {
    $shell = New-Object -ComObject WScript.Shell
    function New-Shortcut($path, $arguments, $description) {
        $link = $shell.CreateShortcut($path)
        $link.TargetPath = $exe
        $link.Arguments = $arguments
        $link.WorkingDirectory = $root
        $link.IconLocation = "$exe,0"
        $link.Description = $description
        $link.Save()
        Write-Host "Shortcut: $path"
    }
    $programs = [Environment]::GetFolderPath("Programs")
    New-Shortcut (Join-Path ([Environment]::GetFolderPath("Desktop")) "Expenses.lnk") "" "Open the Expenses app"
    New-Shortcut (Join-Path $programs "Expenses.lnk") "" "Open the Expenses app"
    New-Shortcut (Join-Path $programs "Stop Expenses.lnk") "--stop" "Stop the Expenses app running in the background"
}
