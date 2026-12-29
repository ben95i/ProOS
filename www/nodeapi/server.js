//// Automate REST API ////
// by Ben Provenzano III //
//
// The app and the routes of every module, all under /api:
//   GET  /api/<room>/…, /api/scenes/…, /api/weather, /api/sitelookup, /api/time (the
//        server only), and the page's files,
//   GET  /api/read and POST /api/write
//                                 the command routes (controller.js; on a Pi, rpi/controller.js,
//                                 which has the module's own routes and no file routes)
//   GET  /api/leds/…              the LED pixels (ledparser.js; on a Pi, rpi/ledparser.js)
//   GET  /api/camera/<name>       live camera stream (camstream.js)
//   GET  /api/svrcmd?cmd=&out=    a server command, its output streamed (svrcmd.js)
//   GET  /api/vms/status          the Proxmox guests, and POST /api/vms/<action>/<id> (vms.js)
//   GET  /api/sysinfo             this device's OS, CPU, memory and uptime (sysinfo.js)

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
