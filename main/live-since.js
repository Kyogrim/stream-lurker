// A platform's broadcast start, as a scan result carries it. liveSince is
// ISO 8601 in UTC ("2026-10-19T09:00:17.000Z"), or '' when the start is not a
// time this can read. Tested in test/main-live-since.test.js.
//
// Kick's v1 channel API sends "2026-10-19 09:00:17" with no zone, and it is
// UTC (the v2 API gives the same moment as "2026-10-19T09:00:17.000000Z").
// The dashboard's new Date() reads a zoneless string as local time, so Kick
// uptime was off by the PC's offset: west of UTC it was hidden for the first
// hours of a stream and then short by that many, east of UTC it was too long.
// Twitch and YouTube send a zone, so their uptime never was.
//
// The fields are read and range-checked here rather than handed to
// Date.parse, which rolls "2026-02-30" over to March 2 and guesses at
// anything that is not ISO.

// Every ISO 8601 form a platform or its database might print: a space for
// the T (Kick's v1), a comma for the decimal point, an offset as +09, +0900
// or +09:00 (PostgreSQL prints "+00"). No zone is UTC, which is what Kick
// means by it; the PC's own zone never is.
const TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}(?::?\d{2})?)?$/i;

function isoOrEmpty(value) {
  if (typeof value !== 'string') return '';
  const m = TIME.exec(value.trim());
  if (!m) return '';
  const [, y, mo, d, h, mi, s = '0', frac = '', zone = 'Z'] = m;
  // setUTCFullYear, not Date.UTC: Date.UTC reads a year below 100 as 19xx.
  const at = new Date(0);
  at.setUTCFullYear(+y, +mo - 1, +d);
  at.setUTCHours(+h, +mi, +s, Number(frac.slice(0, 3).padEnd(3, '0')));
  // Date carries an out-of-range field into the next one (Feb 30 is Mar 2,
  // 10:60 is 11:00); a field that did not come back unchanged was not a real
  // time.
  if (at.getUTCFullYear() !== +y || at.getUTCMonth() !== +mo - 1 || at.getUTCDate() !== +d
    || at.getUTCHours() !== +h || at.getUTCMinutes() !== +mi || at.getUTCSeconds() !== +s) return '';
  let offsetMinutes = 0;
  if (zone.toUpperCase() !== 'Z') {
    const oh = +zone.slice(1, 3);
    const om = zone.length > 3 ? +zone.slice(-2) : 0;
    if (oh > 23 || om > 59) return '';
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (oh * 60 + om);
  }
  const iso = new Date(at.getTime() - offsetMinutes * 60000).toISOString();
  // An offset can push year 0000 or 9999 out of four digits ("-000001-12-31",
  // "+010000-01-01"). sessionKeyFor (scan-planner.js) takes the first 19
  // characters as the broadcast's identity, so this never changes width.
  return iso.length === 24 ? iso : '';
}

// The scan-result fields for a start the platform sent: liveSince, and when
// that comes out '' for a start that was there, sessionId as the first 19
// characters of its text. Go-live alerts and auto-open dedupe key on the
// start (sessionKeyFor), and with neither the key falls back to the day, so
// a start this cannot read would be alerted again, and a cell the user closed
// reopened, at local midnight. That is exactly the key the raw text gave
// before liveSince was normalized, so dedupe is unchanged for such a start;
// it only loses its uptime.
function startFields(value) {
  const liveSince = isoOrEmpty(value);
  return liveSince || !value ? { liveSince } : { liveSince, sessionId: String(value).substring(0, 19) };
}

module.exports = { isoOrEmpty, startFields };
