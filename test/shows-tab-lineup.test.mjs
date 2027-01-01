// Tests for the Shows tab's dated lineup (Jan 2027; follow-up to the
// msg 294 location-watch build, PR #215):
//   - the tab renders from the SAME dated lineup the planner uses --
//     the SHOWS section served in park_intel_dl_dynamic, read through
//     the one client accessor (getServedSection) -- with NO static
//     client-side show list. The hand-maintained list this replaced
//     carried stale celebration framing and a frozen end date while the
//     planner moved to the dated lineup; both lists are gone.
//   - the client's window predicate (showTabRunsOn, extracted from
//     app.html) agrees with the server's showRunsOn on every lineup
//     entry across the transition dates -- same window semantics, not
//     a second interpretation.
//   - the tab's grouping (showTabSections, extracted) puts the
//     Feb 19, 2027 transitions on the right side of the line for a
//     trip's dates, and tipOnly entries (The Muppets Take Carthay
//     Circle) group as tips, never as timed shows.
//
//   node --test test/shows-tab-lineup.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { DEFAULT_SHOWS, showRunsOn } from '../api/schedule-shows.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = fs.readFileSync(path.join(ROOT, 'app.html'), 'utf8');

function sliceRange(startMarker, endMarker) {
  const s = APP.indexOf(startMarker);
  assert.ok(s !== -1, 'range start not found: ' + startMarker);
  const e = APP.indexOf(endMarker, s + startMarker.length);
  assert.ok(e > s, 'range end not found: ' + endMarker);
  return APP.slice(s, e);
}

// The Shows-tab region: the renderer + its helpers, up to the Nav code.
const SHOWS_REGION = sliceRange('//    Shows tab', '//    Nav');
// The pure helpers only (no DOM, no fetch) -- evaluated and driven below.
const PURE_SRC = sliceRange('function showTabRunsOn', 'function fetchShowTabLineup');
const ctx = vm.createContext({});
vm.runInContext(PURE_SRC, ctx);
const { showTabRunsOn, showTabSections, showTabDaysLabel } = ctx;
assert.equal(typeof showTabRunsOn, 'function', 'showTabRunsOn extracted');
assert.equal(typeof showTabSections, 'function', 'showTabSections extracted');
assert.equal(typeof showTabDaysLabel, 'function', 'showTabDaysLabel extracted');

const LINEUP = DEFAULT_SHOWS.shows;
const byName = (n) => LINEUP.find(s => s.name === n);
function sectionNames(sections, label) {
  const sec = sections.find(s => s.label === label);
  return sec ? sec.shows.map(s => s.name) : [];
}
function allNames(sections) {
  return sections.flatMap(s => s.shows.map(x => x.name));
}

test('shows tab: no stale celebration strings remain anywhere in app.html', () => {
  assert.ok(!APP.includes('70th'), 'app.html still carries 70th framing');
  assert.ok(!APP.includes('Aug 9'), 'app.html still carries the frozen Aug 9 end date');
});

test('shows tab: no static client-side show list remains', () => {
  assert.ok(!/const SHOWS\s*=/.test(APP), 'the dead const SHOWS list is still in app.html');
  // The renderer region must not hard-code any lineup names -- a name
  // typed here is a second list waiting to disagree with the planner.
  for (const name of ['Paint the Night', 'Fantasmic', 'World of Color', 'Celebrate Happy',
                      'Tapestry of Happiness', 'Shadows of Memory', 'Magic Happens', 'Muppets']) {
    assert.ok(!SHOWS_REGION.includes(name), 'shows region hard-codes a show name: ' + name);
  }
});

test('shows tab: the lineup comes from the served SHOWS section via the one accessor', () => {
  const fetchSrc = sliceRange('function fetchShowTabLineup', 'function renderShows');
  assert.ok(fetchSrc.includes("/api/cache?key=park_intel_dl_dynamic"),
    'tab does not fetch the served dynamic cache the planner\'s lineup ships in');
  assert.ok(fetchSrc.includes("getServedSection(res&&res.data,'SHOWS')") ||
            fetchSrc.includes('getServedSection(res && res.data, \'SHOWS\')') ||
            /getServedSection\([^)]*'SHOWS'\)/.test(fetchSrc),
    'tab does not read sections.SHOWS through getServedSection');
  const renderSrc = sliceRange('function renderShows', '//    Nav');
  assert.ok(renderSrc.includes('tpcpRealDays()'), 'renderShows does not filter by the trip\'s dates');
  assert.ok(renderSrc.includes('showTabSections('), 'renderShows does not group through showTabSections');
});

