"use strict";

module.exports.hwhealth = function (parent) {
    var obj = {};
    obj.parent = parent;                    // MeshCentral's plugin handler
    obj.meshServer = parent.parent;         // the MeshCentral server

    // Functions exposed to the frontend browser (MeshCentral serializes them with toString, so each one
    // must be self-contained and call the others through pluginHandler.hwhealth.<fn>)
    obj.exports = ['onDeviceRefreshEnd', 'buildTab', 'loadHealthData', 'loadHealthError', 'renderHealthData',
                   'elCan', 'requestAccess', 'accessGate', 'showTab', 'hideTab', 'onAccess'];

    obj.server_startup = function () {
        console.log('HW Health plugin loaded on server.');
        if (!obj.registerPermissions()) console.log('HW Health: this MeshCentral has no plugin permission API; limited to full administrators');
        else console.log('HW Health: plugin permissions registered');
    };

    // ==========================================
    // Part 0: Permissions (server side, default = denied)
    // ==========================================

    obj.PERMISSIONS = {
        runScan: {
            title: 'HW Health: view the tab and run hardware scans',
            desc: 'Allows opening the HW Health tab on a device and running a live hardware scan on it. Denied by default.',
            default: 'denied'
        }
    };
    // pluginaction -> permission key (browser-originated actions only)
    obj.ACTION_PERMISSION = { getHealth: 'runScan' };

    // Text that came from a browser or an agent is cut down before it is logged or sent on.
    function safe(s, n) { return String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, '?').substring(0, n || 120); }
    function clip(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').substring(0, n); }

    obj.registerPermissions = function () {
        if (obj._permsRegistered) return true;
        if (typeof parent.registerPermissions != 'function') return false;
        try { parent.registerPermissions('hwhealth', obj.PERMISSIONS); obj._permsRegistered = true; return true; }
        catch (e) { console.log('HW Health: could not register plugin permissions: ' + safe(e && e.message ? e.message : e, 200)); return false; }
    };

    obj._decisionLogged = {};
    obj.logDecision = function (granted, user, key, nodeid, detail) {
        try {
            var now = Date.now(), k = (granted ? 'g|' : 'd|') + safe(user && user._id) + '|' + safe(key, 40) + '|' + safe(nodeid);
            var last = obj._decisionLogged[k];
            if (last != null && (now - last) < (granted ? 300000 : 60000)) return;
            if (last == null) {                                         // new key: keep the table small
                var ks = Object.keys(obj._decisionLogged);
                if (ks.length > 1000) {
                    ks.forEach(function (x) { if ((now - obj._decisionLogged[x]) > 300000) delete obj._decisionLogged[x]; });
                    if (Object.keys(obj._decisionLogged).length > 1000) obj._decisionLogged = {};
                }
            }
            obj._decisionLogged[k] = now;
            console.log('HW Health: permission "' + safe(key, 40) + '" ' + (granted ? 'granted to ' : 'refused for ') + safe(user && (user.name || user._id)) +
                ' (siteadmin=' + safe(user && user.siteadmin, 12) + ') on ' + safe(nodeid) + ' - ' + safe(detail, 200));
        } catch (e) { }
    };

    // Resolves true / false. Fails closed. MeshCentral's own check lets full administrators through;
    // everybody else needs an explicit grant (the default is denied).
    obj.canUse = function (user, key, ctx) {
        try {
            if (user == null) return Promise.resolve(false);
            if (typeof parent.getAccessPermissions != 'function') {
                var admin = ((user.siteadmin >>> 0) === 0xFFFFFFFF);
                obj.logDecision(admin, user, key, ctx && ctx.nodeid, 'no plugin permission API; only full administrators are allowed');
                return Promise.resolve(admin);
            }
            return Promise.resolve(parent.getAccessPermissions('hwhealth', user, ctx)).then(function (has) {
                var allowed = (typeof has == 'function') && (has(key) === true);
                obj.logDecision(allowed, user, key, ctx && ctx.nodeid, allowed ? 'permission granted' : 'permission not granted');
                return allowed;
            }).catch(function (e) { obj.logDecision(false, user, key, ctx && ctx.nodeid, 'permission check threw: ' + safe(e && e.message ? e.message : e, 150)); return false; });
        } catch (e) { obj.logDecision(false, user, key, ctx && ctx.nodeid, 'permission check threw: ' + safe(e && e.message ? e.message : e, 150)); return Promise.resolve(false); }
    };

    // The device the browser means, if this user has MeshCentral rights on it. The device group is taken from
    // MeshCentral's own record of the device, never from the browser (a mesh id sent by the browser could point at
    // a group the user belongs to and make a device in another group look allowed). Resolves null on any doubt.
    obj.getNode = function (myparent, grandparent, nodeid) {
        return new Promise(function (resolve) {
            try {
                if (typeof nodeid != 'string' || nodeid.length < 8 || nodeid.length > 128) return resolve(null);
                if (grandparent == null || typeof grandparent.GetNodeWithRights != 'function') return resolve(null);
                grandparent.GetNodeWithRights(myparent.domain, myparent.user, nodeid, function (node, rights) {
                    resolve((node != null && rights != 0 && typeof node.meshid == 'string') ? { nodeid: nodeid, meshid: node.meshid } : null);
                });
            } catch (e) { resolve(null); }
        });
    };

    // Which plugin permissions this user has on this device: { nodeid, allowed: { key: true/false } }
    obj.authorize = function (myparent, grandparent, nodeid) {
        var user = myparent.user, keys = Object.keys(obj.PERMISSIONS);
        var echo = (typeof nodeid == 'string') ? nodeid.substring(0, 128) : null;
        return obj.getNode(myparent, grandparent, nodeid).then(function (n) {
            if (n == null) {
                obj.logDecision(false, user, 'access', nodeid, 'no MeshCentral rights on the device, no such device, or rights check unavailable');
                var none = {}; keys.forEach(function (k) { none[k] = false; });
                return { nodeid: echo, allowed: none };
            }
            return Promise.all(keys.map(function (k) { return obj.canUse(user, k, { nodeid: n.nodeid, meshid: n.meshid }); })).then(function (r) {
                var allowed = {}; keys.forEach(function (k, i) { allowed[k] = (r[i] === true); });
                return { nodeid: n.nodeid, allowed: allowed };
            });
        });
    };

    obj.send = function (ws, msg) {
        try { msg.action = 'plugin'; msg.plugin = 'hwhealth'; ws.send(JSON.stringify(msg)); } catch (e) { }
    };

    // ==========================================
    // Part 1: Client-Side Code (Injected into browser)
    // ==========================================

    // True only when the server said yes for THIS device.
    obj.elCan = function (key) {
        var a = pluginHandler.hwhealth.access;
        return (a != null && typeof currentNode != 'undefined' && currentNode != null && a.nodeid == currentNode._id && a.allowed[key] === true);
    };

    // One request per device and 5 seconds.
    obj.requestAccess = function () {
        var ph = pluginHandler.hwhealth;
        if (typeof currentNode == 'undefined' || currentNode == null) return;
        var now = Date.now(), asked = ph._accessAsked;
        if (asked != null && asked.nodeid == currentNode._id && (now - asked.t) < 5000) return;
        ph._accessAsked = { nodeid: currentNode._id, t: now };
        var ws = (typeof meshserver != 'undefined' && meshserver != null) ? meshserver : ((typeof server != 'undefined' && server != null) ? server : null);
        if (ws == null) return;
        ws.send({ action: 'plugin', plugin: 'hwhealth', pluginaction: 'checkAccess', nodeid: currentNode._id });
    };

    // True when the tab may be drawn. Without a permission for this device the tab is not shown at all:
    // it is only added to the device's Plugins page once the server has said yes.
    obj.accessGate = function () {
        var ph = pluginHandler.hwhealth;
        if (typeof currentNode == 'undefined' || currentNode == null) return false;
        if (ph.elCan('runScan')) { ph.showTab(); return (Q('pluginHwHealth') != null); }
        var a = ph.access, known = (a != null && a.nodeid == currentNode._id);
        ph.hideTab(known);                                              // a known refusal may also leave an emptied Plugins page
        if (!known) ph.requestAccess();                                 // no answer yet: ask, show nothing meanwhile
        return false;
    };

    // Adds the tab to the device's Plugins page. MeshCentral then also shows its top-level "Plugins" tab.
    obj.showTab = function () {
        if (Q('pluginHwHealth')) return;
        pluginHandler.registerPluginTab({ tabTitle: 'HW Health', tabId: 'pluginHwHealth' });
        // MeshCentral only hides the other plugin pages when a tab is clicked, so a tab that appears in the
        // middle of a session must not draw itself over the page that is already open.
        var hd = Q('p19ph-pluginHwHealth');
        if (hd != null && !hd.classList.contains('on')) QV('pluginHwHealth', false);
    };

    // Removes the tab again. MeshCentral has no call for that, so the two elements that registerPluginTab
    // created are removed by hand. The top-level "Plugins" tab goes away when no plugin tab is left.
    // leave = true: the user was refused, so if the open Plugins page is now empty, go back to the device summary.
    obj.hideTab = function (leave) {
        var hd = Q('p19ph-pluginHwHealth'), pg = Q('pluginHwHealth');
        if (hd == null && pg == null) return;
        var wasOn = (hd != null && hd.classList.contains('on'));
        if (hd != null && hd.parentNode) hd.parentNode.removeChild(hd);
        if (pg != null && pg.parentNode) pg.parentNode.removeChild(pg);
        var heads = Q('p19headers'), rest = heads ? heads.querySelectorAll('span') : [];
        if (rest.length == 0) {
            QV('MainDevPlugins', false);
            if (leave && typeof xxcurrentView != 'undefined' && xxcurrentView == 19 && typeof go == 'function') go(10);
        } else if (wasOn) {
            pluginHandler.callPluginPage(rest[0].id.replace('p19ph-', ''), rest[0]);   // another plugin's tab takes over
        }
    };

    // The server's answer. Rebuilds the tab only when the answer changed.
    obj.onAccess = function (server, message) {
        var ph = pluginHandler.hwhealth, prev = ph.access;
        ph.access = { nodeid: message.nodeid, allowed: message.allowed || {} };
        if (typeof currentNode == 'undefined' || currentNode == null || currentNode._id != message.nodeid) return;
        var granted = (ph.access.allowed.runScan === true);
        var same = prev != null && prev.nodeid == ph.access.nodeid && JSON.stringify(prev.allowed) == JSON.stringify(ph.access.allowed);
        if (same && (granted ? Q('hwhealthShell') : !Q('pluginHwHealth'))) return;   // unchanged: leave the tab alone
        // A permission is gone: forget the running scan and the kept result (the tab itself is removed by buildTab)
        if (!granted) { window.hwhealthPending = null; window.hwhealthCache = null; }
        if (Q('hwhealthShell')) QH('pluginHwHealth', '');
        ph.buildTab();
    };

    // Shows and draws the tab if access is allowed, hides it otherwise. Called on every refresh and when the answer changes.
    obj.buildTab = function () {
        var ph = pluginHandler.hwhealth;
        if (!ph.accessGate()) return;
        if (!ph.elCan('runScan')) return;

        // Per-device pending state. It survives panel rebuilds and expires after 120 seconds.
        var pend = window.hwhealthPending;
        var isPending = !!(pend && pend.nodeid === currentNode._id && (Date.now() - pend.t) < 120000);
        var statusText = isPending
            ? 'Collecting hardware data from endpoint... (If first time, this may take a few seconds while the agent downloads required tools.)'
            : 'Ready.';

        // Dark Mode compatibility: 
        // Used rgba() for background/border to create a transparent overlay that adapts to Light/Dark themes.
        // Used opacity: 0.7 instead of hardcoded hex colors for secondary text.
        var html = ''
            + '<div id="hwhealthShell" style="padding:12px;">'
            + '  <div style="font-size:18px;font-weight:bold;margin-bottom:10px;">Hardware Health</div>'
            + '  <div id="hwhealthStatus" style="margin-bottom:10px; opacity:0.7;">' + statusText + '</div>'
            + '  <div style="margin-bottom:15px;">'
            + '    <button id="hwhealthRefreshBtn" class="btn btn-primary">Refresh Hardware Data</button>'
            + '  </div>'
            + '  <div id="hwhealthSummary" style="margin-bottom:12px; font-size: 14px; line-height: 1.6; background: rgba(128,128,128,0.1); padding: 15px; border-radius: 5px; border: 1px solid rgba(128,128,128,0.2); max-height: 310px; overflow-y: auto; overflow-x: hidden;"></div>'
            + '</div>';

        QH('pluginHwHealth', html);

        // Keep the button disabled while a scan is still running for this device
        if (isPending) {
            var pb = document.getElementById('hwhealthRefreshBtn');
            if (pb) pb.disabled = true;
        }

        if (!document._hwhealthRefreshHandlerInstalled) {
            document._hwhealthRefreshHandlerInstalled = true;

            document.addEventListener('click', function (event) {
                event = event || window.event;
                var target = event.target || event.srcElement;
                if (!target) return;

                var refreshButton = target;
                while (refreshButton && refreshButton !== document) {
                    if (refreshButton.id === 'hwhealthRefreshBtn') {
                        break;
                    }
                    refreshButton = refreshButton.parentNode;
                }

                if (!refreshButton || refreshButton === document) return;
                if (event.preventDefault) event.preventDefault();

                var ph2 = pluginHandler.hwhealth;
                if (typeof currentNode === 'undefined' || !currentNode || !currentNode._id) {
                    ph2.loadHealthError(null, { message: 'No device selected.' });
                    return;
                }

                // Never start anything without a permission for this device
                if (!ph2.elCan('runScan')) return;

                // Ignore clicks while a scan for this device is already running
                var cp = window.hwhealthPending;
                if (cp && cp.nodeid === currentNode._id && (Date.now() - cp.t) < 120000) return;

                var started = Date.now();
                window.hwhealthCache = null;
                window.hwhealthPending = { nodeid: currentNode._id, t: started };
                QH('hwhealthSummary', '');
                QH('hwhealthStatus', 'Collecting hardware data from endpoint... (If first time, this may take a few seconds while the agent downloads required tools.)');
                refreshButton.disabled = true;

                try {
                    // Send request using the global WebSocket object
                    if (typeof meshserver !== 'undefined' && meshserver != null) {
                        meshserver.send({ 
                            action: 'plugin', 
                            plugin: 'hwhealth', 
                            pluginaction: 'getHealth', 
                            nodeid: currentNode._id
                        });
                    } else if (typeof server !== 'undefined' && server != null) {
                        server.send({ 
                            action: 'plugin', 
                            plugin: 'hwhealth', 
                            pluginaction: 'getHealth', 
                            nodeid: currentNode._id
                        });
                    } else {
                        throw new Error("WebSocket object not found.");
                    }
                } catch (err) {
                    window.hwhealthPending = null;
                    refreshButton.disabled = false;
                    ph2.loadHealthError(null, { message: 'WebSocket Error: ' + (err && err.message ? err.message : String(err)) });
                    return;
                }

                // Timeout: if no reply arrives, show an error instead of staying idle
                setTimeout(function () {
                    if (window.hwhealthPending && window.hwhealthPending.t === started) {
                        pluginHandler.hwhealth.loadHealthError(null, { message: 'Scan timed out. The agent did not respond (offline, reconnecting, or script failed).' });
                    }
                }, 120000);
            }, false);
        }

        // Restore the cached result if it belongs to the device being viewed
        var c = window.hwhealthCache;
        if (!isPending && c && c.nodeid === currentNode._id && c.data) {
            ph.renderHealthData(c.data);
            QH('hwhealthStatus', 'Hardware data loaded (kept from last scan).');
        }
    };

    obj.onDeviceRefreshEnd = function () {
        if (typeof currentNode === 'undefined' || currentNode == null) return;
        if (!currentNode.osdesc || currentNode.osdesc.toLowerCase().indexOf('windows') === -1) return;

        var ph = pluginHandler.hwhealth;

        // Re-check the permission regularly while a Windows device page is open, also while the tab is hidden,
        // so a grant makes the tab appear and a revoke makes it disappear without a page reload.
        if (!window.hwhealthAccessTimer) {
            window.hwhealthAccessTimer = setInterval(function () {
                var p = pluginHandler.hwhealth;
                if (!p || typeof currentNode === 'undefined' || currentNode == null) return;
                if (!currentNode.osdesc || currentNode.osdesc.toLowerCase().indexOf('windows') === -1) return;
                if (typeof xxcurrentView !== 'undefined' && (xxcurrentView < 10 || xxcurrentView >= 20)) return;
                p.requestAccess();
            }, 10000);
        }

        // The tab is added by buildTab, and only when the server has allowed it for this device.
        ph.requestAccess();
        ph.buildTab();
    };

    obj.loadHealthData = function (serverObj, msg) {
        var ph = pluginHandler.hwhealth;
        var statusEl = document.getElementById('hwhealthStatus');
        var summaryEl = document.getElementById('hwhealthSummary');

        // Scan finished: clear pending state and re-enable the button
        window.hwhealthPending = null;
        var rb = document.getElementById('hwhealthRefreshBtn');
        if (rb) rb.disabled = false;

        // The permission may have been revoked while the scan was running: discard the result
        var a = ph.access;
        if (!(msg && a != null && a.nodeid === msg.nodeid && a.allowed.runScan === true)) return;

        if (!msg.data) {
            if (statusEl) statusEl.innerText = 'Failed to load hardware data.';
            if (summaryEl) summaryEl.innerHTML = '<span style="color:#d9534f; font-weight:bold;">No data returned from Agent.</span>';
            return;
        }

        // Cache the result for this device so it survives panel rebuilds
        window.hwhealthCache = { nodeid: msg.nodeid, data: msg.data };

        // Only draw it if the user is still looking at that device
        if (typeof currentNode !== 'undefined' && currentNode && currentNode._id === msg.nodeid) {
            if (statusEl) statusEl.innerText = 'Hardware data loaded successfully.';
            ph.renderHealthData(msg.data);
        }
    };

    obj.renderHealthData = function (d) {
        // Helper function to escape special characters, embedded here to be sent to the browser
        function esc(s) {
            if (s == null) return '';
            return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
        }
        var summaryEl = document.getElementById('hwhealthSummary');
        if (!summaryEl || !d) return;

        // Visual warning for pending reboots
        var rebootWarning = (d.pendingReboot === 'Yes') ? '<span style="color:#d9534f; font-weight:bold;">Yes (Reboot Required)</span>' : 'No';
        var hr = '<div><hr style="margin: 10px 0; border: 0; border-top: 1px solid rgba(128,128,128,0.3);"></div>';

        var h = '';
        h += '<div><b>Computer Name:</b> ' + esc(d.computerName) + '</div>';
        h += '<div><b>Manufacturer / Model:</b> ' + esc(d.manufacturer) + ' / ' + esc(d.model) + '</div>';
        h += '<div><b>Serial Number:</b> ' + esc(d.serialNumber) + '</div>';
        h += '<div><b>BIOS Version:</b> ' + esc(d.biosVersion) + '</div>';
        h += hr;
        h += '<div><b>CPU:</b> ' + esc(d.cpuName) + ' (Load: ' + esc(d.cpuLoad) + ', Temp: ' + esc(d.cpuTemp) + ')</div>';
        h += '<div><b>RAM:</b> ' + esc(d.memorySummary) + '</div>';
        h += '<div><b>Battery:</b> ' + esc(d.batterySummary) + '</div>';
        if (d.batteryHealthStatus) {
            var colors = { Excellent: '#5cb85c', Good: '#5cb85c', Degraded: '#f0ad4e', Poor: '#d9534f' };
            var col = colors.hasOwnProperty(d.batteryHealthStatus) ? colors[d.batteryHealthStatus] : 'inherit';
            h += '<div><b>Battery Health:</b> ' + esc(d.batteryHealth)
              + ' <span style="color:' + col + '; font-weight:bold;">(' + esc(d.batteryHealthStatus) + ')</span>'
              + (d.batteryWear ? ' &nbsp;|&nbsp; Wear: ' + esc(d.batteryWear) : '')
              + (d.batteryCapacity ? ' &nbsp;|&nbsp; ' + esc(d.batteryCapacity) : '') + '</div>';
            h += '<div style="opacity:0.6; font-size:12px;">90%+ Excellent &middot; 80-89% Good &middot; 70-79% Degraded &middot; below 70% Poor (replacement recommended)</div>';
        }
        h += hr;
        h += '<div><b>Drive Health Status:</b></div>';
        h += '<pre style="margin:6px 0 0 0; white-space:pre-wrap; font-family:monospace;">' + esc(d.diskHealth) + '</pre>';
        h += '<div><b>HDSentinel Report:</b></div>';
        // Color the "Health" lines of the HDSentinel report by percentage (90+ green, 70-89 orange, below 70 red)
        var hdsHtml = String(d.hdsentinel == null ? '' : d.hdsentinel).split(/\r?\n/).map(function (line) {
            var t = esc(line);
            var m = /health/i.test(line) ? line.match(/(\d+(?:[.,]\d+)?)\s*%/) : null;
            if (m) {
                var p = parseFloat(m[1].replace(',', '.'));
                var hc = (p >= 90) ? '#5cb85c' : ((p >= 70) ? '#f0ad4e' : '#d9534f');
                return '<span style="color:' + hc + '; font-weight:bold;">' + t + '</span>';
            }
            return t;
        }).join('\n');
        h += '<pre style="margin:6px 0 0 0; white-space:pre-wrap; font-family:monospace;">' + hdsHtml + '</pre>';
        h += '<div><b>BitLocker (C:):</b> ' + esc(d.bitlockerStatus) + '</div>';
        h += '<div><b>Pending Reboot:</b> ' + rebootWarning + '</div>';
        // Used opacity instead of hardcoded colors for Dark Mode
        h += '<div style="margin-top: 15px; opacity: 0.6; font-size: 12px; text-align: right;"><i>Collected At: ' + esc(d.collectedAt) + '</i></div>';

        summaryEl.innerHTML = h;
    };

    obj.loadHealthError = function (serverObj, msg) {
        var statusEl = document.getElementById('hwhealthStatus');
        var summaryEl = document.getElementById('hwhealthSummary');

        // Scan ended (with an error): clear pending state and re-enable the button
        window.hwhealthPending = null;
        var rb = document.getElementById('hwhealthRefreshBtn');
        if (rb) rb.disabled = false;
        
        if (statusEl) statusEl.innerText = 'Failed to load hardware data.';
        
        if (summaryEl) {
            // The message may come from an agent: it is set as text, never as HTML
            summaryEl.innerHTML = '<span style="color:#d9534f;"><b>Error:</b> <span id="hwhealthErrText"></span></span>';
            var et = document.getElementById('hwhealthErrText');
            if (et) et.textContent = (msg && msg.message) ? String(msg.message) : 'Unknown error occurred.';
        }
    };

    // ==========================================
    // Part 2: Server-Side Code (Message Routing)
    // ==========================================

    // Scans that were started for a session and not answered yet: 'nodeid|sessionid' -> { t, userid }.
    // An agent can only answer a request that was really made, once, for the session that made it.
    var SCAN_TTL = 120000;
    obj._pending = {};

    // Browser session -> agent. Only reached after the permission gate.
    obj.startScan = function (myparent, nodeid) {
        var web = obj.meshServer.webserver, ws = myparent.ws, now = Date.now();
        var sessionid = ws.sessionId;                                   // the session that really asked, never one named in the message
        var agent = (web.wsagents != null) ? web.wsagents[nodeid] : null;
        if (agent == null) { obj.send(ws, { method: 'loadHealthError', nodeid: nodeid, message: 'Agent is offline or disconnected.' }); return; }

        var key = nodeid + '|' + sessionid, p = obj._pending[key];
        if (p != null && (now - p.t) < SCAN_TTL) { obj.send(ws, { method: 'loadHealthError', nodeid: nodeid, message: 'A scan is already running for this device.' }); return; }
        var ks = Object.keys(obj._pending);
        if (ks.length > 200) ks.forEach(function (k) { if ((now - obj._pending[k].t) >= SCAN_TTL) delete obj._pending[k]; });

        obj._pending[key] = { t: now, userid: myparent.user._id };
        try {
            agent.send(JSON.stringify({ action: 'plugin', plugin: 'hwhealth', pluginaction: 'getHealth', sessionid: sessionid, nodeid: nodeid }));
        } catch (e) {
            delete obj._pending[key];
            obj.send(ws, { method: 'loadHealthError', nodeid: nodeid, message: 'Could not reach the agent.' });
        }
    };

    // What the browser may receive from an agent: known fields only, short strings, known values for the two enums.
    var HEALTH_FIELDS = { computerName: 200, manufacturer: 200, model: 200, serialNumber: 200, biosVersion: 200, cpuName: 200, cpuLoad: 20, cpuTemp: 20,
        memorySummary: 100, batterySummary: 100, batteryHealth: 200, batteryWear: 20, batteryHealthStatus: 20, batteryCapacity: 100,
        pendingReboot: 10, bitlockerStatus: 60, diskHealth: 4000, hdsentinel: 8000, collectedAt: 30 };
    var HEALTH_ENUMS = { batteryHealthStatus: ['Excellent', 'Good', 'Degraded', 'Poor', 'Unknown'], pendingReboot: ['Yes', 'No'] };
    obj.cleanHealth = function (d) {
        if (d == null || typeof d != 'object' || Array.isArray(d)) return null;
        var out = {};
        Object.keys(HEALTH_FIELDS).forEach(function (k) {
            var v = d[k];
            if (typeof v != 'string' && typeof v != 'number') return;
            v = clip(v, HEALTH_FIELDS[k]);
            if (HEALTH_ENUMS[k] && HEALTH_ENUMS[k].indexOf(v) < 0) return;
            out[k] = v;
        });
        return out;
    };

    // Agent -> browser session. The device is the agent's own identity (not a field of the message) and the
    // answer is only delivered to the session that asked for it, once.
    obj.fromAgent = function (command, agent) {
        var nodeid = agent && agent.dbNodeKey, action = command.pluginaction, sessionid = command.sessionid;
        if (typeof nodeid != 'string' || typeof sessionid != 'string') return;
        if (action !== 'healthData' && action !== 'healthError') return;

        var key = nodeid + '|' + sessionid, p = obj._pending[key];
        if (p == null) return;                                          // nobody asked: drop it
        delete obj._pending[key];
        if ((Date.now() - p.t) >= SCAN_TTL) return;

        var web = obj.meshServer.webserver, ws = (web.wssessions2 != null) ? web.wssessions2[sessionid] : null;
        if (ws == null || ws.userid !== p.userid) return;               // the session is gone, or is not the asker's

        if (action == 'healthData') {
            var data = obj.cleanHealth(command.data);
            if (data == null) obj.send(ws, { method: 'loadHealthError', nodeid: nodeid, message: 'The agent returned data in an unexpected format.' });
            else obj.send(ws, { method: 'loadHealthData', nodeid: nodeid, data: data });
        } else {
            obj.send(ws, { method: 'loadHealthError', nodeid: nodeid, message: clip(command.message, 2000) });
        }
    };

    // Browser session -> this plugin. Everything a browser can do ends here, behind the permission gate.
    obj.fromBrowser = function (command, myparent, grandparent) {
        var action = command.pluginaction;
        // Fail closed: a browser may only send these two actions (this also stops forged 'healthData' / 'healthError').
        if (action !== 'checkAccess' && action !== 'getHealth') {
            obj.logDecision(false, myparent.user, action, command.nodeid, 'unknown action from a browser session');
            return Promise.resolve();
        }
        return obj.authorize(myparent, grandparent, command.nodeid).then(function (a) {
            if (action == 'getHealth' && a.allowed[obj.ACTION_PERMISSION[action]] === true) return obj.startScan(myparent, a.nodeid);
            // 'checkAccess', or a refused request: the tab learns what it may do
            obj.send(myparent.ws, { method: 'onAccess', nodeid: a.nodeid, allowed: a.allowed });
        });
    };

    // MeshCentral calls this for every 'plugin' message of a browser or an agent.
    obj.serveraction = function (command, myparent, grandparent) {
        try {
            if (command == null || command.plugin !== 'hwhealth') return;
            // A session object without a user is an agent (browser sessions always have one).
            if (myparent == null || myparent.user == null) return obj.fromAgent(command, myparent);
            return Promise.resolve(obj.fromBrowser(command, myparent, grandparent)).catch(function (e) { console.log('HW Health: error: ' + safe(e && e.message ? e.message : e, 200)); });
        } catch (e) { console.log('HW Health: error: ' + safe(e && e.message ? e.message : e, 200)); }
    };

    return obj;
};