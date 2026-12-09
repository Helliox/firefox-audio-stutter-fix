# MP4 Audio Stutter Fix

A Firefox extension that fixes MP4 audio stuttering caused by irregular AAC sample timing, without re-encoding or downloading the entire video before playback.

## Overview
<img width="345" height="311" alt="obraz" src="https://github.com/user-attachments/assets/2fa5452a-88ea-4a53-9581-e4f331c90c76" />


MP4 Audio Stutter Fix addresses a specific audio playback issue in Firefox where irregular AAC sample timing causes audible stuttering and interruptions during MP4 video playback.

The extension automatically detects affected MP4 streams and repairs their timing metadata in real time, compensating for timing changes to preserve audio-video synchronization, playback speed, and seeking functionality.

## Features

- Automatic detection and repair of affected MP4 streams.
- Real-time processing without re-encoding or downloading the entire video before playback.
- Audio-video synchronization and playback speed compensation.
- Support for seeking and custom playback speeds.
- Global activation or a customizable website allowlist.
- Unaffected media data is left unchanged.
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

Open the extension popup and enable **Enable MP4 timing repair**.

- Enable **Work on all websites** to activate the repair globally for supported media requests.
- Disable **Work on all websites** to restrict the repair to the hostnames listed under **Allowed hosts**. Enter one hostname per line and click **Save Hosts**. Subdomains are also matched.
- Reload the affected video page after changing the settings.

The extension displays diagnostic information when it detects, repairs, or skips an MP4 stream.

## Privacy

All processing takes place locally in your browser. The extension does not send personal data to external servers or use telemetry. Settings and previously detected affected media URLs are stored locally in the browser.

## Limitations

This extension targets a specific MP4/AAC timing issue. It is not intended to resolve audio stuttering caused by network connectivity, hardware limitations, or unrelated codec issues. Not all media formats, streaming methods, or video players are supported.

## Disclaimer

This is an independent extension and is not affiliated with or endorsed by Mozilla.
