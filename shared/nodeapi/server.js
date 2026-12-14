//// Automate REST API ////
// by Ben Provenzano III //
//
// Main routes:
//   GET  /api?action=&arg=&var=   device commands, answered as JSON
//   GET  /api/read?file=&folder=  a saved file or a command's output (ram/store/), or one of
//                                 the page's edit locks (folder=locks), as JSON text
//   POST /api/write?file=&folder= writes a saved file or an edit lock (text/plain body)
//   GET  /api/camera/<name>       live camera stream (camstream.js)
//   GET  /api/svrcmd?cmd=&out=    a server command, its output streamed (svrcmd.js)
//   GET  /api/vms/status           the Proxmox guests, and POST /api/vms/<action>/<id> (vms.js)
//   GET  /api/sysinfo             this device's OS, CPU, memory and uptime (sysinfo.js)

const os = require('os');
const path = require('path');
const express = require('express');
const { readFileSync, writeFile } = require('fs');
const { query, validationResult } = require('express-validator');
const { executeMain } = require('./controller');
const { OPCLEDparser } = require('./ledparser');
const { registerUploadRoutes } = require('./upload');
const { registerCameraRoutes } = require('./camstream');
const { registerNetscanRoutes } = require('./netscan');
const { registerBackupRoutes } = require('./backup');
const { registerVmRoutes } = require('./vms');
const { registerDiskRoutes } = require('./disks');
const { registerUpsRoutes } = require('./ups');
const { registerPveStatusRoutes } = require('./pvestatus');
const { registerSvrCmdRoutes } = require('./svrcmd');
const { registerSysinfoRoutes } = require('./sysinfo');
const { STORE_DIR, LOCKS_DIR } = require('./ramdisk');

const app = express();

app.use(express.json({ limit: '5mb' }));

const hostname = os.hostname();
const httpPort = 3000;
const maxReadSize = 256 * 256;
const regex = /^[A-Za-z0-9_.#%@&-]*$/;
const baseWWW = '/var/www/html';
// files the page writes but /api/read never answers: the passphrases the host's jobs
// read (the backup drives' key, the Archive's gocryptfs passfile)
const UNREADABLE_FILES = ['bkppwd', 'fusearch'];

// The page reads and writes only the RAM disk's store/ (saved state and command output,
// the default) and, in locks/, its own edit locks, never a host script's lock.
const STORE_FOLDER = 'store';
const LOCKS_FOLDER = 'locks';
const PAGE_LOCK_FILES = ['bookmarks', 'lists'];

// A file the page may reach, or null when it may not:
// pagePath('lists') -> /var/www/html/ram/store/lists.txt
// pagePath('lists', 'locks') -> /var/www/html/ram/locks/lists.txt
// pagePath('bkpjob', 'locks') -> null
const pagePath = (filename, folder = STORE_FOLDER) => {
    if (filename.includes('..')) throw new Error('directory traversal attempt blocked');
    let folderPath = null;
    if (folder === STORE_FOLDER) {
        folderPath = STORE_DIR;
    } else if (folder === LOCKS_FOLDER && PAGE_LOCK_FILES.includes(filename)) {
        folderPath = LOCKS_DIR;
    }
    if (folderPath === null) {
        return null;
    }
    return path.join(folderPath, `${filename}.txt`);
};

// answers the validation errors, or null when the request is good
const badRequest = (req, res) => {
    const errs = validationResult(req);
    if (errs.isEmpty()) {
        return null;
    }
    return res.status(400).json({ errors: errs.array() });
};

app.get('/api', [
    query('action').notEmpty().matches(regex),
    query('arg').optional().matches(regex),
    query('var').optional().matches(regex)
], async (req, res) => {
    const action = req.query.action;
    const arg1 = req.query.arg || "";
    const arg2 = req.query.var || "";
    try {
        if (badRequest(req, res)) return;
        let respout;
        if (action === 'main') {
            if (arg1 === 'leds') {
                respout = await OPCLEDparser(baseWWW, arg2);
            } else {
                respout = await executeMain(baseWWW, arg1, arg2);
            }
            return res.status(200).json(respout);
        }
        if (action === 'leds') {
            respout = await OPCLEDparser(baseWWW, arg1, arg2);
            return res.status(200).json(respout);
        }
        return res.status(400).json(`invalid action`);
    } catch (err) {
        res.status(500).json(`internal server error: ${err.message}`);
    }
});

app.get('/api/read', [
    query('file').notEmpty().matches(regex),
    query('folder').optional().matches(regex)
], (req, res) => {
    try {
        if (badRequest(req, res)) return;
        const fileArg = req.query.file;
        const filePath = pagePath(fileArg, req.query.folder);
        // anything the page may reach but a passphrase
        const isPassphrase = UNREADABLE_FILES.includes(fileArg);
        if (filePath === null || isPassphrase) {
            return res.status(404).json(`no readable file ${fileArg}`);
        }
        const file = readFileSync(filePath, 'utf8');
        res.status(200).json(file.slice(-maxReadSize));
    } catch (err) {
        res.status(500).json(`internal server error: ${err.message}`);
    }
});

app.post('/api/write', express.text({ type: '*/*', limit: '5mb' }), [
    query('file').notEmpty().matches(regex),
    query('folder').optional().matches(regex)
], (req, res) => {
    try {
        if (badRequest(req, res)) return;
        const filePath = pagePath(req.query.file, req.query.folder);
        if (filePath === null) {
            return res.status(404).json(`no writable file ${req.query.file}`);
        }
        let body = req.body;
        if (typeof body !== 'string') {
            body = JSON.stringify(req.body);
        }
        writeFile(filePath, body || '', (err) => {
            if (err) return res.status(500).json(`write failed: ${err.message}`);
            res.status(200).end();
        });
    } catch (err) {
        res.status(500).json(`internal server error: ${err.message}`);
    }
});

app.use(express.json({ limit: '1mb' }));
registerUploadRoutes(app);
registerCameraRoutes(app);
registerNetscanRoutes(app);
registerBackupRoutes(app);
registerVmRoutes(app);
registerDiskRoutes(app);
registerUpsRoutes(app);
registerPveStatusRoutes(app);
registerSvrCmdRoutes(app);
registerSysinfoRoutes(app);

app.listen(httpPort, '127.0.0.1', () => {
    console.log(`${hostname} API running on port ${httpPort}`);
});
