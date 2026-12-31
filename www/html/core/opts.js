// Automate - site options: the names and switches a deploy may change, the timings and
// theme defaults a person may tune, and the page's fixed menu lists, in one file that
// imports nothing, so any module can read them. www/install.sh leaves it as written, so an
// installer can rewrite one of its lines with sed.
// by Ben Provenzano III

// true on a Pi that drives LED pixels: its page draws the Pixels group and the LED text
// scroller. The LED modules' installers (ledwall, ledgrid, ktchpi) rewrite this exact
// line to true under "## Enable Pixel Menu in Website"; every deploy brings it back as false.
export const LED_PI = false;

// the site's name: the server page's name, and the name in console logs and error popups
export const SITE_NAME = 'Automate';

// The page's name, shown as its title and in the About window. It is SITE_NAME on the
// server; a Pi's installer rewrites this line to its brand.txt name ('KitchenPi'), which
// makes the page a Pi's. PAGE_NAME === SITE_NAME is the server.
export const PAGE_NAME = SITE_NAME;

// the server's page, opened by a Pi menu's Home row
export const HOME_PAGE_URL = 'https://automate.home';

// The pages the link buttons open in a new tab, as GoToExtPage() takes them (no https://):
// GoToExtPage(EXT_PAGES.media)
export const EXT_PAGES = {
  media: 'media.home',
  youtube: 'youtube.com'
};

// how often a status kept on buttons (the room's, the Pixels') is read, in seconds
// (StatusRefresher, status.js)
export const REFRESH_INTERVAL = 10;

// The seconds without a click before the page counts as idle: the status refresh and the
// open windows' polling pause until the next click (main.js).
export const TIMEOUT_INTERVAL = 60;

// The quick reads after an item is picked in the menu of a button with a status icon,
// so the icon shows what the pick did as soon as the device has done it: the seconds
// from the pick to the first read, then from each read landing to the next. After the
// last, the reads are REFRESH_INTERVAL seconds apart again (status.js).
export const STATUS_QUICK_REFRESH_DELAYS = [0.5, 1, 5];

// How many status reads in a row must go unanswered (a device its status marks
// unanswered, or the whole request) before the failure is shown: the first ones are
// quiet, the icons keeping their last state, and the last turns them red and shows the
// popup (status.js).
export const STATUS_READ_ATTEMPTS = 3;

// the seconds from a status read that went unanswered to the one that tries again
export const STATUS_RETRY_DELAY = 2;

// A dragged slider sends its level at most this often, in ms: the menus' sliders
// (dropdowns.js) and the Pixels window's (pixels.js).
export const SLIDER_MS = 80;

// how long the message popup shows a notice, in ms (showPopup(), error.js)
export const POPUP_MESSAGE_MS = 3000;

// how long the message popup shows a failure, in ms (error.js)
export const POPUP_ERROR_MS = 5000;

// how long the volume popup shows after a volume press, in ms (volctrl.js)
export const VOLUME_POPUP_MS = 2300;

// How long the room selector stays on a room before that room's status is read, in ms,
// so a run of swipes reads only the last room (RoomSwipe, core/rooms.js).
export const ROOM_REST_MS = 600;

// how long the colour picker's title names a colour just picked, in ms (colorprompt.js)
export const COLOR_PICKED_MESSAGE_MS = 5000;

// the theme colour until one is picked in the main menu (mainmenu.js)
export const THEME_DEFAULT_COLOR = '#1f2051';

// Above this brightness (0-255) the text on the theme colour goes black (mainmenu.js).
// Raise it to hold white longer; buttons are --main-trans-35, so they read about a third
// darker.
// black 0, blue 29, navy #1f2051 37, red 76, crimson 106, mid grey 128, orange 148, green 150
export const THEME_LIGHT_LUMA = 135;

