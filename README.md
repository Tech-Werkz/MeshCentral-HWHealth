# MeshCentral Hardware Health Plugin (HW Health)

A powerful, real-time diagnostic plugin for MeshCentral that provides advanced hardware telemetry and system health data directly from the MeshAgent. 

Unlike the built-in static inventory of MeshCentral, **HW Health** pulls live data synchronously from the endpoint. This gives IT Administrators and Technicians an instant snapshot of the machine's actual health status without taking remote control or disturbing the user.

## Features

The plugin injects a dedicated **HW Health** tab into the device panel. With a single click, it executes a background PowerShell script on the remote agent to retrieve:

* **Real-time CPU Telemetry:** CPU Name, Current Load (%), and Live Temperature.
* **Memory Diagnostics:** Exact Used vs. Total RAM (GB).
* **Storage Health:**
      S.M.A.R.T Health Status of the primary drive (Healthy / Warning / Unhealthy).
      Show Health percentage via 3rd party HardDisk Sentinel
* **Advanced Battery Info:** Real-time charging status, estimated charge remaining, and battery health on laptops.
* **Security & Compliance:** Live status of BitLocker encryption on the `C:` drive (Encrypted vs. Suspended/Off).
* **System State:** Instant detection of **Pending Reboots** (crucial for troubleshooting stuck Windows Updates or installations).
* **System Identifiers:** Manufacturer, Model, Serial Number, and BIOS Version.
* **Dark Mode Support:** The UI is fully responsive and automatically adapts to MeshCentral's native Light and Dark themes.

## Requirements

* **MeshCentral Server:** Version 1.1.54 or higher is recommended.
* **Endpoints:** * Windows OS only (Windows 10 / Windows 11 / Windows Server 2016+).
  * PowerShell 5.1 or newer must be available on the endpoint.

## Installation

Pre-requisite: First, make sure you have plugins enabled for your MeshCentral installation:
```
"plugins": {
     "enabled": true
},
```
Restart your MeshCentral server after making this change.

