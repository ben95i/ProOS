//// Automate REST API ////
// by Ben Provenzano III //
//
// The app, and the routes of every module added to it in turn, all under /api. The
// same file runs on the server and every Pi, where rpi/controller.js and
// rpi/ledparser.js replace the server's. See www/CLAUDE.md, *Routes*.

const os = require('os');
const express = require('express');
const { registerCommandRoutes } = require('./controller');
const { registerLedRoutes } = require('./ledparser');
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

const app = express();

// a JSON body, up to what /api/write takes (controller.js)
app.use(express.json({ limit: '5mb' }));

const hostname = os.hostname();
const httpPort = 3000;

registerCommandRoutes(app);
registerLedRoutes(app);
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
