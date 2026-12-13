# signalk-stowage-capture

Photograph a spare part, consumable or supply on your phone, say where it's being stowed, confirm the details, and it lands in [signalk-stowage-mgmt](https://www.npmjs.com/package/signalk-stowage-mgmt). It can optionally be linked to the [signalk-advanced-maintenance-tracker](https://www.npmjs.com/package/signalk-advanced-maintenance-tracker) tasks that use it.

## Flow

Both Add item and Add equipment show photo guidance: first the whole item or unit, then a close-up of its label, part number or nameplate.

1. **Photo.** Take 1–4 shots (the part plus a label close-up works best) and add an optional hint, e.g. "box of 3, expires 2028". Claude identifies the item in the background.
2. **Location (required).** Browse your stowage spaces and containers in a tree that starts collapsed (tap ▸ to open a branch, ▾ to close it; tap the name to pick it), search them, or tap a quick pick. A collapsed branch holding the picked location is highlighted. With Stowage Management's multiple sites turned on, the tree is grouped by site, and a new top-level space asks which site it belongs to. Quick picks are your recent locations plus ✨ Claude's suggestion, based on where similar items already live. You can create a new container or space from this screen.
3. **Confirm.** Every field is editable:
   - Name, quantity, and notes (manufacturer, part number, description).
   - **Tags (stowage categories).** Matching existing tags come pre-selected. Up to two suggested new tags are shown dashed, and they are only created if you tick them.
   - **Consumable.** Adds the *Consumable* tag, a restock target (`target_quantity`, which drives stowage-mgmt's low-stock alerts) and an expiry date.
   - Acquired date and price paid. Both are optional.
   - **Maintenance tasks that use it.** Each task gets a quantity per service, which feeds the tracker's stock badges and the stock reduction when a task is completed.
   - **Duplicate check.** If you already have the same part, you can add the quantity to the existing item instead of creating a new one.
4. **Save.** This creates the item and sets a square thumbnail. You can also store the full-size photo(s) as attachments. Then it links the maintenance tasks you ticked.

Without an API key everything still works; you type the details yourself.

## Add equipment

When signalk-advanced-maintenance-tracker is reachable, the photo screen has an **Add item / Add equipment** switch. Add equipment reads the device's nameplate and creates an equipment record in the tracker:

1. Photograph the whole unit, then a close-up of its nameplate (the screen shows both steps). The photos are used only to read the plate and are not kept.
   Claude first transcribes the whole plate, then picks the fields from it. The plate is then read again from close-ups of every photo that shows part of it (a label wrapped round a cylinder is often spread over several), all in one call: each is cut from the full-size original when the label is a small part of its photo, or sent as it is when it already fills the frame. Dates written on the unit, such as an install date in marker pen, fill the install date. The confirm screen shows how long each read took. If the serial number still isn't read, the confirm screen says so and offers a retake.
2. Confirm brand, model, serial number, dates, description and tags.
3. If the equipment looks like an existing record, choose: **Add as new equipment**, **Add details to the existing record** (only the changes you tick; blank fields start ticked, changes start unticked, a new description is added after the old one), or **Put it in inventory as a spare** (opens Add item with the details filled in).

New records are created without a slug, so the tracker picks a unique one and can never overwrite an existing record. The first look at the photos (what it is, duplicates, where the plate is) uses the parts model (default claude-sonnet-5-5) for speed; the serial number is then always read from a close-up by the nameplate model (default claude-opus-5-5). Both use the Anthropic API's structured outputs, with a plain JSON prompt as a fallback if the model refuses that parameter.

### Finding manuals

With **Find manuals** on, saving the equipment starts a background search on the server: Claude (the "finding manuals" model, default claude-sonnet-5-5) uses Anthropic's web search tool to find the manufacturer's PDFs. The server downloads each candidate itself and keeps it only if it really is a PDF (login and product pages are skipped, with the reason shown), then files it in a Google Drive staging folder: one document loose, two or more in a folder named for the equipment ("Brand Model - Owner's manual.pdf"). When a card that started with one document gets another (from Look for more manuals or Add a PDF), the first one moves into the folder too. Drive keeps its link. Cards filed by earlier test versions with loose documents are tidied the same way when the plugin starts; a file you have already moved out of the staging folder is left where it is. Results appear under **Review manuals**, where each document has **Manual looks right** or **Wrong file** (moves the server's copy to the Drive trash). You can also add a PDF yourself, for manuals behind a login. Once every document on a card is marked right or wrong, drafting starts (see below).

**Look for more manuals** searches again for the same equipment. Type what to look for, such as a manual the others refer to. The search is told which documents the card already has, so it skips them. When drafting finds that the manuals refer to a document that isn't on the card, the card names it and fills it in as the suggestion. New finds join the card; once they're checked, drafting runs again and doesn't offer tasks you already approved or rejected.

### Drafting maintenance tasks

The server downloads each confirmed manual from Drive, uploads it to Anthropic's Files API once (the file ID is kept for redrafts), and asks Claude (the drafting model, default claude-opus-5-5) to list the recurring maintenance with citations turned on. Each draft shows its interval, the manual page and the sentence the interval came from, and any matching inventory parts. Drafts that look like an existing tracker task, or that have only an hours interval, are flagged; an hours-only draft needs a calendar interval (Edit) before it can be approved. The app sends the tracker's task list and the inventory with the request, because the server can't read them itself.

On the card: set **Last serviced** (it starts from the equipment's purchase or install date; blank means the first service is due one interval from today), then **Approve**, **Edit** (name, interval, description, then save and approve) or **Reject** each draft, or **Approve all remaining** for the unflagged ones. Approving creates a new task in the tracker with your session: linked to the equipment, without a slug (so the tracker picks a unique one and nothing existing is changed), with the parts as consumables and a description that starts "Source: manual." with the document and page. Rejected drafts aren't offered again by **Draft again**. Cards whose manuals were confirmed before drafting existed get a **Draft maintenance tasks** button.

Cards are kept in `pending-equipment.json` in the plugin's data folder; a finished card is removed after 30 days.

### Connecting Google Drive

Manuals are filed with [rclone](https://rclone.org) on the server, which must be installed there.

**First, a Google sign-in client of your own.** rclone's shared Google client is rate-limited ("This app has reached its sign-in rate limit") and is being retired during 2026, so the plugin uses your own:

1. In the Google Cloud console, in a project of yours, enable the **Google Drive API**.
2. Set the OAuth consent screen's user type to **Internal** if you have Google Workspace. Otherwise choose **External** and then **Publish app**: an unpublished (Testing) app's sign-in expires after 7 days. `drive.file` is a non-sensitive permission, so publishing needs no Google review.
3. Create an OAuth client of type **Desktop app**.
4. Paste its client ID and secret into the plugin settings (**Google OAuth client ID** and **secret**).

**Then connect once**, from **Review manuals**:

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
- **[signalk-stowage-mgmt](https://www.npmjs.com/package/signalk-stowage-mgmt)**, required: items are saved there. 1.4.1 or later lets Read/Write users in.
- **[signalk-advanced-maintenance-tracker](https://www.npmjs.com/package/signalk-advanced-maintenance-tracker)**, recommended: needed for Add equipment, manuals and task links. Without it, Add item still works.
- **An Anthropic API key**, optional: without one you type the details yourself.
- **rclone** on the server and a Google account, optional: only for finding and filing manuals.

## Costs

Identification, nameplate reading, manual searches (including Anthropic's per-search web search charge) and task drafting are billed to the API key in the plugin settings. Every user who can capture items, including Read/Write users, uses that key. Set a monthly spend limit in the Anthropic Console, and choose cheaper models in the settings if you want.

## Install

From the Signal K Admin UI: **Appstore → Available**, search for *Stowage Capture* and install. The Appstore also installs Stowage Management if it's missing. Restart Signal K when asked.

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

| Setting | Purpose |
| --- | --- |
| Anthropic API key | Used server-side only to identify photos. Masked in the admin UI. |
| Claude model for parts (Add item) | Default `claude-sonnet-5-5`. Also used for the first look at equipment photos. `claude-haiku-5-5` is cheaper and faster. |
| Claude model for nameplate close-ups | Default `claude-opus-5-5`. Reads serial numbers and model codes. |
| Claude model for drafting maintenance tasks | Default `claude-opus-5-5`. |
| Claude model for finding manuals | Default `claude-sonnet-5-5`. |
| Most documents per piece of equipment | Default 4. |
| Most web searches per manual search | Default 5. Each search is billed by Anthropic. |
| Google OAuth client ID and secret | Your own Desktop app client (see Connecting Google Drive). Blank uses rclone's shared client, which Google often rate-limits. |
| rclone command | Default `rclone`. |
| Google Drive staging folder | Default `advanced-maintenance-tracker-staging`, created by the server in the signed-in account's My Drive. |
| About the boat | Optional, blank by default. A line describing the boat and its main equipment, so Claude knows which engine or system a part belongs to. |
| Consumable tag name | Default `Consumable`. Created on first use. |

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

Anything the model references that doesn't exist (a tag, task, location or item) is dropped before the phone sees it. It is also told never to guess a part number.

## How it talks to the other plugins

The webapp calls stowage-mgmt (`/plugins/signalk-stowage-mgmt`) and the tracker (`/plugins/signalk-advanced-maintenance-tracker/api`) directly, same-origin, using your Signal K login. That's the same way their own webapps work, so this plugin holds no credentials for them.

### Who can use it

Like signalk-stowage-mgmt 1.4.1, this plugin's routes take Signal K's access levels (Signal K server 2.31.0 or later): a Read/Write user can capture items and review manuals, and connecting or disconnecting Google Drive stays admin-only. The maintenance tracker's routes are admin-only, so for a non-admin user the app hides Add equipment and skips linking maintenance tasks. The identify request uses a vendor content type so Signal K's small upstream JSON body limit doesn't reject multi-MB photo payloads.

## Not yet supported

- Offline queueing
- Barcode or QR scanning
- Adding stock to a split item at a location where it has no placement. Create a separate item, or split it in Stowage Management first.

## Contributing

Issues and pull requests are welcome at [github.com/SailorBruce/signalk-stowage-capture](https://github.com/SailorBruce/signalk-stowage-capture/issues).

## Icon

The app icon is adapted from [signalk-stowage-mgmt](https://github.com/BoatHacks/signalk-stowage-mgmt)'s icon (MIT License, Copyright (c) 2026 Tobias Rosenstock), with the parcel swapped for a teal camera, the squirrel facing left, and viewfinder corners.

## License

MIT, see `LICENSE`. `plugin/drive.js` contains code adapted from signalk-backup-server under the Apache License 2.0, see `LICENSE-signalk-backup-server`.
