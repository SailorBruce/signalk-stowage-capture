# Stowage Capture for Signal K

[![npm version](https://img.shields.io/npm/v/signalk-stowage-capture.svg)](https://www.npmjs.com/package/signalk-stowage-capture)
[![SignalK Plugin CI](https://github.com/SailorBruce/signalk-stowage-capture/actions/workflows/plugin-ci.yml/badge.svg)](https://github.com/SailorBruce/signalk-stowage-capture/actions/workflows/plugin-ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Point your phone at a spare part or a piece of equipment aboard, and Claude does the typing.

- **Add item:** photograph a spare part, consumable or supply, say where it's being stowed, confirm the details, and it lands in [Stowage Management](https://www.npmjs.com/package/signalk-stowage-mgmt), with tags, a restock target and links to the [maintenance tasks](https://www.npmjs.com/package/signalk-advanced-maintenance-tracker) that use it.
- **Add equipment:** photograph a device and its nameplate, and Claude reads the brand, model and serial number into an equipment record in the [Advanced Maintenance Tracker](https://www.npmjs.com/package/signalk-advanced-maintenance-tracker). Optionally it finds the manuals, files them in your Google Drive for checking, and drafts a maintenance schedule from them for you to approve.

Each feature needs its companion plugin; install either or both. It runs on your Signal K server and works in any phone browser. You need your own [Anthropic API key](https://console.anthropic.com/) for the photo reading (or you can type everything yourself).

## Warning
This is nothing more than the output of a bunch of prompts. It was not rigorously designed and may not work well in your environment. 

## Screenshots

**1. Photograph the equipment.** The whole unit, then its nameplate.

![Photograph the equipment](public/assets/screenshots/01-photograph-equipment.png)

**2. Check what Claude read.** Brand, model and serial number come from the nameplate. Anything Claude is unsure of is flagged next to its field.

![Check what Claude read](public/assets/screenshots/02-confirm-equipment.png)

**3. Fill in the rest.** Add the dates and check the description, then add it to the Maintenance Tracker.

![Fill in the rest](public/assets/screenshots/03-equipment-details.png)

**4. Review the maintenance tasks.** Tasks drafted from the manuals. Approve, edit or reject each one.

![Review the maintenance tasks](public/assets/screenshots/04-review-maintenance-tasks.png)

**5. Check the manuals.** Each document found or added is filed in Google Drive and marked right or wrong by you.

![Check the manuals](public/assets/screenshots/05-review-manuals.png)

**6. Add a spare part.** Add item works the same way: a photo, a stowage location, then a check of the details.

![Add a spare part](public/assets/screenshots/06-confirm-item.png)

## Flow

Both Add item and Add equipment show photo guidance: first the whole item or unit, then a close-up of its label, part number or nameplate.

1. **Photo.** Take 1–4 shots (the part plus a label close-up works best) and add an optional hint, e.g. "box of 3, expires 2028". Claude identifies the item in the background.
2. **Location (required).** Browse your stowage spaces and containers in a tree that starts collapsed (tap ▸ to open a branch, ▾ to close it; tap the name to pick it), search them, or tap a quick pick. A collapsed branch holding the picked location is highlighted. With Stowage Management's multiple sites turned on, the tree is grouped by site, and a new top-level space asks which site it belongs to. Quick picks are your recent locations plus ✨ Claude's suggestion, based on where similar items already live. You can create a new container or space from this screen.
3. **Confirm.** Every field is editable:
   - Name, quantity, and notes (manufacturer, part number, serial number, description).
   - **Tags (stowage categories).** Matching existing tags come pre-selected. Up to two suggested new tags are shown dashed, and they are only created if you tick them.
   - **Consumable.** Adds the *Consumable* tag, a restock target (`target_quantity`, which drives stowage-mgmt's low-stock alerts) and an expiry date.
   - Acquired date and price paid. Both are optional.
   - **Maintenance tasks that use it.** Each task gets a quantity per service, which feeds the tracker's stock badges and the stock reduction when a task is completed.
   - **Existing items.** If Claude finds the same part in the inventory, or you open **Already in the inventory?** and pick an item yourself (the list starts with what is recorded at the chosen location), you can add to that item instead of creating a new one. **Add 0** when it is already counted: its quantity and location stay, and you fill in what the record lacks, such as a better name, notes, part or serial number, dates and photo.
4. **Save.** This creates the item and sets a square thumbnail. You can also store the full-size photo(s) as attachments. Then it links the maintenance tasks you ticked.

Without an API key everything still works; you type the details yourself.

## Add equipment

The photo screen has an **Add item / Add equipment** switch. Add equipment reads the device's nameplate and creates an equipment record in the tracker:

1. Photograph the whole unit, then a close-up of its nameplate (the screen shows both steps). The photos are used only to read the plate and are not kept.
   Two reads run at the same time: the quick model looks at all the photos (what it is, where the label is, whether you already have it), while the careful model transcribes the plate from your close-ups, all in one call, so a label wrapped round a cylinder can be spread over several. If those don't show the serial number clearly, the label is cut from the full-size photos and read again. Dates written on the unit, such as an install date in marker pen, fill the install date. The confirm screen shows how long it took. If the serial number still isn't read, the confirm screen says so and offers a retake.
2. Confirm brand, model, serial number, dates, description and tags.
3. If the equipment looks like an existing record, choose: **Add as new equipment**, **Add details to the existing record** (only the changes you tick; blank fields start ticked, changes start unticked, a new description is added after the old one), or **Put it in inventory as a spare** (opens Add item with the details filled in).

New records are created without a slug, so the tracker picks a unique one and can never overwrite an existing record. Both reads use the Anthropic API's structured outputs, with a plain JSON prompt as a fallback if the model refuses that parameter.

### Finding manuals

With **Find manuals** on, saving the equipment starts a background search on the server: Claude (the careful model) uses Anthropic's web search tool to find the manufacturer's PDFs. The server downloads each candidate itself and keeps it only if it really is a PDF (login and product pages are skipped, with the reason shown), then files it in a Google Drive staging folder: one document loose, two or more in a folder named for the equipment ("Brand Model - Owner's manual.pdf"). When a card that started with one document gets another (from Look for more manuals or Add a PDF), the first one moves into the folder too. Drive keeps its link. Cards filed by earlier test versions with loose documents are tidied the same way when the plugin starts; a file you have already moved out of the staging folder is left where it is. Results appear under **Review manuals**, where each document has **Manual looks right** or **Wrong file** (moves the server's copy to the Drive trash). You can also add a PDF yourself, for manuals behind a login. Once every document on a card is marked right or wrong, drafting starts (see below).

**Look for more manuals** searches again for the same equipment. Type what to look for, such as a manual the others refer to. The search is told which documents the card already has, so it skips them. When drafting finds that the manuals refer to a document that isn't on the card, the card names it and fills it in as the suggestion. New finds join the card; once they're checked, drafting runs again and doesn't offer tasks you already approved or rejected.

### Drafting maintenance tasks

The server downloads each confirmed manual from Drive, uploads it to Anthropic's Files API once (the file ID is kept for redrafts), and asks Claude (the careful model) to list the recurring maintenance with citations turned on. Each draft shows its interval, the manual page and the sentence the interval came from, and any matching inventory parts. Drafts that look like an existing tracker task are flagged. The app sends the tracker's task list, the inventory and the boat's hour meters with the request, because the server can't read them itself.

On the card: set **Last serviced** (it starts from the equipment's purchase or install date; blank means the first service is due one interval from today), then **Approve**, **Edit** (name, calendar and running-hours intervals, description, then save and approve) or **Reject** each draft, or **Approve all remaining** for the unflagged ones. Approving creates a new task in the tracker with your session: linked to the equipment, without a slug (so the tracker picks a unique one and nothing existing is changed), with the parts as consumables and a description that starts "Source: manual." with the document and page. Rejected drafts aren't offered again by **Draft again**. Cards whose manuals were confirmed before drafting existed get a **Draft maintenance tasks** button.

**Running hours.** When a manual gives an interval in running hours, it is saved in the tracker as a runtime interval, on its own or with a calendar interval (whichever comes first). The card then asks two more things:

- **Hour meter:** the Signal K path that counts this equipment's hours. The list has every path ending in `runTime` and any the tracker's tasks already use.
- **Hours at last service:** where the countdown starts. If Last serviced is blank or today, leaving this blank uses the meter's reading now.

With no hour meter the interval is still saved, but the task won't come due by hours until you set its runtime path in the tracker.

Cards are kept in `pending-equipment.json` in the plugin's data folder; a finished card is removed after 30 days.

### Finding manuals: what you need

Finding manuals is optional; Add item, Add equipment and everything else work without it. It needs three things the App Store can't install for you:

1. **[rclone](https://rclone.org) on the Signal K server.** rclone is a separate program that copies files to Google Drive. Install it as below, then check under *Server → Plugin Config → Stowage Capture*: tick **Show settings for finding manuals**, and the **rclone command** setting says which version was found, and the plugin status line says "Finding manuals needs rclone" until it is. The app's **Set up finding manuals** screen also says so, with a **Check again** button.
2. **rclone on a computer with a browser** (your laptop), for the one-time Google sign-in.
3. **A Google account and a Google sign-in client of your own** (see [Connecting Google Drive](#connecting-google-drive)).

**Raspberry Pi OS, Debian or Ubuntu** (Signal K installed directly):

```sh
sudo -v ; curl https://rclone.org/install.sh | sudo bash
rclone version
```

Use rclone's install script rather than `apt install rclone`: the Debian package is years behind (1.60 in Debian 12).

**Docker** (the official `signalk/signalk-server` image): the image doesn't include rclone. Put rclone's single-file Linux program in the Signal K data volume, so it survives container updates. On the Docker host, with your container's name in place of `signalk`, and `linux-amd64` instead of `linux-arm64` on an Intel or AMD machine:

```sh
curl -fsSLO https://downloads.rclone.org/rclone-current-linux-arm64.zip
unzip -j rclone-current-linux-arm64.zip '*/rclone' -d rclone-bin
docker exec signalk mkdir -p /home/node/.signalk/bin
docker cp rclone-bin/rclone signalk:/home/node/.signalk/bin/rclone
docker exec -u root signalk chown node:node /home/node/.signalk/bin/rclone
docker exec signalk /home/node/.signalk/bin/rclone version
```

Then set **rclone command** to `/home/node/.signalk/bin/rclone` in the plugin settings, under **Show settings for finding manuals**. (`linux-arm64` is right for a Raspberry Pi 4 or 5 with a 64-bit OS, and for Docker Desktop on an Apple silicon Mac.)

**macOS:** `brew install rclone`. **Windows:** `winget install Rclone.Rclone`.

If rclone is installed somewhere that isn't on the server's `PATH`, give its full path in **rclone command**.

### Connecting Google Drive

Manuals are filed with rclone on the server (see [what you need](#finding-manuals-what-you-need)).

**First, a Google sign-in client of your own.** rclone's shared Google client is rate-limited ("This app has reached its sign-in rate limit") and is being retired during 2026, so the plugin uses your own:

1. In the Google Cloud console, in a project of yours, enable the **Google Drive API**.
2. Set the OAuth consent screen's user type to **Internal** if you have Google Workspace. Otherwise choose **External** and then **Publish app**: an unpublished (Testing) app's sign-in expires after 7 days. `drive.file` is a non-sensitive permission, so publishing needs no Google review.
3. Create an OAuth client of type **Desktop app**.
4. Paste its client ID and secret into the plugin settings (tick **Show settings for finding manuals**, then **Google OAuth client ID** and **secret**).

**Then connect once**, from **Set up finding manuals** on the Add equipment tab (the button becomes **Review manuals** once Drive is connected):

1. On a computer with a browser and rclone (for example `brew install rclone` on a Mac), run the command the app shows. It asks for the client secret at a hidden prompt (`printf` and `read -rs`, which work in both zsh and bash), so the secret isn't shown or saved in shell history, then runs `rclone authorize drive <client id> "$CS" --drive-scope drive.file`.
2. Sign in with the Google account that should own the files and allow access.
3. Paste what rclone prints between `--->` and `<---End paste` (or all of its output) into the app and tap **Connect**.

The plugin saves the token and creates the staging folder (default `advanced-maintenance-tracker-staging`) at the top of that account's My Drive. Share that folder with your own account to move checked manuals where you keep them.

**Sign in on the server instead** runs the same sign-in on the server: open the Google link, allow access, then paste the address of the `127.0.0.1:53682` page that fails to load. This needs port 53682 free on the server; if another program holds it (for example a container that publishes it), use the computer method above.

Once connected, the port isn't used again. The connection lasts until you disconnect or revoke it; because Google retires a sign-in that goes unused for about six months, the plugin touches the folder if nothing has used the connection for a week.

rclone uses the `drive.file` permission, so the server can only see files and folders it created. The token, with your client ID and secret (needed to refresh it), is saved in `rclone.conf` in the plugin's data folder (mode 600).

The sign-in code is adapted from [signalk-backup-server](https://github.com/dirkwa/signalk-backup-server) 0.7.1, Apache License 2.0; see `plugin/drive.js` and `LICENSE-signalk-backup-server`.


## Requirements

- **Signal K server** 2.31.0 or later for non-admin users (older servers work with an admin login).
- At least one of the two companion plugins, both recommended in the App Store:
  - **[signalk-stowage-mgmt](https://www.npmjs.com/package/signalk-stowage-mgmt)** for Add item: items are saved there. 1.4.1 or later lets Read/Write users in. Without it, the app opens on Add equipment.
  - **[signalk-advanced-maintenance-tracker](https://www.npmjs.com/package/signalk-advanced-maintenance-tracker)** for Add equipment, manuals and maintenance task links. Without it, Add item still works and task links are skipped.
  - With neither, the app says which to install.
- **An Anthropic API key**, optional: without one you type the details yourself.
- **rclone** on the server and a Google account, optional: only for finding and filing manuals. The App Store can't install rclone; see [Finding manuals: what you need](#finding-manuals-what-you-need).

## Costs

Identification, nameplate reading, manual searches (including Anthropic's per-search web search charge) and task drafting are billed to the API key in the plugin settings. Every user who can capture items, including Read/Write users, uses that key. Set a monthly spend limit in the Anthropic Console, and choose cheaper models in the settings if you want.

## Install

From the Signal K Admin UI: **Appstore → Available**, search for *Stowage Capture* and install. Its page recommends Stowage Management and the Advanced Maintenance Tracker; install the ones you want. Restart Signal K when asked.

### From a tarball (for testing a build)

```sh
# after copying the tarball to /tmp on the server (scp keeps the source file's
# permissions, so let root place it with the right owner):
sudo install -d -o signalk -g signalk -m 755 /home/signalk/.signalk/local-plugins
sudo install -o signalk -g signalk -m 644 /tmp/signalk-stowage-capture-<version>.tgz /home/signalk/.signalk/local-plugins/
sudo su signalk -s /bin/bash -c 'cd ~/.signalk && npm install ./local-plugins/signalk-stowage-capture-<version>.tgz'
sudo systemctl restart signalk
```

Keep the tarball in `local-plugins`: npm records its path, and later App Store installs fail if it's gone.

Then enable **Stowage Capture** under *Server → Plugin Config*. The app is at `http://<server>:3000/signalk-stowage-capture/`. On a phone, add it to your home screen.

## Settings

The settings page opens with the first three settings below. Two checkboxes show the rest: **Show settings for finding manuals** and **Show Claude model settings**. They only show and hide: a hidden setting keeps its value and stays in use. Signal K servers before 2.32.0 can't hide settings, so they list them all.

| Setting | Purpose |
| --- | --- |
| Anthropic API key | Used server-side only to identify photos. Masked in the admin UI. |
| About the boat | Optional, blank by default. A line describing the boat and its main equipment, so Claude knows which engine or system a part belongs to. |
| Consumable tag name | Default `Consumable`. Created on first use. |
| Google OAuth client ID and secret | Your own Desktop app client (see Connecting Google Drive). Blank uses rclone's shared client, which Google often rate-limits. |
| rclone command | Default `rclone`. Only for finding manuals; the settings page shows the version found. Give a full path if rclone isn't on the server's `PATH`, e.g. `/home/node/.signalk/bin/rclone` in Docker. |
| Google Drive staging folder | Default `advanced-maintenance-tracker-staging`, created by the server in the signed-in account's My Drive. |
| Most documents per piece of equipment | Default 4. |
| Most web searches per manual search | Default 5. Each search is billed by Anthropic. |
| Quick model | Default `claude-haiku-5-5`. Add item, and the first look at equipment photos. |
| Careful model | Default `claude-opus-5-6`. Nameplate close-ups, finding manuals, drafting maintenance tasks. |

### Which Claude model does what

- The **quick model** reads everyday photos, where you check the answer on screen before saving.
- The **careful model** does the work that runs once per piece of equipment, where a mistake is harder to spot: a wrong serial number, the wrong manual, a wrong service interval.

Any current Claude model name works in either setting. Settings from before 0.4.0, which had four models, are updated the first time the plugin starts: a model you chose for Add item, nameplates or drafting is kept.

### How long it takes

**Timings**, at the bottom of the main screen, shows the typical time and tokens for each step, model and effort level. The figures come from `timings.json` in the plugin's data folder, which holds the last 500 calls and no photos, names or answers. To see whether a faster setting reads your nameplates as well, open **What Claude read on the plate** on the confirm screen and tap **Compare reading speed**.

### Where the API key lives

The key is **never in this repository**. Signal K stores plugin settings in `~/.signalk/plugin-config-data/signalk-stowage-capture.json` on the server, outside the plugin's folder. Alternatively, leave the setting blank and set `ANTHROPIC_API_KEY` in the Signal K service's environment, e.g. a systemd drop-in with `Environment=ANTHROPIC_API_KEY=…`. The key is sent only from the server to `api.anthropic.com`; it never reaches the phone. `.gitignore` excludes `.env*` and `plugin-config-data/` as a backstop.

## What gets sent to Claude

For each identification, the plugin sends:
- the photos, downscaled to 1568 px on the long edge
- your hint
- your category names
- location paths
- item names with their locations, for duplicate and location suggestions
- active maintenance task names with their linked parts

For Add equipment and manuals, it also sends:
- nameplate close-ups cut from the photos
- equipment names, brands and models in the tracker, for duplicate checks
- the new equipment's brand, model and serial number, to search the web for manuals (Anthropic runs the searches)
- the confirmed manual PDFs, uploaded to Anthropic's Files API once each, to draft tasks
- existing task names and stowage item names, so drafts can flag similar tasks and link parts

Anthropic keeps requests to `claude-opus-5-6` for 30 days. An Anthropic organization with zero data retention gets an error from that model unless it is eligible; it can choose another careful model, such as `claude-opus-5-5`. See [Anthropic's data retention page](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention).

Anything the model references that doesn't exist (a tag, task, location or item) is dropped before the phone sees it. It is also told never to guess a part number.

## How it talks to the other plugins

The webapp calls stowage-mgmt (`/plugins/signalk-stowage-mgmt`) and the tracker (`/plugins/signalk-advanced-maintenance-tracker/api`) directly, same-origin, using your Signal K login. That's the same way their own webapps work, so this plugin holds no credentials for them.

### Who can use it

Like signalk-stowage-mgmt 1.4.1, this plugin's routes take Signal K's access levels (Signal K server 2.31.0 or later): a Read/Write user can capture items and review manuals, and connecting or disconnecting Google Drive stays admin-only. The maintenance tracker's routes are admin-only, so for a non-admin user the app skips linking maintenance tasks, and the Add equipment tab says that adding equipment needs an admin login, with a button to sign in as another user. The identify request uses a vendor content type so Signal K's small upstream JSON body limit doesn't reject multi-MB photo payloads.

## Not yet supported

- Offline queueing
- Barcode or QR scanning
- Adding stock to a split item at a location where it has no placement. Create a separate item, or split it in Stowage Management first.

## Development and tests

The plugin has no dependencies. The tests use Node's built-in test runner and need no network:

```sh
npm test                    # unit tests: plugin lifecycle, routes, answer cleaning, Drive filing, drafting, photo store
SIGNALK_URL=http://localhost:3000 npm run test:integration   # against a running server with the plugin enabled
```

Every push runs Signal K's [plugin CI](https://github.com/SignalK/signalk-server/blob/master/.github/workflows/plugin-ci.yml) on Linux x64 and arm64, including an install into a real Signal K server. See [CHANGELOG.md](CHANGELOG.md) for what changed in each version.

## Contributing

Issues and pull requests are welcome at [github.com/SailorBruce/signalk-stowage-capture](https://github.com/SailorBruce/signalk-stowage-capture/issues).

## Icon

The app icon is adapted from [signalk-stowage-mgmt](https://github.com/BoatHacks/signalk-stowage-mgmt)'s icon (MIT License, Copyright (c) 2026 Tobias Rosenstock), with the parcel swapped for a teal camera, the squirrel facing left, and viewfinder corners.

## License

MIT, see `LICENSE`. `plugin/drive.js` contains code adapted from signalk-backup-server under the Apache License 2.0, see `LICENSE-signalk-backup-server`.
