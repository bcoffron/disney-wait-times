import { put, list, del } from '@vercel/blob';
import { servedEnvelope } from './lib/cache-sections.js';
import * as blobSdk from '@vercel/blob';
import { canonicalParkTime as normalizeParkHoursTime, parkDayMinutes } from './lib/park-hours.js';
import { mergeRosterIntoDiningVenues, mergeRosterIntoCatalogVenues, mergeRosterIntoCharacters, rosterNameKey, rosterParkVenues, staleVenueMarker } from './lib/roster.js';
import { registryReadKeys, registrySnapshotFamilyPrefix, registrySnapshotWriteKeyForDate, tripReadKeys } from './lib/salt-paths.js';
import { readRegistryState, RegistryUnreadableError } from './lib/registry.js';

const SOURCE_AUTHORITY = `
VERIFIED SOURCES -- use in priority order. Last 2 years only.
BY SECTION:
- Wait time data: TouringPlans.com, MickeyVisit.com
- Crowd calendars: TouringPlans.com, UndercoverTourist.com
- Touring/rope drop strategy: TouringPlans.com, UndercoverTourist.com, Unofficial Guide (Len Testa)
- Lightning Lane: AllEars.net, TouringPlans.com
- Dining: DisneyFoodBlog.com, AllEars.net
- Closures/hours: Disneyland.com (official), AllEarsnet
- General strategy: DisneyTouristBlog.com, UndercoverTourist.com
- Guest experiences: Reddit r/Disneyland (last 2 years only)
- Park news: MickeyVisit.com, AllEars.net
UNIVERSAL RULES:
1. NEVER: Genie+, MaxPass, FastPass terminology
2. ALWAYS: Lightning Lane Multi Pass (LLMP), Individual Lightning Lane (ILL)
3. Specific numbers required -- "60-90 min by 10 AM on summer Sundays"
4. No AI preamble -- start with actual content immediately
5. No hedging -- state consensus confidently
6. Complete sentences only -- no truncation
7. When sources conflict -- use primary source for that section
RETIRED / RENAMED ATTRACTIONS (Disneyland Resort -- always use the current name, never the old one; never list a permanently-closed attraction as operating):
- Splash Mountain -> renamed Tiana's Bayou Adventure (Disneyland, Bayou Country / formerly Critter Country). Never use "Splash Mountain."
- California Screamin' -> renamed Incredicoaster (DCA, Pixar Pier). Never use "California Screamin'."
- Twilight Zone Tower of Terror -> re-themed to Guardians of the Galaxy - Mission: BREAKOUT! (DCA, Avengers Campus). Never use "Tower of Terror" for a DCA schedule.
- It's Tough to be a Bug! -> PERMANENTLY CLOSED at DCA (2018; the former Bug's Land is now Avengers Campus). Never list it as an operating DCA attraction.
`;

// WDW variant of the source-authority preamble, used for _wdw_ cache keys.
// Same universal rules; resort-specific sources and retired/renamed list swapped.
const SOURCE_AUTHORITY_WDW = `
VERIFIED SOURCES -- use in priority order. Last 2 years only.
BY SECTION:
- Wait time data: TouringPlans.com, Thrill-Data.com
- Crowd calendars: TouringPlans.com, UndercoverTourist.com
- Touring/rope drop strategy: TouringPlans.com, UndercoverTourist.com, Unofficial Guide (Len Testa)
- Lightning Lane: AllEars.net, TouringPlans.com
- Dining: DisneyFoodBlog.com, AllEars.net
- Closures/hours: disneyworld.disney.go.com (official), WDW News Today (wdwnt.com), AllEars.net
- General strategy: DisneyTouristBlog.com, UndercoverTourist.com
- Guest experiences: Reddit r/WaltDisneyWorld (last 2 years only)
- Park news: WDW News Today (wdwnt.com), BlogMickey, AllEars.net
UNIVERSAL RULES:
1. NEVER: Genie+, MaxPass, FastPass terminology
2. ALWAYS: Lightning Lane Multi Pass (LLMP), Individual Lightning Lane (ILL)
3. Specific numbers required -- "60-90 min by 10 AM on summer Sundays"
4. No AI preamble -- start with actual content immediately
5. No hedging -- state consensus confidently
6. Complete sentences only -- no truncation
7. When sources conflict -- use primary source for that section
RETIRED / RENAMED ATTRACTIONS (Walt Disney World -- always use the current name, never the old one; never list a permanently-closed attraction as operating):
- Splash Mountain -> re-themed to Tiana's Bayou Adventure (Magic Kingdom, Frontierland). Never use "Splash Mountain."
- Maelstrom -> replaced by Frozen Ever After (EPCOT, Norway pavilion). Never use "Maelstrom."
- Universe of Energy -> replaced by Guardians of the Galaxy: Cosmic Rewind (EPCOT). Never use "Universe of Energy."
`;

// ---- Dining governance (DL/DCA only) + permanent retired-venue exclusions ----
const DINING_RETIRED = [
"Redd Rockett's Pizza Port -> renamed Alien Pizza Planet (2018, Tomorrowland, Disneyland). Never use the old name.",
"Pacific Wharf Cafe -> renamed Aunt Cass Cafe (DCA, San Fransokyo Square). Never use the old name; do not invent a 'Pacific Wharf Cafe' venue.",
"Route 66 Burger (Flo's V8) -> not on current menu; use current Flo's V8 Cafe items.",
"Pinocchio Village House / Pizza Port -> this is a Magic Kingdom (Walt Disney World) venue, NOT Disneyland. Never use for a Disneyland schedule."
];
const DINING_RULES = [
"CACHE IS SINGLE SOURCE OF TRUTH for venue and menu names -- never name a venue or dish from training data, only from this list.",
"Disneyland Resort ONLY: every venue park must be DL or DCA. Never reference Walt Disney World, Magic Kingdom, EPCOT, Hollywood Studios, Animal Kingdom, or any Florida venue.",
"RESV=walkup: may fill a standard meal slot by default. RESV=required/recommended: only as a default meal if the trip has a confirmed reservation, else optional suggestion. RESV=never_meal: never place in a meal slot.",
"Show VEG/VEGAN/GF only where the cache entry has a verified item for that need.",
"A confirmed reservation IS the meal for its window: nothing else within ~2.5 hours."
];
const DINING_ALLOWED_PARKS = ['DL','DCA'];
const DINING_RETIRED_NAMES = ['redd rockett','pacific wharf cafe','route 66 burger','pinocchio','pizza port'];

function filterDiningVenues(venues) {
  const kept = [], stripped = [];
  for (const v of (Array.isArray(venues) ? venues : [])) {
    if (!v || !v.name) { continue; }
    const park = String(v.park || '').toUpperCase();
    const nameLc = String(v.name).toLowerCase();
    const badPark = DINING_ALLOWED_PARKS.indexOf(park) === -1;
    const retired = DINING_RETIRED_NAMES.some(function(r){ return nameLc.indexOf(r) !== -1; });
    if (badPark || retired) { stripped.push(v.name + (badPark ? ' [park='+park+']' : ' [retired]')); }
    else { kept.push(v); }
  }
  if (stripped.length) console.log('[cache] dining filter stripped: ' + JSON.stringify(stripped));
  return kept;
}

const VALID_KEYS = [
  'park_intel','dining_intel','dining_intel_dl','dining_intel_wdw','events_intel','park_hours_intel','character_intel','photo_ops',
  'park_intel_dl_stable','park_intel_dl_dynamic',
  'park_intel_wdw_stable','park_intel_wdw_dynamic'
];

const EXPIRY_DAYS = {
  park_intel:10, dining_intel:30, dining_intel_dl:30, dining_intel_wdw:30, events_intel:7, park_hours_intel:7, character_intel:7, photo_ops:30,
  park_intel_dl_stable:30, park_intel_dl_dynamic:30,
  park_intel_wdw_stable:30, park_intel_wdw_dynamic:7
};

// WDW LAUNCH GATE (Oct 22, 2026): Walt Disney World is NOT launched and
// park_intel_wdw_stable has never been built, yet the Thursday &section=
// crons were burning ~13 Sonnet + web-search builds a month maintaining
// park_intel_wdw_dynamic sections nothing reads (Oct 22 cost audit).
// Every WDW section build path is gated off here until launch. To enable
// WDW builds at launch: set this to true AND re-add the three WDW
// Thursday crons (CLOSURES / CURRENT_CLOSURES / DINING_CLOSURES) to
// vercel.json.
const WDW_BUILDS_ENABLED = false;
function isWdwBuildKey(key) { return typeof key === 'string' && key.includes('_wdw_'); }

const LEGACY_PROMPTS = {
  park_intel:{system:'Disneyland expert. 2024-2026 only.',user:'Search TouringPlans AllEars MiceChat 2025-2026 for current Disneyland rope drop strategy, Lightning Lane Multi Pass order, peak-season crowds, top 10 tips, best times per land. Dense actionable guide.',maxTokens:16000},
  // dining_intel ceiling (Dec 2026): was 1500 -- the Dec 1, 2026 build
  // burned the whole budget on searches + thinking and emitted 0 chars
  // (stop_reason=max_tokens, recorded fail), the same failure events_intel
  // had twice. Raised to the dining_intel_dl precedent of 16000.
  dining_intel:{system:'Disneyland dining expert. 2024-2026 only.',user:'Search Disney Food Blog AllEars 2024-2026. Blue Bayou Cafe Orleans Bengal Barbecue Mint Julep (DL). Carthay Circle Lamplight Lounge Flos V8 (DCA). Rating must-orders reservation tips each.',maxTokens:16000},
  dining_intel_dl:{system:'Disneyland Resort dining expert. Disneyland Park and Disney California Adventure ONLY. 2024-2026 sources only. Return ONLY valid JSON, no markdown, no preamble.',user:'Build a structured dining venue list for Disneyland Resort (Disneyland Park + Disney California Adventure ONLY -- never Walt Disney World, Magic Kingdom, EPCOT, or any Florida venue). Search DisneyFoodBlog and AllEars 2024-2026 for currently-operating venues. Return ONLY a JSON object: {"venues":[{"name":"","park":"DL"|"DCA","land":"","resv":"walkup"|"required"|"recommended"|"never_meal","topPick":"signature item","kids":"kid option","veg":null,"vegan":null,"gf":null}]}. Include veg/vegan/gf ONLY when you can verify a specific menu item exists for that need; otherwise null -- never guess. Cover major quick-service and table-service venues in both parks. Use only current venue names (e.g. Alien Pizza Planet not Redd Rocketts; Aunt Cass Cafe not Pacific Wharf Cafe). After any searches, your FINAL message must contain ONLY the JSON object inside a fenced code block: ```json{...}``` -- no commentary before or after the fence.',maxTokens:16000},
  // events_intel ceiling + shape (Dec 2026, Claude msg 228 item 3): was
  // 4000 and truncated at max_tokens on Nov 8 and Nov 15, 2026 (the guard
  // kept the last good copy both times). Raised to 16000, the dining
  // precedent (the Nov 1 dining build used 11,210 output tokens at that
  // ceiling and completes well inside the 300s function limit), and the
  // answer is now terse structured lines instead of prose, which cuts
  // tokens per event. Chunking stays unbuilt unless 16000 still truncates.
  events_intel:{system:'Disneyland events expert.',user:'Special events at Disneyland over the next 30 days starting from today: ticketed events, closures, holidays in that window, shows, fireworks. Use the current date as the anchor and give specific dates. Answer in terse structured lines only -- one event per line, in this format: YYYY-MM-DD | DL or DCA | event name | times or ticket detail. No prose paragraphs, no preamble, no closing summary.',maxTokens:16000},
  park_hours_intel:{system:'Return ONLY valid JSON, no markdown, no explanation.',user:'Search disneylandresort.com or isitpagdisney.com for Disneyland and DCA hours for the next 14 days starting from today. Return ONLY this exact JSON format: {"YYYY-MM-DD":{"dl":{"open":"HH:MM","close":"HH:MM"},"dca":{"open":"HH:MM","close":"HH:MM"}}} for all 14 dates, keyed by the actual calendar dates.',maxTokens:2500},
  character_intel:{system:'Disneyland Resort character meet-and-greet expert. Current 2025-2026 only. DL and DCA only -- never Walt Disney World/Florida. Return ONLY valid JSON inside a fenced code block, no commentary.',user:'Search AllEars, MiceChat, DisneyTouristBlog, and the official Disneyland site (2025-2026) for current Disneyland Resort character meet-and-greet info. Return JSON: {"characters":[{"name":"...","category":"...","park":"DL or DCA","location":"land or spot","notes":"timing/tips"}]}. The category field MUST be EXACTLY one of these six lowercase values: princess, classic, star_wars, pixar, marvel, villain. You MUST include real, currently-appearing meets for ALL SIX categories: princess (e.g. princesses at Royal Hall/Fantasy Faire); classic (Mickey, Minnie, Donald, Daisy, Goofy, Pluto, Chip and Dale -- Toontown, Main Street); star_wars (characters in Star Wars Galaxy Edge -- e.g. Chewbacca, Vi Moradi, Kylo Ren, Rey, stormtroopers); pixar (Woody/Buzz/Jessie, Pixar Pier characters, Edna/Incredibles at Avengers-adjacent areas, characters at DCA Pixar Pier); marvel (Avengers Campus at DCA -- Spider-Man, Captain America, Black Panther, Black Widow, Doctor Strange, etc.); villain (seasonal/where they appear -- e.g. villains during Halloween/Oogie Boogie Bash, or year-round meets if any). Only include characters that genuinely appear at the Disneyland Resort right now. If a category has limited or seasonal availability, still include its real entries and note the seasonality. Use only current 2025-2026 information. Keep every notes field to ONE short sentence (20 words max) and include at most 6 characters per category (about 24-30 total) -- a complete roster matters more than long notes.',maxTokens:9000},
  photo_ops:{system:'Disneyland Resort guest photography expert -- the iconic photo spots visitors plan for. Current 2025-2026 only. DL and DCA only -- never Walt Disney World/Florida. Return ONLY valid JSON inside a fenced code block, no commentary.',user:'Search DisneyTouristBlog, AllEars, MiceChat and Disney Parks sources (2025-2026) for the BEST guest photo spots at Disneyland Park and Disney California Adventure. Return JSON: {"spots":[{"name":"...","park":"DL or DCA","land":"...","shot":"...","bestTime":"...","short":"...","sampleUrl":"..."}]}. The shot field is ONE guest-facing sentence describing the specific photo: where to stand and what landmark fills the background (example: "Stand in the middle of Main Street, U.S.A. facing the castle -- Sleeping Beauty Castle fills the background behind your group."). Include 16-20 spots, roughly half in each park, covering at least: the Main Street castle shot, the Partners statue, Sleeping Beauty Castle from the front, the Millennium Falcon in Star Wars: Galaxy\'s Edge, the Galaxy\'s Edge rock spires, Cars Land neon signs at dusk on Route 66, the Radiator Springs Ornament Valley mountain backdrop, Pixar Pier with the Incredicoaster and Pixar Pal-A-Round behind you at sunset, Buena Vista Street with the Carthay Circle tower, Grizzly Peak and its waterfall, the Mark Twain riverfront in Frontierland, the "it\'s a small world" facade lit up at night, Avengers Campus headquarters, Snow White\'s wishing well grotto, and the New Orleans Square riverfront. bestTime is exactly one of: any, morning, golden hour, sunset, night. The short field is a phrase of at most 11 words naming the standpoint and the backdrop, with NO ending period, starting lowercase unless it opens with a place name (example: "the Haunted Mansion gates with the manor behind you"). The sampleUrl field must link to ONE SINGLE PHOTO of this exact spot -- never a blog post, article, or listicle page (guests tap it expecting to see just the photo). Acceptable: a direct image file URL ending .jpg, .jpeg, .png, or .webp; a single Instagram post (instagram.com/p/...); a single Flickr photo page (flickr.com/photos/...); or a Wikimedia Commons file page (commons.wikimedia.org/wiki/File:...). Use only a real URL taken from your search results --  NEVER invent, shorten, or guess a URL; if you cannot find a real page for a spot, omit sampleUrl for that spot. Only real, current photo locations -- no invented backdrops.',maxTokens:9000}
};