test('shows tab: window predicate agrees with the server showRunsOn on every entry and date', () => {
  const dates = [null, undefined, '2027-01-15', '2027-02-18', '2027-02-19',
                 '2027-03-02', '2027-03-03', '2027-05-24', '2027-05-25', '2027-06-15'];
  for (const show of LINEUP) {
    for (const d of dates) {
      assert.equal(showTabRunsOn(show, d), showRunsOn(show, d),
        `window mismatch for ${show.name} on ${String(d)}`);
    }
  }
});

test('shows tab: a trip before Feb 19, 2027 sees the outgoing lineup only', () => {
  const names = allNames(showTabSections(LINEUP, ['2027-02-17', '2027-02-18']));
  assert.ok(names.includes('World of Color - Happiness!'));
  assert.ok(names.includes('Wondrous Journeys'));
  assert.ok(names.includes('Fantasmic!'));
  assert.ok(names.includes('Paint the Night Parade'));
  assert.ok(!names.includes('World of Color'), 'replacement WoC leaked into a pre-transition trip');
  assert.ok(!names.includes('Remember... Dreams Come True'));
  assert.ok(!names.includes('The Muppets Take Carthay Circle'));
  assert.ok(!names.includes('Magic Happens'));
});

test('shows tab: a trip on/after Feb 19, 2027 sees the incoming lineup', () => {
  const names = allNames(showTabSections(LINEUP, ['2027-02-19']));
  assert.ok(names.includes('World of Color'));
  assert.ok(names.includes('Remember... Dreams Come True'));
  assert.ok(!names.includes('World of Color - Happiness!'), 'superseded WoC still shown after its window');
  assert.ok(!names.includes('Wondrous Journeys'), 'superseded fireworks still shown after their window');
  assert.ok(!names.includes('Magic Happens'), 'Magic Happens appears before its May 25 return');
});

test('shows tab: a trip straddling Feb 19 sees both sides of the transition', () => {
  const names = allNames(showTabSections(LINEUP, ['2027-02-18', '2027-02-19']));
  assert.ok(names.includes('World of Color - Happiness!'));
  assert.ok(names.includes('World of Color'));
  assert.ok(names.includes('Wondrous Journeys'));
  assert.ok(names.includes('Remember... Dreams Come True'));
});

test('shows tab: the Muppets show groups as a tip, never as a timed show', () => {
  const sections = showTabSections(LINEUP, ['2027-02-20']);
  const tips = sectionNames(sections, 'Limited-Time Tips');
  assert.deepEqual(Array.from(tips), ['The Muppets Take Carthay Circle']);
  assert.ok(!sectionNames(sections, 'Nighttime Shows').includes('The Muppets Take Carthay Circle'));
  const tipSec = sections.find(s => s.label === 'Limited-Time Tips');
  assert.ok(tipSec.shows.every(s => s.tipOnly === true), 'a non-tip entry landed in the tips group');
  // After its verifyBy passes, the tip drops off until re-verified.
  const later = allNames(showTabSections(LINEUP, ['2027-05-25']));
  assert.ok(!later.includes('The Muppets Take Carthay Circle'));
});

test('shows tab: Magic Happens joins the daytime group from May 25, 2027', () => {
  const sections = showTabSections(LINEUP, ['2027-05-25']);
  assert.deepEqual(Array.from(sectionNames(sections, 'Daytime Shows & Parades')), ['Magic Happens']);
  assert.ok(!sectionNames(sections, 'Nighttime Shows').includes('Magic Happens'),
    'a daytime parade must never render as a nighttime show');
});

test('shows tab: with no known dates, windowed entries stay hidden (gate-safe)', () => {
  const names = allNames(showTabSections(LINEUP, []));
  assert.deepEqual(Array.from(names).slice().sort(), ['Fantasmic!', 'Paint the Night Parade']);
});

test('shows tab: window labels state the dated window, not a frozen claim', () => {
  assert.equal(showTabDaysLabel(byName('World of Color')), 'From Feb 19, 2027');
  assert.equal(showTabDaysLabel(byName('World of Color - Happiness!')), 'Through Feb 18, 2027');
  assert.equal(showTabDaysLabel(byName('Fantasmic!')), 'Nightly');
  assert.ok(showTabDaysLabel(byName('The Muppets Take Carthay Circle')).startsWith('Limited time'));
});
