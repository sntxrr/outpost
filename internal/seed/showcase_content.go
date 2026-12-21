package seed

import (
	"fmt"
	"strings"
	"time"
)

// showcaseKyotoCSV builds the four-day Kyoto walking itinerary CSV with dates
// anchored to Monday–Thursday of the week following anchor's week.
func showcaseKyotoCSV(anchor time.Time) string {
	anchorDay := time.Date(anchor.Year(), anchor.Month(), anchor.Day(), 0, 0, 0, 0, anchor.Location())
	nextWeekMonday := anchorDay.AddDate(0, 0, -int(anchorDay.Weekday())+8)
	d := func(offset int) string {
		return nextWeekMonday.AddDate(0, 0, offset).Format(time.DateOnly)
	}
	return fmt.Sprintf(
		"Day,Date,Neighborhood,Morning,Afternoon,Dinner\n"+
			"Mon,%s,Higashiyama,Kiyomizu-dera,Ninenzaka & Yasaka,Monk\n"+
			"Tue,%s,Arashiyama,Bamboo Grove,Tenryu-ji Garden,Gion Duck Noodles\n"+
			"Wed,%s,Nara,Todai-ji Hall,Kasuga Taisha,Kichi Kichi\n"+
			"Thu,%s,Philosopher's Path,Ginkaku-ji,Nanzen-ji,Pontocho Alley\n",
		d(0), d(1), d(2), d(3),
	)
}

const showcaseFlightConfirmation = "Booking Ref: KA418-LIN\n" +
	"Route: SEA -> KIX (Direct)\n" +
	"Passengers: Maya Lin, Sam Lin, Leo Lin\n" +
	"Seats: 14A, 14B, 14C\n"

const showcaseTransitNotes = "# Kyoto Transit Notes\n\n" +
	"- Add ICOCA cards to Apple Wallet before departure.\n" +
	"- Haruka Express from Kansai Airport (KIX) to Kyoto Station: ~75 min.\n"

const showcaseQ4BudgetCSV = "Category,Planned,Actual,Notes\n" +
	"Utilities,420,398,Autumn electric + gas\n" +
	"Groceries,1100,1045,Farmers market + pantry\n" +
	"Travel,2600,2480,Kyoto flights and guesthouse\n" +
	"Home,850,790,Cedar shed timber deposit\n"

const showcaseCedarDimensions = "# Cedar Shed Dimensions (8x10)\n\n" +
	"- Footprint: 8 ft x 10 ft along the north fence setback\n" +
	"- Framing: 2x4 pressure-treated sill plates, 16 in on center\n" +
	"- Siding: Western red cedar tongue-and-groove from Oak Studio Timber\n" +
	"- Roof: Standing-seam dark bronze, 4:12 pitch\n"

const showcaseEmergencyContactsCard = "Lin Household Emergency Contacts\n\n" +
	"Pediatrician: Dr. Elena Vasquez — (503) 555-0118\n" +
	"Dentist: Dr. Priya Nair (Pine Creek Dental) — (503) 555-0183\n" +
	"Plumber: Owen Murphy (Cascadia Plumbing) — (503) 555-0162\n" +
	"Neighbor: Elena Rostova — (503) 555-0129\n"

const showcaseTrashedShedSketch = "Cedar Shed Sketch v1 (superseded by 8x10 dimensions)\n\n" +
	"Early 6x8 layout before moving to the north fence setback.\n"

const showcaseTrashedOldShedNote = `---
title: Old Shed Notes
tags:
  - projects
status: archived
---

# Old Shed Notes

Superseded rough notes from the initial 6×8 shed idea before finalizing [[Garden Shed Plans]].
`

// Clean 1200x800 static SVG depicting Yasaka Pagoda at Higashiyama sunset in Kyoto.
const showcaseHigashiyamaSVG = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800" role="img" aria-label="Higashiyama Sunset — Kyoto, November">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#f7d6b5"/>
      <stop offset="55%" stop-color="#f5b991"/>
      <stop offset="100%" stop-color="#e99a74"/>
    </linearGradient>
    <radialGradient id="sunGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#fff8e8" stop-opacity="1"/>
      <stop offset="75%" stop-color="#fff0d4" stop-opacity="0.95"/>
      <stop offset="100%" stop-color="#fde3be" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="1200" height="800" fill="url(#sky)"/>
  <circle cx="885" cy="240" r="108" fill="url(#sunGlow)"/>
  <circle cx="885" cy="240" r="94" fill="#fff6e2"/>
  <path d="M0 510 Q240 410 520 465 T1010 495 Q1115 470 1200 430 L1200 800 L0 800 Z" fill="#7d6e78"/>
  <path d="M0 580 Q280 510 590 545 T1200 545 L1200 800 L0 800 Z" fill="#324a3e"/>
  <g fill="#1c2733">
    <rect x="323" y="216" width="6" height="46" rx="2"/>
    <polygon points="326,256 280,288 372,288"/>
    <rect x="296" y="288" width="60" height="32"/>
    <polygon points="326,310 272,340 380,340"/>
    <rect x="292" y="340" width="68" height="34"/>
    <polygon points="326,364 264,396 388,396"/>
    <rect x="288" y="396" width="76" height="36"/>
    <polygon points="326,422 254,456 398,456"/>
    <rect x="282" y="456" width="88" height="40"/>
    <polygon points="326,486 244,524 408,524"/>
    <rect x="274" y="524" width="104" height="88"/>
  </g>
  <circle cx="155" cy="655" r="128" fill="#b43b24" fill-opacity="0.88"/>
  <circle cx="225" cy="705" r="96" fill="#d95b0f" fill-opacity="0.88"/>
  <circle cx="1055" cy="655" r="136" fill="#b03628" fill-opacity="0.85"/>
  <circle cx="965" cy="712" r="96" fill="#cf5f1b" fill-opacity="0.85"/>
  <rect x="0" y="726" width="1200" height="74" fill="#182026" fill-opacity="0.88"/>
  <text x="64" y="772" fill="#f5f5f4" font-family="system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" font-size="26" font-weight="500">Higashiyama Sunset — Kyoto, November</text>