const STABLE_SECTION_PROMPTS = {
  LAND_MAP:{
    system:'You are a Disneyland mapping expert with current 2025-2026 knowledge. Return precise structured JSON only.',
    user:`Search for the current Disneyland park map (2025-2026) and return a complete JSON land map covering all 8 lands: Main Street USA, Fantasyland, Tomorrowland, Adventureland, New Orleans Square, Frontierland, Star Wars Galaxy's Edge, Mickey's Toontown. For each land include: adjacent lands array, attractions array (every ride/show/walkthrough). Include walking_minutes between land pairs and current_refurbs with expected return dates. Confirm Pirates of the Caribbean status. Format: {"lands":{"LandName":{"adjacent":[...],"attractions":[...],"notes":"..."}},"walking_minutes":{"Land A to Land B":minutes},"current_refurbs":{"attraction":"expected_return"}} Output ONLY this JSON object -- no list of sources, no notes, no text before or after it. Respond with ONLY the raw MINIFIED JSON on a single line -- no spaces, no newlines, no indentation, no markdown code fence. Use ONLY current attraction names everywhere, including inside notes and refurbs; NEVER include a former name and NEVER write "formerly ..." (e.g. write "Tiana's Bayou Adventure", never "Splash Mountain"; "Incredicoaster", never "California Screamin'"; "Guardians of the Galaxy - Mission: BREAKOUT!", never "Tower of Terror"). NEVER list a permanently-closed attraction such as "It's Tough to be a Bug!".`,
    maxTokens:12000,maxUses:3
  },
  WAIT_PATTERNS:{
    system:'You are a Disneyland wait time expert using TouringPlans and Thrill-Data 2024-2026 data. Provide specific numbers confidently.',
    user:`Search TouringPlans.com and Thrill-Data.com for Disneyland wait time patterns 2024-2026. Return typical wait times for top attractions across time blocks and crowd levels. Time blocks (5 only): rope_drop(open-10AM), midday(10AM-1PM), afternoon(1-4PM), evening(4-7PM), late(7PM+). Crowd levels (3 only): light(Mon-Thu off-peak), moderate(weekends and summer), heavy(holidays and peak days). Cover 30 attractions across DL and DCA: Rise of the Resistance, Millennium Falcon Smugglers Run, Indiana Jones Adventure, Haunted Mansion, Space Mountain, Matterhorn Bobsleds, Big Thunder Mountain Railroad, Star Tours, Buzz Lightyear Astro Blasters, Roger Rabbit Car Toon Spin, Mickey Minnie Runaway Railway, Peter Pan Flight, Its a Small World, Alice in Wonderland, Mr Toads Wild Ride, Snow Whites Enchanted Wish, Jungle Cruise, Finding Nemo Submarine, Autopia, Chip Dale Gadget Coaster, WEB-SLINGERS Spider-Man, Radiator Springs Racers, Guardians of the Galaxy, Incredicoaster, Toy Story Midway Mania, Soarin Around the World, Luigis Rollickin Roadsters, Maters Junkyard Jamboree, Pixar Pal-A-Round, Monsters Inc Mike and Sulley. Format as JSON: {"attraction_name":{"crowd_level":{"time_block":wait_minutes}}}. Output ONLY this JSON object -- no list of sources, no notes, no text before or after it. Respond with ONLY the raw MINIFIED JSON on a single line -- no spaces, no newlines, no indentation, no markdown code fence. Cover ALL major Disneyland and Disney California Adventure attractions, using ONLY current attraction names (e.g. "Incredicoaster" not "California Screamin'", "Guardians of the Galaxy - Mission: BREAKOUT!" not "Tower of Terror"); never include a permanently-closed attraction.`,
    maxTokens:12000,maxUses:3
  },
  CROWD_FLOW:{
    system:'You are a Disneyland crowd behavior expert. 2024-2026 specific knowledge. Be specific and actionable.',
    user:`Search TouringPlans, AllEars, and r/Disneyland for Disneyland crowd flow patterns on busy park days. Describe hour-by-hour crowd behavior for a typical busy weekday and weekend. Cover: pre-opening crowd build at main gate; rope drop rush which lands fill first; morning prime 9-11AM crowd distribution; midday peak 11AM-2PM what to avoid; afternoon lull 2-4PM which rides benefit; parade effect on wait times before during after; fireworks pre-show 8-9PM crowd movement; post-fireworks window 9:15-10PM which rides drop dramatically; late night last hour. Include DCA-specific patterns. Give specific examples with actual wait time changes like Indiana Jones drops from 75 to 25 min during fireworks. Write as flowing descriptive prose sections.`,
    maxTokens:12000,maxUses:3
  },
  ROPE_DROP_STRATEGY:{
    system:'You are a Disneyland rope drop strategy expert. 2024-2026 knowledge. Specific, actionable advice for any group.',
    user:`Search TouringPlans, KennyThePirate.com, and r/Disneyland for the best Disneyland and DCA rope drop strategies 2024-2026. Provide a comprehensive rope drop guide for families and groups of any size. For Disneyland cover THREE paths: Path A Fantasyland first (Peter Pan then other classic rides then Matterhorn); Path B Adventureland first (Indiana Jones then Haunted Mansion area); Path C Tomorrowland and Galaxy Edge first (Space Mountain then Rise of the Resistance). For each path: exact attraction sequence with realistic timing, which path wins on light vs heavy crowd days, walk-in time needed before official park open, how boarding group system affects Rise of the Resistance if applicable, what to do in the 10-10:30AM window after rope drop completes, how to handle a large group moving together. Cover DCA rope drop separately: Radiator Springs Racers strategy which reaches 90-120 min by 10 AM, Guardians timing, best DCA morning sequence. Include Early Entry tips if staying onsite and recommended arrival time at main gate for a busy weekend. REQUIRED OUTPUT: The DISNEYLAND ranked order MUST be output exactly as: DISNEYLAND order: 1) Rise of the Resistance 2) Peter Pan's Flight 3) Space Mountain 4) Mickey & Minnie's Runaway Railway 5) Indiana Jones Adventure. This is a hard constraint -- do not reorder these rides. ARRIVAL GUIDANCE RULE (Oct 7, 2026): any main-gate arrival guidance in your output must recommend arriving a FULL HOUR (60 minutes) before official park opening -- never recommend arriving only 30 minutes before opening.`,
    maxTokens:12000,maxUses:3
  },
  LIGHTNING_LANE_STRATEGY:{
    system:'You are a Disneyland Lightning Lane strategy expert. 2025-2026 only. Never use Genie+, FastPass, or MaxPass terminology. Only Lightning Lane Multi Pass (LLMP) and Individual Lightning Lane (ILL).',
    user:`Search AllEars, TouringPlans, and DisneyFoodBlog for current Disneyland Lightning Lane Multi Pass and Individual Lightning Lane strategy 2025-2026. Cover: Which rides at Disneyland are Individual Lightning Lane (pay per ride per person) vs Lightning Lane Multi Pass; current ILL price range for each eligible attraction; LLMP per-person price range (prices vary by date -- give the typical range across the year); how LLMP booking works and when it opens (7AM resort guests); optimal booking order for a busy day at DL starting at 7AM; how the total ILL cost scales with party size and when standby beats ILL; which rides should never use LL because waits are consistently short; best afternoon LLMP stacking strategy for evening rides; DCA LL strategy separately; any 2025-2026 changes to the LL system. Use only LLMP and ILL terminology throughout.`,
    maxTokens:12000,maxUses:3
  },
  WALKING_ROUTES:{
    system:'You are a Disneyland navigation expert with detailed knowledge of shortcuts, back routes, and optimal routing for groups.',
    user:`Provide a comprehensive walking and routing guide for Disneyland and DCA with a focus on navigating as a group. Cover: key shortcuts and back routes including the back route from Tomorrowland through the castle to Fantasyland, the Frontierland to Adventureland shortcut via Rivers of America, getting from Galaxy Edge to New Orleans Square quickly, DCA internal routing from Cars Land to Avengers Campus; land-to-land transition times realistic for a group from main gate to each land and between adjacent lands, how parade route closures affect routing; large-group routing tips including stroller management through the park, staying together at attractions, meeting point strategy if group splits; accessibility routing for wheelchair and ECV including alternate entrances; efficiency tips including which direction to traverse park, how to use the Disneyland app for live routing, best restroom locations by land to minimize detour time; any current 2025-2026 construction detours or reroutes.`,
    maxTokens:12000,maxUses:3
  },
  DINING_TIMING:{
    system:'You are a Disneyland dining expert with current 2025-2026 knowledge. Give specific actionable advice.',
    user:`Search DisneyFoodBlog, AllEars, and r/Disneyland for Disneyland and DCA dining strategy 2025-2026. Cover Quick Service timing: best QS restaurants at Disneyland by land with shortest waits and fastest mobile order fulfillment; optimal lunch window eat at 11AM or after 1:30PM which QS locations work best at each time; which QS restaurants have consistently long mobile order waits; QS spots that can seat a large party together. Table service strategy: which TS restaurants take walk-ups (Blue Bayou, Carthay Circle etc) and when walk-ups work; which restaurants require reservations booked 60 days advance; which restaurants can accommodate large parties and the reservation strategy for them. Mobile order tips: best time to place order, which QS has fastest pickup, mobile order vs walking up when each is better. Best snacks by land: must-try quick snacks at each land including Mint Julep Bar, Bengal Barbecue, Jolly Holiday, Lamplight Lounge apps. DCA dining: Lamplight Lounge walk-up vs reservation, Carthay Circle, Cars Land options, Pacific Wharf QS.`,
    maxTokens:12000,maxUses:3
  },
  SHOW_AND_ENTERTAINMENT:{
    system:'You are a Disneyland entertainment expert. 2025-2026 knowledge of shows, parades, and fireworks.',
    user:`Search AllEars, official Disneyland site, and r/Disneyland for current entertainment at Disneyland and DCA 2025-2026. Cover Paint the Night Parade: current schedule if currently running, best viewing spots with trade-offs, how early to arrive, impact on wait times during parade. Fantasmic: current showtimes and frequency, viewing strategy river side vs hill side, is a dining package worth it for a large group, best time to arrive for each viewing area. Wondrous Journeys fireworks or current fireworks show: show name schedule best viewing spots in park. World of Color at DCA: how virtual viewing area works, is preferred viewing package worth it, best position, timing relative to DCA closing. The post-show ride window: which rides see dramatic wait drops during fireworks with specific numbers, the 20-30 minute window after fireworks ends which rides to target, same analysis after Fantasmic. Character shows and live entertainment: current regular shows on Main Street, Mickey Toontown character experience.`,
    maxTokens:12000,maxUses:6
  },
  FAMILY_AND_ACCESSIBILITY:{
    system:'You are a Disneyland family and accessibility expert with current 2025-2026 knowledge.',
    user:`Search AllEars, TouringPlans, and r/Disneyland for family and accessibility information at Disneyland and DCA 2025-2026. Cover height restrictions: list every major ride with exact height requirement in inches, rides with no height requirement good for all ages, rides with partial restrictions some seats OK. Rider swap child swap: exactly how it works at Disneyland including how to request it and whether it works with Lightning Lane. DAS Disability Access Service: how to apply DAS Advance vs at park, which rides benefit most, how it interacts with Lightning Lane, any 2025-2026 changes to DAS system. Best rides for under 40 inch guests: complete list with why each is great for small children. Best for all ages including grandparents: rides and experiences that delight everyone from 3 to 80. Stroller info: parking locations by land, size restrictions, stroller as wheelchair option. Quiet areas and breaks: where to find quiet spots when kids are overwhelmed, baby care center location and services, best air-conditioned spots for midday break.`,
    maxTokens:12000,maxUses:6
  },
  PHOTO_AND_EXPERIENCE:{
    system:'You are a Disneyland photography and hidden gems expert. 2025-2026 knowledge.',
    user:`Search TheDisneylandBlog, AllEars, and r/Disneyland for best photo locations, character meets, and hidden gems at Disneyland and DCA 2025-2026. Cover best photo locations by land and time of day with for each: land name, best time of day morning golden hour after dark, what to frame, crowd level impact. Locations to cover: Sleeping Beauty Castle morning light vs golden hour vs after dark projections; Main Street USA park opening walk and hub area; Big Thunder Mountain from Rivers of America; New Orleans Square balconies at golden hour; Matterhorn from Fantasyland; Millennium Falcon exterior in Galaxy Edge; Cars Land at night with neon signs; Pixar Pier boardwalk and Pal-A-Round; Avengers Campus; Buena Vista Street DCA entrance. Character meet locations and typical waits: Mickey and Minnie in Toontown, princesses current meet locations, Star Wars characters in Galaxy Edge, Marvel characters in Avengers Campus, which meets have longest waits vs are walk-up friendly, character dining options. Hidden gems and details most guests miss: interactive elements kids love, best off the beaten path experiences, Easter eggs on attractions.`,
    maxTokens:12000,maxUses:3
  },
  PARK_HOP_STRATEGY:{
    system:'You are a Disneyland park hopping strategy expert. 2025-2026 knowledge.',
    user:`Search TouringPlans, AllEars, and r/Disneyland for Disneyland Resort park hopping strategy 2025-2026 for guests with DL and DCA tickets. Cover: when park hopping opens each day confirm current time usually after 11AM; best time to hop DL to DCA and DCA to DL; how park hopping affects LL bookings can you use DL LLs at DCA. Direction strategy: when to start at DL morning and hop to DCA afternoon vs starting at DCA morning and hopping to DL afternoon evening; for a group doing both parks which split makes most sense on a busy weekday vs weekend. Transportation between parks: walking route through Downtown Disney how long, monorail option current route, any shuttle between parks. Half day priorities: if only have DCA afternoon 4 hours what are non-negotiables; if only have DL evening 4 hours what to prioritize; for fireworks which park to be in. LL strategy for park hoppers: how to maximize LL across both parks, which park LL to book first, can you book LLs at second park before hopping.`,
    maxTokens:12000,maxUses:3
  },
  WEATHER_AND_COMFORT:{
    system:'You are a Disneyland comfort and logistics expert with specific knowledge of Anaheim CA weather across the year.',
    user:`Search weather data and Disneyland guest forums for Anaheim weather patterns and comfort strategies at Disneyland 2024-2026. Cover weather across the year: typical temperature ranges by season (highs and lows, morning vs afternoon), the June Gloom phenomenon what it is and when it clears, humidity levels, rain probability by season, what to pack for each season. Heat strategy: best shade routes through the park by land, best indoor air-conditioned rides for hot afternoon breaks, misting areas locations, indoor shows and experiences for midday cool-down, water refill stations where and if refills are free. Sunscreen and comfort: application spots locations near first aid, staying hydrated free water options. What to wear: comfortable shoes, layering strategy for morning cool and afternoon heat, what not to wear. If it rains: where to get ponchos cost and locations, which rides still operate in light rain, what closes in rain, note that crowds thin significantly. Evening comfort: temperature drop after dark bring a layer, best strategy for fireworks viewing comfort.`,
    maxTokens:12000,maxUses:3
  },
  // -----------------------------------------------------------------------
  PARK_SERVICES:{
    system:`You reproduce reference text exactly. Output ONLY the text provided, verbatim -- no additions, edits, summarizing, markdown, or commentary.`,
    user:`Output the following Disneyland Resort guest-services reference text EXACTLY as written, verbatim, with nothing added or changed:

DISNEYLAND RESORT GUEST SERVICES (where to get help and buy essentials inside the parks):
FIRST AID: Staffed by nurses who give free single doses of common over-the-counter medicine (pain reliever, upset stomach, allergy), plus bandages and a cool place to rest; they can also store medicine that needs refrigeration. Disneyland Park: at the end of Main Street U.S.A., next to the Baby Care Center. Disney California Adventure: next to the Chamber of Commerce on Buena Vista Street.
BUYING OVER-THE-COUNTER MEDICINE (Pepto-Bismol, Tylenol, Advil, Tums, allergy, etc.): Sold in many of the larger merchandise shops but kept behind the register out of sight, so just ask a cast member. Disneyland Park: Castle Brothers and the Emporium on Main Street, and Pioneer Mercantile in Frontierland. Disney California Adventure: the larger shops on Buena Vista Street. Prices run higher than a drugstore, but you do not need to leave the park.
BABY CARE CENTERS: Nursing area, changing tables, high chairs, microwave and bottle warmer, plus vending that sells diapers, wipes, formula, baby food, sunscreen, and over-the-counter medicine (credit card). Disneyland Park: next to First Aid at the end of Main Street. Disney California Adventure: on Buena Vista Street.
GUEST RELATIONS: For tickets, questions, complaints, lost and found, and Disability Access Service (DAS). Disneyland Park: City Hall on Main Street U.S.A. Disney California Adventure: Chamber of Commerce on Buena Vista Street.`,
    maxTokens:8000
  },
  // CATALOG: machine-readable attraction + venue catalog (Step 1 foundation)
  // Hard fields -- park is a stored fact, never inferred from land name.
  // After build: self-parse-check is run in buildSingleSection; build fails if
  // the returned JSON does not parse completely. Never truncated.
  // -----------------------------------------------------------------------
  CATALOG:{
    system:'You are a Disneyland Resort attraction and dining catalog expert. Return ONLY valid, complete JSON. No markdown preamble, no prose, no truncation. The entire response must be a single JSON object that parses cleanly.',
    user:`Build a complete, machine-readable catalog of every currently-operating attraction and dining venue at Disneyland Resort (Disneyland Park + Disney California Adventure ONLY). Use AllEars, TouringPlans, and official Disneyland sources 2025-2026.

Return ONLY this JSON object (no markdown fences, no prose, just the raw JSON):
{
  "attractions": [
    {
      "id": "rise_of_the_resistance",
      "name": "Star Wars: Rise of the Resistance",
      "park": "DL",
      "land": "Star Wars: Galaxy's Edge",
      "heightInches": 40,
      "llKind": "single",
      "ropeDropValue": "high",
      "typicalPeakWait": 90,
      "status": "operating"
    }
  ],
  "venues": [
    {
      "id": "blue_bayou",
      "name": "Blue Bayou Restaurant",
      "park": "DL",
      "land": "New Orleans Square",
      "service": "table",
      "reservationPolicy": "recommended"
    }
  ]
}

FIELD RULES:
- park: MUST be exactly "DL" (Disneyland Park) or "DCA" (Disney California Adventure). Never WDW, never Florida venues.
- heightInches: Use these EXACT values from the DLR height table: Incredicoaster=48; Matterhorn Bobsleds=42; Goofy's Sky School=42; Big Thunder Mountain Railroad=40; Space Mountain=40; Tiana's Bayou Adventure=40; Star Wars Rise of the Resistance=40; Guardians of the Galaxy Mission Breakout=40; Radiator Springs Racers=40; Gadget's Go Coaster=35; Luigi's Rollickin' Roadsters=32; Mater's Junkyard Jamboree=32; all other attractions=0.
- llKind: "single" ONLY for Rise of the Resistance and Radiator Springs Racers. "multi" for all other Lightning Lane rides. "none" for all non-LL attractions.
- ropeDropValue: "high" for rides where rope drop saves 45+ min (Rise, RSR, Space Mountain, Indiana Jones, Big Thunder, Peter Pan, Web-Slingers, Guardians). "med" for rides where rope drop saves 20-45 min. "low" for rides with consistently short waits all day.
- typicalPeakWait: median wait in minutes at peak (summer weekend 11am-2pm) from TouringPlans data. Use 0 for non-timed experiences.\n- status: REQUIRED on every attraction. Use exactly "operating" if the ride is open for the trip window, or exactly "closed_for_refurbishment" if it is closed/down for refurbishment, scheduled rehab, or any reason during the trip window. Base this on current confirmed 2025-2026 closure info from official Disneyland, AllEars, and TouringPlans -- the SAME closure reality you would report in a current-closures list. Check EVERY attraction, not just well-known ones; if you are unsure whether a ride is open, default to "operating". Do not invent closures.
- service (venues only): "quickservice", "table", or "snack"
- reservationPolicy (venues only): "required", "recommended", or "walkup"
- id: lowercase snake_case, unique, ASCII only

Include ALL currently-operating attractions in both parks (aim for 40+ attractions).
Include ALL major dining venues from both parks that appear in current Disney Food Blog and AllEars coverage (aim for 35+ venues).
Carnation Cafe: service="table", reservationPolicy="recommended" (it is table service, NOT quick service).
Aunt Cass Cafe (NOT Pacific Wharf Cafe): park="DCA".
Alien Pizza Planet (NOT Redd Rockett's): park="DL".
Set the "status" field correctly for EVERY attraction per the status field rule above (open ride -> "operating"; any ride closed/down for refurbishment during the trip -> "closed_for_refurbishment"). Pay particular attention to confirming Pirates of the Caribbean current status.

Output the complete JSON object. Do not truncate. Do not add any text before or after the JSON.`,
    maxTokens:6000
  }
};

// Budget note (Nov 3, 2026; Claude msg 202, supersedes the Oct 22 note):
// on Sonnet 5.5, searches + thinking draw from the same max_tokens budget
// as the final text. The search cap bounds how MANY searches run, not how
// many tokens they consume -- the Oct 22 note claimed the opposite for
// stable sections, and the Nov 2 fanout disproved it: three prose sections
// at 1500-2000 tokens burned their whole budget on 6 searches + thinking
// and emitted 0 chars. Sizing evidence: the Nov 1 dining build used
// 11,210 output tokens for a ~15KB answer (~5-6k of it search/reasoning
// overhead). So every prose section, stable and dynamic, carries a uniform
// 12000 ceiling, and each section prompt carries its own maxUses (a
// content decision: stable default 3; more where the content tracks
// current schedules/policies). The closures JSON class stays at 6000 --
// structured output, sized Oct 22, and it builds. output_tokens is
// recorded on every verdict so a section creeping toward its ceiling is
// visible before it truncates.
const DYNAMIC_SECTION_PROMPTS = {
  CURRENT_CLOSURES:{
    system:'You are a Disneyland current operations expert. Only use confirmed 2025-2026 information. Be specific about status and expected return dates.',
    user:`Search disneylandresort.com, AllEars.net, and TouringPlans.com for ALL current ride closures and refurbishments at Disneyland and DCA as of today 2026. For each closed or refurbished attraction provide: attraction name and park DL or DCA, closure type scheduled refurbishment unplanned seasonal or permanent, expected reopening date if known or best estimate, what caused the closure if known, alternative recommendation for guests who planned to ride it. Pay special attention to Pirates of the Caribbean current status and expected return date. List any major E-ticket closures. Note any new closures announced for summer 2026. Format as clear readable text that could be read to a guest planning their visit.`,
    maxTokens:12000,maxUses:6
  },
  CURRENT_CLOSURES_WDW:{
    system:'You are a Walt Disney World current operations expert. Only use confirmed 2025-2026 information. Be specific about status and expected return dates.',
    user:`Search disneyworld.disney.go.com, WDW News Today (wdwnt.com), BlogMickey, AllEars.net, and TouringPlans.com for ALL current ride closures and refurbishments at Magic Kingdom (MK), EPCOT (EP), Disney's Hollywood Studios (HS), and Disney's Animal Kingdom (AK) as of today 2026. For each closed or refurbished attraction provide: attraction name and park MK EP HS or AK, closure type scheduled refurbishment unplanned seasonal or permanent, expected reopening date if known or best estimate, what caused the closure if known, alternative recommendation for guests who planned to ride it. List any major E-ticket closures. Note any new closures announced for summer 2026. Format as clear readable text that could be read to a guest planning their visit.`,
    maxTokens:12000,maxUses:6
  },
  CLOSURES:{
    system:'You are a Disneyland Resort current-operations data expert. Return ONLY valid, complete JSON (a single array). No markdown, no prose, no preamble. Use only confirmed and clearly-sourced 2025-2026 information.',
    user:`Search disneylandresort.com, AllEars.net, TouringPlans.com, Disney Tourist Blog, and MousePlanet for EVERY attraction at Disneyland Park (DL) and Disney California Adventure (DCA) that is currently CLOSED or down for refurbishment, or has a known upcoming closure overlapping summer 2026.

Return ONLY this JSON array (raw, no fences):
[
  {
    "name": "Exact attraction name as it appears in the catalog",
    "park": "DL",
    "status": "closed_for_refurbishment",
    "closeDate": "2026-05-04",
    "reopenDate": "2026-07-26",
    "reopenConfidence": "rumored",
    "note": "Short human-readable detail (source + why)."
  }
]

FIELD RULES:
- name: the attraction's exact common name. park: "DL" or "DCA" only.
- status: always "closed_for_refurbishment" for any closure/refurb/seasonal-down attraction in this list.
- closeDate: the date the closure BEGINS as strict ISO "YYYY-MM-DD" if a start date is known or reported (e.g. an upcoming refurb that starts July 20, 2026); otherwise null. Use null ONLY when the attraction is ALREADY closed right now and no start date is given. An attraction counts as closed on a date D only if closeDate is null or D is on/after closeDate -- so an UPCOMING closure MUST carry its real future start date, never null, or it will be wrongly treated as closed today.
- reopenDate: the expected reopening date as strict ISO "YYYY-MM-DD" if a date is known or reported; otherwise null. Convert any phrasing ("late June", "July 1st") to a concrete date when a specific one is reported; if only a vague window with no date, use null.
- reopenConfidence: "confirmed" if Disney has officially posted/published the reopening date (e.g. on the official calendar); "rumored" if the date comes from cast-member reports, fan sites, or unofficial leaks but is not officially posted; "unknown" if no reliable date exists. Be honest -- do NOT mark a date "confirmed" unless an official Disney source published it.
- note: one short sentence (source + reason). ASCII only.

Pay special attention to Pirates of the Caribbean and Inside Out Emotional Whirlwind -- report their exact current status, reopenDate, and reopenConfidence. Only include attractions that are actually closed/affected; do NOT list operating rides. Output the complete JSON array only.`,
    maxTokens:6000,maxUses:6
  },
  CLOSURES_WDW:{
    system:'You are a Walt Disney World current-operations data expert. Return ONLY valid, complete JSON (a single array). No markdown, no prose, no preamble. Use only confirmed and clearly-sourced 2025-2026 information.',
    user:`Search disneyworld.disney.go.com, WDW News Today (wdwnt.com), BlogMickey, AllEars.net, TouringPlans.com, and UndercoverTourist for EVERY attraction at Magic Kingdom (MK), EPCOT (EP), Disney's Hollywood Studios (HS), and Disney's Animal Kingdom (AK) that is currently CLOSED or down for refurbishment, or has a known upcoming closure overlapping summer 2026.

Return ONLY this JSON array (raw, no fences):
[
  {
    "name": "Exact attraction name as guests know it",
    "park": "MK",
    "status": "closed_for_refurbishment",
    "closeDate": "2026-05-04",
    "reopenDate": "2026-07-26",
    "reopenConfidence": "rumored",
    "note": "Short human-readable detail (source + why)."
  }
]

FIELD RULES:
- name: the attraction's exact common name. park: "MK", "EP", "HS", or "AK" only -- never use DL or DCA codes here.
- status: always "closed_for_refurbishment" for any closure/refurb/seasonal-down attraction in this list.
- closeDate: the date the closure BEGINS as strict ISO "YYYY-MM-DD" if a start date is known or reported (e.g. an upcoming refurb that starts July 20, 2026); otherwise null. Use null ONLY when the attraction is ALREADY closed right now and no start date is given. An attraction counts as closed on a date D only if closeDate is null or D is on/after closeDate -- so an UPCOMING closure MUST carry its real future start date, never null, or it will be wrongly treated as closed today.
- reopenDate: the expected reopening date as strict ISO "YYYY-MM-DD" if a date is known or reported; otherwise null. Convert any phrasing ("late June", "July 1st") to a concrete date when a specific one is reported; if only a vague window with no date, use null.
- reopenConfidence: "confirmed" if Disney has officially posted/published the reopening date (e.g. on the official calendar); "rumored" if the date comes from cast-member reports, fan sites, or unofficial leaks but is not officially posted; "unknown" if no reliable date exists. Be honest -- do NOT mark a date "confirmed" unless an official Disney source published it.
- note: one short sentence (source + reason). ASCII only.

List any major E-ticket closures. Only include attractions that are actually closed/affected; do NOT list operating rides. Output the complete JSON array only.`,
    maxTokens:6000
  },
  DINING_CLOSURES:{
    system:'You are a Disneyland Resort dining-operations data expert. Return ONLY valid, complete JSON (a single array). No markdown, no prose, no preamble. Use only confirmed and clearly-sourced 2025-2026 information.',
    user:`Search DisneyFoodBlog, AllEars.net, TouringPlans.com, and UndercoverTourist for EVERY restaurant, quick-service venue, lounge, or snack stand at Disneyland Park (DL) and Disney California Adventure (DCA) that is currently CLOSED or down for refurbishment, or has a known upcoming closure.

Return ONLY this JSON array (raw, no fences):
[
  {
    "name": "Exact venue name as guests know it",
    "park": "DL",
    "land": "New Orleans Square",
    "status": "closed_for_refurbishment",
    "closeDate": "2026-10-05",
    "reopenDate": "2026-10-19",
    "reopenConfidence": "rumored",
    "note": "Short human-readable detail (source + why)."
  }
]

FIELD RULES (same contract as the attractions CLOSURES section):
- name: the venue's exact common name, matching the resort dining list (e.g. "Blue Bayou Restaurant", not "Blue Bayou"). park: "DL" or "DCA" only. land: the land it sits in, or "" if unsure.
- status: always "closed_for_refurbishment" for any closure/refurb/seasonal-down venue in this list.
- closeDate: the date the closure BEGINS as strict ISO "YYYY-MM-DD" if a start date is known or reported; otherwise null. Use null ONLY when the venue is ALREADY closed right now and no start date is given. A venue counts as closed on a date D only if closeDate is null or D is on/after closeDate -- so an UPCOMING closure MUST carry its real future start date, never null, or it will be wrongly treated as closed today.
- reopenDate: the expected reopening date as strict ISO "YYYY-MM-DD" if a date is known or reported; otherwise null. If only a vague window with no date, use null.
- reopenConfidence: "confirmed" if Disney has officially posted/published the reopening date; "rumored" if the date comes from fan sites or unofficial reports; "unknown" if no reliable date exists. Be honest -- do NOT mark a date "confirmed" unless an official Disney source published it.
- note: one short sentence (source + reason). ASCII only.

Only include venues that are actually closed/affected; do NOT list operating restaurants. Output the complete JSON array only.`,
    maxTokens:6000,maxUses:6
  },
  DINING_CLOSURES_WDW:{
    system:'You are a Walt Disney World dining-operations data expert. Return ONLY valid, complete JSON (a single array). No markdown, no prose, no preamble. Use only confirmed and clearly-sourced 2025-2026 information.',
    user:`Search DisneyFoodBlog, WDW News Today (wdwnt.com), BlogMickey, AllEars.net, TouringPlans.com, and UndercoverTourist for EVERY restaurant, quick-service venue, lounge, or snack stand at Magic Kingdom (MK), EPCOT (EP), Disney's Hollywood Studios (HS), and Disney's Animal Kingdom (AK) that is currently CLOSED or down for refurbishment, or has a known upcoming closure.

Return ONLY this JSON array (raw, no fences):
[
  {
    "name": "Exact venue name as guests know it",
    "park": "MK",
    "land": "Fantasyland",
    "status": "closed_for_refurbishment",
    "closeDate": "2026-10-05",
    "reopenDate": "2026-10-19",
    "reopenConfidence": "rumored",
    "note": "Short human-readable detail (source + why)."
  }
]

FIELD RULES (same contract as the attractions CLOSURES section):
- name: the venue's exact common name, matching the resort dining list. park: "MK", "EP", "HS", or "AK" only -- never use DL or DCA codes here. land: the land it sits in, or "" if unsure.
- status: always "closed_for_refurbishment" for any closure/refurb/seasonal-down venue in this list.
- closeDate: the date the closure BEGINS as strict ISO "YYYY-MM-DD" if a start date is known or reported; otherwise null. Use null ONLY when the venue is ALREADY closed right now and no start date is given. A venue counts as closed on a date D only if closeDate is null or D is on/after closeDate -- so an UPCOMING closure MUST carry its real future start date, never null, or it will be wrongly treated as closed today.
- reopenDate: the expected reopening date as strict ISO "YYYY-MM-DD" if a date is known or reported; otherwise null. If only a vague window with no date, use null.
- reopenConfidence: "confirmed" if Disney has officially posted/published the reopening date; "rumored" if the date comes from fan sites or unofficial reports; "unknown" if no reliable date exists. Be honest -- do NOT mark a date "confirmed" unless an official Disney source published it.
- note: one short sentence (source + reason). ASCII only.

Only include venues that are actually closed/affected; do NOT list operating restaurants. Output the complete JSON array only.`,
    maxTokens:6000
  },
  SPECIAL_EVENTS:{
    system:'You are a Disneyland special events expert. Focus on the current season at Disneyland Resort.',
    user:`Search Disneyland official site, AllEars, and MiceChat for special events, hard ticket events, seasonal overlays, or entertainment changes at Disneyland Resort in the current season. Investigate: any anniversary or seasonal celebrations currently running, with their dates; seasonal events, special dining events, or unique experiences tied to the current season; proximity to any major holiday and any related celebrations, overlays, or extra fireworks; hard ticket events -- any separately ticketed evening events that would affect park access; entertainment changes -- any shows or parades recently added, changed, or removed. Be specific with dates when sources give them. Note if something was announced but not yet confirmed.`,
    maxTokens:12000,maxUses:6
  },
  CURRENT_LL_PRICING:{
    system:'You are a Disneyland Lightning Lane pricing expert. Current 2025-2026 pricing only. Never use Genie+ terminology.',
    user:`Search AllEars, TouringPlans, and official Disneyland sources for current Lightning Lane pricing at Disneyland Resort 2025-2026. Provide: Individual Lightning Lane ILL -- which specific attractions are ILL at Disneyland, not LLMP -- with current price range per person for each, and the price range for a peak summer day. Lightning Lane Multi Pass LLMP: current per-person price range for Disneyland LLMP on a peak-season day, current per-person price range for DCA LLMP, combined price if purchasing for both parks. Recent changes: any changes to LL system in 2025-2026, new attractions added or removed from LL, any pricing changes from previous year. Booking tips: when prices are lowest vs highest within a day, whether to buy LLMP at park open or wait, multi-day ticket LL discounts if any. Use only Lightning Lane Multi Pass LLMP and Individual Lightning Lane ILL terminology throughout.`,
    maxTokens:12000,maxUses:3
  },
  TRIP_CONTEXT:{
    system:'You are a brilliant, specific Disneyland trip advisor writing shared reference guidance for guests planning a Disneyland plus DCA trip, often with park hopping and sometimes a VIP tour day. Write in a warm, specific, confident voice like a knowledgeable friend who has been dozens of times. No generic advice. Never assume a party size, specific dates, or a fixed itinerary -- write for the patterns that hold across trips.',
    user:`Search for Disneyland crowd predictions and historical patterns by day of week and season. Write trip-context briefings guests can apply to their own dates:

WEEKEND DAY AT DISNEYLAND: Crowd level assessment explaining why weekend days are typically the most crowded, with specific reasons (weekend travel, locals, seasonal events). Give a specific rope drop strategy naming exactly which rides to target first, second, third. Warn about specific pain points for a heavy crowd day. Give 2-3 specific insider tips for surviving one.

VIP TOUR DAY: Explain what a VIP tour changes about the day. Realistic expectations: the guide handles all queuing and routing; the guests' job is to show up and have fun. Note how much less crowds matter on a tour day. Tips for working with the VIP guide.

WEEKDAY AT DCA: Crowd level assessment explaining why weekdays are reliably less crowded. Specific DCA rope drop strategy naming exactly which rides to target in order. Specific DCA dining recommendations. Best World of Color viewing strategy. What time to consider park hopping back to DL.

GROUP NOTES: best quick service restaurants that can seat a large party together, rider swap strategy for height-restricted rides, meeting point strategy in each park, app tips for managing a group.

End with one sentence that captures the trip and gets them excited.`,
    maxTokens:12000,maxUses:6
  }

};

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

