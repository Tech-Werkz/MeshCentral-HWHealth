/**
 * @description MeshCentral HW Health Plugin - Agent Side
 * @note Runs in MeshCore (duktape) - ES5 compliant. All code and comments in English.
 */

"use strict";

var mesh;
var obj = this;

// Guards against overlapping scans on this agent (auto-expires so it can never get stuck)
var scanBusy = false;
var scanStart = 0;

// Optional integrity pin for the HDSentinel download: the SHA-256 (64 hex characters) of the hdsentinel_pro_portable.zip
// you have vetted. Leave it empty to accept whatever the vendor serves. When set, a download with another hash is deleted and not run.
var HDS_ZIP_SHA256 = '';

/** Escapes a value for use inside a single-quoted PowerShell string */
function psq(v) {
    return String(v).replace(/'/g, "''");
}

/** C:\Program Files\SIDC (administrator-only: standard users cannot create, replace or swap files here) */
function sidcDir() {
    return (process.env['SystemDrive'] || 'C:') + '\\Program Files\\SIDC';
}

/**
 * Folder for the temporary script and the battery report. A service running as SYSTEM must not use the shared
 * Windows temp folder for this: any local user can create files there under names this plugin uses, and could
 * swap a script before PowerShell reads it or turn a delete into a delete of another file.
 * Falls back to TEMP only if the private folder cannot be created (an agent that is not an administrator,
 * where TEMP is that user's own).
 */
function workDir() {
    try {
        var fs = require('fs');
        var base = sidcDir();
        var dir = base + '\\hwhealth_run';
        if (!fs.existsSync(base)) { fs.mkdirSync(base); }
        if (!fs.existsSync(dir)) { fs.mkdirSync(dir); }
        return dir;
    } catch (e) {
        return process.env['TEMP'];
    }
}

/**
 * Main consoleaction handler.
 * Only requests that the MeshCentral server sent after its own HW Health permission check are accepted.
 * Everything else reaches this function with a user behind it and did not pass that check:
 *  - typed in the device console: the arguments carry the parsed command line (args['_'])
 *  - routed straight from a browser: the server adds the user's rights / user id to the message
 *  - sent through a tunnel: there is no control channel to the server to answer on
 */
function consoleaction(args, rights, sessionid, parent) {
    if (args == null) { return; }
    if (typeof args['_'] !== 'undefined') { return 'HW Health cannot be used from the console.'; }
    if (rights != null || args.rights != null || args.userid != null || args.username != null || args.fromSessionid != null) { return; }
    if (parent == null || typeof parent.SendCommand !== 'function') { return; }
    if (args.pluginaction !== 'getHealth') { return; }
    if (typeof args.sessionid !== 'string' || typeof args.nodeid !== 'string' || args.sessionid.length > 256 || args.nodeid.length > 256) { return; }

    mesh = parent;
    doGetHealth(args.sessionid, args.nodeid);
}

/**
 * Executes a PowerShell script synchronously using waitExit().
 * The script is written to a temp .ps1 file and run from there, because very long
 * -Command strings (about 4 KB and up) get corrupted by the MeshAgent command line handling.
 */
function runPowerShell(command, callback) {
    var Xerr = null;
    var Xstdout = null;
    var Xstderr = null;
    var tmpFile = null;
    var fs = null;

    try {
        var psArgs = null;
        try {
            fs = require('fs');
            tmpFile = workDir() + '\\hwhealth_' + Date.now() + '_' + Math.floor(Math.random() * 1000000000) + '.ps1';
            fs.writeFileSync(tmpFile, command);
            // -Command with the script path in single quotes, not -File: the MeshAgent does not quote its arguments, so a path
            // with a space (C:\Program Files\...) is cut at the space by -File, while PowerShell joins what follows -Command back together.
            psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', "& '" + psq(tmpFile) + "'"];
        } catch (e) {
            tmpFile = null;
            if (command.length > 3500) {
                callback('Could not write the temporary script file: ' + e, null, null);
                return;
            }
            psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command];
        }

        // Execute Windows PowerShell.
        var child = require('child_process').execFile(
            process.env['windir'] + '\\system32\\WindowsPowerShell\\v1.0\\powershell.exe',
            psArgs,
            { cwd: process.env['windir'] },
            function(err, stdout, stderr) {
                Xerr = err;
                Xstdout = stdout;
                Xstderr = stderr;
            }
        );

        // Capture PowerShell output.
        child.stdout.str = '';
        child.stdout.on('data', function (chunk) { this.str += chunk.toString(); });
        try { child.stderr.str = ''; child.stderr.on('data', function (chunk) { this.str += chunk.toString(); }); } catch (e) {}

        // Wait for the command to finish.
        child.waitExit();

        Xstdout = child.stdout.str.trim();
        try { if (child.stderr && child.stderr.str) { Xstderr = child.stderr.str.trim(); } } catch (e) {}
        try { if (tmpFile) { fs.unlinkSync(tmpFile); } } catch (e) {}
        callback(Xerr, Xstdout, Xstderr);
    } catch (e) {
        try { if (tmpFile && fs) { fs.unlinkSync(tmpFile); } } catch (e2) {}
        callback(e, null, null);
    }
}

