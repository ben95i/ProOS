// Clock: GET /api/time answers the server's date and time, for a controller that keeps
// its own clock in step with it (the BathroomLight Pico W asks at boot and every 12 h).
// Server only: the route is added by controller.js, which a Pi replaces with its own.
//
// { epoch: 1798570991, ms: 412, offset: -18000, zone: 'America/New_York',
//   nextChange: 1805007600, nextOffset: -14400 }
//
// epoch       the time now, in whole seconds since 1970-01-01 00:00:00 UTC
// ms          the milliseconds past that second, 0-999
// offset      what local time is ahead of UTC by now, in seconds (-18000 is UTC-05:00)
// zone        the server's time zone, by name
// nextChange  when the offset next changes (daylight saving starting or ending), as an
//             epoch in seconds, or 0 when it does not change within NEXT_CHANGE_DAYS
// nextOffset  the offset from nextChange on, in seconds (the same as offset when
//             nextChange is 0)
// Local time is epoch + offset, or epoch + nextOffset from nextChange on, so a clock set
// from one answer changes to and from daylight saving time on the second.

const { registerCommandRoute } = require('./utilities');

const ROUTE = '/api/time';
const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const SECONDS_PER_DAY = 86400;
// how far ahead a change of offset is looked for
const NEXT_CHANGE_DAYS = 400;

// What local time is ahead of UTC by at a time, in seconds:
// utcOffsetSeconds(1798570991000) -> -18000 in New York in winter
function utcOffsetSeconds(timeMs) {
    // minutes UTC is ahead of local time by: 300 for UTC-05:00
    const minutesBehindUtc = new Date(timeMs).getTimezoneOffset();
    const secondsBehindUtc = minutesBehindUtc * SECONDS_PER_MINUTE;
    // 0, never -0, for a zone on UTC
    return 0 - secondsBehindUtc;
}

// The first whole second after fromMs at which the offset is another than at fromMs,
// looked for over NEXT_CHANGE_DAYS: { changeMs, offset }, or null when it stays.
// A day at a time until the offset differs, then halved down to the second.
// nextOffsetChange(1798570991000) -> { changeMs: 1805007600000, offset: -14400 }
function nextOffsetChange(fromMs) {
    const currentOffset = utcOffsetSeconds(fromMs);
    const fromSeconds = Math.floor(fromMs / MS_PER_SECOND);
    // the offset is the old one at sameUntilSeconds and, once found, a new one at
    // changedBySeconds; both stay whole seconds, so the search ends on the exact second
    let sameUntilSeconds = fromSeconds;
    let changedBySeconds = null;
    for (let day = 1; day <= NEXT_CHANGE_DAYS; day++) {
        const daySeconds = fromSeconds + day * SECONDS_PER_DAY;
        if (utcOffsetSeconds(daySeconds * MS_PER_SECOND) !== currentOffset) {
            changedBySeconds = daySeconds;
            break;
        }
        sameUntilSeconds = daySeconds;
    }
    if (changedBySeconds === null) {
        return null;
    }
    while (changedBySeconds - sameUntilSeconds > 1) {
        const halfSpanSeconds = Math.floor((changedBySeconds - sameUntilSeconds) / 2);
        const middleSeconds = sameUntilSeconds + halfSpanSeconds;
        if (utcOffsetSeconds(middleSeconds * MS_PER_SECOND) === currentOffset) {
            sameUntilSeconds = middleSeconds;
        } else {
            changedBySeconds = middleSeconds;
        }
    }
    const changeMs = changedBySeconds * MS_PER_SECOND;
    return {
        changeMs: changeMs,
        offset: utcOffsetSeconds(changeMs)
    };
}

// The answer of /api/time for a time (see the top of the file):
// timeAnswer(Date.now())
function timeAnswer(nowMs) {
    const epochSeconds = Math.floor(nowMs / MS_PER_SECOND);
    const millisecondsPast = nowMs - epochSeconds * MS_PER_SECOND;
    const offsetNow = utcOffsetSeconds(nowMs);
    const change = nextOffsetChange(nowMs);
    let nextChangeSeconds = 0;
    let nextOffset = offsetNow;
    if (change !== null) {
        nextChangeSeconds = change.changeMs / MS_PER_SECOND;
        nextOffset = change.offset;
    }
    return {
        epoch: epochSeconds,
        ms: millisecondsPast,
        offset: offsetNow,
        zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        nextChange: nextChangeSeconds,
        nextOffset: nextOffset
    };
}

/**
 * Adds GET /api/time to the app.
 * @param {object} app - the express app
 */
function registerClockRoutes(app) {
    registerCommandRoute(app, ROUTE, () => timeAnswer(Date.now()));
}

module.exports = { registerClockRoutes };