</svg>
`

const showcaseScratchpadContent = `# Quick notes

- **Philosopher's Path guesthouse** — early bag drop confirmed for 10:30 AM
- Check **ICOCA** card balance on both phones before Kansai arrival
- Dinner shortlist near Higashiyama:
  - Monk (reserve counter seats)
  - Gion Duck Noodles
- Call Marcus about Friday cedar drop-off window
`

const showcaseTaskKyotoBagDescription = "## Bag drop-off notes\n\n" +
	"Confirm early 10:30 AM bag drop-off near Philosopher's Path and save the front-door keypad code offline.\n\n" +
	"- [x] Verify check-in window with Kenji\n" +
	"- [ ] Cross-check train times in [[Kyoto Autumn Trip]] and [[Packing Checklist]]\n" +
	"- [ ] Pair pickup with [[T-01]] at Terminal 1"

const showcaseTaskReturnShuttleDescription = "Double-check Haruka Express departures in [[Kyoto Autumn Trip]] and coordinate luggage seats with [[T-08]]."

const showcaseTaskWalkthroughDescription = "Bring full-size plots for [[Garden Shed Plans]] and review skylight notes with David."

type showcaseNoteDef struct {
	folder   string
	filename string
	content  string
	pinned   bool
	key      string
}

func showcaseNotes(anchor time.Time) []showcaseNoteDef {
	dailyFilename := anchor.Format(time.DateOnly) + ".md"
	dailyHeading := anchor.Format("Monday, Jan 2")

	return []showcaseNoteDef{
		{
			folder:   "Travel",
			filename: "Kyoto Autumn Trip.md",
			pinned:   true,
			key:      "kyoto_trip",
			content: `---
title: Kyoto Autumn Trip
tags:
  - travel/kyoto
status: planning
location: Kyoto, Japan
---

# Kyoto Autumn Trip

A week in Kyoto and Nara with Sam and Leo in late November. Keeping flights, transit notes, and neighborhood walks in one place.

> [!note] Rail pass note
> Skip the nationwide JR Pass for this loop — individual Shinkansen tickets plus ICOCA cards on our phones come out cheaper.

## Packing & Prep

- [x] Book direct flights into Kansai (KIX)
- [x] Reserve guesthouse near Philosopher's Path
- [ ] Order pocket Wi-Fi for pickup at Terminal 1
- [ ] Download offline maps and confirm [[Packing Checklist]]

## Rough Itinerary

| Day | Neighborhood | Highlight |
| --- | --- | --- |
| Mon | Higashiyama | Kiyomizu-dera & Ninenzaka |
| Tue | Arashiyama | Bamboo grove & Tenryu-ji |
| Wed | Nara | Todai-ji Hall & Kasuga Taisha |

Tags: #travel/kyoto
`,
		},
		{
			folder:   "Travel",
			filename: "Packing Checklist.md",
			content: `---
title: Packing Checklist
tags:
  - travel/kyoto
status: active
---

# Packing Checklist

Light carry-on setup for cool autumn mornings and long temple walks in Kyoto and Nara.

## Essentials

- [x] Passports and Kansai flight confirmation
- [x] Slip-on walking shoes for temple entrances
- [ ] Compact rain shells and packable merino layers
- [ ] USB-C power bank and folding travel adapter

See [[Kyoto Autumn Trip]] and [[Restaurant Shortlist]] for day-by-day plans.
`,
		},
		{
			folder:   "Travel",
			filename: "Restaurant Shortlist.md",
			content: `---
title: Restaurant Shortlist
tags:
  - travel/kyoto
status: active
---

# Restaurant Shortlist

Bookmarked spots from friends who visited Kyoto in autumn.

