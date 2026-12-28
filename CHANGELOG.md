# Changelog

## 0.5.0-beta.3 (2026-12-28)

- The buttons at the bottom no longer float up over the page on an iPhone. They were pinned with `position: fixed`, which iOS 26 can misplace after scrolling or closing the keyboard. Now only the page between the header and the buttons scrolls, so they can't cover it.

## 0.5.0-beta.2 (2026-12-28)

- The existing-item section on the confirm screen is folded to one line, and opens by itself only when the app suspects a duplicate. Tap it to pick an item yourself.

## 0.5.0-beta.1 (2026-12-28)

- Add 0 to an existing item: its quantity and location stay as they are, and only its details change. For going through a container whose items are already counted but poorly described.
- When adding to an existing item, its name, notes, restock target, expiry, acquired date and price can be edited on the confirm screen. Manufacturer, part number and serial number read from the photo are added to the notes if the record lacks them; Claude's name and description are offered as buttons. Its thumbnail can be replaced.
- Pick the existing item yourself when Claude doesn't spot the match: the confirm screen lists what is recorded at the chosen location, and searches all items.
- Add item reads serial numbers, and puts them in the notes.
- Adding to an existing item changes its quantity last, so trying again after a failed step can't add it twice. If someone edited its name or notes in the meantime, the app shows the current details instead of overwriting them.

## 0.4.2 (2026-12-23)

- Fixes adding a second item: after **Capture next item**, the **Next: location** button did nothing until the app was closed and reopened. A new test captures two items in a row.

## 0.4.1 (2026-12-22)

- Housekeeping release; the app is unchanged from 0.4.0.

## 0.4.0 (2026-12-22)

Getting ready for the Signal K App Store.

- Stowage Management and the Advanced Maintenance Tracker are now both recommended rather than required. The app works with either one: without Stowage Management it opens on Add equipment, and with neither it says which to install.
- When the maintenance tracker isn't installed, the Add equipment tab says so and names the plugin.
- rclone, which finding manuals needs and the App Store can't install, is checked at startup. The Review manuals screen says when it's missing, with install steps and a **Check again** button, instead of failing at the end of the Drive sign-in. The settings page shows the version found, and the plugin status line says when it's missing. The README has a new "Finding manuals: what you need" section with install steps for Raspberry Pi OS, Docker, macOS and Windows.
- After **Start over**, the Add equipment tab still explains that equipment needs an admin login (it said "not reachable" before).
- Two Claude model settings instead of four: a **quick model** (default `claude-haiku-5-5`) for Add item and the first look at equipment, and a **careful model** (default `claude-opus-5-6`) for nameplate close-ups, finding manuals and drafting tasks. Saved settings are updated on the first start, and a model you chose is kept.
- A shorter settings page: it opens with the API key, the boat description and the consumable tag, and two checkboxes show the settings for finding manuals and the Claude models. Saved settings keep their names and values. Signal K servers before 2.32.0 can't hide settings, so they list them all.
- Maintenance tasks with an interval in running hours now save it in the tracker, on its own or with a calendar interval. Before, the hours were only noted in the description and an hours-only task couldn't be approved. You choose the equipment's hour meter from the Signal K paths on your boat, and the hours at its last service.
- Until Google Drive is connected, the **Review manuals** button reads **Set up finding manuals**. The note about sharing the staging folder now says when it's needed.
- Timings: how long each Claude call took, with its model, effort, tokens and version, is kept in `timings.json` in the plugin's data folder (the last 500 calls; no photos, names or answers). A **Timings** link on the main screen shows the typical time for each step, manual cards show how long searching and drafting took, and the confirm screen shows the whole wait and where it went.
- Add equipment is faster: the nameplate close-ups are read at the same time as the first look instead of after it, the first look no longer writes out the whole plate, and the inventory reloads while you take the photos. If the close-ups don't show the serial number clearly, the label is cut from the full-size photos and read again, as before. Close-ups are sent at up to 2,576 pixels (was 1,568).
- **Compare reading speed**, under "What Claude read on the plate", reads the same photos again at different effort levels, side by side.
- Longer answer limits, because newer models count their thinking toward them. A drafting answer that is cut off now says so, instead of reporting that the manuals have no maintenance.
- Every setting has a default, and the plugin starts with a minimal app object, as test harnesses use.
- Tests: `npm test` runs the unit tests with Node's built-in test runner (plugin lifecycle and access levels, routes, cleaning Claude's answers, Drive filing, drafting, the photo store, the Drive sign-in), and `npm run test:integration` checks a running server. They ship in the package.
- Claude's notes, task descriptions and quotes no longer stop mid-word when they are long; they end at a sentence or with "…". A PDF you add gets a clean title from its file name.
- Six screenshots, in the README and the App Store listing.
- Signal K plugin CI on every push, CHANGELOG.md, and README badges.

## 0.3.0 (2026-12-20)

- Read/Write users can add items and review manuals (Signal K server 2.31.0 or later, Stowage Management 1.4.1). Connecting Google Drive stays admin-only.
- The Add item / Add equipment switch always shows. When the maintenance tracker refuses the login (it accepts admins only), the Add equipment tab says that adding equipment needs an admin login and offers to sign in as another user.
- The location picker is a tree that starts collapsed, grouped by site when Stowage Management has several.
- A photo store for maintenance log notes: `POST /media` stores a JPEG, `GET /media/<sha256>.jpg` serves it.
- New app icon; MIT license; generic defaults (the boat description starts blank); requirements and costs in the README.

## 0.2.0 (2026-12-11)

- **Add equipment:** photograph a device and its nameplate; Claude reads brand, model and serial number (with a close-up read of the plate, across several photos for wrap-around labels) and creates an equipment record in the Advanced Maintenance Tracker, or adds ticked details to an existing one, or records it as a spare.
- **Finding manuals:** a web search for the manufacturer's documents, downloaded and checked to be real PDFs, filed with rclone in a Google Drive staging folder (loose for one, in a folder named for the equipment for two or more). Review manuals lets you confirm or reject each one, look for more with a note of what to find, or add a PDF yourself.
- **Drafting maintenance tasks:** once the manuals are checked, Claude reads them with citations and drafts tasks with the page and sentence each interval came from, for you to approve, edit or reject. Approved tasks are created in the tracker; existing tasks are never changed.
- Add item: hints tied to the fields Claude is unsure of, photo guidance, up to four photos at once, and fresh inventory reads so a stale list can't overwrite a quantity.

## 0.1.1 (2026-12-04)

- Fixes identification with current Claude models, which reject a forced tool choice.
- The location screen's button reads "Pick a location" until one is chosen.

## 0.1.0 (2026-12-04)

- First version: photograph a part, pick a location, confirm what Claude identified (name, part number, tags, consumable details, duplicate check, maintenance task links) and save it to Stowage Management.
