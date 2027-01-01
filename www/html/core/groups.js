// Automate - the main grid's hideable groups: a group (.btn-group, groups.css) that a
// press on its title or its hide icon takes off the page, leaving its icon in the top
// bar, where a press brings it back. A group's module draws the label and registers its
// listeners, and the page names the groups its rooms hide and show themselves.
// See www/CLAUDE.md, *Hiding groups*.

// a hidden group is not drawn (groups.css)
const GROUP_HIDDEN_CLASS = 'btn-group--hidden';
// a hideable group's label, which names its group, and the title inside it
const GROUP_LABEL_ATTRIBUTE = 'data-hide-group';
const GROUP_TITLE_CLASS = 'btn-group-title';
// the top bar's container of the hidden groups' icons (hiddenGroupIconsTemplate())
const HIDDEN_GROUP_ICONS_ID = 'nav-hidden-groups';
// The groups the user has hidden, kept in the browser (localStorage) as the theme colour
// is: their ids joined by commas, 'apt-group,room-group'.
const HIDDEN_GROUPS_KEY = 'hidden-groups';
const HIDDEN_GROUPS_SEPARATOR = ',';

// the groups hidden now, starting as the ones kept in the browser
const hiddenGroupIds = new Set(savedHiddenGroupIds());
// the groups the rooms hide and show themselves, whose state is never kept
let roomGroupIds = [];
// the top bar icons as last drawn, so they are drawn again only when they differ
let drawnIconsMarkup = '';

// the ids of the hidden groups, as kept in the browser
function savedHiddenGroupIds() {
  const saved = localStorage.getItem(HIDDEN_GROUPS_KEY);
  if (saved === null || saved === '') {
    return [];
  }
  return saved.split(HIDDEN_GROUPS_SEPARATOR);
}

// The id of a hideable group's title: groupTitleId('pixels-group') -> 'pixels-group__title'
function groupTitleId(groupId) {
  return `${groupId}__title`;
}

// the id of a hideable group's hide icon
function groupHideId(groupId) {
  return `${groupId}__hide`;
}

// the id of a hidden group's icon in the top bar
function groupShowId(groupId) {
  return `${groupId}__show`;
}

// An attribute for a template, or nothing when it has no value:
// optionalAttribute('id', 'room-group-icon') -> ' id="room-group-icon"'
function optionalAttribute(name, value) {
  if (value === undefined) {
    return '';
  }
  return ` ${name}="${value}"`;
}

// A group's label. hideable true makes its title and the hide icon at its right end
// hide the group, groupId being the group's own id; iconId and textId are optional ids.
// groupLabelTemplate({ groupId: 'pixels-group', hideable: true, icon: 'fad fa-stars', label: 'Pixels' })
export function groupLabelTemplate({ groupId, hideable, icon, label = '', iconId, textId }) {
  const iconMarkup = `<i${optionalAttribute('class', icon)}${optionalAttribute('id', iconId)}></i>`;
  const textMarkup = `<span${optionalAttribute('id', textId)}>${label}</span>`;
  if (!hideable) {
    return `<div class="btn-group-label">${iconMarkup}${textMarkup}</div>`;
  }
  return `<div class="btn-group-label btn-group-label--hideable" ${GROUP_LABEL_ATTRIBUTE}="${groupId}">
      <div class="${GROUP_TITLE_CLASS}" id="${groupTitleId(groupId)}">${iconMarkup}${textMarkup}</div>
      <div class="btn-group-hide" id="${groupHideId(groupId)}"><i class="fas fa-eye-slash"></i></div>
    </div>`;
}

// The listeners of a hideable group, for registerListeners(): its title and hide icon
// hide it, and its top bar icon shows it again.
// registerListeners(groupHideListeners('pixels-group'))
export function groupHideListeners(groupId) {
  return {
    [groupTitleId(groupId)]: () => setGroupHidden(groupId, true),
    [groupHideId(groupId)]: () => setGroupHidden(groupId, true),
    [groupShowId(groupId)]: () => setGroupHidden(groupId, false)
  };
}

// The top bar's container of the hidden groups' icons, drawn into the bar by topnav.js.
export function hiddenGroupIconsTemplate() {
  return `<div id="${HIDDEN_GROUP_ICONS_ID}"></div>`;
}

// Draws each hideable group on or off the page, and in the top bar the hidden ones' own
// title icons, in grid order from the left.
function drawHiddenGroups() {
  let iconsMarkup = '';
  document.querySelectorAll(`[${GROUP_LABEL_ATTRIBUTE}]`).forEach(label => {
    const groupId = label.getAttribute(GROUP_LABEL_ATTRIBUTE);
    const hidden = hiddenGroupIds.has(groupId);
    document.getElementById(groupId).classList.toggle(GROUP_HIDDEN_CLASS, hidden);
    if (hidden) {
      const titleIcon = label.querySelector(`.${GROUP_TITLE_CLASS} i`);
      iconsMarkup += `<a class="nav-icon" id="${groupShowId(groupId)}"><i class="${titleIcon.className}"></i></a>`;
    }
  });
  if (iconsMarkup !== drawnIconsMarkup) {
    document.getElementById(HIDDEN_GROUP_ICONS_ID).innerHTML = iconsMarkup;
    drawnIconsMarkup = iconsMarkup;
  }
}

// notes a group as hidden or shown, with nothing drawn or kept
function markGroupHidden(groupId, hidden) {
  if (hidden) {
    hiddenGroupIds.add(groupId);
  } else {
    hiddenGroupIds.delete(groupId);
  }
}

// Hides or shows a group at the user's press, and keeps it in the browser for every
// room; a group the rooms hide themselves is changed only until a room is drawn.
// setGroupHidden('apt-group', true)
export function setGroupHidden(groupId, hidden) {
  markGroupHidden(groupId, hidden);
  const setByRooms = roomGroupIds.includes(groupId);
  if (!setByRooms) {
    const hiddenIds = Array.from(hiddenGroupIds);
    const keptIds = hiddenIds.filter(hiddenId => !roomGroupIds.includes(hiddenId));
    localStorage.setItem(HIDDEN_GROUPS_KEY, keptIds.join(HIDDEN_GROUPS_SEPARATOR));
  }
  drawHiddenGroups();
}

// Hides each group the rooms hide themselves in the rooms its row names, and shows it
// in every other, as a room is drawn. groupHiddenRooms is the page's table (main.js).
// setGroupsForRoom('br', { 'pixels-group': ['br', 'bthr'] })
export function setGroupsForRoom(roomKey, groupHiddenRooms) {
  roomGroupIds = Object.keys(groupHiddenRooms);
  roomGroupIds.forEach(groupId => {
    const hiddenRooms = groupHiddenRooms[groupId];
    const hiddenInRoom = hiddenRooms.includes(roomKey);
    markGroupHidden(groupId, hiddenInRoom);
  });
  drawHiddenGroups();
}