/**
 * Packages and sends the final result back to the server for routing
 */
function sendResult(action, success, data, message, sessionid, nodeid) {
    // Send the result through MeshCentral.
    mesh.SendCommand({
        action: 'plugin',
        plugin: 'hwhealth',
        pluginaction: action,
        success: success,
        data: data,
        message: message,
        sessionid: sessionid,
        nodeid: nodeid
    });
}

/**
 * Battery health from the powercfg battery report. Runs as a separate PowerShell call
 * so a failure here can never break the main hardware report.
 */
function getBatteryHealth(callback) {
    var psBattery =
    "$ErrorActionPreference = 'Stop'; " +
    "$r = @{ batteryHealth = ''; batteryWear = ''; batteryHealthStatus = 'Unknown'; batteryCapacity = '' }; " +
    "$rp = Join-Path '" + psq(workDir()) + "' ('battery-report-' + [guid]::NewGuid().ToString('N') + '.html'); " +
    "try { " +
        "& (Join-Path $env:windir 'System32\\powercfg.exe') /batteryreport /output $rp | Out-Null; " +
        "$bhtml = Get-Content $rp -Raw; " +
        "$dm = [regex]::Match($bhtml, '(?is)DESIGN CAPACITY</span>\\s*</td>\\s*<td[^>]*>\\s*([\\d,]+)\\s*mWh'); " +
        "$fm = [regex]::Match($bhtml, '(?is)FULL CHARGE CAPACITY</span>\\s*</td>\\s*<td[^>]*>\\s*([\\d,]+)\\s*mWh'); " +
        "if ($dm.Success -and $fm.Success) { " +
            "$design = [double]($dm.Groups[1].Value -replace ',', ''); " +
            "$full = [double]($fm.Groups[1].Value -replace ',', ''); " +
            "$h = [math]::Round(($full / $design) * 100, 2); " +
            "$r.batteryHealth = $h.ToString() + '%'; " +
            "$r.batteryWear = [math]::Round(100 - $h, 2).ToString() + '%'; " +
            "$r.batteryCapacity = 'Full ' + $full + ' / Design ' + $design + ' mWh'; " +
            "if ($h -ge 90) { $r.batteryHealthStatus = 'Excellent' } elseif ($h -ge 80) { $r.batteryHealthStatus = 'Good' } elseif ($h -ge 70) { $r.batteryHealthStatus = 'Degraded' } else { $r.batteryHealthStatus = 'Poor' }; " +
        "} else { $r.batteryHealth = 'Unable to extract battery capacity from the report' }; " +
    "} catch { $r.batteryHealth = 'Error: ' + $_.Exception.Message } " +
    "finally { Remove-Item $rp -Force -ErrorAction SilentlyContinue }; " +
    "$r | ConvertTo-Json -Compress";

    runPowerShell(psBattery, function (err, stdout, stderr) {
        var bd = null;
        try {
            // Tolerate stray text around the JSON
            var i = stdout.indexOf('{'), j = stdout.lastIndexOf('}');
            bd = JSON.parse(stdout.substring(i, j + 1));
        } catch (e) {}
        callback(bd);
    });
}

/**
 * Collects hardware telemetry via PowerShell
 */
