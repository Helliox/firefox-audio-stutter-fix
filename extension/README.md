# MP4 Audio Stutter Fix

## Clock diagnostics in 1.6.1

The A/V tab reports the AAC clock check independently of stutter repair. A skipped stutter repair can coexist with “No confirmed AAC clock drift.” This result only covers the supported timestamp pattern. It cannot rule out audible desynchronization. “Timing analysis inconclusive” gives the reason the check could not finish, plus available sample rate, packet duration and clock frequency. Hover over the details for the diagnostic code. “Insufficient” means the metadata cannot establish a result. It is not a probability estimate.

## Live offset in 1.5.0

Open **A/V**, select a video and use **Apply live** or the 50 and 100 ms buttons. Enter +0.5 if sound is half a second late, -0.5 if early. Reset offset restores the original track. Set drift first because reloading clears live offset. The gear opens settings. Use Stutter or A/V to return. In 1.5.1, Keep window visible opens the native sidebar for this window. Uncheck it to close the sidebar. Since 1.6.0 the AAC clock check runs on allowed MP4 responses even with both repairs off. An amber A/V badge and warning indicate a confirmed timing error. Enable Auto and click Apply to repair it. Passive inspection does not force cache revalidation. Already loaded or cached media may need a fresh request. Reset clears the saved mode. Tab badges show ✓ enabled or repaired, ⚠ skipped, = no confirmed issue, … waiting, ○ off.

Live offset is experimental. It mutes the original video and opens a second audio stream for the same URL. This can increase traffic and buffering. It follows native playback rate, seeks and volume, with periodic realignment. Unmuting the video exits offset mode. Pause or mute the browser tab to silence playback. Only use direct unencrypted HTTP(S) video with the default output. Custom sinks, autoplay restrictions, expiring links and player scripts can prevent it from working. Missing audio at either boundary cannot be recovered. The ±10 s range is limited by video length.


A Firefox extension that fixes MP4 audio stuttering caused by irregular AAC sample timing, without re-encoding or downloading the entire video before playback.

## A/V Sync Drift Correction in v1.5.0

Use this when sound starts in sync and gradually moves ahead of or behind the picture.

1. Play a progressive MP4 and open the toolbar popup. Choose its media URL in **A/V Sync Drift Correction**.
2. Check the box and choose **Auto**. Click **Apply**, then reopen the popup after the video loads. Auto corrects a uniform AAC-LC packet timestamp error only when the codec, sample count, media duration and picture timeline corroborate the repair. The percentage describes packet timing. Native playback remains at the requested speed. A duration difference alone never triggers Auto.
3. For drift in the recorded content or ambiguous metadata choose **Manual** and enter the video time of a recognizable event in seconds. Enter how many seconds later (+) or earlier (-) you hear the matching sound. Measure with drift disabled at normal speed and leave the stutter setting as intended.
4. Check the percentage and click **Apply**. The tab reloads and may lose its playback position or other unsaved page state. **Reset** removes the measurement and reloads the tab.

For a picture event at **600** seconds whose sound arrives at **602**, enter **2** and **600**. The popup shows **+0.3333%**. If the sound arrives at **598**, enter **-2** and **600**. Use the total measured offset, not an adjustment to an earlier correction.

**Audio Stutter Fix** is independent. Leave it enabled to repair recurring AAC gaps as well. Both features respect the site allowlist. Drift defaults to off. The selected mode follows the selected media URL in the current tab until Reset, tab closure or extension restart. Other tabs and qualities stay separate. On the supported XmeGadrive CDN, the same video and quality keep the correction across access-token changes.

## Using Force Fix with drift correction

If the status box shows **Skipped safely**, enable **Audio Stutter Fix** and choose **Force Fix** if available. The tab reloads. **Force Fix active** means Firefox received the rewritten metadata and reported the expected native clock. This override accepts possible A/V desynchronization. Unsupported codecs, malformed timing tables and unsafe transformations remain blocked.

To correct a remaining linear offset, measure with Force Fix active. Apply or Reset on that same video preserves the confirmed override through the settings reload. A normal page reload clears the override. If you apply drift first and see a soft skip, choose Force Fix to apply both. Reset clears only the drift measurement. With stutter repair off, existing AAC gaps can remain audible.

**Waiting for video** means the matching media has not been processed yet. Start playback at the same quality. **Force Fix unconfirmed** means playback could not be verified. For more detail, inspect the extension console in `about:debugging` and filter for `[Force Fix]`.

## Overview

MP4 Audio Stutter Fix addresses a specific audio playback issue in Firefox where irregular AAC sample timing causes audible stuttering and interruptions during MP4 video playback.

The extension automatically detects affected MP4 streams and repairs their timing metadata in real time, compensating for timing changes to preserve audio-video synchronization, playback speed, and seeking functionality.

## Features

- Automatic detection and repair of affected MP4 streams.
- Real-time processing without re-encoding or downloading the entire video before playback.
- Audio-video synchronization and playback speed compensation.
- Support for seeking and custom playback speeds.
- Global activation or a customizable website allowlist.
- Clean MP4s pass through unchanged unless you select them for drift correction.
- Built-in repair status and diagnostics.
- Fully local processing — no external servers, telemetry, or personal data collection.

## Installation

Requires Firefox 142 or newer.

To test the extension from source:

1. Download or clone this repository.
2. Open `about:debugging#/runtime/this-firefox` in Firefox.
3. Click **Load Temporary Add-on**.
4. Select the extension's `manifest.json` file.

Temporary installations are removed when Firefox restarts.

## Usage

Open the extension popup and enable **Audio Stutter Fix**.

- Enable **Work on all websites** to activate the repair globally for supported media requests.
- Disable **Work on all websites** to restrict the repair to the hostnames listed under **Allowed hosts**. Enter one hostname per line and click **Save Hosts**. Subdomains are also matched.
- Reload the affected video page after changing the settings.

The extension displays diagnostic information when it detects, repairs, or skips an MP4 stream.

## Privacy

All processing takes place locally in your browser. The extension does not send personal data to external servers or use telemetry. Settings and previously detected affected media URLs are stored locally in the browser.

## Limitations

This extension targets a specific MP4/AAC timing issue. It is not intended to resolve audio stuttering caused by network connectivity, hardware limitations, or unrelated codec issues. Not all media formats, streaming methods, or video players are supported.

Drift correction assumes a constant slope and zero initial offset. It cannot remove a fixed delay, fix changing drift or restore missing sound. Corrections are limited to ±10%. Audio that extends past the corrected picture can be trimmed, and audio that ends early can leave a silent tail. Track lengths alone cannot establish which events belong together.

Manual correction targets progressive HTTP(S) MP4 with one video and one AAC track, supported sample timing and simple edits. Fragmented MP4, blob/MSE players, DRM and complex track layouts are outside this feature. The server must allow Firefox to fetch end metadata by Range for large moov-at-end files. If a player keeps a stale copy, close other players of the same URL and reload. No external runtime libraries, proxy or transcoding are required.

## Disclaimer

This is an independent extension and is not affiliated with or endorsed by Mozilla.