1. Log in to your MeshCentral server as an Administrator.
2. Navigate to **My Server** -> **Plugins**.
3. Click the **Download Plugin** button.
4. Paste the raw URL of the `config.json` file from this repository:

    [https://raw.githubusercontent.com/Tech-Werkz/MeshCentral-HWHealth/refs/heads/main/config.json](https://raw.githubusercontent.com/Tech-Werkz/MeshCentral-HWHealth/refs/heads/main/config.json)

5. Click **OK** to install.
6. Make sure the plugin is enabled (Green checkmark under the "Status" column).
7. **Important Server Restart:** You must restart the MeshCentral service to load the new UI components. Connect via SSH or terminal to your server and run:

    systemctl restart meshcentral

## Usage

1. Open the MeshCentral web interface.
2. Navigate to any online Windows device.
3. Click on the newly added **HW Health** tab.
4. Click **Refresh Hardware Data**.
5. The request is sent to the MeshAgent, and the live results will populate within 3-15 seconds.

## Access Control (v1.1.0 and newer)

**Default: nobody has access.** The plugin registers one permission with MeshCentral's own plugin permission system, and its default is `denied`. After installing or updating to v1.1.0 or newer, **no user can see or use the HW Health tab until an administrator grants the permission**. Existing users must be granted access.

| Permission | What it allows |
|---|---|
| `HW Health: view the tab and run hardware scans` (`runScan`) | Open the HW Health tab on a device and run a live hardware scan on it. |

How to grant it: open MeshCentral's permissions dialog for the plugin and set the permission to *Allowed* at the level you want. The most specific level wins: **device, then device group, then global, then the default (denied)**. "Inherited" passes the decision to the next level. A user also needs normal MeshCentral rights on the device; the plugin permission alone is not enough.

There is nothing else to grant: the plugin has no settings, no admin page and keeps no data on the server, so *view* and *run* are one permission. **Managing** the plugin (installing, enabling, disabling, updating or removing it, and editing its permissions) is restricted by MeshCentral itself to full administrators.

What is enforced:

* **On the server:** every request from a browser is checked before anything is sent to an agent: the device must exist, the user must have MeshCentral rights on it, and the plugin permission is evaluated for that device. The device group used for the decision is read from MeshCentral's own record of the device, never from the browser. Any error, missing API or unexpected answer means *denied*. A browser can only send `checkAccess` and `getHealth`; it cannot forge scan results. A scan result from an agent is accepted only for a scan that was requested, once, from that agent, and is delivered only to the browser session that asked; only known fields with a bounded length are passed on.
* **On the agent:** a scan only runs when the request comes from the server after the check above. A request typed in the device console, routed by MeshCentral straight from a browser, or sent through a tunnel is ignored, so the permission cannot be bypassed from the console. (Agents must run the current module for this; see Troubleshooting.)
* **In the tab:** the HW Health tab is not shown at all (and MeshCentral's own **Plugins** tab stays hidden if no other plugin has a tab) until the server has confirmed the permission for that device, so a user without access never sees it. Because of that check, the tab appears a moment after the device page opens. Permissions are re-checked on every device page refresh and every 10 seconds while a Windows device page is open (at most once per 5 seconds per device), so a grant makes the tab appear and a revoke makes it disappear without reloading the page. If access is revoked, any scan result still on its way is discarded.
* **In the log:** every decision is logged (user, `siteadmin` value, permission, device, result), at most once per minute for refusals and once per five minutes for grants per user, permission and device. Text that came from a browser is cleaned before it is logged.

Good to know:

* **Full site administrators are always allowed.** MeshCentral's own permission check lets them through without a grant (checked in the MeshCentral 1.3.1 source). Everybody else needs an explicit grant.
* The permission controls this plugin, not the device: anyone who can run commands on the endpoint through MeshCentral's own features (terminal, run commands) or as a local administrator can of course run PowerShell there without it. Control that through MeshCentral's device rights.
* A scan that is already running on the agent when access is revoked still finishes on the endpoint; the result is dropped.
* If the permission API does not exist in your MeshCentral version, only full administrators are allowed.
* On MeshCentral v1.3.1 with MySQL, saved permissions may fail to load because of a MeshCentral bug (issue #8307, `getPluginPermissions is not a function`). That cannot be fixed in a plugin.
* After updating, restart the MeshCentral service and hard-refresh the browser (`Ctrl+F5`). A cached old tab has no permission checks.

## Troubleshooting

* **The HW Health tab is missing:** Since v1.1.0 the tab is hidden for every user who has not been granted the *HW Health: view the tab and run hardware scans* permission for that device (see Access Control). Also ensure you restarted the MeshCentral service (`systemctl restart meshcentral`) after installation, and try performing a hard refresh (`Ctrl+F5`) in your browser to clear the cache.
* **Data is not loading or "Unknown Error":** The MeshAgent caches plugin files. If you recently updated the plugin on the server, the remote machine might still be running an older version of the script. An agent that still runs an older module also still accepts requests from the device console, so make sure every agent has the current module.


## Security notes

* The scan runs as the MeshAgent service (normally SYSTEM). The PowerShell script is fixed text generated by the plugin; nothing a user or the server sends is ever put into it.
* The script and the battery report are written to `C:\Program Files\SIDC\hwhealth_run`, a folder only administrators can write to, and are deleted afterwards. The shared Windows temp folder is not used (any local user can create files there).
* On the first scan the agent downloads HDSentinel (portable) from `harddisksentinel.com` over TLS 1.2 into `C:\Program Files\SIDC` and runs it. By default it trusts whatever the vendor serves. To pin a version you have vetted, set `HDS_ZIP_SHA256` at the top of the agent module (`modules_meshcore/hwhealth.js`) to the SHA-256 of that `hdsentinel_pro_portable.zip`: a download with another hash is deleted and not run, and the HDSentinel line of the report says why. Update the value when you accept a new vendor release.
* Only the plugin's own copy of HDSentinel is stopped before and after a scan; a separately installed Hard Disk Sentinel is left alone.
* `config.json` points the plugin's update URLs at the `main` branch, so whatever is pushed there is what MeshCentral installs on update (and then runs on every agent). Protect that repository (2FA, branch protection).

## License

This project is licensed under the Apache License 2.0 - see the [LICENSE](LICENSE) file for details.

## Acknowledgements

Customized by HenryTech. | Developed by Barak Shakel. Built upon the fantastic plugin architecture provided by the MeshCentral core team.