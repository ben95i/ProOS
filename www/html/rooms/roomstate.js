// Automate - device status icons on the room's buttons. A button that names a device of
// the room's status (a grid row's status, roomgrid.js) shows a status icon in its upper
// right corner, drawn by the button templates (statusIconsTemplate(), utils.js). This
// reads the room on screen with one request, /api/<room>/status, which answers every
// device as an array, and paints each device's icon: green on, black off, red an error,
// and for a player on its way to playing, starting.
// The reading, its timing, its retries and its failure reports are the shared status
// refresher's (core/statusrefresh.js); this adds the room on screen and the HVAC field.
// new RoomStateManager(onHvac, roomRoute); showStatus() reads the room and re-arms
// every REFRESH_INTERVAL seconds, hideStatus() stops, restartStatus() reads the room
// just switched to, destroy() ends the instance. Each read hands onHvac the reply's HVAC
// field ({ running, sensor, reply }), or null when the read failed. refreshSoon() reads
// again shortly after something was picked in a menu.

import { sendCmd } from '../core/utils.js';
import StatusRefresher from '../core/statusrefresh.js';

// The room's status scope: the room group is drawn with it (statusScopeAttribute() in
// main.js), so the room's status paints the icons of the room's grid alone.
export const ROOM_STATUS_SCOPE = 'room';
// a room's status command, below its route: /api/<room>/status
const ROOM_STATUS_COMMAND = 'status';

export default class RoomStateManager extends StatusRefresher {

  constructor(onHvac, roomRoute) {
    super(ROOM_STATUS_SCOPE);
    this.onHvac = onHvac;
    // () => the API route of the room on screen ('livingrm'), its status at /api/<room>/status
    this.roomRoute = roomRoute;
  }

  // Reads the room on screen with one request and answers the room it was read for with
  // its reply, { roomRoute, reply }, or null when the request failed.
  async readStatus(quietRequest) {
    const roomRoute = this.roomRoute();
    const reply = await sendCmd(roomRoute, ROOM_STATUS_COMMAND, '', { quiet: quietRequest });
    if (reply === null) {
      return null;
    }
    return { roomRoute: roomRoute, reply: reply };
  }

  // Shows a room's reading: its HVAC field on the HVAC button, and its devices on
  // their icons.
  showReading(reading) {
    this.showHvac(reading.reply.HVAC);
    // a room turned away from while it was read has no icons on the page
    if (reading.roomRoute === this.roomRoute()) {
      this.showDevices(`the ${reading.roomRoute} status`, reading.reply.devices);
    }
  }

  // The read itself failed: the HVAC button shows its alert and every icon turns red.
  showReadFailure() {
    this.showHvac(null);
    super.showReadFailure();
  }

  // hands the reply's HVAC field to onHvac; one missing from the reply counts as failed
  showHvac(hvac) {
    let reading = null;
    if (hvac) {
      reading = hvac;
    }
    this.onHvac(reading);
  }
}
