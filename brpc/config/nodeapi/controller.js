//// Automate Bedroom PC API ////
// by Ben Provenzano III //
//
// The bedroom PC's own API, behind lighttpd's /api proxy, which the Automate server
// calls (www/nodeapi/bedrm.js):
//   GET /api/pc/sleep   suspends the PC; answers "entering sleepmode.\n" as JSON
// The suspend runs through sudo, which the installer allows for exactly that
// command (/etc/sudoers.d/www-perms).

const { execFile } = require('child_process');
const os = require('os');
const util = require('util');
const express = require('express');

const execFileAsync = util.promisify(execFile);

const httpPort = 3000;
const SUDO = '/usr/bin/sudo';
const SYSTEMCTL = '/usr/bin/systemctl';
const SLEEP_ANSWER = "entering sleepmode.\n";

const app = express();

// Suspends the PC, answering once systemctl has taken the request:
// await suspendPc() -> "entering sleepmode.\n"; throws when systemctl fails
async function suspendPc() {
    await execFileAsync(SUDO, [SYSTEMCTL, 'suspend']);
    return SLEEP_ANSWER;
}

app.get('/api/pc/sleep', async (request, response) => {
    try {
        const answer = await suspendPc();
        response.status(200).json(answer);
    } catch (error) {
        let stderr = '';
        if (typeof error.stderr === 'string') {
            stderr = error.stderr;
        }
        response.status(500).json(`command returned an error: ${stderr} ${SLEEP_ANSWER}`);
    }
});

app.listen(httpPort, '127.0.0.1', () => {
    console.log(`${os.hostname()} Automate API running on port ${httpPort}`);
});