- **Monk** (Philosopher's Path) — wood-fired seasonal vegetables; reserve counter seats early
- **Gion Duck Noodles** (Higashiyama) — quick lunch stop after Yasaka Pagoda
- **Weekenders Coffee** (Tominokoji) — tucked behind a small parking lot, great espresso
- **Nakatanidou** (Nara) — fresh yomogi mochi on the walk back to Kintetsu-Nara Station

Linked from [[Kyoto Autumn Trip]].
`,
		},
		{
			folder:   "Projects",
			filename: "Home Server Upgrade.md",
			content: `---
title: Home Server Upgrade
tags:
  - projects
status: active
---

# Home Server Upgrade

Moving the household services onto a quiet fanless mini PC with mirrored NVMe storage and nightly encrypted backups.

- [x] Verify Outpost WAL backup and restore drill
- [x] Label UPS battery outlets and Ethernet runs
- [ ] Schedule monthly SMART health alerts
`,
		},
		{
			folder:   "Projects",
			filename: "Garden Shed Plans.md",
			key:      "garden_shed",
			content: `---
title: Garden Shed Plans
tags:
  - projects
  - home
status: active
---

# Garden Shed Plans

8×10 cedar shed along the north fence for bikes, garden tools, and winter storage.

- Concrete deck blocks leveled on compacted gravel pad
- Western red cedar bevel siding quoted by Marcus Chen at Oak Studio Timber
- Double carriage doors on the south wall plus clerestory transom windows

Filed under #projects #home.
`,
		},
		{
			folder:   "Home",
			filename: "Monthly Maintenance.md",
			content: `---
title: Monthly Maintenance
tags:
  - home
status: active
---

# Monthly Maintenance

Quick first-Sunday routine around the house before things pile up.

- [ ] Rinse range hood filter and check furnace MERV-11 filter
- [ ] Flush exterior hose bibbs before freezing nights
- [ ] Test smoke and carbon monoxide alarms
- [ ] Check compost moisture and gutter downspouts
`,
		},
		{
			folder:   "Home",
			filename: "Emergency Contacts.md",
			content: `---
title: Emergency Contacts
tags:
  - home
status: reference
---

# Emergency Contacts

Plumber, electrician, pediatrician, and neighbors in one quick reference sheet.

- **Plumber**: Owen Murphy, Cascadia Plumbing — (503) 555-0162
- **Dentist**: Dr. Priya Nair, Pine Creek Dental — (503) 555-0183
- **Neighbor**: Elena Rostova — (503) 555-0129
- **Family**: Grace Lin — (503) 555-0151
`,
		},
		{
			folder:   "Daily",
			filename: dailyFilename,
			content: fmt.Sprintf(`---
title: %s
tags:
  - daily
---

# %s

%s

- Dental cleaning with Dr. Nair at 10:00 AM
- Confirm Kyoto guesthouse luggage drop-off with Sam before 3:00 PM (#travel/kyoto)
- Leo soccer practice at 4:30 PM — bring rain jacket and extra water (#daily)
`, strings.TrimSuffix(dailyFilename, ".md"), strings.TrimSuffix(dailyFilename, ".md"), dailyHeading),
		},
		{
			folder:   "Recipes",
			filename: "Sourdough Focaccia.md",
			content: `---
title: Sourdough Focaccia
tags:
  - recipes
---

# Sourdough Focaccia

Overnight cold proof with rosemary, flaky sea salt, and plenty of olive oil.

- 500 g bread flour, 400 g warm water (80% hydration)
- 100 g active levain, 10 g fine sea salt, 35 g olive oil
- Four coil folds over 2 hours, refrigerate overnight, dimple and bake at 450°F for 22 minutes
`,
		},
		{
			folder:   "Recipes",
			filename: "Autumn Miso Soup.md",
			content: `---
title: Autumn Miso Soup
tags:
  - recipes
---

# Autumn Miso Soup

Kombu dashi, roasted kabocha squash, shiitake mushrooms, and white miso finished off the heat.

- Steep kombu in cold water for 30 minutes, bring just below a simmer, remove kombu
- Simmer sliced shiitake and roasted kabocha cubes for 6 minutes
- Whisk in 3 tbsp shiro miso off the heat and top with thinly sliced scallions
`,
		},
		{
			folder:   "Templates",
			filename: "Meeting Notes.md",
			content: `---
tags:
  - templates
---

# {{title}}

Date: {{date}} at {{time}}

## Attendees

- 

## Agenda

- 

## Action Items

- [ ] 
`,
		},
		{
			folder:   "Templates",
			filename: "Trip Plan.md",
			content: `---
tags:
  - templates
  - travel
---

# {{title}}

Planned: {{date}}

## Flights & Lodging

- 

## Daily Itinerary

| Day | Neighborhood | Notes |
| --- | --- | --- |
| Day 1 |  |  |

## Packing Checklist

- [ ] Passports & travel insurance
- [ ] Chargers & adapters
`,
		},
	}
}