// The Pixels group's Effects menu, in menu order, one [command, name] per effect: the
// command sent to the LED hosts and the name shown in the menu and the Pixels window.
// Every command is a video in rpi/effects/videos or an effect program run by
// rpi/ledparser.js; shuffle is picked on the server and textscroll opens the scroller.
export const LED_EFFECTS = [
  ['shuffle',    'Shuffle'],
  ['textscroll', 'Textscroll'],
  ['triangles',  'Triangles'],
  ['abstract',   'Abstract'],
  ['flames',     'Flames'],
  ['tunnel',     'Tunnel'],
  ['maze',       'Maze'],
  ['warp',       'Warp'],
  ['rays',       'Rays'],
  ['noise',      'Noise'],
  ['flurry',     'Flurry'],
  ['orbits',     'Orbits'],
  ['miami',      'Miami'],
  ['plasma',     'Plasma'],
  ['prism',      'Prism'],
  ['clouds',     'Clouds'],
  ['oscope',     'O-scope'],
  ['spectro',    'Spectro'],
  ['mario',      'Mario'],
  ['pokemon',    'Pokémon'],
  ['8bit',       '8-Bit'],
  ['stripes',    'Stripes'],
  ['bubbles',    'Bubbles'],
  ['spotlight',  'Spotlight'],
  ['beachball',  'Beachball'],
  ['spectrum',   'Spectrum'],
  ['fireworks',  'Fireworks'],
  ['vibrant',    'Vibrant'],
  ['voltage',    'Voltage'],
  ['ink',        'Ink'],
  ['gas',        'Gas'],
  ['water',      'Water'],
  ['strobe',     'Strobe'],
  ['gold',       'Gold'],
  ['chase',      'Chase']
];

// The bedroom's Relax menu, in menu order, one [sound, name] per relax sound: the sound
// sent to the Bedroom Pi and the name shown in the menu. A sound is the name of its
// file on the Media share, Sounds/Relaxation/<Sound>.mp3 with a capital first letter
// ('rain-2' plays Rain-2.mp3), in lower-case letters, digits and dashes.
export const RELAX_SOUNDS = [
  ['fan',       'Fan'],
  ['rain',      'Rain #1'],
  ['rain-2',    'Rain #2'],
  ['waterfall', 'Waterfall'],
  ['element',   'Element'],
  ['coldwar',   'Coldwar'],
  ['stream',    'Stream'],
  ['ocean',     'Ocean'],
  ['river',     'River'],
  ['forest',    'Forest'],
  ['wind',      'Wind'],
  ['storm',     'Storm'],
  ['thunder',   'Thunder'],
  ['traffic',   'Traffic'],
  ['beach',     'Beach'],
  ['ambient1',  'Ambient #1'],
  ['ambient2',  'Ambient #2'],
  ['harbour',   'Harbour'],
  ['campfire',  'Campfire'],
  ['warp',      'Warp'],
  ['meadow',    'Meadow']
];

// The swatches of the theme colour picker (main menu > Colors), one [hex, name] each.
export const THEME_COLORS = [
  ['#e83535', 'Crimson'],
  ['#4b0606', 'Garnet'],
  ['#32cd32', 'Lime'],
  ['#0d3d23', 'Forest'],
  ['#455197', 'Azure'],
  ['#1f2051', 'Navy'],
  ['#A796D1', 'Plum'],
  ['#FF6A00', 'Orange'],
  ['#92C7D9', 'Powder'],
  ['#473299', 'Gem']
];

// The swatches of the colour picker for the LED pixels and the ambient lights, one
// [hex, name] each.
export const DEVICE_COLORS = [
  ['#FF9329', 'Candle'],
  ['#FFC58F', 'Tungsten'],
  ['#FFF0DD', 'Halogen'],
  ['#FFF7FF', 'Sunlight'],
  ['#C9E2FF', 'Overcast'],
  ['#FF0000', 'Red'],
  ['#00FF00', 'Green'],
  ['#0000FF', 'Blue'],
  ['#4B00E6', 'Indigo'],
  ['#409CFF', 'Sky'],
  ['#FF1993', 'Pink'],
  ['#FFC0CB', 'Lavender'],
  ['#44B439', 'Forest'],
  ['#EE8262', 'Salmon'],
  ['#FFFF00', 'Yellow'],
  ['#F26D02', 'Orange'],
  ['#A700DC', 'Purple'],
  ['#FF06FF', 'Violet'],
  ['#FF83FA', 'Orchid'],
  ['#CD5B45', 'Coral'],
  ['#FF6347', 'Tomato'],
  ['#C0FF3E', 'Olive'],
  ['#76EEC6', 'Aquamarine'],
  ['#FF4500', 'Orangered'],
  ['#40E0D0', 'Turquoise']
];