function doGetHealth(sessionid, nodeid) {
    // This plugin supports Windows only.
    if (process.platform !== 'win32') {
        sendResult('healthError', false, null, 'Platform not supported. Windows only.', sessionid, nodeid);
        return;
    }

    // Block overlapping scans (a stale lock older than 2.5 minutes is ignored)
    if (scanBusy && (Date.now() - scanStart) < 150000) {
        sendResult('healthError', false, null, 'A scan is already running on this device.', sessionid, nodeid);
        return;
    }
    scanBusy = true;
    scanStart = Date.now();

    // Releases the lock and sends the result back
    function finish(action, success, data, message) {
        scanBusy = false;
        sendResult(action, success, data, message, sessionid, nodeid);
    }

    // Build the PowerShell hardware health query.
    var psCommand =
    "$ErrorActionPreference = 'SilentlyContinue'; " +

    // Get basic system information.
    "$cs = Get-CimInstance Win32_ComputerSystem; " +
    "$bios = Get-CimInstance Win32_BIOS; " +
    "$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1; " +
    "$ram = Get-CimInstance Win32_OperatingSystem; " +
    "$batt = Get-CimInstance Win32_Battery | Select-Object -First 1; " +

    // Get CPU temperature from the ACPI thermal zone.
    "$cpuTempRaw = (Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -OperationTimeoutSec 5 | Select-Object -First 1).CurrentTemperature; " +
    "if ($cpuTempRaw) { $cpuTemp = [math]::Round(($cpuTempRaw/10)-273.15, 1).ToString() + ' C' } else { $cpuTemp = 'N/A' }; " +

    // Get battery charge and status (null-safe casts so VMs/odd hardware cannot break the scan).
    "if ($batt) { $status = if ($batt.BatteryStatus -eq 2) { 'Charging' } else { 'Not Charging' }; $battSummary = [string]$batt.EstimatedChargeRemaining + '% (Status: ' + $status + ')' } else { $battSummary = 'No Battery / Desktop' }; " +

    // Calculate memory usage.
    "$memUsed = [math]::Round(($ram.TotalVisibleMemorySize-$ram.FreePhysicalMemory)/1MB, 2).ToString(); " +
    "$memTotal = [math]::Round($ram.TotalVisibleMemorySize/1MB, 2).ToString(); " +

    // Check if Windows requires a reboot.
    "$rebootReq = if (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired') { 'Yes' } else { 'No' }; " +

    // Check BitLocker status on the C: drive.
    "$bl = Get-CimInstance -Namespace root\\CIMv2\\Security\\MicrosoftVolumeEncryption -ClassName Win32_EncryptableVolume -Filter \"DriveLetter='C:'\" -OperationTimeoutSec 10 | Select-Object -First 1; " +
    "$blStatus = if ($bl) { if ($bl.ProtectionStatus -eq 1) { 'Encrypted' } else { 'Not Encrypted / Suspended' } } else { 'Unknown / Off' }; " +

    // Get physical disk information.
    "$disks = Get-PhysicalDisk; " +
    "$diskHealth = if ($disks) { ($disks | ForEach-Object { 'Disk ' + $_.DeviceID + ': ' + $_.FriendlyName + ' | Media Type: ' + $_.MediaType }) -join [Environment]::NewLine } else { 'Unknown' }; " +

    // HDSentinel installation paths.
    "$hdsBasePath = '" + psq(sidcDir()) + "'; " +
    "$hdsPath = Join-Path $hdsBasePath 'hdsentinel_pro_portable'; " +
    "$hdsZip = Join-Path $hdsBasePath 'hdsentinel_pro_portable.zip'; " +
    "$hdsUrl = 'https://www.harddisksentinel.com/hdsentinel_pro_portable.zip'; " +
    "$hdsPin = '" + (/^[0-9a-fA-F]{64}$/.test(HDS_ZIP_SHA256) ? HDS_ZIP_SHA256 : '') + "'; " +
    "$hdsError = $null; " +

    // Download HDSentinel if it is not installed, but never block the full scan for it.
    "if (-not (Test-Path $hdsPath)) { " +
        "try { " +
            "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; " +
            "if (-not (Test-Path $hdsBasePath)) { New-Item -ItemType Directory -Path $hdsBasePath -Force | Out-Null }; " +
            "Invoke-WebRequest -Uri $hdsUrl -OutFile $hdsZip -UseBasicParsing -ErrorAction Stop; " +
            // Optional pin: a download that does not match is deleted and never run.
            "if ($hdsPin -and ((Get-FileHash -Path $hdsZip -Algorithm SHA256).Hash -ne $hdsPin)) { Remove-Item $hdsZip -Force; throw 'the download does not match the pinned SHA-256' }; " +
            "if (Test-Path $hdsZip) { " +
                "Expand-Archive -Path $hdsZip -DestinationPath $hdsPath -Force; " +
                "Remove-Item $hdsZip -Force; " +
            "}; " +
        "} catch { $hdsError = $_.Exception.Message } " +
    "}; " +

    // Kill a leftover HDSentinel process of this plugin's own copy (a previous run), so it cannot lock or rewrite the report.
    // Only processes started from that folder: an installed Hard Disk Sentinel on the machine is left alone.
    "$killHds = { Get-Process -Name HDSentinel -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path.StartsWith($hdsPath, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue }; " +
    "& $killHds; " +

    // Generate a new HDSentinel report, but time out after a short wait so a broken install cannot stall the whole scan.
    "$hdsExe = Join-Path $hdsPath 'HDSentinel.exe'; " +
    "$hdsDataFolder = Join-Path $hdsPath 'HDSDATA'; " +
    "if (Test-Path $hdsDataFolder) { Remove-Item -Path $hdsDataFolder -Recurse -Force -ErrorAction SilentlyContinue }; " +
    "$hdsReport = $null; " +
    "if (Test-Path $hdsExe) { " +
        "try { " +
            // Start-Process does not wait for HDSentinel to exit (piping it to Out-Null made PowerShell wait for it).
            "Start-Process -FilePath $hdsExe -ArgumentList '/REPORT' -WindowStyle Hidden | Out-Null; " +
            "$timeout = (Get-Date).AddSeconds(25); " +
            "while (-not $hdsReport -and (Get-Date) -lt $timeout) { " +
                "$hdsReport = Get-ChildItem -Path $hdsDataFolder -Filter '*PRO_report.txt' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1; " +
                "if (-not $hdsReport) { Start-Sleep -Milliseconds 500 } " +
            "}; " +
            // Give the file a moment to finish writing, then re-read it.
            "if ($hdsReport) { Start-Sleep -Milliseconds 800; $hdsReport = Get-ChildItem -Path $hdsDataFolder -Filter '*PRO_report.txt' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 1 } " +
        "} catch { $hdsReport = $null }; " +
        // Always stop HDSentinel afterwards so it never lingers.
        "& $killHds " +
    "}; " +

    // Read the important HDSentinel report lines.
    "$hdsSummary = if ($hdsReport) { (Get-Content -Path $hdsReport.FullName | Select-String 'Physical Disk|Hard Disk Serial Number|Health') -join [Environment]::NewLine } elseif ($hdsError) { 'HDSentinel not available: ' + $hdsError } else { 'HDSentinel report not found' }; " +

    // Prepare the final result object (null-safe casts for values that can be empty).
    "$result = @{ " +
    "computerName = $cs.Name; " +
    "manufacturer = $cs.Manufacturer; " +
    "model = $cs.Model; " +
    "serialNumber = $bios.SerialNumber; " +
    "biosVersion = $bios.SMBIOSBIOSVersion; " +
    "cpuName = $cpu.Name; " +
    "cpuLoad = [string]$cpu.LoadPercentage + '%'; " +
    "cpuTemp = $cpuTemp; " +
    "memorySummary = $memUsed + ' GB Used / ' + $memTotal + ' GB Total'; " +
    "batterySummary = $battSummary; " +
    "pendingReboot = $rebootReq; " +
    "bitlockerStatus = $blStatus; " +
    "diskHealth = $diskHealth; " +
    "hdsentinel = $hdsSummary; " +
    "collectedAt = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') " +
    "}; " +

    // Convert the result to compact JSON.
    "$result | ConvertTo-Json -Compress";

    // Run PowerShell and process the result.
    try {
        runPowerShell(psCommand, function(err, stdout, stderr) {
            var data = null;
            var isSuccess = false;

            if (stdout && stdout.length > 0) {
                try {
                    // Parse the PowerShell JSON response (tolerate stray text around the JSON).
                    var i = stdout.indexOf('{'), j = stdout.lastIndexOf('}');
                    data = JSON.parse(stdout.substring(i, j + 1));
                    isSuccess = true;
                } catch (e) {
                    // JSON parsing failed.
                }
            }

            if (isSuccess) {
                // Laptops only: add battery health, then send. Any failure here is non-fatal.
                if (data.batterySummary && String(data.batterySummary).indexOf('No Battery') !== 0) {
                    getBatteryHealth(function (bd) {
                        if (bd) {
                            data.batteryHealth = bd.batteryHealth;
                            data.batteryWear = bd.batteryWear;
                            data.batteryHealthStatus = bd.batteryHealthStatus;
                            data.batteryCapacity = bd.batteryCapacity;
                        }
                        finish('healthData', true, data, null);
                    });
                } else {
                    finish('healthData', true, data, null);
                }
            } else {
                // Build an error message.
                var errorDetails = 'PowerShell Execution Failed. ';
                if (err) errorDetails += 'Exit Code: ' + err + ' | ';
                if (stderr) errorDetails += 'StdErr: ' + stderr + ' | ';
                if (stdout) errorDetails += 'StdOut: ' + stdout;

                // Send the error back to the server (kept short).
                finish('healthError', false, null, errorDetails.substring(0, 1500));
            }
        });
    } catch (ex) {
        // Never leave the lock held or the UI waiting if something unexpected throws.
        finish('healthError', false, null, 'Unexpected agent error: ' + ex);
    }
}

// Expose the plugin action to MeshCore.
module.exports = { consoleaction: consoleaction };