// A sampleUrl is photo-grade only if it opens ONE photo: a direct image
// file, a single Instagram post/reel, a single Flickr photo page, or a
// Wikimedia Commons file page. Blog posts and articles never qualify.
function isSinglePhotoUrl(u) {
  try {
    const url = new URL(u);
    const p = url.pathname.toLowerCase();
    if (/\.(jpe?g|png|webp)$/.test(p)) return true;
    const h = url.hostname.replace(/^www\./, '');
    if (h === 'instagram.com' && /^\/(p|reel)\//.test(p)) return true;
    if (h === 'flickr.com' && p.indexOf('/photos/') === 0) return true;
    if (h === 'commons.wikimedia.org' && p.indexOf('/wiki/file:') === 0) return true;
    return false;
  } catch (e) { return false; }
}
// ==== PARK HOURS NORMALIZE START ====
// park_hours_intel contract: the blob's data is a PER-DATE map
// {"YYYY-MM-DD": {dl:{open,close}, dca:{open,close}}} in 24h "HH:MM" --
// generateschedule's tpcpResolveParkHoursEntry selects the entry for the
// trip's own date. Anything else (notably a flat {dl, dca} object, which the
// resolver's legacy-flat branch would apply to EVERY date) is degraded data.
//
// The Oct 22, 2026 PR #109 validator was all-or-nothing strict: EVERY entry
// had to match /^\d{2}:\d{2}$/ with a string open<close. The first live
// rebuild under it was rejected wholesale even though the payload carried
// real date entries -- real model output breaks that shape three ways:
// "8:00" single-digit hours, 12-hour "8:00 PM" strings, and midnight closes
// ("00:00" sorts BEFORE any open in a string compare). Worse, the rejection
// named only the first four keys, so the actual cause was undiagnosable
// (the raw payload was never stored). Now: normalize each entry (coerce
// H:MM, convert 12-hour, canonical "HH:MM" out), validate entries
// individually, store the valid ones, and accept when >=7 entries are valid
// AND the next 3 days are covered. Dropped entries are reported with
// reasons, never silently discarded, and a rejection error carries the
// counts, sample drops verbatim, and the raw payload head.
// The time parse itself lives in api/lib/park-hours.js (imported above
// as normalizeParkHoursTime / parkDayMinutes) -- the ONE shared parse
// every park-hours consumer uses (Claude msg 228 item 4). The shared
// rule: a close at or before the open is after midnight (+24h), with no
// exceptions list -- it replaces this validator's earlier bounded
// version (00:00 -> 1440, plus past-midnight closes only up to 03:00),
// which disagreed with the general rule for later closes. The stored
// close stays the normalized "HH:MM" the model reported.
function parkHoursTimeProblem(openRaw, closeRaw) {
  const o = normalizeParkHoursTime(openRaw);
  const c = normalizeParkHoursTime(closeRaw);
  if (!o) return 'open is not a recognizable time: ' + JSON.stringify(openRaw);
  if (!c) return 'close is not a recognizable time: ' + JSON.stringify(closeRaw);
  const day = parkDayMinutes(openRaw, closeRaw);
  if (!day || !(day.openMin < day.closeMin)) return 'open ' + o + ' is not before close ' + c;
  return null;
}
function parkHoursEntryProblem(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'entry is not an object';
  const parks = ['dl', 'dca'];
  for (let i = 0; i < parks.length; i++) {
    const p = e[parks[i]];
    if (!p || typeof p !== 'object') return 'missing ' + parks[i] + ' hours';
    const prob = parkHoursTimeProblem(p.open, p.close);
    if (prob) return parks[i] + ': ' + prob;
  }
  return null;
}
function normalizeParkHoursEntry(e) {
  if (parkHoursEntryProblem(e)) return null;
  return {
    dl: { open: normalizeParkHoursTime(e.dl.open), close: normalizeParkHoursTime(e.dl.close) },
    dca: { open: normalizeParkHoursTime(e.dca.open), close: normalizeParkHoursTime(e.dca.close) }
  };
}
function parkHoursYmd(date, timeZone) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}
function parkHoursAddDays(ymd, n) {
  const d = new Date(ymd + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function analyzeParkHoursMap(value) {
  const out = { ok: false, map: null, total: 0, valid: 0, dropped: [], missingRequired: [] };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const dateKeys = Object.keys(value).filter(k => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  out.total = dateKeys.length;
  const map = {};
  for (let i = 0; i < dateKeys.length; i++) {
    const k = dateKeys[i];
    const norm = normalizeParkHoursEntry(value[k]);
    if (norm) { map[k] = norm; out.valid++; }
    else out.dropped.push({ date: k, reason: parkHoursEntryProblem(value[k]), entry: value[k] });
  }
  // Coverage: each of the next 3 days must have a valid entry. The model's
  // "today" basis is ambiguous (the builder runs on UTC; the parks run on
  // Pacific), so either 3-day window fully covered is acceptable.
  const now = new Date();
  const starts = [parkHoursYmd(now, 'America/Los_Angeles'), parkHoursYmd(now, 'UTC')];
  let covered = false;
  for (let s = 0; s < starts.length && !covered; s++) {
    const need = [0, 1, 2].map(n => parkHoursAddDays(starts[s], n));
    const missing = need.filter(k => !map[k]);
    if (missing.length === 0) covered = true;
    else if (s === 0) out.missingRequired = missing;
  }
  out.ok = covered && out.valid >= 7;
  if (out.ok) out.map = map;
  return out;
}
function parkHoursRejectionMessage(analysis, rawText) {
  const a = analysis;
  const dropTxt = a.dropped.slice(0, 3).map(d => d.date + ' [' + d.reason + '] ' + JSON.stringify(d.entry)).join(' | ');
  return 'park_hours_intel rebuild rejected: ' + a.valid + '/' + a.total + ' date entries valid, ' + a.dropped.length + ' dropped' +
    (a.missingRequired.length ? '; missing next-3-days coverage: ' + a.missingRequired.join(', ') : '') +
    (dropTxt ? '; dropped samples: ' + dropTxt : '') +
    '; payload head: ' + String(rawText == null ? '' : rawText).slice(0, 300);
}
function isValidParkHoursMap(value) {
  return analyzeParkHoursMap(value).ok;
}
// ==== PARK HOURS NORMALIZE END ====
async function isFresh(key) {
  try {
    // Exact-key prefix (Dec 2026, msg 284 follow-on): the loose prefix
    // 'twize/'+key also matches LONGER keys -- 'park_intel' matched
    // park_intel_dl_stable/_dynamic and 'dining_intel' matched
    // dining_intel_dl -- and the sort below then read the NEWEST of
    // those, so the legacy keys' freshness was judged from the
    // sectioned blobs' envelope ts. That masking is what let the
    // no-op fanout flush (removed under ruling (a)) stand in for
    // these keys being fresh: with the flush gone, the sweep judged
    // park_intel stale from a sectioned blob's missing ts. Read the
    // key's OWN blob, the way every other reader in this file does.
    const {blobs} = await list({prefix:'twize/'+key+'.json'});
    if(!blobs||!blobs.length) return false;
    const blob = blobs.sort((a,b)=>new Date(b.uploadedAt)-new Date(a.uploadedAt))[0];
    const fetchUrl = blob.downloadUrl||blob.url;
    const raw = await (await fetch(fetchUrl)).json();
    // Support both blob shapes: {data:{ts}, ts} (legacy) and {data:{...}, ts} (current)
    const ts = (raw && raw.ts) || (raw && raw.data && raw.data.ts) || null;
    if(!ts) return false;
    const emptyVenues = raw && raw.data && Array.isArray(raw.data.venues) && raw.data.venues.length === 0;
    const emptyData = raw && raw.data && (typeof raw.data === 'string') && raw.data.trim().length === 0;
    if(emptyVenues || emptyData) return false;
    if(key === 'dining_intel_dl') {
      // The dining payload keeps its venues at the TOP level ({data:
      // lineString, venues: [...]}) -- the generic checks above read
      // raw.data.venues (undefined for this shape) and an empty line
      // string is falsy, so the Nov 1, 2026 empty overwrite (0 venues,
      // data '') read as FRESH and a manual rebuild that afternoon
      // skipped. An empty dining list is degraded data, not fresh data
      // (same rule as the character roster below).
      const dv = raw && Array.isArray(raw.venues) ? raw.venues : null;
      if(!dv || dv.length === 0) return false;
      if(typeof raw.data === 'string' && raw.data.trim().length === 0) return false;
    }
    // A stored character roster that fails the shape validation is degraded
    // data, not fresh data (Oct 6, 2026: the Oct 5 rebuild stored ONE
    // character; every manual + scheduled trigger for 5.6 days then skipped
    // as 'fresh' and the roster never healed). Fresh must mean fresh AND valid.
    if(key === 'character_intel') {
      const cd = raw && raw.data;
      const roster = cd && Array.isArray(cd.characters) ? cd.characters : null;
      if(!roster || roster.length < 5) return false;
    }
    if(key === 'park_hours_intel') {
      // Same lesson as the character roster above: a fresh timestamp on a
      // wrong-shaped blob is degraded data, not fresh data. The Oct 22, 2026
      // build stored one date's flat {dl, dca} entry (harvested by
      // extractJson from a truncated reply); counting that fresh would have
      // suppressed the self-healing rebuild for 5.6 days.
      if(!isValidParkHoursMap(raw && raw.data)) return false;
    }
    if(key === 'photo_ops') {
      // v3 link rule (Beau, Oct 6, 2026): sampleUrl must open ONE photo, not
      // a blog article. A blob whose links are articles counts as stale.
      const pd = raw && raw.data;
      const spots = pd && Array.isArray(pd.spots) ? pd.spots : null;
      if(!spots || spots.length < 8) return false;
      // v2 shape (Oct 6, 2026): at least half the spots must carry the short
      // card phrase. The first photo_ops build predates the short/sampleUrl
      // fields; counting it as fresh made every manual re-run skip, so the
      // slim cards and example-photo links would never land -- same failure
      // mode as the degraded character roster above.
      const withShort = spots.filter(function(s){ return s && typeof s.short === 'string' && s.short.trim().length > 0; }).length;
      if(withShort < Math.ceil(spots.length / 2)) return false;
      const photoGrade = spots.filter(function(s){ return s && typeof s.sampleUrl === 'string' && isSinglePhotoUrl(s.sampleUrl); }).length;
      if(photoGrade < 5) return false;
    }
    const tsMs = typeof ts === 'number' ? ts : new Date(ts).getTime();
    return (Date.now()-tsMs)/864e5 < EXPIRY_DAYS[key]*0.8;
  } catch(e){return false;}
}

// FIX: blobStore wraps the cache data as {data: cacheData, ts: Date.now()} so that
// all readers using stableData.data.sections (generateschedule, cache-health, scaffold)
// continue to work correctly. The live blob has this shape; this aligns the writer to match.
async function blobStore(key, cacheData) {
  const payload = { data: cacheData, ts: Date.now() };
  const blob = await put('twize/'+key+'.json', JSON.stringify(payload), {
    access:'public', addRandomSuffix:false, contentType:'application/json', allowOverwrite:true
  });
  return blob.url;
}

// ==== CONDITIONAL SECTIONED WRITES (Dec 2026; Claude msg 284) ====
// The Dec 18, 2026 diagnostic (dining-closures-clobber-diagnostic.md)
// proved the Thursday single-section builds and the daily sweep were
// silently overwriting each other: every writer of a sectioned park_intel
// blob did read-modify-write against the CDN-cached blob URL, and a stale
// read written back dropped sections other runs had landed (DINING_CLOSURES
// lost its Dec 3, Dec 10 and Dec 17 builds that way while its verdicts
// said ok). The ruling's fix, applied to EVERY writer of either park_intel
// blob (buildSingleSection writeThrough AND buildAllSections' flush):
//  - read fresh: a cache-busted downloadUrl, so a retry can reach origin;
//  - take the ETag from the SAME response that delivered the content
//    (never from a separate list()/head() call -- stale content paired
//    with a fresh ETag would pass the check and clobber anyway);
//  - merge only the sections this run built, and write with ifMatch on
//    that ETag (the #191 counter pattern): if the store has moved since
//    the read, the write fails instead of landing a stale base;
//  - on a precondition conflict, re-read and re-merge, bounded at
//    SECTION_WRITE_ATTEMPTS; after the bound, the affected sections are
//    recorded FAILED in the verdict store, never ok.
// If a content response carries no ETag at all (never observed against
// the real store -- its responses carry one, verified Dec 18, 2026), the
// write degrades to the pre-fix unconditional form rather than pairing
// the content with an ETag from any other source.
//
// Weak-ETag addendum (Dec 2026; Claude msg 286, ruling (A)): the first
// production use of this path (the Dec 18, 2026 forced CLOSURES /
// DINING_CLOSURES restores) failed loudly on every attempt -- no stale
// write landed, but no write landed at all. Cause: responses to the
// function's fetches come back content-encoded (gzip), and the CDN
// weakens the ETag on encoded responses (W/"...") while the store's
// etag is the strong quoted value; the Dec 18 feasibility check had
// measured an unencoded HEAD response, which carries the strong form.
// Compression is the one transformation known to weaken the tag
// without changing the decoded bytes the merge is computed from, so
// readSectionedBlob strips a leading W/ ONLY when the response that
// delivered the content carries a Content-Encoding header (Node's
// fetch leaves that header in place after decompressing). A weak tag
// on an UNENCODED response has some other cause: it is kept exactly
// as delivered, the ifMatch check refuses it, and the write fails
// loudly like any other mismatch. The check is not weakened: a stale
// read's stripped tag is the OLD version's value and still mismatches
// the store's current one (test/cache-clobber.test.mjs, msg 286
// cases 1-3).
const SECTION_WRITE_ATTEMPTS = 3;

// The fresh read is downloadUrl + '?t=<unique>' (the house pattern in
// api/blog-auth.js and friends), measured against this store on
// Dec 18, 2026: the plain blob URL and the downloadUrl are both
// CDN-cached (max-age=2592000; observed Age > 21000s), arbitrary
// query params on the plain URL are IGNORED by the cache key (a
// naive url+'?t=' bust does nothing), request no-cache headers are
// ignored too, and '?download=1&cb=<unique>' (well-formed) is a HIT.
// Appending '?t=<unique>' to the downloadUrl -- a SECOND '?', which
// corrupts the download param's value into a different cache variant
// -- is a MISS every time and fills from origin. The mechanism is
// accidental-looking; do not "fix" the URL shape or the bust is lost.
// Freshness is a retry aid only: correctness never relies on it, the
// ETag check below is what a stale read cannot pass.
function freshSectionedUrl(blob) {
  const base = blob.downloadUrl || ((blob.url || '') + '?download=1');
  return base + '?t=' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
}

function emptySectionedCache(cacheKey) {
  const isStableCache = cacheKey.includes('stable');
  return {
    built_at: new Date().toISOString(),
    park: 'Disneyland',
    cache_type: isStableCache ? 'stable' : 'dynamic',
    trip_code: isStableCache ? null : 'BCDIS2026',
    sections: {},
    section_meta: {}
  };
}

// The ETag a conditional write may use for a read response: the value
// exactly as delivered, with ONE normalization (msg 286 ruling (A)) --
// a leading W/ is stripped when, and only when, the response carried
// a Content-Encoding header (compression weakened the tag; the decoded
// bytes are unchanged). A weak tag on an unencoded response is returned
// untouched, so ifMatch treats it as the mismatch it is.
function sectionedEtagForWrite(etag, contentEncoding) {
  if (!etag || typeof etag !== 'string' || !etag.startsWith('W/')) return etag;
  const enc = contentEncoding ? String(contentEncoding).trim().toLowerCase() : '';
  if (enc && enc !== 'identity') return etag.slice(2);
  return etag;
}

// Fresh read of a sectioned cache blob. Returns { found, data, etag }:
// data is the unwrapped cacheData ({sections, section_meta, ...}) or
// null; etag is the ETag header of the response that delivered the
// content, normalized per sectionedEtagForWrite. Throws on a non-ok
// response (callers decide what a failed read means); a missing blob
// is { found:false }.
async function readSectionedBlob(cacheKey) {
  const { blobs } = await list({ prefix: 'twize/' + cacheKey + '.json' });
  if (!blobs || !blobs.length) return { found: false, data: null, etag: null };
  const blob = blobs[0];
  const res = await fetch(freshSectionedUrl(blob), { cache: 'no-store' });
  if (res && res.ok === false) throw new Error('readSectionedBlob: HTTP ' + res.status + ' for ' + cacheKey);
  const headers = (res && res.headers && typeof res.headers.get === 'function') ? res.headers : null;
  const etag = sectionedEtagForWrite(headers ? headers.get('etag') : null, headers ? headers.get('content-encoding') : null);
  const raw = await res.json();
  const data = servedEnvelope(raw);
  return { found: true, data, etag };
}

// Conditional counterpart of blobStore for sectioned blobs. With an
// ETag, the write lands only if the store still holds the version the
// merge was computed from. With no base blob (etag null AND not found),
// create-only, so a concurrent first write is never silently
// overwritten (#191's counter rule). With a base blob but no ETag on
// its content response, degrade to the unconditional form (see the
// block comment above).
async function blobStoreConditional(key, cacheData, etag, found) {
  const payload = { data: cacheData, ts: Date.now() };
  const opts = { access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: true };
  if (etag) opts.ifMatch = etag;
  else if (!found) opts.allowOverwrite = false;
  const blob = await put('twize/' + key + '.json', JSON.stringify(payload), opts);
  return blob.url;
}

function writeConflictError(cacheKey, what) {
  return new Error('write-conflict: ' + what + ' on ' + cacheKey + ' could not land after ' + SECTION_WRITE_ATTEMPTS + ' attempts');
}

// ==== CACHE VERDICT STORE (write-once records) START ====
// CACHE VERDICT STORE (Dec 2026; Claude msg 228 item 2, replacing the
// Oct 22, 2026 single-file record): every build attempt -- fan-out,
// &section=, &key= legacy; forced or freshness-driven -- writes verdict
// records, and every authenticated invocation writes a heartbeat (see
// beginRun -- written immediately AFTER auth per Claude msg 234, so an
// unauthenticated call cannot forge run records). Until
// Nov 2026 the record was one rolling blob, twize/cache_verdicts.json,
// maintained by read-modify-write on a 200-entry array. That store
// provably lost entries -- Nov 13 (a DINING_CLOSURES ok whose build is
// in the blob), Nov 23 (2 of 14 stable fanout verdicts), Nov 26->27
// (14 scattered entries) -- under concurrent writes, cap churn, and this
// store's read-after-write lag, so the diagnostic record itself could
// not be trusted. The replacement is write-once records, one blob per
// record, never overwritten:
//
//   twize/verdicts/<YYYY-MM-DD>/<leg>/<runId>/<seq>-<kind>.json
//
// kind is 'start' (the heartbeat, seq 000), one 'section-<NAME>' record
// per section or legacy key as it finishes, 'gate-<NAME>' for every gate
// decision (auth, run cap, WDW skip, fanout time-budget deferral), and
// 'end' on every exit path. runId is the run's start time plus a random
// suffix. A run that dies mid-fanout still shows which sections
// finished, and "never invoked" vs "invoked and left early (reason)" vs
// "died after section X" are distinguishable from the records alone.
// Records written by a sweep run carry mode:'sweep' and catchUp:true --
// a sweep heal is NOT a clean primary run, and the watchdog counts
// misses on the primary schedule only. The old cache_verdicts.json is
// left frozen as a snapshot; nothing writes or reads it after this pass.
//
// A verdict write must NEVER break or block a build: all of it is
// best-effort try/catch. Section/key record shape (the Oct 22 fields,
// kept so existing readers see the same entries):
// {type:'verdict', ts, key, section, via ('fanout'|'section'|'legacy'),
// outcome ('ok'|'fail'|'empty-output'|'skipped-fresh'), bytes,
// webSearchRequests, model, error, note, stopReason, blockTypes,
// attempts, outputTokens, counts, carriedForward, keptLastGoodFrom,
// agedOut, runId, leg, mode, catchUp, commit}. carriedForward names the
// venues a dining/catalog build carried forward from the last good
// catalog (Claude msg 232) -- the monthly location watch adjudicates
// that list. keptLastGoodFrom ('YYYY-MM-DD') is set on a FORCED build
// the guards rejected: the stored payload was not touched, and this is
// the build date of the last good payload that remains live (Claude
// msg 241). agedOut lists venues the carry-forward dropped for age
// ({name, asOf, trips}) -- trips names the stored plans still placing
// the venue, from the stored-plan scan run at age-out (msg 241).
// The diagnostic fields (stopReason/blockTypes/attempts/maxUsesExceeded/
// outputTokens) attach from the most recent model call (lastCallDiag)
// to 'fail'/'empty-output' entries, so an unusable model response is
// never again just 'Response too short: 0 chars'. Errors are kept to
// 1200 chars so a rejection can carry its own diagnosis.
const VERDICTS_PREFIX = 'twize/verdicts/';
const VERDICT_RETENTION_DAYS = 30;
const CACHE_BUILD_MODEL = 'claude-sonnet-5-5';
let lastCallUsage = null; // usage of the most recent callClaude() call
let lastCallDiag = null; // {stopReason, blockTypes, attempts} of the most recent model call (any builder)
let lastCatalogCarriedForward = []; // venue names the most recent buildCatalogVenues carried forward (read by the CATALOG verdict)
let lastCatalogAgedOut = []; // agedOut entries ({name, asOf, trips}) from the most recent buildCatalogVenues (read by the CATALOG verdict)

// The active invocation's run context, created by beginRun() as the
// handler's first act. Builders invoked outside the handler (unit tests,
// ad-hoc calls) get a lazily created context from ensureRun() so their
// verdicts still land inside a run folder.
let activeRun = null;

function newRunId(startedAtIso) {
  return startedAtIso.replace(/[:.]/g, '-') + '-' + Math.random().toString(36).slice(2, 8);
}
function ensureRun(seed) {
  if (activeRun) return activeRun;
  const nowIso = new Date().toISOString();
  activeRun = {
    runId: newRunId(nowIso),
    leg: (seed && seed.key) || 'adhoc',
    mode: 'primary',
    source: 'in-process',
    commit: process.env.VERCEL_GIT_COMMIT_SHA || 'unknown',
    startedAt: nowIso, seq: 0, runCount: null,
    key: (seed && seed.key) || null, section: (seed && seed.section) || null,
  };
  return activeRun;
}
function verdictRecordPath(run, kind) {
  const seq = String(run.seq).padStart(3, '0');
  return VERDICTS_PREFIX + run.startedAt.slice(0, 10) + '/' + run.leg + '/' + run.runId + '/' + seq + '-' + kind + '.json';
}
async function writeVerdictRecord(run, kind, payload) {
  const path = verdictRecordPath(run, kind);
  run.seq += 1;
  try {
    // allowOverwrite:false makes the write-once rule mechanical: a
    // record path, once written, can never be replaced.
    await put(path, JSON.stringify(payload), {
      access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: false
    });
  } catch (e) {
    console.warn('[cron-cache] verdict record write failed (' + kind + '): ' + e.message);
  }
  return path;
}

// HEARTBEAT (Claude msg 228 item 1; order corrected by msg 234): the
// start record is written immediately AFTER auth succeeds -- still ahead
// of every other gate -- and carries the commit SHA, the requested
// key/section, and the invocation source. An unauthenticated invocation
// writes no record at all (see the handler). endRun() closes the run on
// every exit path.
async function beginRun(info) {
  const nowIso = new Date().toISOString();
  activeRun = {
    runId: newRunId(nowIso),
    leg: info.leg || 'legacy',
    mode: info.mode || 'primary',
    source: info.source || 'unknown',
    commit: process.env.VERCEL_GIT_COMMIT_SHA || 'unknown',
    startedAt: nowIso, seq: 0, runCount: null,
    key: info.key || null, section: info.section || null,
  };
  await writeVerdictRecord(activeRun, 'start', {
    type: 'start', ts: nowIso, runId: activeRun.runId, leg: activeRun.leg,
    mode: activeRun.mode, catchUp: activeRun.mode === 'sweep', source: activeRun.source,
    commit: activeRun.commit, key: activeRun.key, section: activeRun.section,
    force: !!info.force, sweep: activeRun.mode === 'sweep',
  });
  return activeRun;
}
async function endRun(outcome, detail) {
  const run = activeRun;
  if (!run) return;
  activeRun = null;
  await writeVerdictRecord(run, 'end', Object.assign({
    type: 'end', ts: new Date().toISOString(), runId: run.runId, leg: run.leg,
    mode: run.mode, catchUp: run.mode === 'sweep', outcome,
    key: run.key, section: run.section, runCount: run.runCount,
    durationMs: Date.now() - new Date(run.startedAt).getTime(),
  }, detail || {}));
}
// A verdict for a gate decision (run-cap abort, WDW skip, fanout
// deferral): before this pass the cap abort and the budget deferral were
// the two silent exits in the invocation path. (Auth failure is NOT a
// gate verdict since msg 234: it precedes the run and writes nothing.)
async function recordGateVerdict(gate, outcome, detail) {
  const run = ensureRun(detail);
  await writeVerdictRecord(run, 'gate-' + gate, Object.assign({
    type: 'gate', gate, ts: new Date().toISOString(), runId: run.runId, leg: run.leg,
    mode: run.mode, catchUp: run.mode === 'sweep', outcome,
    key: run.key, section: run.section,
  }, detail || {}));
}

function lastCallSearches() {
  const u = lastCallUsage;
  return (u && u.server_tool_use && typeof u.server_tool_use.web_search_requests === 'number') ? u.server_tool_use.web_search_requests : null;
}
function sectionDataIsEmpty(sd) {
  return sd == null || sd === '' || (Array.isArray(sd) && sd.length === 0) ||
    (typeof sd === 'object' && !Array.isArray(sd) && Object.keys(sd).length === 0);
}
async function recordCacheVerdict(entry) {
  try {
    // Diagnostics attach to fail/empty entries only, taken from the most
    // recent model call's capture unless the caller passes its own.
    const diagOutcome = entry.outcome || 'ok';
    const diag = entry.diag || ((diagOutcome === 'fail' || diagOutcome === 'empty-output') ? lastCallDiag : null);
    const run = ensureRun(entry);
    const full = {
      type: 'verdict',
      ts: new Date().toISOString(),
      runId: run.runId, leg: run.leg, mode: run.mode, catchUp: run.mode === 'sweep',
      commit: run.commit,
      key: entry.key || null,
      section: entry.section || null,
      via: entry.via || null,
      outcome: entry.outcome || 'ok',
      bytes: (typeof entry.bytes === 'number') ? entry.bytes : null,
      webSearchRequests: (typeof entry.webSearchRequests === 'number') ? entry.webSearchRequests : null,
      model: entry.model || CACHE_BUILD_MODEL,
      error: entry.error ? String(entry.error).slice(0, 1200) : null,
      note: entry.note ? String(entry.note).slice(0, 500) : null,
      stopReason: entry.stopReason || (diag && diag.stopReason) || null,
      blockTypes: entry.blockTypes || (diag && diag.blockTypes) || null,
      attempts: (typeof entry.attempts === 'number') ? entry.attempts : ((diag && typeof diag.attempts === 'number') ? diag.attempts : null),
      maxUsesExceeded: (diag && typeof diag.maxUsesExceeded === 'number') ? diag.maxUsesExceeded : null,
      outputTokens: (typeof entry.outputTokens === 'number') ? entry.outputTokens : ((diag && typeof diag.outputTokens === 'number') ? diag.outputTokens : null),
      counts: (entry.counts && typeof entry.counts === 'object') ? entry.counts : null,
      carriedForward: Array.isArray(entry.carriedForward) ? entry.carriedForward.map(String).slice(0, 50) : null,
      keptLastGoodFrom: (typeof entry.keptLastGoodFrom === 'string' && entry.keptLastGoodFrom) ? entry.keptLastGoodFrom : null,
      agedOut: Array.isArray(entry.agedOut) ? entry.agedOut.slice(0, 50).map((a) => ({
        name: String((a && a.name) || ''),
        asOf: (a && a.asOf) || null,
        trips: (a && Array.isArray(a.trips)) ? a.trips.map(String).slice(0, 100) : [],
        ...((a && a.scanFailed) ? { scanFailed: true } : {}),
      })) : null
    };
    const kind = entry.kind || (entry.section ? 'section-' + entry.section : (entry.key ? 'section-' + entry.key : 'verdict'));
    await writeVerdictRecord(run, kind, full);
  } catch (e) {
    console.warn('[cron-cache] verdict record failed (build unaffected): ' + e.message);
  }
}

// ---- Verdict record readers (back-off, sweep, in-flight check) ----
// Listing the verdict prefix returns metadata only (pathname,
// uploadedAt); record bodies are fetched just for the newest candidates
// a reader actually needs.
async function listVerdictBlobs(prefix) {
  const out = [];
  let cursor;
  do {
    const page = await list(cursor ? { prefix, cursor } : { prefix });
    if (page && Array.isArray(page.blobs)) out.push(...page.blobs);
    cursor = page && page.cursor ? page.cursor : undefined;
  } while (cursor);
  return out;
}
function parseVerdictPath(pathname) {
  const parts = String(pathname || '').split('/');
  if (parts.length !== 6 || parts[0] !== 'twize' || parts[1] !== 'verdicts') return null;
  const m = parts[5].match(/^\d+-(.+)\.json$/);
  if (!m) return null;
  return { date: parts[2], leg: parts[3], runId: parts[4], kind: m[1], pathname, };
}
async function fetchVerdictRecords(maxFetch, filter) {
  const blobs = await listVerdictBlobs(VERDICTS_PREFIX);
  const cands = [];
  for (const b of blobs) {
    const meta = parseVerdictPath(b.pathname);
    if (!meta) continue;
    meta.url = b.downloadUrl || b.url;
    meta.uploadedAt = b.uploadedAt || '';
    if (filter && !filter(meta)) continue;
    cands.push(meta);
  }
  cands.sort((a, b) => (a.uploadedAt < b.uploadedAt ? 1 : a.uploadedAt > b.uploadedAt ? -1 : 0));
  const records = [];
  for (const cand of cands) {
    if (records.length >= maxFetch) break;
    try {
      const rec = await (await fetch(cand.url)).json();
      if (rec && typeof rec === 'object') { rec._leg = cand.leg; rec._kind = cand.kind; records.push(rec); }
    } catch (e) { /* best-effort */ }
  }
  return records;
}
// Latest recorded outcome per section for a fanout key (failure back-off
// in buildAllSections). Reads the write-once records; the frozen
// cache_verdicts.json is no longer consulted.
async function latestSectionOutcomes(cacheKey) {
  const outcomes = {};
  try {
    const records = await fetchVerdictRecords(120, (m) =>
      (m.leg === cacheKey || m.leg === 'sweep') && m.kind.indexOf('section-') === 0);
    for (const rec of records) {
      if (rec.key === cacheKey && rec.section && rec.outcome && !(rec.section in outcomes)) {
        outcomes[rec.section] = rec.outcome;
      }
    }
  } catch (e) { /* no verdict history -- plain stalest-first */ }
  return outcomes;
}
// Latest verdict record (any outcome) for a legacy key, or null.
async function latestKeyVerdict(key) {
  try {
    const records = await fetchVerdictRecords(10, (m) =>
      (m.leg === key || m.leg === 'sweep' || m.leg === 'legacy') && m.kind === 'section-' + key);
    for (const rec of records) {
      if (rec.key === key && rec.outcome) return rec;
    }
  } catch (e) { /* best-effort */ }
  return null;
}
// A leg is in flight when its newest run has a start record, no end
// record, and started recently (a live run cannot exceed the 300s
// function limit; 10 minutes leaves generous margin). The sweep skips
// in-flight legs: their sections are probably still being built.
async function legInFlight(leg) {
  try {
    const blobs = await listVerdictBlobs(VERDICTS_PREFIX);
    const runs = {};
    for (const b of blobs) {
      const meta = parseVerdictPath(b.pathname);
      if (!meta || meta.leg !== leg) continue;
      if (!runs[meta.runId]) runs[meta.runId] = { start: null, end: false };
      if (meta.kind === 'start') runs[meta.runId].start = b.uploadedAt || null;
      if (meta.kind === 'end') runs[meta.runId].end = true;
    }
    const now = Date.now();
    for (const id of Object.keys(runs)) {
      const r = runs[id];
      if (r.start && !r.end && (now - new Date(r.start).getTime()) < 10 * 60 * 1000) return true;
    }
  } catch (e) { /* best-effort: treat as not in flight */ }
  return false;
}
// ==== CACHE VERDICT STORE (write-once records) END ====

function extractJson(text) {
  if(!text) return null;
  // Try direct parse first (handles raw JSON responses)
  try { return JSON.parse(text.trim()); } catch(e) {}
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if(fenceMatch) { try { return JSON.parse(fenceMatch[1]); } catch(e) {} }
  // Try array-first (model may return [...] without wrapper)
  for(let start = text.indexOf('['); start !== -1; start = text.indexOf('[', start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for(let i = start; i < text.length; i++) {
      const ch = text[i];
      if(esc) { esc = false; continue; }
      if(ch === '\\') { esc = true; continue; }
      if(ch === '"') { inStr = !inStr; continue; }
      if(inStr) continue;
      if(ch === '[') depth++;
      else if(ch === ']') { depth--; if(depth === 0) { const c = text.substring(start, i+1); try { return JSON.parse(c); } catch(e) { break; } } }
    }
  }
  for(let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false;
    for(let i = start; i < text.length; i++) {
      const ch = text[i];
      if(esc) { esc = false; continue; }
      if(ch === '\\') { esc = true; continue; }
      if(ch === '"') { inStr = !inStr; continue; }
      if(inStr) continue;
      if(ch === '{') depth++;
      else if(ch === '}') {
        depth--;
        if(depth === 0) {
          const candidate = text.substring(start, i + 1);
          try { return JSON.parse(candidate); } catch(e) { break; }
        }
      }
    }
  }
  return null;
}

// LAND_MAP / WAIT_PATTERNS: the model often emits a sources array or a {source,note}
// header BEFORE the real data body. extractJson returns the FIRST balanced structure,
// which is that preamble -- so the actual ride data was being discarded. This scans every
// top-level object and returns the LARGEST one that parses (preferring one that has
// `preferKey`, e.g. "lands"), which is the real data body rather than the preamble.
function extractLargestObject(text, preferKey) {
  if(!text) return null;
  let best = null, bestLen = 0, bestPreferred = false;
  for(let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false, end = -1;
    for(let i = start; i < text.length; i++) {
      const ch = text[i];
      if(esc) { esc = false; continue; }
      if(ch === '\\') { esc = true; continue; }
      if(ch === '"') { inStr = !inStr; continue; }
      if(inStr) continue;
      if(ch === '{') depth++;
      else if(ch === '}') { depth--; if(depth === 0) { end = i; break; } }
    }
    if(end === -1) continue; // this object never closes (truncated) -- try the next '{'
    const candidate = text.substring(start, end + 1);
    let obj = null;
    try { obj = JSON.parse(candidate); } catch(e) { obj = null; }
    if(obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const hasKey = !!(preferKey && Object.prototype.hasOwnProperty.call(obj, preferKey));
      if((hasKey && !bestPreferred) || (hasKey === bestPreferred && candidate.length > bestLen)) {
        best = obj; bestLen = candidate.length; bestPreferred = hasKey;
      }
    }
    // do not skip nested objects: keep scanning so a complete inner object survives truncation
  }
  return best;
}

// Model (Oct 22, 2026): claude-sonnet-5-5 for every call in this file.
// NOTE: Sonnet 5.5 rejects the sampling parameters -- setting temperature,
// top_p, or top_k returns a 400 (Anthropic's Sonnet 5.5 docs) -- so the
// temperature:0 the Sonnet 4.6 calls carried is intentionally absent from
// all three request bodies below.
// ==== CLAUDE CALL START ====
// Response-diagnostics helpers (Oct 22, 2026): until now a section build
// that got an unusable response recorded only 'Response too short: 0 chars'
// with no hint of what the API actually returned -- the CURRENT_CLOSURES
// build that night returned NO text blocks at all and nothing anywhere
// said why. Every response now leaves a {stopReason, blockTypes, attempts}
// capture in lastCallDiag (declared with the verdict record above), which
// recordCacheVerdict attaches to fail/empty entries.
function blockTypeSummary(blocks) {
  if (!Array.isArray(blocks) || !blocks.length) return 'none';
  const counts = {};
  for (let i = 0; i < blocks.length; i++) {
    const t = (blocks[i] && blocks[i].type) || 'unknown';
    counts[t] = (counts[t] || 0) + 1;
  }
  return Object.keys(counts).sort().map(k => k + ' x' + counts[k]).join(', ');
}
function mergeCallUsage(acc, u) {
  if (!u) return acc;
  if (!acc) return JSON.parse(JSON.stringify(u));
  acc.input_tokens = (acc.input_tokens || 0) + (u.input_tokens || 0);
  acc.output_tokens = (acc.output_tokens || 0) + (u.output_tokens || 0);
  if (u.server_tool_use && typeof u.server_tool_use.web_search_requests === 'number') {
    acc.server_tool_use = acc.server_tool_use || {};
    acc.server_tool_use.web_search_requests = (acc.server_tool_use.web_search_requests || 0) + u.server_tool_use.web_search_requests;
  }
  return acc;
}
// pause_turn (Anthropic server-tools docs): with web_search the API runs a
// server-side agentic loop and can pause a long turn, returning
// stop_reason 'pause_turn' -- possibly with NO text blocks at all, the
// exact shape of the Oct 22 CURRENT_CLOSURES failure. To continue, the
// paused assistant message goes back unchanged in a new request (same
// tools included, or the API rejects a pending server_tool_use). Bounded
// to ONE continuation (2 sends total), matching the retry discipline
// elsewhere in this file; a second pause falls through to the throw, whose
// message now carries the full diagnosis.
const MAX_PAUSE_CONTINUATIONS = 1;
// Search cap (Oct 22, 2026): on Sonnet 5.5 the CURRENT_CLOSURES build
// spent its entire 1500-token output budget on 15 web searches + thinking
// blocks and never emitted final text (stop_reason=max_tokens; the PR
// #114 diagnostics in the verdict record are what made this visible).
// web_search's max_uses is a hard per-request cap (Anthropic web-search
// tool docs): past the cap the tool returns a max_uses_exceeded result
// and the model writes its answer from what it already has. 6 covers the
// 2-3 named sources per section with headroom, and bounds the
// runaway-search term for every section build, not just closures.
const WEB_SEARCH_MAX_USES = 6;
async function callClaude(prompt, apiKey) {
  lastCallDiag = null;
  // Per-key search cap (item34): a prompt may carry its own maxUses; the
  // shared default bounds every build. Hitting the cap is NOT an error --
  // the API returns a max_uses_exceeded tool result inside a normal 200 and
  // the model answers from what it has; the hits are counted in the call
  // diagnostics so a key that always hits the cap can be given a higher one.
  const maxUses = (prompt && typeof prompt.maxUses === 'number') ? prompt.maxUses : WEB_SEARCH_MAX_USES;
  const tools = [{type:'web_search_20250305',name:'web_search',max_uses:maxUses}];
  let messages = [{role:'user',content:prompt.user}];
  let attempts = 0;
  let d = null;
  let mergedUsage = null;
  let allBlocks = [];
  let maxUsesExceeded = 0;
  while (true) {
    attempts++;
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method:'POST',
      headers:{'Content-Type':'application/json','x-api-key':apiKey,'anthropic-version':'2023-06-01'},
      body:JSON.stringify({model:'claude-sonnet-5-5',max_tokens:prompt.maxTokens,system:prompt.system,tools:tools,messages:messages})
    });
    try { d = await resp.json(); }
    catch (e) { throw new Error('Anthropic API returned non-JSON (HTTP ' + resp.status + ')'); }
    mergedUsage = mergeCallUsage(mergedUsage, d.usage || null);
    lastCallUsage = mergedUsage; // for the cache verdict record
    // One answer can span two responses: a pause_turn resume sends the
    // paused assistant message back and the model continues where it left
    // off, so content blocks accumulate across attempts and the text
    // extraction below runs over the combined stream (item34).
    if (Array.isArray(d.content)) {
      allBlocks = allBlocks.concat(d.content);
      const hits = JSON.stringify(d.content).split('max_uses_exceeded').length - 1;
      if (hits > 0) { maxUsesExceeded += hits; console.log('[cron-cache] web_search max_uses_exceeded x' + hits + ' (cap ' + maxUses + ') -- model answers from what it already has'); }
    }
    lastCallDiag = { stopReason: d.stop_reason || null, blockTypes: blockTypeSummary(allBlocks), attempts: attempts, maxUsesExceeded: maxUsesExceeded, outputTokens: (mergedUsage && typeof mergedUsage.output_tokens === 'number') ? mergedUsage.output_tokens : null };
    console.log('[cron-cache] web_search_requests=' + ((mergedUsage && mergedUsage.server_tool_use && mergedUsage.server_tool_use.web_search_requests) ?? 0) + ' input=' + ((mergedUsage && mergedUsage.input_tokens) ?? '?') + ' output=' + ((mergedUsage && mergedUsage.output_tokens) ?? '?'));
    if(d.error) throw new Error(d.error.message);
    if (d.stop_reason === 'pause_turn' && attempts <= MAX_PAUSE_CONTINUATIONS && Array.isArray(d.content)) {
      console.log('[cron-cache] stop_reason=pause_turn on attempt ' + attempts + ' -- continuing the server-tool loop');
      messages = [{role:'user',content:prompt.user},{role:'assistant',content:d.content}];
      continue;
    }
    break;
  }
  const blocks = allBlocks;
  // With web_search, the response interleaves the model's narration with tool-use and
  // tool-result blocks; the real answer is the text AFTER the last tool block. Concatenating
  // every text block pollutes the output with search commentary and buries/breaks the JSON.
  let lastToolIdx = -1;
  for(let i=0;i<blocks.length;i++){ const bt=blocks[i].type||''; if(bt.indexOf('tool')!==-1) lastToolIdx=i; }
  let text='';
  for(let i=lastToolIdx+1;i<blocks.length;i++){ if(blocks[i].type==='text') text+=blocks[i].text; }
  if(!text){ for(const b of blocks) if(b.type==='text') text+=b.text; } // fallback: no post-tool text
  if(text.length<100) throw new Error('Response too short: '+text.length+' chars (stop_reason=' + (d.stop_reason || 'none') + ', blocks=[' + blockTypeSummary(blocks) + '], attempts=' + attempts + ')');
  return text;
}
// ==== CLAUDE CALL END ====


// ---------------------------------------------------------------------------
// CATALOG.venues builder  (FINAL spec -- supersedes prior venue spec)
// Reads dining_intel_dl, parses the newline-delimited string, applies
// hardcoded service / walkupEase / exclude classifications from Beau's
// authoritative 2026 dining info.  Classification does NOT come from RESV=.
// ---------------------------------------------------------------------------
function normalizeName(s) {
  // lowercase, strip common accent chars, collapse spaces
  return String(s).toLowerCase()
    .replace(/é/g,'e').replace(/è/g,'e').replace(/ê/g,'e')
    .replace(/à/g,'a').replace(/â/g,'a').replace(/ô/g,'o')
    .replace(/ù/g,'u').replace(/û/g,'u').replace(/î/g,'i')
    .replace(/ï/g,'i').replace(/ç/g,'c')
    .replace(/[^a-z0-9 ]/g,'').replace(/\s+/g,' ').trim();
}

// TABLE-SERVICE allowlist (DL + DCA)
const CATALOG_TABLE_NAMES = [
  'blue bayou restaurant','cafe orleans','carnation cafe','river belle terrace',
  'carthay circle restaurant','wine country trattoria'
];
// LOUNGE list: name -> walkupEase override
const CATALOG_LOUNGE_MAP = {
  'ogas cantina': 'walkupOnly',
  'lamplight lounge': 'lounge',
  'carthay circle lounge': 'lounge'
};
// walkupEase curated map
const CATALOG_WALKUP_EASE = {
  'ogas cantina': 'walkupOnly',
  'plaza inn': 'walkupOnly',
  'blue bayou restaurant': 'hard',
  'carthay circle restaurant': 'hard',
  'carnation cafe': 'easy',
  'river belle terrace': 'easy',
  'wine country trattoria': 'easy',
  'cafe orleans': 'easy',
  'lamplight lounge': 'lounge',
  'carthay circle lounge': 'lounge'
};
// EXCLUDE list
const CATALOG_EXCLUDE_NAMES = ['magic key terrace'];
// PLAZA INN special case
const CATALOG_PLAZA_INN = 'plaza inn';
// Snack keyword patterns
const CATALOG_SNACK_KEYWORDS = ['churro','cart','stand','popcorn','pretzel','ice cream','cold brew','coffee','fruit'];
// Character dining venues (walkupEase = "hard")
const CATALOG_CHARACTER_DINING_KEYWORDS = ['character','breakfast with','dining experience'];

function classifyVenue(rawName) {
  const n = normalizeName(rawName);
  const service_override = null;

  // EXCLUDE
  if (CATALOG_EXCLUDE_NAMES.some(function(x){ return n.indexOf(x) !== -1; })) {
    return { service: 'quickservice', walkupEase: 'easy', exclude: true };
  }
  // LOUNGE (suffix-tolerant, mirroring the EXCLUDE/PLAZA INN substring style:
  // dining intel lists 'Lamplight Lounge Dining Room', which the old EXACT
  // match missed so it fell through to the quickservice default -- the
  // Lamplight QS leak, root-fixed Oct 7, 2026)
  const loungeKey = Object.keys(CATALOG_LOUNGE_MAP).find(function(k){ return n === k || n.indexOf(k) !== -1; });
  if (loungeKey) {
    return { service: 'lounge', walkupEase: CATALOG_LOUNGE_MAP[loungeKey], exclude: false };
  }
  // PLAZA INN special case
  if (n.indexOf(CATALOG_PLAZA_INN) !== -1) {
    return { service: 'quickservice', walkupEase: 'walkupOnly', exclude: false };
  }
  // TABLE-SERVICE (suffix-tolerant, same matching style as LOUNGE above)
  const tableKey = CATALOG_TABLE_NAMES.find(function(x){ return n === x || n.indexOf(x) !== -1; });
  if (tableKey) {
    const we = CATALOG_WALKUP_EASE[tableKey] !== undefined ? CATALOG_WALKUP_EASE[tableKey]
             : (CATALOG_WALKUP_EASE[n] !== undefined ? CATALOG_WALKUP_EASE[n] : 'easy');
    return { service: 'table', walkupEase: we, exclude: false };
  }
  // Check character dining keywords -> table + hard
  if (CATALOG_CHARACTER_DINING_KEYWORDS.some(function(kw){ return n.indexOf(kw) !== -1; })) {
    return { service: 'table', walkupEase: 'hard', exclude: false };
  }
  // SNACK
  if (CATALOG_SNACK_KEYWORDS.some(function(kw){ return n.indexOf(kw) !== -1; })) {
    return { service: 'snack', walkupEase: 'easy', exclude: false };
  }
  // Default: quickservice
  const we2 = CATALOG_WALKUP_EASE[n] !== undefined ? CATALOG_WALKUP_EASE[n] : 'easy';
  return { service: 'quickservice', walkupEase: we2, exclude: false };
}

function venueIdFromName(name) {
  return normalizeName(name).replace(/ /g, '_').replace(/[^a-z0-9_]/g, '');
}

// 'YYYY-MM-DD' from an ISO string / epoch ms / Date, or null.
function ymdOf(v) {
  if (v == null) return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

// ---- Stale age-out + kept-last-good helpers (Claude msg 241) ----
// ONE 60-day clock, shared by the carry-forward age-out here and the
// dining-card highlight label/hide rule (the client carries its own
// copy of the constant): a venue's data is "stale" from the date it was
// last successfully resolved (its stale marker's asOf, which re-carries
// preserve), and at 60 days unconfirmed it stops being offered.
const STALE_AGE_LIMIT_DAYS = 60;
// Whole days between an as-of 'YYYY-MM-DD' and today (UTC calendar
// days, so the boundary is identical whenever the build runs). An
// unparseable as-of counts as fresh (0): age-out must never fire on a
// date nobody can read.
function staleAgeDays(asOf) {
  const t = Date.parse(String(asOf || '') + 'T00:00:00Z');
  if (isNaN(t)) return 0;
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.floor((today - t) / 86400000);
}
function isStaleAgedOut(asOf) {
  return staleAgeDays(asOf) >= STALE_AGE_LIMIT_DAYS;
}

// The build date of the last good stored payload for a legacy key (its
// own _meta.built_at when the payload carries one, else its ts, else
// the blob's upload time), or null when nothing is stored / readable.
// Read when a forced build is rejected, so the caller can be told
// exactly which build remains live (msg 241: "say what happened").
async function lastGoodBuildDate(key) {
  try {
    const { blobs } = await list({ prefix: 'twize/' + key + '.json' });
    if (!blobs || !blobs.length) return null;
    const blob = blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
    const raw = await (await fetch(blob.downloadUrl || blob.url)).json();
    return ymdOf(raw && raw._meta && raw._meta.built_at) || ymdOf(raw && raw.ts) || ymdOf(blob.uploadedAt) || null;
  } catch (e) { return null; }
}

// Stored-plan scan (the msg 238 pattern, reused at age-out): the codes
// of stored trips whose saved plans place this venue on a dining-ish
// card. READ-ONLY -- stored plans are never mutated here; the result
// is reported in the build's verdict record so a human can adjudicate,
// exactly like a roster suspension. Matching mirrors the closure
// scan's: the card's structured venue field, or its heading naming the
// venue. Best-effort per trip: an unreadable trip is skipped, never
// fatal to the build.
async function scanStoredPlansForVenue(venueName) {
  const target = String(venueName || '').trim().toLowerCase();
  if (!target) return [];
  let registry = null;
  for (const key of registryReadKeys()) {
    try {
      const { blobs } = await list({ prefix: key });
      if (blobs && blobs.length) {
        const raw = await (await fetch(blobs[0].downloadUrl || blobs[0].url)).json();
        if (raw && typeof raw === 'object') { registry = raw; break; }
      }
    } catch (e) { /* try the next read key */ }
  }
  if (!registry) return [];
  const codes = [];
  for (const code of Object.keys(registry)) {
    const entry = registry[code];
    const tripId = (entry && entry.tripId) || code;
    let trip = null;
    for (const key of tripReadKeys(tripId)) {
      try {
        const { blobs } = await list({ prefix: key });
        if (blobs && blobs.length) {
          trip = await (await fetch(blobs[0].downloadUrl || blobs[0].url)).json();
          if (trip) break;
        }
      } catch (e) { /* try the next read key */ }
    }
    if (!trip) continue;
    const cfg = trip.tripConfig || {};
    const sched = cfg.schedule || trip.schedule || {};
    const days = Array.isArray(sched.days) ? sched.days : [];
    let hit = false;
    for (const day of days) {
      const items = (day && Array.isArray(day.items)) ? day.items : [];
      for (const it of items) {
        if (!it) continue;
        const type = String(it.type || '');
        if (type !== 'dining' && type !== 'quickservice' && type !== 'snack') continue;
        const v = String(it.venue || '').trim().toLowerCase();
        const h = String(it.h || '').trim().toLowerCase();
        if ((v && v === target) || (h && (h === target || h.indexOf(target) !== -1))) { hit = true; break; }
      }
      if (hit) break;
    }
    if (hit) codes.push(code);
  }
  return codes.sort();
}
// One agedOut verdict entry for a venue: its name, its as-of, and the
// stored-plan scan result. A scan failure is recorded as such -- the
// venue still ages out; only the trip list is missing.
async function agedOutEntry(venueName, asOf) {
  try {
    return { name: venueName, asOf, trips: await scanStoredPlansForVenue(venueName) };
  } catch (e) {
    console.log('[cron-cache] stored-plan scan failed for ' + venueName + ': ' + e.message);
    return { name: venueName, asOf, trips: [], scanFailed: true };
  }
}

// The last good stored CATALOG section for a sectioned key (venues + the
// date that catalog was built), or null when none exists. Read by
// buildCatalogVenues' carry-forward; the blob still holds the pre-build
// state at build time in both dispatch modes (fan-out writes once at the
// end; write-through merges after the section builds).
async function readStoredCatalogVenues(cacheKey) {
  const { blobs } = await list({ prefix: 'twize/' + cacheKey + '.json' });
  if (!blobs || !blobs.length) return null;
  const blob = blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
  const raw = await (await fetch(blob.downloadUrl || blob.url)).json();
  const data = servedEnvelope(raw);
  const cat = data && data.sections && data.sections.CATALOG;
  if (!cat || !Array.isArray(cat.venues)) return null;
  const meta = data.section_meta && data.section_meta.CATALOG;
  const asOf = ymdOf(meta && meta.built_at) || ymdOf(blob.uploadedAt) || new Date().toISOString().slice(0, 10);
  return { venues: cat.venues, asOf };
}

async function buildCatalogVenues(cacheKey) {
  lastCatalogCarriedForward = [];
  lastCatalogAgedOut = [];
  // Read dining_intel_dl blob
  let diningData = null;
  try {
    const { blobs } = await list({ prefix: 'twize/dining_intel_dl.json' });
    if (blobs && blobs.length) {
      const blob = blobs.sort(function(a,b){ return new Date(b.uploadedAt)-new Date(a.uploadedAt); })[0];
      const fetchUrl = blob.downloadUrl || blob.url;
      diningData = await (await fetch(fetchUrl)).json();
    }
  } catch(e) {
    console.log('[CATALOG] buildCatalogVenues: failed to fetch dining_intel_dl:', e.message);
  }

  if (!diningData) {
    console.log('[CATALOG] buildCatalogVenues: no dining_intel_dl blob found -- returning empty venues');
    return [];
  }

  // dining_intel_dl stores the venue lines in .data as a newline-delimited string
  const raw = diningData.data;
  if (!raw || typeof raw !== 'string') {
    console.log('[CATALOG] buildCatalogVenues: dining_intel_dl.data is not a string, type=' + typeof raw);
    return [];
  }

  const lines = raw.split('\n').filter(function(l){ return l.trim().length > 0; });
  const lineRe = /^(.+?)\s*\[(DL|DCA),\s*(.+?)\]\s*RESV=(\w+)/;
  const venues = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const m = line.match(lineRe);
    if (!m) {
      console.log('[CATALOG] buildCatalogVenues: skipping unparseable line ' + i + ': ' + line.substring(0,80));
      continue;
    }
    const name = m[1].trim();
    const park = m[2];
    const land = m[3].trim();
    const reservationPolicy = m[4]; // "required" | "recommended" | "walkup"

    // Dietary tags (Onboarding wiring Tier 2, Oct 7, 2026): the dining
    // intel line format carries verified menu tags ("VEG:item VEGAN:item
    // GF:item") ONLY when the research prompt verified a specific item --
    // parse them onto the venue so the generator's dietary ranking and
    // conflict surfacing have a real signal. No tag = intel silent =
    // unknown, never "no option". (VEGAN is matched before VEG so the
    // shorter tag cannot match inside it.)
    let dietary = null;
    {
      const tagRe = /(VEGAN|VEG|GF):([^|]+?)(?=\s+(?:VEGAN|VEG|GF):|\s*$)/g;
      let tm;
      const tags = {};
      while ((tm = tagRe.exec(line)) !== null) {
        const key = tm[1] === 'VEGAN' ? 'vegan' : tm[1] === 'VEG' ? 'veg' : 'gf';
        const val = tm[2].trim();
        if (val && val.toLowerCase() !== 'null') tags[key] = val;
      }
      if (Object.keys(tags).length) dietary = tags;
    }

    const cls = classifyVenue(name);
    const venue = {
      id: venueIdFromName(name),
      name: name,
      park: park,
      land: land,
      service: cls.service,
      reservationPolicy: reservationPolicy,
      walkupEase: cls.walkupEase
    };
    if (dietary) venue.dietary = dietary;
    if (cls.exclude) { venue.exclude = true; }
    venues.push(venue);
  }

  console.log('[CATALOG] buildCatalogVenues: parsed ' + venues.length + ' venues from ' + lines.length + ' lines');

  // Owned roster merge (api/lib/roster.js, Claude msg 230): roster pins win
  // over harvest classification (Bountiful Valley Brews is pinned
  // bar/lounge -- Disney lists it as quick-service), roster venues the
  // harvest dropped are injected (the 9 item-35 venues; the old hardcoded
  // GUARANTEED pair -- Carthay Circle Lounge, Magic Key Terrace -- are
  // roster entries now), and hotel-intel entries never enter the catalog.
  const rosterMerge = mergeRosterIntoCatalogVenues(venues, classifyVenue);
  if (rosterMerge.applied.length) console.log('[CATALOG] buildCatalogVenues: roster pins applied: ' + rosterMerge.applied.join(', '));
  if (rosterMerge.injected.length) console.log('[CATALOG] buildCatalogVenues: roster venues injected: ' + rosterMerge.injected.join(', '));

  const finalVenues = rosterMerge.venues;

  // Stale propagation (Claude msg 232): a venue the dining source itself
  // carries as stale -- a roster-restored nine entry the roster supplied,
  // or a dining carry-forward entry -- keeps its marker in the catalog,
  // so both stored lists treat not-current data uniformly. The dining
  // text lines carry no marker; the dining blob's structured venues
  // array is the marker channel, and it is already fetched above.
  if (diningData && Array.isArray(diningData.venues)) {
    const staleByKey = new Map();
    for (const dv of diningData.venues) {
      if (dv && dv.name && dv.stale && dv.stale.asOf) staleByKey.set(rosterNameKey(dv.name), dv.stale);
    }
    if (staleByKey.size) {
      for (const v of finalVenues) {
        if (v && v.name && !v.stale) {
          const m = staleByKey.get(rosterNameKey(v.name));
          if (m) v.stale = { asOf: m.asOf, reason: m.reason };
        }
      }
    }
  }

  // Set-based carry-forward (Claude msg 232): a count cannot catch a
  // source that drops five venues and adds five others. Any venue in the
  // last good catalog that is missing from the new build and is NOT
  // roster-owned is carried forward with its last-known data, marked
  // stale as of the last good catalog build, and named via
  // lastCatalogCarriedForward in the CATALOG verdict record for the
  // monthly location watch. Roster venues are never carried (the roster
  // merge above already guarantees them), and retired/renamed venues --
  // human decisions -- are never resurrected. Best-effort: a failed read
  // carries nothing and never blocks the build.
  try {
    const prev = await readStoredCatalogVenues(cacheKey);
    if (prev && prev.venues.length) {
      const have = new Set(finalVenues.map(v => rosterNameKey(v && v.name)));
      const rosterKeys = new Set(rosterParkVenues().map(r => rosterNameKey(r.name)));
      const carried = [];
      const aged = [];
      for (const old of prev.venues) {
        if (!old || !old.name) continue;
        const k = rosterNameKey(old.name);
        if (have.has(k) || rosterKeys.has(k)) continue;
        const nameLc = String(old.name).toLowerCase();
        if (DINING_RETIRED_NAMES.some(r => nameLc.indexOf(r) !== -1)) continue;
        // Age-out (Claude msg 241; same 60-day clock and same rule as
        // the dining build): a venue last confirmed 60+ days ago is
        // not carried into the new catalog -- it leaves the offered
        // set until a harvest lists it again. Roster-owned venues
        // never reach this check, so they never age out. The
        // stored-plan scan result rides the CATALOG verdict.
        const effAsOf = (old.stale && old.stale.asOf) || prev.asOf;
        if (isStaleAgedOut(effAsOf)) { aged.push(await agedOutEntry(old.name, effAsOf)); continue; }
        const v = Object.assign({}, old);
        if (!(v.stale && v.stale.asOf)) v.stale = staleVenueMarker(prev.asOf, 'carry-forward');
        finalVenues.push(v);
        have.add(k);
        carried.push(old.name);
      }
      if (carried.length) {
        lastCatalogCarriedForward = carried;
        console.log('[CATALOG] buildCatalogVenues: carried forward ' + carried.length + ' venues missing from the new source, marked stale: ' + carried.join(', '));
      }
      if (aged.length) {
        lastCatalogAgedOut = aged;
        console.log('[CATALOG] buildCatalogVenues: aged out ' + aged.length + ' venues unconfirmed for ' + STALE_AGE_LIMIT_DAYS + '+ days: ' + aged.map(a => a.name).join(', '));
      }
    }
  } catch (e) { console.log('[CATALOG] buildCatalogVenues: carry-forward skipped (' + e.message + ')'); }

  return finalVenues;
}

function buildCatalogAttractions() {
  return [
    // ===================== DISNEYLAND PARK (DL) =====================
    // --- Star Wars: Galaxy's Edge ---
    { id: 'rise_of_the_resistance', name: 'Star Wars: Rise of the Resistance', park: 'DL', land: "Star Wars: Galaxy's Edge", heightInches: 40, llKind: 'single', ropeDropValue: 'high', typicalPeakWait: 90, status: 'operating' },
    { id: 'millennium_falcon_smugglers_run', name: 'Millennium Falcon: Smugglers Run', park: 'DL', land: "Star Wars: Galaxy's Edge", heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 45, status: 'operating' },
    // --- Adventureland ---
    { id: 'indiana_jones_adventure', name: 'Indiana Jones Adventure', park: 'DL', land: 'Adventureland', heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 60, status: 'operating' },
    { id: 'jungle_cruise', name: 'Jungle Cruise', park: 'DL', land: 'Adventureland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 40, status: 'operating' },
    { id: 'enchanted_tiki_room', name: "Walt Disney's Enchanted Tiki Room", park: 'DL', land: 'Adventureland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    { id: 'adventureland_treehouse', name: 'Adventureland Treehouse', park: 'DL', land: 'Adventureland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    // --- New Orleans Square ---
    { id: 'pirates_of_the_caribbean', name: 'Pirates of the Caribbean', park: 'DL', land: 'New Orleans Square', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 35, status: 'operating' },
    { id: 'haunted_mansion', name: 'Haunted Mansion', park: 'DL', land: 'New Orleans Square', heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    // --- Frontierland ---
    { id: 'big_thunder_mountain_railroad', name: 'Big Thunder Mountain Railroad', park: 'DL', land: 'Frontierland', heightInches: 40, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'mark_twain_riverboat', name: 'Mark Twain Riverboat', park: 'DL', land: 'Frontierland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'sailing_ship_columbia', name: 'Sailing Ship Columbia', park: 'DL', land: 'Frontierland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'tom_sawyer_island', name: "Pirate's Lair on Tom Sawyer Island", park: 'DL', land: 'Frontierland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    { id: 'frontierland_shootin_exposition', name: "Frontierland Shootin' Exposition", park: 'DL', land: 'Frontierland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    // --- Bayou Country / Critter Country ---
    { id: 'tianas_bayou_adventure', name: "Tiana's Bayou Adventure", park: 'DL', land: 'Bayou Country', heightInches: 40, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 60, status: 'operating' },
    { id: 'winnie_the_pooh', name: 'The Many Adventures of Winnie the Pooh', park: 'DL', land: 'Critter Country', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'davy_crockett_canoes', name: "Davy Crockett's Explorer Canoes", park: 'DL', land: 'Critter Country', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    // --- Fantasyland ---
    { id: 'small_world', name: '"it\'s a small world"', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 25, status: 'operating' },
    { id: 'matterhorn_bobsleds', name: 'Matterhorn Bobsleds', park: 'DL', land: 'Fantasyland', heightInches: 42, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'peter_pans_flight', name: "Peter Pan's Flight", park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'alice_in_wonderland', name: 'Alice in Wonderland', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'mr_toads_wild_ride', name: "Mr. Toad's Wild Ride", park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'snow_whites_enchanted_wish', name: "Snow White's Enchanted Wish", park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'pinocchios_daring_journey', name: "Pinocchio's Daring Journey", park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'king_arthur_carrousel', name: 'King Arthur Carrousel', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    { id: 'mad_tea_party', name: 'Mad Tea Party', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'dumbo', name: 'Dumbo the Flying Elephant', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'casey_jr_circus_train', name: 'Casey Jr. Circus Train', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'storybook_land_canal_boats', name: 'Storybook Land Canal Boats', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'sleeping_beauty_castle_walkthrough', name: 'Sleeping Beauty Castle Walkthrough', park: 'DL', land: 'Fantasyland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    // --- Mickey's Toontown ---
    { id: 'runaway_railway', name: "Mickey & Minnie's Runaway Railway", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'roger_rabbit_car_toon_spin', name: "Roger Rabbit's Car Toon Spin", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'gadgetcoaster', name: "Chip 'n' Dale's GADGETcoaster", park: 'DL', land: "Mickey's Toontown", heightInches: 35, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 25, status: 'operating' },
    { id: 'mickeys_house', name: "Mickey's House and Meet Mickey Mouse", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'minnies_house', name: "Minnie's House", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    { id: 'goofys_how_to_play_yard', name: "Goofy's How-to-Play Yard", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    { id: 'donalds_duck_pond', name: "Donald's Duck Pond", park: 'DL', land: "Mickey's Toontown", heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    // --- Tomorrowland ---
    { id: 'space_mountain', name: 'Space Mountain', park: 'DL', land: 'Tomorrowland', heightInches: 40, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 60, status: 'operating' },
    { id: 'star_tours', name: 'Star Tours - The Adventures Continue', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 35, status: 'operating' },
    { id: 'buzz_lightyear_astro_blasters', name: 'Buzz Lightyear Astro Blasters', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 25, status: 'operating' },
    { id: 'astro_orbitor', name: 'Astro Orbitor', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'autopia', name: 'Autopia', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating', note: 'Operating. Disney has announced NO closure date for Autopia. Separately -- an engine deadline, NOT a closure date: a CARB agreement sets a February 2029 deadline for retiring Autopia\'s gas engines. Never read the CARB date as a closure date.' },
    { id: 'finding_nemo_submarine_voyage', name: 'Finding Nemo Submarine Voyage', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 40, status: 'operating' },
    { id: 'disneyland_monorail', name: 'Disneyland Monorail', park: 'DL', land: 'Tomorrowland', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    // --- Main Street, U.S.A. ---
    { id: 'disneyland_railroad', name: 'Disneyland Railroad', park: 'DL', land: 'Main Street, U.S.A.', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    { id: 'main_street_vehicles', name: 'Main Street Vehicles', park: 'DL', land: 'Main Street, U.S.A.', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 5, status: 'operating' },
    // ================= DISNEY CALIFORNIA ADVENTURE (DCA) =================
    // --- Cars Land ---
    { id: 'radiator_springs_racers', name: 'Radiator Springs Racers', park: 'DCA', land: 'Cars Land', heightInches: 40, llKind: 'single', ropeDropValue: 'high', typicalPeakWait: 75, status: 'operating' },
    { id: 'luigis_rollickin_roadsters', name: "Luigi's Rollickin' Roadsters", park: 'DCA', land: 'Cars Land', heightInches: 32, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'maters_junkyard_jamboree', name: "Mater's Junkyard Jamboree", park: 'DCA', land: 'Cars Land', heightInches: 32, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 25, status: 'operating' },
    // --- Avengers Campus ---
    { id: 'guardians_mission_breakout', name: 'Guardians of the Galaxy - Mission: BREAKOUT!', park: 'DCA', land: 'Avengers Campus', heightInches: 40, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 60, status: 'operating' },
    { id: 'web_slingers', name: 'WEB SLINGERS: A Spider-Man Adventure', park: 'DCA', land: 'Avengers Campus', heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    // --- Pixar Pier ---
    { id: 'incredicoaster', name: 'Incredicoaster', park: 'DCA', land: 'Pixar Pier', heightInches: 48, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'toy_story_midway_mania', name: 'Toy Story Midway Mania!', park: 'DCA', land: 'Pixar Pier', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 40, status: 'operating' },
    { id: 'pixar_pal_a_round_swinging', name: 'Pixar Pal-A-Round \u2013 Swinging', park: 'DCA', land: 'Pixar Pier', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 25, status: 'operating' },
    { id: 'pixar_pal_a_round_non_swinging', name: 'Pixar Pal-A-Round \u2013 Non-Swinging', park: 'DCA', land: 'Pixar Pier', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'jessies_critter_carousel', name: "Jessie's Critter Carousel", park: 'DCA', land: 'Pixar Pier', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'inside_out_emotional_whirlwind', name: 'Inside Out Emotional Whirlwind', park: 'DCA', land: 'Pixar Pier', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 25, status: 'operating' },
    // --- Grizzly Peak ---
    // Soarin' is ONE attraction (one theater): 'Across America' was a
    // limited-time film overlay of the standing 'Around the World'
    // attraction, not a second ride -- merged into the single canonical
    // entry Oct 7, 2026 (both entries carried identical stats). The
    // scaffold rideGroupKey 'soarin' group remains the tripwire for trips
    // saved while both names circulated.
    { id: 'soarin_around_the_world', name: "Soarin' Around the World", park: 'DCA', land: 'Grizzly Peak', heightInches: 0, llKind: 'multi', ropeDropValue: 'high', typicalPeakWait: 45, status: 'operating' },
    { id: 'grizzly_river_run', name: 'Grizzly River Run', park: 'DCA', land: 'Grizzly Peak', heightInches: 0, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 40, status: 'operating' },
    { id: 'redwood_creek_challenge_trail', name: 'Redwood Creek Challenge Trail', park: 'DCA', land: 'Grizzly Peak', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 0, status: 'operating' },
    // --- Paradise Gardens Park ---
    { id: 'goofys_sky_school', name: "Goofy's Sky School", park: 'DCA', land: 'Paradise Gardens Park', heightInches: 42, llKind: 'multi', ropeDropValue: 'med', typicalPeakWait: 30, status: 'operating' },
    { id: 'jumpin_jellyfish', name: "Jumpin' Jellyfish", park: 'DCA', land: 'Paradise Gardens Park', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'golden_zephyr', name: 'Golden Zephyr', park: 'DCA', land: 'Paradise Gardens Park', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 10, status: 'operating' },
    { id: 'silly_symphony_swings', name: 'Silly Symphony Swings', park: 'DCA', land: 'Paradise Gardens Park', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'little_mermaid', name: "The Little Mermaid - Ariel's Undersea Adventure", park: 'DCA', land: 'Paradise Gardens Park', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    // --- Hollywood Land ---
    { id: 'monsters_inc', name: 'Monsters, Inc. Mike & Sulley to the Rescue!', park: 'DCA', land: 'Hollywood Land', heightInches: 0, llKind: 'multi', ropeDropValue: 'low', typicalPeakWait: 20, status: 'operating' },
    { id: 'mickeys_philharmagic', name: "Mickey's PhilharMagic", park: 'DCA', land: 'Hollywood Land', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' },
    { id: 'turtle_talk_with_crush', name: 'Turtle Talk with Crush', park: 'DCA', land: 'Hollywood Land', heightInches: 0, llKind: 'none', ropeDropValue: 'low', typicalPeakWait: 15, status: 'operating' }
  ];
}

// ---------------------------------------------------------------------------
// Resort-aware section resolution (the permanent WDW design -- not a patch).
// Section NAMES are canonical across resorts: every key's blob carries CLOSURES,
// DINING_CLOSURES, etc. under the same name, so consumers (scaffold, digest,
// trip scan) never branch on resort. Only the PROMPT used to build a section
// varies: `_WDW`-suffixed entries in the prompt maps are WDW prompt variants.
//  - `_wdw_` keys: use the `_WDW` variant when one exists; otherwise SKIP the
//    section (a missing section is honest -- a DL-content section in the WDW
//    blob would poison future WDW trip planning, e.g. same-named rides like
//    Space Mountain exist at both resorts and closedNamesForDate is name-based).
//  - `_dl_` (and legacy) keys: `_WDW` entries are variants, never built as sections.
// Adding future WDW coverage = adding a `_WDW` prompt variant. Nothing else changes.
// ---------------------------------------------------------------------------
function resolveSectionPrompt(promptMap, cacheKey, sectionName) {
  if (sectionName.endsWith('_WDW')) return null; // variant, not a buildable section
  if (cacheKey.includes('_wdw_')) return promptMap[sectionName + '_WDW'] || null;
  return promptMap[sectionName] || null;
}

// The builder's section list for a sectioned key, derived from the prompt
// maps in exactly the way buildAllSections iterates them (resort-aware:
// _WDW prompt variants are never sections; a _wdw_ key builds only sections
// carrying a _WDW variant). Exported so api/cache-health.js derives its
// checked list from HERE (Dec 19, 2026; Claude reply to msg 289: "derive
// cache-health's section list from the builder's list, so the next section
// added can't be missed"). The health endpoint used to keep a hand-copied
// list; the copy silently missed PARK_SERVICES and DINING_CLOSURES, which
// were built but never health-checked.
export function builderSectionNames(cacheKey) {
  const promptMap = cacheKey.includes('stable') ? STABLE_SECTION_PROMPTS : DYNAMIC_SECTION_PROMPTS;
  return Object.keys(promptMap).filter((n) => resolveSectionPrompt(promptMap, cacheKey, n));
}
function authorityForKey(cacheKey) {
  return cacheKey.includes('_wdw_') ? SOURCE_AUTHORITY_WDW : SOURCE_AUTHORITY;
}

async function buildSingleSection(cacheKey, sectionName, apiKey, opts) {
  opts = opts || {};
  // WDW launch gate (defense in depth): no single-section WDW builds.
  if (!WDW_BUILDS_ENABLED && isWdwBuildKey(cacheKey)) throw new Error('WDW section builds are disabled (WDW_BUILDS_ENABLED=false) -- WDW is not launched');
  lastCallUsage = null; // reset per build so a non-Claude path (CATALOG) never inherits a stale usage
  lastCallDiag = null;
  const isStable = cacheKey.includes('stable');
  const promptMap = isStable ? STABLE_SECTION_PROMPTS : DYNAMIC_SECTION_PROMPTS;
  const prompt = resolveSectionPrompt(promptMap, cacheKey, sectionName);
  if (!prompt) throw new Error('No prompt for section ' + sectionName + ' on key ' + cacheKey + ' (no WDW variant)');
  let _augUser = authorityForKey(cacheKey) + '\n\nNow build the ' + sectionName + ' section:\n\n' + prompt.user;
  // Item 1b (Oct 7, 2026): STABLE sections are SHARED reference content,
  // built once and served to every trip -- they must be trip-agnostic.
  // The first builds were authored around one sample trip (BCDIS2026):
  // its party size, its dates, and its itinerary leaked into the section
  // text and from there into other trips' generated plans (a "group of
  // 9" arrival tip on a party-of-2 trip). The per-section prompt asks
  // are scrubbed of the sample specifics; this rule governs all stable
  // section builds, present and future.
  // Grep-zero extension (Oct 2026, msg 66 ruling E): DYNAMIC sections are
  // shared the same way (one blob per resort, served to every trip), so the
  // rule now governs ALL section builds. The dynamic prompts (TRIP_CONTEXT,
  // SPECIAL_EVENTS, CURRENT_LL_PRICING) were rewritten trip-agnostic in the
  // same pass; the stored dynamic blob still carries the old sample text
  // until its next scheduled rebuild, and consumers keep their sample-data
  // guards until then.
  _augUser += '\n\nTRIP-AGNOSTIC RULE: this section is SHARED reference content served to every trip. Write it for a generic guest: NEVER assume or state a party or group size, never use a specific trip\'s dates, guest names, or itinerary, and never write a group-size claim of the form "group of <number>" for any number. Where group logistics matter, use generic phrasing ("your group", "guests", "a large party"). Cover seasonal variation generically instead of writing for one trip\'s month.';
  const augmentedPrompt = Object.assign({}, prompt, {user: _augUser});
  const text = (sectionName === 'CATALOG') ? '' : await callClaude(augmentedPrompt, apiKey);

  let sectionData;
  if(sectionName==='LAND_MAP'||sectionName==='WAIT_PATTERNS') {
    // Take the largest valid JSON object (LAND_MAP: the one carrying "lands"), not the
    // leading sources array / header fragment that extractJson would otherwise grab.
    const parsed = extractLargestObject(text, sectionName === 'LAND_MAP' ? 'lands' : null) || extractJson(text);
    sectionData = parsed || text;
  } else if(sectionName==='CLOSURES') {
    // Structured closure list consumed by v2 (date-aware availability). Must be a JSON array;
    // if the model returns prose, store [] rather than poisoning the consumer with a string.
    const parsed = extractJson(text);
    sectionData = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.closures) ? parsed.closures : []);
    if(!Array.isArray(sectionData)) sectionData = [];
    console.log('[CLOSURES] parsed ' + sectionData.length + ' closure entries');
  } else if(sectionName==='DINING_CLOSURES') {
    // Structured dining-closure list consumed by the scaffold venue picker (date-aware).
    // Must be a JSON array; if the model returns prose, store [] rather than poisoning
    // the consumer with a string. Same contract as CLOSURES.
    const parsed = extractJson(text);
    sectionData = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.closures) ? parsed.closures : []);
    if(!Array.isArray(sectionData)) sectionData = [];
    console.log('[DINING_CLOSURES] parsed ' + sectionData.length + ' venue closure entries');
  } else if(sectionName==='CATALOG') {
    // CATALOG requires a fully parseable JSON object -- no prose, no truncation.
    // Attractions come from the model; venues are built deterministically from
    // dining_intel_dl using hardcoded classification rules (FINAL spec).
    let parsed = { attractions: buildCatalogAttractions(), venues: [] };
    // Build venues from dining_intel_dl using curated hardcoded classification
    let builtVenues = [];
    try {
      builtVenues = await buildCatalogVenues(cacheKey);
    } catch(ve) {
      console.log('[CATALOG] buildCatalogVenues threw: ' + ve.message);
      builtVenues = [];
    }
    parsed.venues = builtVenues;

    // ---- self-parse-check ----
    const _spCheck = function(label, got, expected) {
      if(got !== expected) throw new Error('[CATALOG] self-parse-check FAIL: ' + label + ' expected=' + expected + ' got=' + got);
    };
    const _findV = function(name) { const n2 = normalizeName(name); return parsed.venues.find(function(v){ return normalizeName(v.name) === n2; }); };
    // Round-trip
    try { JSON.parse(JSON.stringify({ attractions: parsed.attractions, venues: parsed.venues })); }
    catch(e) { throw new Error('[CATALOG] self-parse-check FAIL: round-trip stringify failed: ' + e.message); }
    // venues non-empty
    if(parsed.venues.length === 0) throw new Error('[CATALOG] self-parse-check FAIL: venues.length === 0 (was dining_intel_dl built yet?)');
    // Table service assertions
    ['Blue Bayou Restaurant','Cafe Orleans','Carnation Cafe','River Belle Terrace','Carthay Circle Restaurant','Wine Country Trattoria'].forEach(function(nm){
      const v = _findV(nm); if(!v) { console.log('[CATALOG] self-parse-check WARN: table venue not found in venues: ' + nm); return; }
      _spCheck(nm + '.service', v.service, 'table');
    });
    // Lounge assertions (Bountiful Valley Brews: the roster pin must hold --
    // Disney lists it as quick-service; if it ever classifies as a meal
    // venue the build fails here, per Claude msg 230)
    ['Lamplight Lounge','Carthay Circle Lounge',"Oga's Cantina",'Bountiful Valley Brews'].forEach(function(nm){
      const v = _findV(nm); if(!v) { console.log('[CATALOG] self-parse-check WARN: lounge not found: ' + nm); return; }
      _spCheck(nm + '.service', v.service, 'lounge');
    });
    // Plaza Inn
    const piV = _findV('Plaza Inn');
    if(piV) _spCheck('Plaza Inn.service', piV.service, 'quickservice');
    // Magic Key Terrace
    const mktV = _findV('Magic Key Terrace');
    if(mktV) _spCheck('Magic Key Terrace.exclude', mktV.exclude, true);
    // Known counter spots
    const bengalV = parsed.venues.find(function(v){ return normalizeName(v.name).indexOf('bengal') !== -1; });
    if(bengalV) _spCheck('Bengal Barbecue.service', bengalV.service, 'quickservice');
    const flosV = parsed.venues.find(function(v){ return normalizeName(v.name).indexOf('flo') !== -1; });
    if(flosV) _spCheck("Flo's V8.service", flosV.service, 'quickservice');

    const tableCount = parsed.venues.filter(function(v){ return v.service==='table'; }).length;
    const loungeCount = parsed.venues.filter(function(v){ return v.service==='lounge'; }).length;
    const excludedCount = parsed.venues.filter(function(v){ return v.exclude===true; }).length;
    console.log('[CATALOG] self-parse-check PASS: attractions=' + parsed.attractions.length + ' venues=' + parsed.venues.length + ' table=' + tableCount + ' lounge=' + loungeCount + ' excluded=' + excludedCount);

    // Verify re-serialization round-trips cleanly (final check)
    try { JSON.parse(JSON.stringify(parsed)); } catch(e) {
      throw new Error('[CATALOG] self-parse-check FAIL: final round-trip stringify failed: ' + e.message);
    }
    sectionData = parsed;
  } else {
    sectionData = text;
  }

  const _counts = (sectionName === 'CATALOG' && sectionData && typeof sectionData === 'object')
    ? { attractions: Array.isArray(sectionData.attractions) ? sectionData.attractions.length : 0,
        venues: Array.isArray(sectionData.venues) ? sectionData.venues.length : 0 }
    : null;
  const _sample = (typeof sectionData === 'string' ? sectionData : JSON.stringify(sectionData)).substring(0,400);
  if (opts.writeThrough === false) {
    // Fan-out mode: the caller (buildAllSections) owns the read-merge-write.
    // Do NOT touch the blob here -- per-section read-modify-write against the
    // CDN-cached blob URL is racy and a stale read silently drops
    // previously-written sections and their section_meta.
    await recordCacheVerdict({ key: cacheKey, section: sectionName, via: 'fanout', outcome: sectionDataIsEmpty(sectionData) ? 'empty-output' : 'ok', bytes: JSON.stringify(sectionData).length, webSearchRequests: lastCallSearches(), outputTokens: (lastCallUsage && typeof lastCallUsage.output_tokens === 'number') ? lastCallUsage.output_tokens : null, counts: _counts, carriedForward: sectionName === 'CATALOG' ? lastCatalogCarriedForward : null, agedOut: sectionName === 'CATALOG' ? lastCatalogAgedOut : null });
    return { section: sectionName, length: text.length, sectionData, sample: _sample, counts: _counts };
  }

  // Conditional read-merge-write (msg 284; see CONDITIONAL SECTIONED
  // WRITES above): read the current copy fresh together with its ETag,
  // merge ONLY this section, write with ifMatch on that ETag. A
  // precondition conflict re-reads and re-merges; after the bound the
  // section is recorded FAILED and the build throws -- a lost write
  // must never again sit under an ok verdict.
  let landedCache = null;
  let lastWriteError = null;
  for (let attempt = 0; attempt < SECTION_WRITE_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 50)));
    let existingCache = null, baseEtag = null, baseFound = false;
    try {
      const fresh = await readSectionedBlob(cacheKey);
      baseFound = fresh.found; existingCache = fresh.data; baseEtag = fresh.etag;
    } catch(e) { console.log('No existing cache, starting fresh'); }

    const cacheData = existingCache || emptySectionedCache(cacheKey);

    if(!cacheData.sections) cacheData.sections={};
    if(!cacheData.section_meta) cacheData.section_meta={};

    cacheData.sections[sectionName] = sectionData;

  // SHOWS: verified lineup literal -- injected on every dynamic-blob write.
  // Update this literal (not the code) when the seasonal lineup changes.
  // Do NOT model-generate this section; the fixed literal is intentional.
  // Dated entries (Jan 2027 watch, Claude msg 294): a superseded show and
  // its replacement carry DISJOINT runsFrom/runsUntil windows -- the pair
  // is one dated statement, never two undated facts. Consumers gate on
  // the windows (schedule-shows showRunsOn; generateschedule _showPicks):
  // tipOnly entries are never seated as a timed show, and an entry with
  // no showtimes is never seated at all.
  // DL-only: never inject Disneyland entertainment into the WDW blob.
  if (!cacheKey.includes('stable') && !cacheKey.includes('_wdw_')) {
    cacheData.sections.SHOWS = {
      "shows": [
        { "name": "World of Color - Happiness!", "park": "DCA", "type": "spectacular", "showtimes": ["9:00 PM"], "runsUntil": "2027-02-18" },
        { "name": "World of Color", "park": "DCA", "type": "spectacular", "showtimes": ["9:00 PM"], "runsFrom": "2027-02-19", "note": "The original World of Color returns Feb 19, 2027, replacing the Happiness! edition." },
        { "name": "Fantasmic!",                  "park": "DL",  "type": "spectacular", "showtimes": ["9:00 PM", "10:30 PM"] },
        { "name": "Wondrous Journeys",           "park": "DL",  "type": "fireworks",   "showtimes": ["9:35 PM"], "runsUntil": "2027-02-18" },
        { "name": "Remember... Dreams Come True", "park": "DL", "type": "fireworks",   "showtimes": ["9:35 PM"], "runsFrom": "2027-02-19", "note": "Returns Feb 19, 2027 as the Disneyland fireworks show, replacing Wondrous Journeys." },
        { "name": "Paint the Night Parade",      "park": "DL",  "type": "parade",      "showtimes": ["8:45 PM"] },
        { "name": "Magic Happens",               "park": "DL",  "type": "parade",      "daytime": true, "showtimes": [], "runsFrom": "2027-05-25", "note": "Daytime parade -- returns May 25, 2027 with a new Encanto float. Daytime only: never a nighttime show pick." },
        { "name": "The Muppets Take Carthay Circle", "park": "DCA", "type": "spectacular", "tipOnly": true, "showtimes": [], "limitedTime": { "since": "2027-02-19", "verifyBy": "2027-03-02" }, "note": "Limited-time nighttime projection show on the Carthay Circle Restaurant facade (Buena Vista Street), from Feb 19, 2027. Disney has not published showtimes: offer it as a tip only, never as a timed show." }
      ],
      "fireworksRule": { "summerNightlyStart": "2026-05-22", "summerNightlyEnd": "2026-08-09" }
    };
  }
    cacheData.section_meta[sectionName] = {built:true, length:text.length, built_at:new Date().toISOString()};
    cacheData.last_section_built = sectionName;
    cacheData.last_updated = new Date().toISOString();
    cacheData.sections_built = Object.values(cacheData.section_meta).filter(m=>m.built).length;

    try {
      await blobStoreConditional(cacheKey, cacheData, baseEtag, baseFound);
      landedCache = cacheData;
      break;
    } catch(e) {
      lastWriteError = e;
      if (isPreconditionFailed(e)) continue; // store moved since our read: re-read, re-merge
      if (!baseFound) continue; // create-only lost a race with a concurrent first write: re-read, re-merge
      throw e;
    }
  }
  if (!landedCache) {
    await recordCacheVerdict({ key: cacheKey, section: sectionName, via: 'section', outcome: 'fail', error: String((lastWriteError && lastWriteError.message) || 'write-conflict').slice(0, 1200), bytes: JSON.stringify(sectionData).length, webSearchRequests: lastCallSearches() });
    throw writeConflictError(cacheKey, 'section ' + sectionName);
  }

  await recordCacheVerdict({ key: cacheKey, section: sectionName, via: 'section', outcome: sectionDataIsEmpty(sectionData) ? 'empty-output' : 'ok', bytes: JSON.stringify(sectionData).length, webSearchRequests: lastCallSearches(), carriedForward: sectionName === 'CATALOG' ? lastCatalogCarriedForward : null, agedOut: sectionName === 'CATALOG' ? lastCatalogAgedOut : null });
  return {
    section:sectionName,
    length:text.length,
    sections_built:landedCache.sections_built,
    sample: (typeof sectionData === 'string' ? sectionData : JSON.stringify(sectionData)).substring(0,400)
  };
}

// Shrinkage floor for the dining guard below (item34): a rebuild yielding
// fewer venues than this is a partial list, whatever its stop_reason. The
// reference cannot be the stored blob -- after the Nov 1, 2026 overwrite it
// is empty and would pass anything. FIXED FLOOR (Claude msg 232, replacing
// the msg-230 roster-anchored derivation): 25, applied to the harvest's
// OWN count BEFORE the roster merge -- the last recorded healthy harvest
// was ~31 venues, so 25 sits below normal model variance while a gross
// failure (the suite's 20-venue truncation case) still fails. The floor
// is deliberately decoupled from the roster: roster growth must not raise
// a harvest guard. Completeness against silent single-venue drops is the
// set-based carry-forward's job (below, and in buildCatalogVenues), not a
// count's. The truncation guard (stop_reason=max_tokens rejects outright)
// is unchanged and remains the primary tail-loss net.
const DINING_MIN_VENUES = 25;

// The last good stored dining payload's venues + the date that list was
// built, or null. Read by buildDiningDL's carry-forward (before the put
// overwrites the blob).
async function readStoredDiningVenues(key) {
  const { blobs } = await list({ prefix: 'twize/' + key + '.json' });
  if (!blobs || !blobs.length) return null;
  const blob = blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt))[0];
  const raw = await (await fetch(blob.downloadUrl || blob.url)).json();
  if (!raw || !Array.isArray(raw.venues)) return null;
  const asOf = ymdOf(raw._meta && raw._meta.built_at) || ymdOf(raw.ts) || ymdOf(blob.uploadedAt) || new Date().toISOString().slice(0, 10);
  return { venues: raw.venues, asOf };
}

async function buildDiningDL(key, apiKey) {
  const p = LEGACY_PROMPTS['dining_intel_dl'];
  const augUser = SOURCE_AUTHORITY + '\n\nDINING GOVERNANCE:\n- ' + DINING_RULES.join('\n- ') + '\n\n' + p.user;
  // One call path (item34): the shared callClaude carries the web_search cap
  // and the pause_turn continuation, and returns the answer text with the
  // same post-tool extraction this builder used to do by hand. It previously
  // ran a bare one-shot fetch with neither -- the Nov 1, 2026 build
  // truncated at max_tokens after 7 searches and the salvage below stored
  // an empty venue list over the good blob.
  const allText = await callClaude({ system: p.system, user: augUser, maxTokens: p.maxTokens, maxUses: p.maxUses }, apiKey);
  let parsed = extractJson(allText);
  if(!parsed){ console.error('[cache] dining_intel_dl: no parseable JSON in response. First 300 chars: '+allText.slice(0,300)); throw new Error('dining_intel_dl: model returned no parseable venue JSON'); }
  const rawVenues = (parsed && Array.isArray(parsed.venues)) ? parsed.venues : [];
  console.error('[DININGDIAG] rawVenues=' + rawVenues.length + ' parsedKeys=' + (parsed ? Object.keys(parsed).join('|') : 'none') + ' allTextLen=' + allText.length + ' parsedSample=' + JSON.stringify(parsed).slice(0,400));
  const harvestedVenues = filterDiningVenues(rawVenues);
  // Validate BEFORE the put (item34): a truncated or shrunken rebuild must
  // never replace the last good blob. Truncation removes the tail, so a
  // salvaged partial list is partial by construction -- reject the
  // truncation itself, not just the zero-venue case that happened Nov 1.
  // No harvest for dining (unlike character_intel): downstream code treats
  // this list as complete (catalog membership, reservation matching,
  // never-twice dedup, dietary tags), so a partial list has no storable
  // form. The handler records the fail verdict with this error; no put runs.
  const finalStop = (lastCallDiag && lastCallDiag.stopReason) || null;
  if (finalStop === 'max_tokens') throw new Error('dining_intel_dl rebuild rejected: truncated (stop_reason=max_tokens, venues salvaged=' + harvestedVenues.length + ') -- last good blob kept');
  if (harvestedVenues.length === 0) throw new Error('dining_intel_dl rebuild rejected: empty (0 venues after filtering) -- last good blob kept');
  if (harvestedVenues.length < DINING_MIN_VENUES) throw new Error('dining_intel_dl rebuild rejected: shrank (' + harvestedVenues.length + ' venues < floor ' + DINING_MIN_VENUES + ') -- last good blob kept');
  // Owned roster merge (api/lib/roster.js, Claude msg 230): roster venues
  // join the stored list carrying the roster's park / land / resv, so a
  // harvest can no longer drop an operating venue the roster owns (the
  // item-35 nine) and Bountiful Valley Brews enters marked never_meal.
  // Runs AFTER the validation above, which judges the raw harvest against
  // the fixed floor -- the order matters (msg 232): checked after the
  // merge, roster entries would pad a shrunken harvest past the guard.
  const venues = mergeRosterIntoDiningVenues(harvestedVenues);
  if (venues.length !== harvestedVenues.length) console.log('[cache] dining_intel_dl: roster merge added ' + (venues.length - harvestedVenues.length) + ' venues (harvest ' + harvestedVenues.length + ' -> stored ' + venues.length + ')');
  // Set-based carry-forward (Claude msg 232): the count floor cannot
  // catch a harvest that drops five venues and adds five others. Any
  // venue in the last good stored list that is missing from the new list
  // and is NOT roster-owned is carried forward with its last-known data,
  // marked stale as of the last good build, and named in the verdict
  // record so the monthly location watch can adjudicate it (confirm the
  // closure, or add it to the roster -- venues leave the list by human
  // decision, not by model omission). Retired/renamed venues pass through
  // filterDiningVenues and are never resurrected. Best-effort: a failed
  // read of the last good blob carries nothing and never blocks the
  // build. (Since the msg 241 fix, a force=1 run no longer deletes the
  // stored blob before building, so forced runs carry forward too.)
  const carriedForward = [];
  const agedOut = [];
  try {
    const prev = await readStoredDiningVenues(key);
    if (prev && prev.venues.length) {
      const have = new Set(venues.map(v => rosterNameKey(v && v.name)));
      const rosterKeys = new Set(rosterParkVenues().map(r => rosterNameKey(r.name)));
      for (const old of filterDiningVenues(prev.venues)) {
        if (!old || !old.name) continue;
        const k = rosterNameKey(old.name);
        if (have.has(k) || rosterKeys.has(k)) continue;
        // Age-out (Claude msg 241): a venue whose data was last
        // confirmed 60+ days ago is NOT carried -- it leaves the
        // offered set until a harvest lists it again (a re-harvest
        // returns it fresh and unmarked, by the harvest path above).
        // The age is measured from the venue's own marker as-of when
        // it has one (re-carries preserve the original date), else
        // from the last good build's date. Roster-owned venues never
        // reach this check (skipped above), so they never age out.
        // The stored-plan scan names the saved plans still placing
        // the venue in the verdict record -- flag only; stored plans
        // are never mutated.
        const effAsOf = (old.stale && old.stale.asOf) || prev.asOf;
        if (isStaleAgedOut(effAsOf)) { agedOut.push(await agedOutEntry(old.name, effAsOf)); continue; }
        const v = Object.assign({}, old);
        if (!(v.stale && v.stale.asOf)) v.stale = staleVenueMarker(prev.asOf, 'carry-forward');
        venues.push(v);
        have.add(k);
        carriedForward.push(old.name);
      }
      if (carriedForward.length) console.log('[cache] dining_intel_dl: carried forward ' + carriedForward.length + ' venues missing from the harvest, marked stale: ' + carriedForward.join(', '));
      if (agedOut.length) console.log('[cache] dining_intel_dl: aged out ' + agedOut.length + ' venues unconfirmed for ' + STALE_AGE_LIMIT_DAYS + '+ days: ' + agedOut.map(a => a.name).join(', '));
    }
  } catch (e) { console.log('[cache] dining_intel_dl: carry-forward skipped (' + e.message + ')'); }
  const dataStr = venues.map(function(v){
    var diet = [];
    if(v.veg) diet.push('VEG:'+v.veg);
    if(v.vegan) diet.push('VEGAN:'+v.vegan);
    if(v.gf) diet.push('GF:'+v.gf);
    return v.name+' ['+v.park+', '+(v.land||'')+'] RESV='+(v.resv||'walkup')+
      ' | top:'+(v.topPick||'')+' | kids:'+(v.kids||'')+(diet.length?(' | '+diet.join(' ')):'');
  }).join('\n');
  // dining_intel_dl uses legacy blobStore shape: {data: venueLineString, venues: [...], ...}
  // This matches what buildDiningDL has always written and what the cache API legacy path returns.
  const diningPayload = {
    data: dataStr,
    venues: venues,
    _retired: DINING_RETIRED,
    _meta: { rules: DINING_RULES, park_scope:'DL', built_at:new Date().toISOString(), count:venues.length },
    ts: Date.now()
  };
  const blob = await put('twize/'+key+'.json', JSON.stringify(diningPayload), {
    access:'public', addRandomSuffix:false, contentType:'application/json', allowOverwrite:true
  });
  await recordCacheVerdict({ key, via: 'legacy', outcome: 'ok', bytes: JSON.stringify(diningPayload).length, webSearchRequests: lastCallSearches(), note: 'venues=' + venues.length, carriedForward, agedOut });
  return { key, length: dataStr.length, venues: venues.length, carriedForward: carriedForward.length, agedOut: agedOut.length, stripped: rawVenues.length - harvestedVenues.length };
}

async function buildLegacy(key, apiKey) {
  if(key === 'dining_intel_dl') return await buildDiningDL(key, apiKey);
  const p=LEGACY_PROMPTS[key];
  let legacyVerdictNote = null; // optional detail for the ok verdict (park_hours drops)
  // One call path (item34): the shared callClaude carries the web_search
  // cap, the pause_turn continuation, the short-response floor and the call
  // diagnostics the verdict record reads. This builder previously ran a
  // bare one-shot fetch with none of those -- the path events_intel failed
  // on twice (Oct 29 + Nov 1, 2026: uncapped searches burned an 800-token
  // budget before any answer text). Per-key validation below is unchanged:
  // park_hours shape, character/photo harvest + guards all still run on the
  // returned text exactly as before.
  const text = await callClaude({ system: p.system, user: p.user, maxTokens: p.maxTokens, maxUses: p.maxUses }, apiKey);
  // A truncated response never stores (item34 extension, Claude's ruling):
  // events_intel is guarded now -- it has been stale since before Oct 29,
  // so there is no healthy state to disturb, and at its raised budget a
  // truncated answer would clear the length floor and store silently. The
  // remaining prose keys join once their first routed verdict shows
  // end_turn; character_intel / photo_ops keep their harvest designs and
  // park_hours keeps its shape validator, per the same ruling.
  if (key === 'events_intel' && lastCallDiag && lastCallDiag.stopReason === 'max_tokens') {
    throw new Error('events_intel rebuild rejected: truncated (stop_reason=max_tokens) -- last good blob kept');
  }
  let value = text;
  if(key==='park_hours_intel'||key==='character_intel'||key==='photo_ops') {
    const parsed = extractJson(text);
    if(parsed) value = parsed;
  }
  if (key === 'park_hours_intel') {
    // NEVER let a wrong-shaped rebuild replace the hours map: the Oct 22,
    // 2026 scheduled build stored a single date's flat {dl, dca} entry
    // (harvested by extractJson from a truncated model reply) and every
    // generated day then inherited that date's hours -- including an 18:00
    // party-night DCA close. Fail loud instead: the caller records the
    // failure and the last good blob stays live (same pattern as the
    // character_intel / photo_ops guards below).
    // Entries are normalized and judged individually (analyzeParkHoursMap):
    // "8:00" / "8:00 PM" / a midnight close no longer sink the whole map,
    // and a rejection now says WHY -- counts, sample dropped entries
    // verbatim, and the raw payload head -- because the payload itself is
    // not stored anywhere (the first post-guard rejection, Oct 22, 2026,
    // was undiagnosable for exactly that reason).
    const ph = analyzeParkHoursMap(value);
    if (!ph.ok) {
      throw new Error(parkHoursRejectionMessage(ph, text));
    }
    if (ph.dropped.length) {
      const dropList = ph.dropped.map(d => d.date + ' (' + d.reason + ')').join(', ');
      console.log('[cron-cache] park_hours_intel: kept ' + ph.valid + '/' + ph.total + ' entries; dropped ' + ph.dropped.length + ': ' + dropList);
      legacyVerdictNote = 'park_hours_intel: kept ' + ph.valid + '/' + ph.total + ' entries; dropped: ' + dropList;
    }
    value = ph.map;
  }
  if (key === 'character_intel') {
    // NEVER let a truncated rebuild silently replace the roster with junk.
    // extractJson returns the first COMPLETE object; when the model's
    // {"characters":[...]} response is truncated, the wrapper never closes
    // and the naive salvage is a single character entry -- on Oct 5, 2026
    // that stored one princess as the entire dataset and silently disabled
    // character meets everywhere. Recovery, in order: (a) the parsed payload
    // is already a valid roster -- use it; (b) harvest every COMPLETE
    // character object out of the truncated array in the raw text (each
    // harvested entry is itself whole, valid JSON with name + category);
    // (c) still short of a real roster -- fail loud: the caller records the
    // failure and the last good blob stays live.
    const rosterOk = value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.characters) && value.characters.length >= 5;
    if (!rosterOk) {
      const salvaged = [];
      try {
        const arrStart = text.indexOf('"characters"');
        if (arrStart !== -1) {
          const seenNames = new Set();
          for (let s = text.indexOf('{', arrStart); s !== -1; s = text.indexOf('{', s + 1)) {
            let depth = 0, inStr = false, esc = false, end = -1;
            for (let i = s; i < text.length; i++) {
              const ch = text[i];
              if (esc) { esc = false; continue; }
              if (ch === '\\') { esc = true; continue; }
              if (ch === '"') { inStr = !inStr; continue; }
              if (inStr) continue;
              if (ch === '{') depth++;
              else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
            }
            if (end === -1) break; // truncated mid-object: nothing complete beyond this point
            try {
              const obj = JSON.parse(text.substring(s, end + 1));
              if (obj && typeof obj.name === 'string' && obj.name && typeof obj.category === 'string' && obj.category && !seenNames.has(obj.name.toLowerCase())) {
                seenNames.add(obj.name.toLowerCase());
                salvaged.push(obj);
              }
            } catch (e) { /* not a standalone object (e.g. the wrapper) -- keep scanning */ }
            s = end;
          }
        }
      } catch (e) { /* salvage is best-effort */ }
      if (salvaged.length >= 5) {
        console.log('[cron-cache] character_intel: recovered ' + salvaged.length + ' complete characters from a truncated response');
        value = { characters: salvaged };
      } else {
        throw new Error('character_intel rebuild rejected: no usable characters array in parsed payload (keys: ' + (value && typeof value === 'object' ? Object.keys(value).join(',') : String(value && typeof value)) + '; salvaged ' + salvaged.length + ')');
      }
    }
    // Owned roster merge (api/lib/roster.js, Claude msg 230): one source
    // for characters, same as venues -- the curated roster decides which
    // meets exist and where (Fantastic Four at Avengers Campus, not
    // Tomorrowland; Bucky Barnes / Yelena Belova / Billie Doe exist), the
    // model fills in times and tips. Suspended entries stay in the stored
    // data, marked; consumers exclude them.
    if (value && typeof value === 'object' && Array.isArray(value.characters)) {
      const beforeCount = value.characters.length;
      value = Object.assign({}, value, { characters: mergeRosterIntoCharacters(value.characters) });
      console.log('[cron-cache] character_intel: roster merge ' + beforeCount + ' -> ' + value.characters.length + ' characters');
    }
  }
  if (key === 'photo_ops') {
    // Same truncated-response guard as character_intel: a photo list that
    // fails validation must never replace the last good blob.
    const spotsOk = value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.spots) && value.spots.filter(s => s && typeof s.name === 'string' && s.name && typeof s.shot === 'string' && s.shot).length >= 8;
    if (!spotsOk) {
      const salvaged = [];
      try {
        const arrStart = text.indexOf('"spots"');
        if (arrStart !== -1) {
          const seenNames = new Set();
          for (let s = text.indexOf('{', arrStart); s !== -1; s = text.indexOf('{', s + 1)) {
            let depth = 0, inStr = false, esc = false, end = -1;
            for (let i = s; i < text.length; i++) {
              const ch = text[i];
              if (esc) { esc = false; continue; }
              if (ch === '\\') { esc = true; continue; }
              if (ch === '"') { inStr = !inStr; continue; }
              if (inStr) continue;
              if (ch === '{') depth++;
              else if (ch === '}') { depth--; if (depth === 0) { end = i; break; } }
            }
            if (end === -1) break;
            try {
              const obj = JSON.parse(text.substring(s, end + 1));
              if (obj && typeof obj.name === 'string' && obj.name && typeof obj.shot === 'string' && obj.shot && !seenNames.has(obj.name.toLowerCase())) {
                seenNames.add(obj.name.toLowerCase());
                salvaged.push(obj);
              }
            } catch (e) { /* keep scanning */ }
            s = end;
          }
        }
      } catch (e) { /* salvage is best-effort */ }
      if (salvaged.length >= 8) {
        console.log('[cron-cache] photo_ops: recovered ' + salvaged.length + ' complete spots from a truncated response');
        value = { spots: salvaged };
      } else {
        throw new Error('photo_ops rebuild rejected: no usable spots array in parsed payload (salvaged ' + salvaged.length + ')');
      }
    }
    // Enrichment hygiene: normalize the short phrases, and verify every
    // sampleUrl LIVE -- a guest tapping a dead link is worse than no link,
    // so any URL that does not answer 2xx/3xx is stripped before storage.
    try {
      const spots = (value && Array.isArray(value.spots)) ? value.spots : [];
      const checkUrl = async (u) => {
        try {
          const ctl = new AbortController();
          const to = setTimeout(() => ctl.abort(), 6000);
          const r = await fetch(u, { method: 'GET', redirect: 'follow', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ThemeParkCP cache builder)' } });
          clearTimeout(to);
          return r.status >= 200 && r.status < 400;
        } catch (e) { return false; }
      };
      await Promise.all(spots.map(async (s) => {
        if (!s || typeof s !== 'object') return;
        if (typeof s.short === 'string') s.short = s.short.trim().replace(/\.$/, '');
        if (typeof s.sampleUrl === 'string' && /^https?:\/\//i.test(s.sampleUrl)) {
          if (!isSinglePhotoUrl(s.sampleUrl)) delete s.sampleUrl;
          else if (!(await checkUrl(s.sampleUrl))) delete s.sampleUrl;
        } else if ('sampleUrl' in s) delete s.sampleUrl;
      }));
      const linked = spots.filter(s => s && s.sampleUrl).length;
      console.log('[cron-cache] photo_ops: ' + spots.length + ' spots, ' + linked + ' with live-verified sample URLs');
    } catch (e) { /* enrichment is best-effort */ }
  }
  // Legacy keys use the old {data, ts} shape written directly (not via blobStore wrapper)
  const legacyPayload = {data:value, ts:Date.now()};
  const blob = await put('twize/'+key+'.json', JSON.stringify(legacyPayload), {
    access:'public', addRandomSuffix:false, contentType:'application/json', allowOverwrite:true
  });
  await recordCacheVerdict({ key, via: 'legacy', outcome: sectionDataIsEmpty(value) ? 'empty-output' : 'ok', bytes: JSON.stringify(legacyPayload).length, webSearchRequests: lastCallSearches(), note: legacyVerdictNote });
  return {key, length:text.length};
}

// (Removed Dec 2026, Claude msg 234: the 24h rate-limit marker that
// lived here -- a pair of helper functions over a rate-limit blob -- was
// defined but never called; the Nov 29, 2026 root-cause investigation
// proved it dead. A defined-but-uncalled limiter is a trap: wiring it in
// later as "protection" would recreate the silent-skip failure mode, so
// the code is deleted, not merely left unused.)

// Sectioned-key fan-out: ?key=park_intel_dl_stable (no &section=) builds every
// stale/missing section in the key's prompt map, merging into the existing blob.
// Why this exists: the sectioned keys (park_intel_dl_stable/dynamic, wdw_*) have no
// LEGACY_PROMPTS entry, so the legacy path below 500s with 'No prompt for key' --
// every scheduled cron for these keys was a guaranteed failure (silent before the
// fail-loud patch, loud after). This is the dispatch that was never built.
// Convergence design:
// - Per-section freshness: sections whose section_meta.built_at is within
//   EXPIRY_DAYS are skipped, so recurring crons are cheap no-ops once converged.
// - Time budget: ~240s of the 300s maxDuration. buildSingleSection merges each
//   finished section into the blob, so a budget-capped run returns partial
//   progress and the next run resumes with the remaining stale sections.
// - Fail-loud: per-section errors are collected and returned; any failure -> 500.
export async function buildAllSections(cacheKey, apiKey, opts) {
  opts = opts || {};
  // WDW launch gate (defense in depth): never fan out over a WDW key.
  if (!WDW_BUILDS_ENABLED && isWdwBuildKey(cacheKey)) {
    return { key: cacheKey, built: 0, skipped: 0, failed: 0, errors: [], remaining: [], partial: false, skippedReason: 'wdw-builds-disabled' };
  }
  const t0 = Date.now();
  const TIME_BUDGET_MS = (typeof opts.timeBudgetMs === 'number') ? opts.timeBudgetMs : 240000;
  const isStable = cacheKey.includes('stable');
  // The one derivation of the builder's section list (builderSectionNames,
  // above) -- cache-health checks exactly this list.
  const sectionNames = builderSectionNames(cacheKey);
  const expiryMs = (EXPIRY_DAYS[cacheKey] || 30) * 86400000;

  // Single read at invocation start. All merges happen against this in-memory
  // object and are flushed with checkpoint puts -- the blob is NEVER re-read
  // mid-loop, so a stale CDN read cannot drop previously-written sections.
  let cacheData = null;
  try {
    const fresh = await readSectionedBlob(cacheKey);
    if (fresh.found) cacheData = fresh.data;
  } catch (e) { console.log('[cron-cache] buildAllSections: no existing blob for ' + cacheKey + ', building all sections'); }
  cacheData = cacheData || {
    built_at: new Date().toISOString(),
    park: 'Disneyland',
    cache_type: isStable ? 'stable' : 'dynamic',
    trip_code: isStable ? null : 'BCDIS2026',
    sections: {},
    section_meta: {},
  };
  if (!cacheData.sections) cacheData.sections = {};
  if (!cacheData.section_meta) cacheData.section_meta = {};
  const meta = cacheData.section_meta;

  // Failure back-off (Nov 3, 2026; Claude msg 202): a section whose LAST
  // verdict was a failure sorts behind sections that did not fail -- with
  // stalest-first ordering alone, a structurally-doomed section is still
  // the stalest next run and eats the time budget first, starving the
  // rest (the Nov 2 wave's three max_tokens failures would have done
  // exactly that again on the next run). Read once, best-effort, from the
  // write-once verdict records (Dec 2026: the frozen cache_verdicts.json
  // is no longer consulted).
  const lastOutcome = await latestSectionOutcomes(cacheKey);

  // Persisted fanout remainder (Dec 2026): when a previous run hit the
  // time budget it stored the sections it never reached here. They sort
  // first (behind only the failure back-off), so an interrupted fanout
  // resumes where it stopped instead of re-deriving everything.
  const remainderKey = 'twize/fanout_remainder_' + cacheKey + '.json';
  const remainderSet = new Set();
  try {
    const { blobs } = await list({ prefix: remainderKey });
    if (blobs && blobs.length) {
      const raw = await (await fetch(blobs[0].downloadUrl || blobs[0].url)).json();
      if (raw && Array.isArray(raw.sections)) for (const n of raw.sections) remainderSet.add(n);
    }
  } catch (e) { /* no readable remainder -- plain ordering */ }

  const now = Date.now();
  const sectionAgeMs = (name) => {
    const m = meta[name];
    if (!m || !m.built || !m.built_at) return Infinity;
    const t = new Date(m.built_at).getTime();
    return isNaN(t) ? Infinity : now - t;
  };
  // Build order: never-built sections first, then stalest first. Without this,
  // force=1 re-rebuilds the first N sections of the map on every invocation and
  // never advances past the time budget (infinite loop); with it, both force
  // runs and normal crons converge on the gaps that matter most.
  // The da===db guard keeps Infinity-vs-Infinity ties deterministic (stable
  // sort preserves prompt-map order) instead of returning NaN.
  sectionNames.sort((a, b) => {
    const fa = lastOutcome[a] === 'fail' ? 1 : 0, fb = lastOutcome[b] === 'fail' ? 1 : 0;
    if (fa !== fb) return fa - fb;
    const ra = remainderSet.has(a) ? 0 : 1, rb = remainderSet.has(b) ? 0 : 1;
    if (ra !== rb) return ra - rb;
    const da = sectionAgeMs(a), db = sectionAgeMs(b);
    if (da === db) return 0;
    return db - da;
  });
  const isStale = (name) => {
    if (opts.force) return true;
    // Recorded-failure retry (Dec 2026; Claude msg 288): in sweep mode a
    // section whose LATEST recorded verdict is a failure counts as stale
    // even when fresh by age -- the same rule the sweep's legacy loop
    // applies to whole keys via latestKeyVerdict, fed here by the
    // latestSectionOutcomes read above. Without it, a fanout section
    // that fails inside its freshness window waits out the window (or
    // its expires_at) for a retry: CLOSURES and DINING_CLOSURES
    // recorded FAIL on Dec 18, 2026 and the Dec 19 sweep skipped both
    // as fresh. Only the latest verdict counts -- a later ok clears it,
    // because latestSectionOutcomes keeps the newest record per
    // section. A section that keeps failing records a fresh failure
    // every sweep: that is signal, not noise, so there is deliberately
    // no back-off or suppression here (the sort above still deprioritizes
    // failed sections within the run; the sweep makes one attempt each).
    if (opts.sweep && (lastOutcome[name] === 'fail' || lastOutcome[name] === 'empty-output')) return true;
    const m = meta[name];
    // Staggered expiry (Nov 3, 2026; Claude msg 202): each rebuild stamps
    // its own expires_at, randomized within the window, so sections built
    // in one backfill never mass-expire together again (the Oct 31-Nov 1
    // wave existed because one backfill built all fourteen at once).
    if (m && m.expires_at) {
      const exp = new Date(m.expires_at).getTime();
      if (!isNaN(exp)) return Date.now() > exp;
    }
    const age = sectionAgeMs(name);
    return !(age >= 0) || age > expiryMs;
  };

  // Sections built by THIS run and not yet landed in the store, with
  // the meta entries computed for them. flush() merges ONLY these onto
  // a fresh read and writes conditionally (msg 284): the in-memory
  // cacheData is the staleness-decision base, never the write base, so
  // a fanout (above all the daily sweep's) can no longer resurrect a
  // stale base over sections other runs landed after this run started.
  const pendingBuilt = new Map();
  let flushFailedNames = [];

  const flush = async (isFinal) => {
    if (!pendingBuilt.size) {
      // Ruling (a): a run that built nothing writes nothing -- no
      // write, and no last_updated re-stamp claiming freshness that
      // is not there.
      return;
    }
    let lastErr = null;
    for (let attempt = 0; attempt < SECTION_WRITE_ATTEMPTS; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 50)));
      let base = null, baseEtag = null, baseFound = false;
      try {
        const fresh = await readSectionedBlob(cacheKey);
        baseFound = fresh.found; base = fresh.data; baseEtag = fresh.etag;
      } catch (e) { lastErr = e; continue; }
      const out = base || emptySectionedCache(cacheKey);
      if (!out.sections) out.sections = {};
      if (!out.section_meta) out.section_meta = {};
      let lastBuilt = null;
      for (const [name, entry] of pendingBuilt) {
        out.sections[name] = entry.sectionData;
        out.section_meta[name] = entry.metaEntry;
        lastBuilt = name;
      }
      // SHOWS: verified lineup literal -- injected on every dynamic-blob write.
      // (Same dated literal as buildSingleSection's injection; keep the two
      // in lockstep -- test/show-lineup.test.mjs pins them deep-equal.)
      // DL-only: never inject Disneyland entertainment into the WDW blob.
      if (!cacheKey.includes('stable') && !cacheKey.includes('_wdw_')) {
        out.sections.SHOWS = {
          "shows": [
            { "name": "World of Color - Happiness!", "park": "DCA", "type": "spectacular", "showtimes": ["9:00 PM"], "runsUntil": "2027-02-18" },
            { "name": "World of Color", "park": "DCA", "type": "spectacular", "showtimes": ["9:00 PM"], "runsFrom": "2027-02-19", "note": "The original World of Color returns Feb 19, 2027, replacing the Happiness! edition." },
            { "name": "Fantasmic!",                  "park": "DL",  "type": "spectacular", "showtimes": ["9:00 PM", "10:30 PM"] },
            { "name": "Wondrous Journeys",           "park": "DL",  "type": "fireworks",   "showtimes": ["9:35 PM"], "runsUntil": "2027-02-18" },
            { "name": "Remember... Dreams Come True", "park": "DL", "type": "fireworks",   "showtimes": ["9:35 PM"], "runsFrom": "2027-02-19", "note": "Returns Feb 19, 2027 as the Disneyland fireworks show, replacing Wondrous Journeys." },
            { "name": "Paint the Night Parade",      "park": "DL",  "type": "parade",      "showtimes": ["8:45 PM"] },
            { "name": "Magic Happens",               "park": "DL",  "type": "parade",      "daytime": true, "showtimes": [], "runsFrom": "2027-05-25", "note": "Daytime parade -- returns May 25, 2027 with a new Encanto float. Daytime only: never a nighttime show pick." },
            { "name": "The Muppets Take Carthay Circle", "park": "DCA", "type": "spectacular", "tipOnly": true, "showtimes": [], "limitedTime": { "since": "2027-02-19", "verifyBy": "2027-03-02" }, "note": "Limited-time nighttime projection show on the Carthay Circle Restaurant facade (Buena Vista Street), from Feb 19, 2027. Disney has not published showtimes: offer it as a tip only, never as a timed show." }
          ],
          "fireworksRule": { "summerNightlyStart": "2026-05-22", "summerNightlyEnd": "2026-08-09" }
        };
      }
      out.last_section_built = lastBuilt;
      out.last_updated = new Date().toISOString();
      out.sections_built = Object.values(out.section_meta).filter(m => m && m.built).length;
      try {
        await blobStoreConditional(cacheKey, out, baseEtag, baseFound);
        // Sync the in-memory base with what landed (in place, so the
        // captured `meta` reference stays valid) -- later staleness
        // reads in this run then see this run's own writes.
        Object.assign(cacheData.sections, out.sections);
        for (const [k, v] of Object.entries(out.section_meta)) meta[k] = v;
        cacheData.last_section_built = out.last_section_built;
        cacheData.last_updated = out.last_updated;
        cacheData.sections_built = out.sections_built;
        pendingBuilt.clear();
        return;
      } catch (e) {
        lastErr = e;
        if (isPreconditionFailed(e) || !baseFound) continue; // re-read, re-merge
        throw e;
      }
    }
    console.error('[cron-cache] buildAllSections: conditional write could not land for ' + cacheKey + ': ' + (lastErr && lastErr.message));
    if (isFinal) flushFailedNames = Array.from(pendingBuilt.keys());
  };

  const results = [], errors = [], skipped = [];
  let sinceFlush = 0;
  let budgetHit = false;
  for (const name of sectionNames) {
    // In sweep mode the per-section skipped-fresh verdicts are suppressed:
    // the sweep writes one summary record per run instead of a record per
    // fresh section per day. Primary runs keep the per-section record.
    if (!isStale(name)) { skipped.push(name); if (!opts.sweep) await recordCacheVerdict({ key: cacheKey, section: name, via: 'fanout', outcome: 'skipped-fresh' }); continue; }
    if (Date.now() - t0 > TIME_BUDGET_MS) {
      console.log('[cron-cache] buildAllSections: time budget reached at ' + name + ', deferring the rest to the next run');
      budgetHit = true;
      break;
    }
    try {
      const r = await buildSingleSection(cacheKey, name, apiKey, { writeThrough: false });
      cacheData.sections[name] = r.sectionData;
      const _builtAt = new Date().toISOString();
      meta[name] = { built: true, length: r.length, built_at: _builtAt,
        expires_at: new Date(new Date(_builtAt).getTime() + expiryMs * (0.8 + Math.random() * 0.4)).toISOString() };
      // CATALOG's payload is empty-text by design (built locally): record
      // its attraction/venue counts in meta instead of a text length of 0
      // (Nov 3, 2026; Claude msg 202 E).
      if (r.counts) { meta[name].attractions = r.counts.attractions; meta[name].venues = r.counts.venues; meta[name].length = JSON.stringify(r.sectionData).length; }
      cacheData.last_section_built = name;
      pendingBuilt.set(name, { sectionData: r.sectionData, metaEntry: { ...meta[name] } });
      results.push({ section: name });
      console.log('[cron-cache] buildAllSections: built ' + cacheKey + ' / ' + name);
      if (++sinceFlush >= 2) { sinceFlush = 0; await flush(false); }
    } catch (e) {
      console.error('[cron-cache] buildAllSections: section FAILED ' + cacheKey + ' / ' + name + ': ' + e.message);
      await recordCacheVerdict({ key: cacheKey, section: name, via: 'fanout', outcome: 'fail', error: e.message });
      errors.push({ section: name, error: e.message });
    }
  }
  await flush(true);
  if (flushFailedNames.length) {
    // Built but never landed: the run's record for these sections is
    // the FAIL verdict written here (it post-dates the build-time ok),
    // and they count as failures, not builds (msg 284).
    for (const name of flushFailedNames) {
      await recordCacheVerdict({ key: cacheKey, section: name, via: 'fanout', outcome: 'fail', error: 'write-conflict: conditional write could not land after ' + SECTION_WRITE_ATTEMPTS + ' attempts' });
      const ri = results.findIndex(r => r.section === name);
      if (ri >= 0) results.splice(ri, 1);
      errors.push({ section: name, error: 'write-conflict' });
    }
  }

  const doneSet = {};
  results.forEach(r => { doneSet[r.section] = true; });
  skipped.forEach(n => { doneSet[n] = true; });
  errors.forEach(e => { doneSet[e.section] = true; });
  const remaining = sectionNames.filter(n => !doneSet[n]);

  // Time-budget deferral (Dec 2026): before this pass a budget-capped
  // fanout was a SILENT partial -- deferred sections got no verdict and
  // the remainder existed only in the HTTP response nobody reads. Now
  // the deferral gets a gate verdict naming the deferred sections, and
  // the remainder is persisted to a blob the next invocation (primary or
  // sweep) reads at fanout start and builds first. A fanout that leaves
  // nothing deferred clears any stored remainder.
  const deferred = remaining.filter(n => isStale(n));
  if (budgetHit && deferred.length) {
    await recordGateVerdict('deferral', 'deferred', { key: cacheKey, deferred, note: 'fanout time budget reached; sections deferred to a later invocation' });
    try {
      await put(remainderKey, JSON.stringify({ key: cacheKey, sections: deferred, ts: new Date().toISOString(), runId: activeRun ? activeRun.runId : null }), {
        access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: true
      });
    } catch (e) { console.warn('[cron-cache] remainder persist failed for ' + cacheKey + ': ' + e.message); }
  } else if (!deferred.length && remainderSet.size) {
    try {
      const { blobs } = await list({ prefix: remainderKey });
      if (blobs && blobs.length) for (const b of blobs) await del(b.downloadUrl || b.url);
    } catch (e) { /* best-effort clear */ }
  }
  return { key: cacheKey, built: results.length, skipped: skipped.length, failed: errors.length, errors, remaining, partial: remaining.length > 0 };
}


// ---- SWEEP MODE (Dec 2026; Claude msg 228 item 1, rescoped by the
// Nov 29 root-cause report) ----
// A second cron entry invokes this same function with ?sweep=1 at
// ~08:00Z, after the last primary leg and before the watchdog's morning
// read. The Nov 29 investigation established that the "missed cycles"
// were overwhelmingly invocations that were never scheduled on the
// sparse vercel.json timetable -- the schedule is deliberate and the
// sweep does NOT change it. What the sweep heals is the real residue:
// sections with a RECORDED failure verdict or a stale built_at under
// the builder's own freshness check, which previously waited a full
// schedule cycle for a retry (events_intel sat stale 14 days that way,
// Nov 8-22). Thresholds are the builder's own -- buildAllSections'
// per-section isStale for fanout keys, isFresh() for legacy keys -- so
// the sweep and the builder can never disagree about what is stale.
// A leg whose newest run has a start record and no end record is
// probably still running and is skipped. Every build the sweep performs
// is recorded with mode:'sweep' / catchUp:true -- a catch-up is never
// counted as a clean primary run. The sweep also owns verdict-store
// retention: date folders older than VERDICT_RETENTION_DAYS under the
// verdict prefix (and nothing outside it) are deleted here, and it
// takes the registry recovery snapshot (see below).
// ---- Registry recovery snapshots (Dec 10, 2026, Claude msg 243;
// dated generations per Claude msg 245) ----
// PR #186 made a MISSING registry refuse recreation while trip blobs
// exist; these snapshots are the recovery source that refusal
// assumes. Every sweep reads the registry through the guarded read
// path (api/lib/registry.js): FOUND -> its exact stored bytes are
// written to that day's DATED generation,
// trip_registry.snapshot.<YYYY-MM-DD>.json (the sweep run's UTC
// date), a sibling of the registry key. Dated generations, not one
// overwritten file (the #188 design): a single snapshot is a thin
// recovery source, and if one generation captured an already-damaged
// registry the operator needs an older one to fall back to. The
// sweep keeps the newest 7 generations. (The #188 undated key and
// the branch that deleted it were removed Dec 11, 2026: a
// pathnames-only listing confirmed the undated key never existed
// in production, and nothing writes it.)
//
// Before writing, the sweep compares the registry's code count with
// the count in the newest PRIOR dated generation. A DROP is recorded
// as an anomaly in the summary AND in the sweep's failures (the
// watchdog channel, exactly like MISSING/UNREADABLE) -- but as an
// ALERT ONLY: it never blocks the snapshot write or any other sweep
// work, because a privacy deletion legitimately removes entries.
// Both counts are recorded either way; an unparseable prior
// generation is recorded in the summary and the sweep proceeds.
// The comparison's outcome is recorded explicitly on every such run
// as record.comparison -- 'no-prior-generation' (the first
// generation, or a sweep that found no prior), 'no-drop', 'drop',
// or 'prior-unparseable', with the prior generation's date and both
// counts -- so the absence of a prior generation is never
// indistinguishable in the record from a comparison that found no
// drop (Dec 11, 2026: the first real sweep record carried no
// comparison field at all, which is exactly the silence this closes).
//
// The three can't-compare outcomes alert in the failures array as
// well (Claude msg 257): the comparison object fixed the conflation
// in the record, but 'no-prior-generation', 'prior-unparseable' and
// the family-listing failure originally left the failures array --
// where the watchdog alerts from -- empty, the same as a compared
// no-drop. Each now posts a registry_snapshot entry carrying an
// outcome field naming the case ('family-list-error' for the listing
// failure, which keeps familyListError as its own summary field and
// still sets no comparison object). Alert only, exactly like the
// drop: the write and the rest of the sweep proceed. The no-prior
// case alerts EVERY time: a missing prior was legitimate exactly
// once (the family's first generation, Dec 11, 2026); any later
// no-prior means the family is gone or the listing is silently empty
// (including the first sweep after a future salt rotation that
// failed to carry the family), and the code cannot tell the two
// apart -- that ambiguity is what the alert is for. 'no-drop' stays
// silent: the alert channel must not become noise.
//
// The write and prune faults alert the same way (Claude msg 259):
// a failed snapshot WRITE stayed summary-only after #194, which is
// the most important silence on this path -- one failed write means
// that day has no backup, and repeated failures mean the generations
// stop tracking the registry while every run still reports ok. It
// now also posts a registry_snapshot failures entry with outcome
// 'write-failed'; the summary's status/error recording is unchanged
// and the rest of the sweep still completes (the write failure
// returns before retention, so no prune entry can co-post behind
// it). A PRUNE fault -- the retention listing throws, or a
// generation delete fails -- is recorded in the summary as
// pruneError (a failed generation delete was previously swallowed
// best-effort and recorded nowhere) and also posts an entry with
// outcome 'prune-failed': if deletes fail, the family grows past
// seven and deleted codes stay past the Privacy Policy week.
// pruneError stays in the summary alongside the entry.
//
// MISSING or UNREADABLE -> NO snapshot of any kind is written (an
// absence is never snapshotted) and the anomaly lands in the sweep's
// failures, so the summary record closes as a failure and the
// watchdog surfaces it.
//
// RESTORE (operator, if the registry is ever lost): copy the NEWEST
// dated snapshot's content back to the registry key -- one copy, byte
// for byte -- then verify a known trip code resolves (GET
// /api/trip?code=<code> returns valid). If the newest generation is
// suspect (e.g. it captured an already-damaged registry), restore
// from an older generation instead; the newest 7 are kept for
// exactly that case. A snapshot is at most one sweep old; a code
// registered after the newest snapshot is not in it and must be
// re-registered.
const SNAPSHOT_GENERATIONS_KEPT = 7;
const DATED_SNAPSHOT_NAME_RE = /trip_registry\.snapshot\.(\d{4}-\d{2}-\d{2})\.json$/;

// One listing of the snapshot family, classified by name: the dated
// generations, ascending by date. (The family prefix would also
// match the #188 undated key's name; it never existed in production
// and nothing writes it, so non-dated names are simply ignored.)
async function listSnapshotFamily() {
  const { blobs } = await list({ prefix: registrySnapshotFamilyPrefix() });
  const dated = [];
  for (const b of blobs || []) {
    const m = DATED_SNAPSHOT_NAME_RE.exec(b.pathname);
    if (m) dated.push({ date: m[1], pathname: b.pathname, url: b.downloadUrl || b.url });
  }
  dated.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return { dated };
}

async function snapshotRegistryForRecovery(summary) {
  let state;
  try {
    state = await readRegistryState();
  } catch (e) {
    const unreadable = e instanceof RegistryUnreadableError;
    summary.registrySnapshot = {
      status: unreadable ? 'unreadable' : 'error',
      error: String((e && e.message) || e).slice(0, 300),
    };
    if (unreadable) summary.failures.push({ key: 'registry_snapshot', error: summary.registrySnapshot.error });
    return;
  }
  if (!state.found) {
    summary.registrySnapshot = { status: 'missing' };
    summary.failures.push({ key: 'registry_snapshot', error: 'trip registry missing at sweep time; no snapshot written' });
    return;
  }

  const today = new Date().toISOString().slice(0, 10);
  const codes = Object.keys(state.data).length;
  const record = { codes, date: today };

  // Code-count comparison against the newest PRIOR dated generation
  // (strictly before today), read before this run writes its own.
  // Alert only: whatever the comparison finds, the write below and
  // the rest of the sweep proceed.
  try {
    const family = await listSnapshotFamily();
    const priors = family.dated.filter((d) => d.date < today);
    const prior = priors.length ? priors[priors.length - 1] : null;
    if (!prior) {
      // The comparison ran and found nothing to compare against.
      // Recorded as its own outcome (Claude msg 255 follow-up): if
      // "no prior generation" were indistinguishable in the record
      // from "compared, no drop," a sweep that silently never finds
      // the previous generation would look healthy every day and
      // the drop alert below could never fire.
      record.comparison = { outcome: 'no-prior-generation', priorDate: null, priorCodes: null, codes };
      // Alert in the failures array too (msg 257): a no-prior run
      // must not look like a compared no-drop where the watchdog
      // alerts from. Every time, no first-generation exemption --
      // see the header note.
      summary.failures.push({
        key: 'registry_snapshot',
        outcome: 'no-prior-generation',
        error: 'registry snapshot comparison found no prior generation to compare against (alert only; snapshot still written)',
      });
    } else {
      record.priorDate = prior.date;
      try {
        const resp = await fetch(prior.url);
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const priorData = JSON.parse(await resp.text());
        if (!priorData || typeof priorData !== 'object' || Array.isArray(priorData)) {
          throw new Error('prior snapshot content is not a JSON object');
        }
        record.priorCodes = Object.keys(priorData).length;
        record.comparison = {
          outcome: codes < record.priorCodes ? 'drop' : 'no-drop',
          priorDate: prior.date, priorCodes: record.priorCodes, codes,
        };
        if (codes < record.priorCodes) {
          record.codeDrop = { priorCodes: record.priorCodes, codes };
          summary.failures.push({
            key: 'registry_snapshot',
            error: 'registry code count dropped: ' + record.priorCodes + ' -> ' + codes +
              ' since snapshot ' + prior.date + ' (alert only; snapshot still written)',
          });
        }
      } catch (e) {
        record.priorSnapshot = 'unparseable';
        record.priorSnapshotError = String((e && e.message) || e).slice(0, 300);
        record.comparison = { outcome: 'prior-unparseable', priorDate: prior.date, priorCodes: null, codes };
        // Alert in the failures array too (msg 257): an unparseable
        // prior means the comparison could not run, which must not
        // look like a compared no-drop where the watchdog alerts from.
        summary.failures.push({
          key: 'registry_snapshot',
          outcome: 'prior-unparseable',
          error: 'prior registry snapshot ' + prior.date + ' could not be parsed for the code-count comparison (alert only; snapshot still written)',
        });
      }
    }
  } catch (e) {
    record.familyListError = String((e && e.message) || e).slice(0, 300);
    // Alert in the failures array too (msg 257), alongside the
    // familyListError field above: a listing failure means the
    // comparison could not run, which must not look like a compared
    // no-drop where the watchdog alerts from. No comparison object is
    // set in this case (#193), so the entry's outcome field is the
    // case's only name.
    summary.failures.push({
      key: 'registry_snapshot',
      outcome: 'family-list-error',
      error: 'registry snapshot family could not be listed for the code-count comparison: ' + record.familyListError + ' (alert only; snapshot still written)',
    });
  }

  try {
    await put(registrySnapshotWriteKeyForDate(today), state.text, {
      access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: true,
    });
    record.status = 'written';
    record.bytes = state.text.length;
  } catch (e) {
    record.status = 'write-failed';
    record.error = String((e && e.message) || e).slice(0, 300);
    // Alert in the failures array too (msg 259): a failed write
    // stayed summary-only, so a run with no backup for that day --
    // or, repeated, generations drifting ever further from the
    // registry -- still reported ok where the watchdog alerts from.
    // The summary recording above is unchanged; the rest of the
    // sweep still completes, and retention is not reached (this
    // return), so no prune entry can co-post behind this one.
    summary.failures.push({
      key: 'registry_snapshot',
      outcome: 'write-failed',
      error: 'registry snapshot write failed: ' + record.error + ' (alert only; no snapshot written for this run, the rest of the sweep still completed)',
    });
    summary.registrySnapshot = record;
    return;
  }
  summary.registrySnapshot = record;

  // Family retention, only after a successful write: keep the newest
  // SNAPSHOT_GENERATIONS_KEPT dated generations. Prune problems are
  // recorded in the summary (pruneError)
  // and alert in the failures array below, never fatal -- the new
  // generation is already safe.
  try {
    const family = await listSnapshotFamily();
    const excess = family.dated.slice(0, Math.max(0, family.dated.length - SNAPSHOT_GENERATIONS_KEPT));
    let pruned = 0;
    for (const d of excess) {
      try { await del(d.url); pruned++; } catch (e) {
        // A failed generation delete is a prune fault, not a
        // best-effort shrug (msg 259): the family stays over the cap
        // and deleted codes stay past the week, so the first failure
        // is recorded as pruneError and alerts below.
        if (!record.pruneError) record.pruneError = String((e && e.message) || e).slice(0, 300);
      }
    }
    if (pruned) record.generationsPruned = pruned;
  } catch (e) {
    record.pruneError = String((e && e.message) || e).slice(0, 300);
  }
  if (record.pruneError) {
    // Alert in the failures array too (msg 259), alongside the
    // pruneError field above: a retention fault -- the family
    // listing for retention threw, or a generation delete failed --
    // left the failures array empty while the family grew past
    // seven or deleted codes stayed past the week. Alert only: the
    // new generation is already safe and the sweep proceeds.
    summary.failures.push({
      key: 'registry_snapshot',
      outcome: 'prune-failed',
      error: 'registry snapshot retention failed: ' + record.pruneError + ' (alert only; the new generation was still written)',
    });
  }
}

async function runSweep(apiKey) {
  const t0 = Date.now();
  const TIME_BUDGET_MS = 240000;
  const summary = { retentionDeleted: 0, fanout: {}, legacy: {}, skippedInFlight: [], deferred: [], failures: [] };

  // 0) Registry recovery snapshot: the registry as this sweep found
  //    it, before any other work (nothing in the sweep mutates the
  //    registry, so the ordering costs nothing and the snapshot is
  //    taken even if the rest of the sweep consumes its time budget).
  await snapshotRegistryForRecovery(summary);

  // 1) Retention: delete verdict records whose date folder is older than
  //    the retention window. "Last success per section" is taken from
  //    each data blob's own built_at, never from verdict history, so
  //    retention can never blind the staleness check.
  try {
    const cutoff = new Date(Date.now() - VERDICT_RETENTION_DAYS * 86400000).toISOString().slice(0, 10);
    const blobs = await listVerdictBlobs(VERDICTS_PREFIX);
    const old = blobs.filter((b) => {
      const meta = parseVerdictPath(b.pathname);
      return meta && meta.date < cutoff;
    });
    for (const b of old) {
      try { await del(b.downloadUrl || b.url); summary.retentionDeleted++; }
      catch (e) { /* best-effort */ }
    }
  } catch (e) { console.warn('[cron-cache] sweep retention failed: ' + e.message); }

  // 2) Fanout keys: rebuild whatever the builder's own freshness check
  //    calls stale, unless the leg is in flight.
  for (const key of ['park_intel_dl_stable', 'park_intel_dl_dynamic']) {
    if (Date.now() - t0 > TIME_BUDGET_MS) { summary.deferred.push(key); continue; }
    if (await legInFlight(key)) { summary.skippedInFlight.push(key); continue; }
    try {
      const r = await buildAllSections(key, apiKey, { sweep: true });
      summary.fanout[key] = { built: r.built, skipped: r.skipped, failed: r.failed, remaining: r.remaining };
      if (r.failed > 0) summary.failures.push({ key, errors: r.errors });
    } catch (e) {
      summary.failures.push({ key, error: e.message });
    }
  }

  // 3) Legacy keys: retry on a recorded failure verdict (fail or
  //    empty-output as the key's latest verdict) or a stale blob under
  //    isFresh(), the builder's own check. Skipped when in flight.
  const legacyKeys = ['park_intel', 'dining_intel', 'dining_intel_dl', 'events_intel', 'park_hours_intel', 'character_intel', 'photo_ops'];
  for (const k of legacyKeys) {
    if (Date.now() - t0 > TIME_BUDGET_MS) { summary.deferred.push(k); continue; }
    if (await legInFlight(k)) { summary.skippedInFlight.push(k); continue; }
    let shouldBuild = false, reason = null;
    const last = await latestKeyVerdict(k);
    if (last && (last.outcome === 'fail' || last.outcome === 'empty-output')) { shouldBuild = true; reason = 'recorded-' + last.outcome; }
    if (!shouldBuild && !(await isFresh(k))) { shouldBuild = true; reason = 'stale'; }
    if (!shouldBuild) { summary.legacy[k] = { skipped: true }; continue; }
    try {
      const r = await buildLegacy(k, apiKey);
      summary.legacy[k] = { built: true, reason, length: (r && r.length) || 0 };
    } catch (e) {
      await recordCacheVerdict({ key: k, via: 'legacy', outcome: 'fail', error: e.message });
      summary.legacy[k] = { built: false, reason, error: e.message };
      summary.failures.push({ key: k, error: e.message });
    }
  }

  if (summary.deferred.length) {
    await recordGateVerdict('deferral', 'deferred', { deferred: summary.deferred, note: 'sweep time budget reached; work deferred to the next invocation' });
  }
  // One summary record for the whole sweep run (kind 'sweep-summary'),
  // written into the sweep run's own folder.
  const run = ensureRun({});
  await writeVerdictRecord(run, 'sweep-summary', {
    type: 'sweep-summary', ts: new Date().toISOString(), runId: run.runId, leg: run.leg,
    mode: 'sweep', catchUp: true, outcome: summary.failures.length ? 'fail' : 'ok',
    registrySnapshot: summary.registrySnapshot || null,
    retentionDeleted: summary.retentionDeleted, fanout: summary.fanout, legacy: summary.legacy,
    skippedInFlight: summary.skippedInFlight, deferred: summary.deferred, failures: summary.failures,
  });
  return summary;
}

// --- Forced-run allowance: conditional increment (Claude msg 245) ------
// The allowance gate (in the handler below) counts a press by writing
// the day's counter blob. As a plain read-modify-write, a burst of
// simultaneous forced requests could all read the same count and be
// admitted together -- the firewall allows 20 requests/minute per IP,
// so the burst the allowance exists to bound could overshoot it before
// any increment landed. The increment is therefore conditional, on
// the registry write's pattern (api/trip.js updateRegistry): read the
// counter together with its ETag (the list() results carry it), write
// back with ifMatch on that ETag, re-read and re-check the allowance
// on every attempt, bounded at 3 attempts. First creation of a day's
// counter is create-only (allowOverwrite: false). A press whose
// increment cannot land exactly within the bound fails closed: it is
// refused rather than admitted uncounted -- with the allowance-
// exhausted verdict shape, but a contention-specific response text
// (the allowance was not reached; see the handler and msg 247).
function isPreconditionFailed(e) {
  const C = blobSdk.BlobPreconditionFailedError;
  if (C && e instanceof C) return true;
  // The SDK's error classes set no distinguishing .name; the message is
  // the fallback signal ("Precondition failed: ETag mismatch.").
  return !!e && /precondition failed/i.test(e.message || '');
}

const FORCED_COUNTER_ATTEMPTS = 3;

// consumeForcedAllowance(today, allowance): count one forced press
// against the day's allowance. Resolves one of:
//   { admitted: true,  count }                 -- the press is counted
//   { admitted: false, count }                 -- the day is at the
//      allowance (count is what the deciding attempt actually read)
//   { admitted: false, count, conflict: true } -- every attempt lost
//      the write race; count is the last count an attempt read. The
//      caller refuses (a press that cannot be counted exactly is not
//      admitted) with the exhausted VERDICT shape but its own response
//      text: the allowance was not reached on this path (msg 247).
// Non-contention failures (list/fetch/store errors) throw, as before:
// the caller's catch keeps the pre-existing log-and-proceed behavior
// for infrastructure errors. Contention is the only new failure mode,
// and it never throws.
async function consumeForcedAllowance(today, allowance) {
  const forcedKey = 'twize/forced_run_count_' + today + '.json';
  const forcedPrefix = 'twize/forced_run_count_' + today;
  let lastSeenCount = null;
  for (let attempt = 0; attempt < FORCED_COUNTER_ATTEMPTS; attempt++) {
    if (attempt > 0) {
      // Jittered backoff between attempts: simultaneous presses that
      // retry in lockstep burn the attempt bound colliding with each
      // other round after round, while the count itself is still low.
      // A short random pause desynchronizes the herd so the bound is
      // spent on genuine contention, not on synchronized retries.
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 50)));
    }
    const { blobs } = await list({ prefix: forcedPrefix });
    const blob = blobs && blobs.length ? blobs[0] : null;
    let count = 0;
    if (blob) {
      const data = await (await fetch(blob.downloadUrl || blob.url)).json();
      count = data.count || 0;
    }
    lastSeenCount = count;
    if (count >= allowance) return { admitted: false, count };
    const opts = {
      access: 'public', addRandomSuffix: false, contentType: 'application/json'
    };
    if (blob) {
      // Overwrite only the version this attempt counted from.
      opts.allowOverwrite = true;
      if (blob.etag) opts.ifMatch = blob.etag;
    } else {
      // No counter yet today: create-only, so a concurrent first
      // press is never silently overwritten either.
      opts.allowOverwrite = false;
    }
    try {
      await put(forcedKey, JSON.stringify({ count: count + 1, lastRun: new Date().toISOString() }), opts);
      return { admitted: true, count: count + 1 };
    } catch (e) {
      if (isPreconditionFailed(e)) continue; // another press landed: re-read, re-check
      if (!blob) {
        // A create-only write failed: if the counter has since
        // appeared, that explains it -- loop and re-check on the
        // fresh state instead of failing the press (updateRegistry's
        // create-only probe, same reasoning).
        const probe = await list({ prefix: forcedPrefix }).catch(() => null);
        if (probe && probe.blobs && probe.blobs.length) continue;
      }
      throw e;
    }
  }
  return { admitted: false, count: lastSeenCount, conflict: true };
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods','GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type, Authorization, x-admin-key');
  if(req.method==='OPTIONS') return res.status(200).end();

  const requestedKey = req.query.key;
  const requestedSection = req.query.section;
  const force = req.query.force === '1';
  const sweepMode = req.query.sweep === '1';

  const secret = process.env.CRON_SECRET;
  const isAuthed = secret && req.headers.authorization === ('Bearer '+secret);
  // Auth hardening (Oct 6, 2026): the bare x-vercel-cron header no longer
  // authenticates -- it is a plain request header anyone can set. Vercel
  // attaches 'Authorization: Bearer <CRON_SECRET>' to every cron invocation
  // (scheduled and dashboard manual runs) because CRON_SECRET is set on the
  // project (verified in the production env list), so genuine crons are
  // unaffected. Manual rebuilds: dashboard Run, or the admin-key path.
  const ADMIN_KEY_CC = (process.env.ADMIN_KEY).toLowerCase();
  const isAdminCC = (req.headers['x-admin-key'] || '').toLowerCase() === ADMIN_KEY_CC;

  // AUTH FIRST (Claude msg 234, correcting the msg 228 item-1 order): an
  // unauthenticated invocation writes NO blob record at all. While the
  // start record was written pre-auth, anyone who could reach the
  // endpoint could forge a "started and died" run record the watchdog
  // trusts. An auth failure is a [SECURITY] log line only.
  if (!isAuthed && !isAdminCC) {
    console.warn('[SECURITY] [cron-cache] Unauthorized request blocked -- ip:', req.headers['x-forwarded-for'] || 'unknown');
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  // HEARTBEAT (Dec 2026; Claude msg 228 item 1, order per msg 234): the
  // start record is written immediately after auth succeeds, ahead of
  // every other gate, so every authenticated invocation -- capped, gated,
  // or died mid-build -- leaves a record that distinguishes "never
  // invoked" from "invoked and left early (reason)" from "died after
  // section X". Every exit path below closes the run with endRun().
  const ua = String(req.headers['user-agent'] || '');
  const source = isAuthed ? 'cron-secret' : isAdminCC ? 'admin-key' : (ua.indexOf('vercel-cron') !== -1 ? 'vercel-cron' : 'unknown');
  await beginRun({
    leg: sweepMode ? 'sweep' : (requestedKey || 'legacy'),
    mode: sweepMode ? 'sweep' : 'primary',
    source, key: requestedKey || null, section: requestedSection || null, force,
  });

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if(!apiKey) { await endRun('error', { error: 'No ANTHROPIC_API_KEY' }); return res.status(500).json({error:'No ANTHROPIC_API_KEY'}); }

  const DAILY_RUN_CAP = 7;
  // Forced runs (force=1, the manual-rebuild path) skip the scheduled cap
  // but draw from their own daily allowance (Claude msg 243 ruling;
  // allowance of 10 picked by Beau, Dec 10, 2026). Since PR #187 a forced
  // run can no longer destroy data, so its only remaining risk is cost;
  // the allowance is the cost bound that keeps an incident press usable
  // (it never competes with scheduled runs) without leaving forced runs
  // uncapped. A press consumes one unit at the gate, admitted or later
  // guard-rejected alike -- same semantics as the scheduled cap.
  const FORCED_RUN_ALLOWANCE = 10;
  const isForcedRun = force;
  if (!isForcedRun) {
    try {
      const today = new Date().toISOString().split('T')[0];
      const capKey = 'twize/daily_run_count_' + today + '.json';
      const { blobs: capBlobs } = await list({ prefix: 'twize/daily_run_count_' + today });
      let runCount = 0;
      if (capBlobs && capBlobs.length) {
        const capData = await (await fetch(capBlobs[0].downloadUrl || capBlobs[0].url)).json();
        runCount = capData.count || 0;
      }
      if (runCount >= DAILY_RUN_CAP) {
        console.warn('[cron-cache] Daily run cap reached (' + runCount + ' runs today) -- aborting.');
        if (activeRun) activeRun.runCount = runCount;
        await recordGateVerdict('run-cap', 'cap-abort', { count: runCount, cap: DAILY_RUN_CAP });
        await endRun('cap-abort', { runCount });
        return res.status(429).json({ error: 'Daily run cap reached. Max ' + DAILY_RUN_CAP + ' cron runs per day. Manual rebuilds have a separate daily allowance.' });
      }
      await put(capKey, JSON.stringify({ count: runCount + 1, lastRun: new Date().toISOString() }), {
        access: 'public', addRandomSuffix: false, contentType: 'application/json', allowOverwrite: true
      });
      if (activeRun) activeRun.runCount = runCount + 1;
      console.log('[cron-cache] Daily run count:', runCount + 1);
    } catch(capErr) {
      console.warn('[cron-cache] Could not check run cap:', capErr.message);
    }
  } else {
    // The increment is conditional (consumeForcedAllowance above): a
    // burst of simultaneous presses serializes on the counter's ETag
    // instead of all reading the same count and passing together.
    const today = new Date().toISOString().split('T')[0];
    let gate = null;
    try {
      gate = await consumeForcedAllowance(today, FORCED_RUN_ALLOWANCE);
    } catch(forcedErr) {
      // Non-contention failures keep the pre-existing behavior: log
      // and let the run proceed. (Contention never reaches here --
      // consumeForcedAllowance resolves it as a refusal.)
      console.warn('[cron-cache] Could not check forced-run allowance:', forcedErr.message);
    }
    if (gate && !gate.admitted) {
      if (gate.conflict) {
        console.warn('[cron-cache] Forced run refused -- the allowance press could not be counted exactly (persistent write contention on the counter).');
      } else {
        console.warn('[cron-cache] Forced run refused -- daily manual-rebuild allowance exhausted (' + gate.count + '/' + FORCED_RUN_ALLOWANCE + ').');
      }
      if (activeRun) activeRun.runCount = gate.count;
      await recordGateVerdict('forced-allowance', 'allowance-exhausted', { count: gate.count, allowance: FORCED_RUN_ALLOWANCE });
      await endRun('allowance-exhausted', { runCount: gate.count });
      // The verdict above is the frozen exhausted shape on both refusal
      // paths (the watchdog reads the verdict, not this text), but the
      // response text differs (Claude msg 247): on the contention path
      // the allowance was NOT reached -- simultaneous presses collided --
      // so the press gets its own message instead of a false count.
      return res.status(429).json({ error: gate.conflict
        ? 'Too many simultaneous manual rebuilds. Try again in a moment.'
        : 'Manual rebuild allowance reached. Max ' + FORCED_RUN_ALLOWANCE + ' forced runs per day; scheduled runs are unaffected.' });
    }
    if (gate && gate.admitted) {
      if (activeRun) activeRun.runCount = gate.count;
      await recordGateVerdict('forced-allowance', 'allowance-admitted', { count: gate.count, allowance: FORCED_RUN_ALLOWANCE });
      console.log('[cron-cache] Forced run (force=1) -- manual-rebuild allowance ' + gate.count + '/' + FORCED_RUN_ALLOWANCE);
    }
  }

  // WDW launch gate: no request path builds park_intel_wdw_* sections
  // while WDW is unlaunched (see WDW_BUILDS_ENABLED above). Covers both
  // the &section= dispatch and the fan-out dispatch below in one place.
  if (!WDW_BUILDS_ENABLED && isWdwBuildKey(requestedKey)) {
    console.log('[cron-cache] WDW build skipped (launch gate): key=' + requestedKey + (requestedSection ? ' section=' + requestedSection : ''));
    await recordGateVerdict('wdw', 'skipped-wdw-disabled', { key: requestedKey, section: requestedSection || null });
    await endRun('skipped-wdw-disabled');
    return res.status(200).json({ ok: true, skipped: 'wdw-builds-disabled', key: requestedKey, section: requestedSection || null });
  }

  // Sweep mode: the ~08:00Z second cron entry. See runSweep() above.
  if (sweepMode) {
    try {
      const sweep = await runSweep(apiKey);
      const failed = sweep.failures.length > 0;
      await endRun(failed ? 'fail' : 'ok', { sweep: { retentionDeleted: sweep.retentionDeleted, skippedInFlight: sweep.skippedInFlight, deferred: sweep.deferred } });
      return res.status(failed ? 500 : 200).json({ ok: !failed, sweep, ts: new Date().toISOString() });
    } catch (e) {
      await endRun('fail', { error: e.message });
      return res.status(500).json({ ok: false, sweep: true, error: e.message });
    }
  }

  if(requestedKey && (requestedKey.includes('_dl_') || requestedKey.includes('_wdw_')) && requestedSection) {
    if(!VALID_KEYS.includes(requestedKey)) { await endRun('error', { error: 'Invalid key' }); return res.status(400).json({error:'Invalid key'}); }
    try {
      const result = await buildSingleSection(requestedKey, requestedSection, apiKey);
      await endRun('ok');
      return res.status(200).json({ok:true, ...result, ts:new Date().toISOString()});
    } catch(e) {
      await recordCacheVerdict({ key: requestedKey, section: requestedSection, via: 'section', outcome: 'fail', error: e.message });
      await endRun('fail', { error: e.message });
      return res.status(500).json({ok:false, section:requestedSection, error:e.message});
    }
  }

  // Sectioned key WITHOUT &section= (what the vercel.json crons actually call):
  // fan out over every stale/missing section instead of falling into the legacy
  // path, which has no prompt for these keys and 500s with 'No prompt for key'.
  if(requestedKey && (requestedKey.includes('_dl_') || requestedKey.includes('_wdw_')) && VALID_KEYS.includes(requestedKey)) {
    try {
      const fanout = await buildAllSections(requestedKey, apiKey, { force });
      if (fanout.failed > 0) console.error('[cron-cache] FAILED SECTIONS:', JSON.stringify(fanout.errors));
      await endRun(fanout.failed > 0 ? 'fail' : 'ok', { fanout: { built: fanout.built, skipped: fanout.skipped, failed: fanout.failed } });
      return res.status(fanout.failed > 0 ? 500 : 200).json({ ok: fanout.failed === 0, fanout, ts: new Date().toISOString() });
    } catch(e) {
      await endRun('fail', { error: e.message });
      return res.status(500).json({ ok:false, key:requestedKey, error:e.message });
    }
  }

  const legacyKeys = requestedKey ? [requestedKey] : ['park_intel','dining_intel_dl','events_intel','park_hours_intel'];
  const results=[], errors=[];

  for(const k of legacyKeys) {
    if(!VALID_KEYS.includes(k)){errors.push({key:k,error:'Invalid key'});continue;}
    if(!LEGACY_PROMPTS[k]){errors.push({key:k,error:'No prompt for key'});continue;}
    if(!force && await isFresh(k)){results.push({key:k,skipped:true});await recordCacheVerdict({key:k, via:'legacy', outcome:'skipped-fresh'});continue;}
    // FORCE SEMANTICS (Claude msg 241): force=1 skips ONLY the
    // freshness gate above (plus the run cap -- the documented
    // manual-rebuild override). Every build guard still applies, and
    // the stored payload is NEVER deleted or cleared ahead of the
    // build: the builders validate before they write, so a
    // guard-rejected forced build leaves the last good payload
    // exactly as it was -- same bytes, same uploadedAt, no put to the
    // stored key -- and it remains the fallback and the carry-forward
    // reference. (The pre-241 handler deleted the stored blob here on
    // every forced run, for every legacy key: a rejected rebuild -- a
    // shrunken dining harvest, a truncated events reply, a
    // wrong-shaped hours map -- destroyed the last good payload it
    // was supposed to keep.)
    try {
      const blobUrl = await buildLegacy(k, apiKey);
      results.push({key:k, length:blobUrl.length||0});
    } catch(e) {
      if (force) {
        // Say what happened (msg 241): whoever pressed Run is told
        // plainly that the build was rejected and which build remains
        // live, and the verdict record carries the same fact for the
        // watchdog.
        const keptFrom = await lastGoodBuildDate(k);
        const keptMsg = keptFrom ? ('rejected; kept the last good build from ' + keptFrom) : 'rejected; no earlier build was stored';
        await recordCacheVerdict({key:k, via:'legacy', outcome:'fail', error:e.message, keptLastGoodFrom: keptFrom, note: keptMsg});
        errors.push({key:k, error:e.message, keptLastGoodFrom: keptFrom, message: keptMsg});
      } else {
        await recordCacheVerdict({key:k, via:'legacy', outcome:'fail', error:e.message});
        errors.push({key:k, error:e.message});
      }
    }
    if(legacyKeys.indexOf(k) < legacyKeys.length-1) {
      console.log('Waiting 65s before next cache build...');
      await sleep(65000);
    }
  }

  const anyFailed = errors.length > 0;
  if (anyFailed) console.error('[cron-cache] FAILED KEYS:', JSON.stringify(errors));
  await endRun(anyFailed ? 'fail' : 'ok', { keys: legacyKeys });
  return res.status(anyFailed ? 500 : 200).json({ok:!anyFailed,results,errors,ts:new Date().toISOString()});
};
