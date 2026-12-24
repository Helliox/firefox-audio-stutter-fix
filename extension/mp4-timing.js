/**
 * ISOBMFF (MP4) top-level scanner and generalized moov timing analyzer / in-place rewriter.
 * Zero dependencies; works identically in Node.js tests and Firefox WebExtension background scripts.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.Mp4Timing = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const MAX_I32 = 0x7fffffff;
  const MAX_U32 = 0xffffffff;
  const AAC_SAMPLE_RATES = [
    96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350
  ];
  const GASPECIFIC_OBJECT_TYPES = new Set([1, 2, 3, 4, 6, 7, 17, 19, 20, 21, 22, 23]);

  function readAscii4(bytes, offset) {
    return String.fromCharCode(
      bytes[offset],
      bytes[offset + 1],
      bytes[offset + 2],
      bytes[offset + 3]
    );
  }

  function readU64(view, offset) {
    const hi = view.getUint32(offset);
    const lo = view.getUint32(offset + 4);
    return hi * 4294967296 + lo;
  }

  function readI64(view, offset) {
    const hi = view.getInt32(offset);
    const lo = view.getUint32(offset + 4);
    return hi * 4294967296 + lo;
  }

  function writeU64(view, offset, value) {
    const v = Math.round(value);
    const hi = Math.floor(v / 4294967296);
    const lo = v >>> 0;
    view.setUint32(offset, hi >>> 0);
    view.setUint32(offset + 4, lo);
  }

  function readBoxHeader(bytes, view, offset, end) {
    if (offset + 8 > end) return null;
    const size32 = view.getUint32(offset);
    const type = readAscii4(bytes, offset + 4);
    let headerSize = 8;
    let size = size32;
    if (size32 === 1) {
      if (offset + 16 > end) return null;
      size = readU64(view, offset + 8);
      headerSize = 16;
    } else if (size32 === 0) {
      size = end - offset;
    }
    if (size < headerSize) return null;
    return {
      type,
      start: offset,
      headerSize,
      contentStart: offset + headerSize,
      size,
      end: offset + size
    };
  }

  /**
   * Scan top-level ISOBMFF boxes from an initial buffer starting at file offset 0.
   * Returns { completeFtyp, boxes, moovBox, mdatBeforeMoov, moovOffsetHint, needMoreBytes }.
   */
  function scanTopLevel(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const boxes = [];
    let offset = 0;
    while (offset + 8 <= bytes.length) {
      const hdr = readBoxHeader(bytes, view, offset, bytes.length);
      if (!hdr) break;
      // Handle size32 === 0 only at EOF (unknown for partial stream, treat as large mdat)
      const rawSize32 = view.getUint32(offset);
      if (rawSize32 === 0) {
        boxes.push({ ...hdr, sizeZeroToEof: true });
        return { boxes, moovBox: null, mdatBeforeMoov: hdr.type === "mdat", moovOffsetHint: null, needMoreBytes: false };
      }
      boxes.push(hdr);
      if (hdr.type === "moov") {
        if (hdr.end <= bytes.length) {
          return { boxes, moovBox: hdr, mdatBeforeMoov: false, moovOffsetHint: hdr.start, needMoreBytes: false };
        }
        return { boxes, moovBox: hdr, mdatBeforeMoov: false, moovOffsetHint: hdr.start, needMoreBytes: true };
      }
      if (hdr.type === "mdat") {
        // mdat precedes moov; next box after mdat is likely moov (or free + moov)
        if (hdr.end <= bytes.length) {
          offset = hdr.end;
          continue;
        }
        return {
          boxes,
          moovBox: null,
          mdatBeforeMoov: true,
          moovOffsetHint: hdr.end,
          needMoreBytes: false
        };
      }
      if (hdr.end > bytes.length) {
        return { boxes, moovBox: null, mdatBeforeMoov: false, moovOffsetHint: null, needMoreBytes: true };
      }
      offset = hdr.end;
    }
    return { boxes, moovBox: null, mdatBeforeMoov: false, moovOffsetHint: null, needMoreBytes: true };
  }

  function findChildBoxes(bytes, view, start, end) {
    const out = [];
    let off = start;
    while (off + 8 <= end) {
      const hdr = readBoxHeader(bytes, view, off, end);
      if (!hdr || hdr.end > end) break;
      out.push(hdr);
      off = hdr.end;
    }
    if (off !== end) throw new RangeError("malformed_child_box");
    return out;
  }

  function findBox(children, type) {
    for (let i = 0; i < children.length; i++) {
      if (children[i].type === type) return children[i];
    }
    return null;
  }

  function findBoxes(children, type) {
    const out = [];
    for (let i = 0; i < children.length; i++) {
      if (children[i].type === type) out.push(children[i]);
    }
    return out;
  }

  class BitReader {
    constructor(bytes, start, end) {
      this.bytes = bytes;
      this.pos = start;
      this.end = end;
      this.bitPos = 0;
    }
    readBits(n) {
      let val = 0;
      for (let i = 0; i < n; i++) {
        if (this.pos >= this.end) return null;
        const bit = (this.bytes[this.pos] >> (7 - this.bitPos)) & 1;
        val = (val << 1) | bit;
        this.bitPos++;
        if (this.bitPos === 8) {
          this.bitPos = 0;
          this.pos++;
        }
      }
      return val;
    }
  }

  function readDescriptorLength(bytes, pos, end) {
    let len = 0;
    let count = 0;
    while (pos < end && count < 4) {
      const b = bytes[pos++];
      len = (len << 7) | (b & 0x7f);
      count++;
      if ((b & 0x80) === 0) break;
    }
    return { len, nextPos: pos };
  }

  /**
   * Parse esds AudioSpecificConfig inside mp4a AudioSampleEntry.
   * Returns { audioObjectType, sampleRate, frameLength } or null.
   */
  function parseEsds(bytes, esdsBox) {
    let p = esdsBox.contentStart + 4; // skip FullBox version/flags
    let end = esdsBox.end;
    let codec;
    while (p < end) {
      const tag = bytes[p++];
      const { len, nextPos } = readDescriptorLength(bytes, p, end);
      p = nextPos;
      const descEnd = p + len;
      if (descEnd > end || !len) return null;
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID (2B) + flags (1B) + optional fields
        if (p + 3 > descEnd) return null;
        end = descEnd;
        const flags = bytes[p + 2];
        p += 3;
        if (flags & 0x80) p += 2; // streamDependenceFlag
        if (flags & 0x40) {       // URL_Flag
          if (p >= descEnd) return null;
          p += 1 + bytes[p];
        }
        if (flags & 0x20) p += 2; // OCRstreamFlag
        continue;
      }
      if (tag === 0x04) {
        // DecoderConfigDescriptor: 13 fixed bytes before DecoderSpecificInfo
        if (p + 13 > descEnd) return null;
        end = descEnd;
        codec = bytes[p];
        p += 13;
        continue;
      }
      if (tag === 0x05) {
        // DecoderSpecificInfo = AudioSpecificConfig
        const br = new BitReader(bytes, p, descEnd);
        let aot = br.readBits(5);
        if (aot === null) return null;
        if (aot === 31) {
          const ext = br.readBits(6);
          if (ext === null) return null;
          aot = 32 + ext;
        }
        const srIdx = br.readBits(4);
        if (srIdx === null) return null;
        let sampleRate = null;
        if (srIdx === 15) {
          sampleRate = br.readBits(24);
        } else if (srIdx < AAC_SAMPLE_RATES.length) {
          sampleRate = AAC_SAMPLE_RATES[srIdx];
        }
        const chCfg = br.readBits(4);
        if (chCfg === null || chCfg > 7 || !sampleRate) return null;

        let frameLength = 1024;
        if (aot === 5 || aot === 29) {
          // SBR / PS: extension sample rate
          const extSrIdx = br.readBits(4);
          if (extSrIdx === null || (extSrIdx === 15 ? !br.readBits(24) : extSrIdx >= AAC_SAMPLE_RATES.length)) return null;
          let extAot = br.readBits(5);
          if (extAot === 31) extAot = 32 + (br.readBits(6) || 0);
          if (!GASPECIFIC_OBJECT_TYPES.has(extAot)) return null;
          if (extAot === 22) frameLength = 960;
          else if (GASPECIFIC_OBJECT_TYPES.has(extAot)) {
            const flf = br.readBits(1);
            if (flf === null) return null;
            if (flf === 1) frameLength = 960;
          }
        } else if (GASPECIFIC_OBJECT_TYPES.has(aot)) {
          const flf = br.readBits(1);
          if (flf === null) return null;
          if (flf === 1) frameLength = 960;
        } else {
          // Unsupported non-GA AAC profile
          return null;
        }
        return { audioObjectType: aot, sampleRate, frameLength, codec, chCfg };
      }
      p = descEnd;
    }
    return null;
  }

  function parseMp4a(bytes, view, stsdBox) {
    const start = stsdBox.contentStart + 8; // version/flags(4) + entry_count(4)
    if (start + 8 > stsdBox.end) return null;
    const entryCount = view.getUint32(stsdBox.contentStart + 4);
    if (entryCount !== 1) return null;
    const children = findChildBoxes(bytes, view, start, stsdBox.end);
    const mp4a = findBox(children, "mp4a");
    if (!mp4a || mp4a.contentStart + 28 > mp4a.end) return null;
    // AudioSampleEntry fixed payload is 28 bytes (or 28 + 16/36 for v1/v2 QuickTime sound)
    const entryVersion = view.getUint16(mp4a.contentStart + 8);
    let subStart = mp4a.contentStart + 28;
    if (entryVersion === 1) subStart += 16;
    else if (entryVersion === 2) subStart += 36;
    else if (entryVersion !== 0) return null;
    const headerSampleRate = view.getUint32(mp4a.contentStart + 24) / 65536;
    const subBoxes = findChildBoxes(bytes, view, subStart, mp4a.end);
    let esds = findBox(subBoxes, "esds");
    if (!esds) {
      const wave = findBox(subBoxes, "wave");
      if (wave) {
        esds = findBox(findChildBoxes(bytes, view, wave.contentStart, wave.end), "esds");
      }
    }
    const asc = esds ? parseEsds(bytes, esds) : null;
    return {
      headerSampleRate,
      asc
    };
  }

  function parseHeaderTimescaleDuration(view, box) {
    const v = view.getUint8(box.contentStart);
    if (v === 0) {
      if (box.contentStart + 20 > box.end) return null;
      return {
        version: 0,
        timescaleOffset: box.contentStart + 12,
        durationOffset: box.contentStart + 16,
        timescale: view.getUint32(box.contentStart + 12),
        duration: view.getUint32(box.contentStart + 16)
      };
    }
    if (v === 1) {
      if (box.contentStart + 32 > box.end) return null;
      return {
        version: 1,
        timescaleOffset: box.contentStart + 20,
        durationOffset: box.contentStart + 24,
        timescale: view.getUint32(box.contentStart + 20),
        duration: readU64(view, box.contentStart + 24)
      };
    }
    return null;
  }

  function parseTkhdDuration(view, tkhdBox) {
    const v = view.getUint8(tkhdBox.contentStart);
    if (v === 0) {
      if (tkhdBox.contentStart + 24 > tkhdBox.end) return null;
      return {
        version: 0,
        durationOffset: tkhdBox.contentStart + 20,
        duration: view.getUint32(tkhdBox.contentStart + 20)
      };
    }
    if (v === 1) {
      if (tkhdBox.contentStart + 36 > tkhdBox.end) return null;
      return {
        version: 1,
        durationOffset: tkhdBox.contentStart + 28,
        duration: readU64(view, tkhdBox.contentStart + 28)
      };
    }
    return null;
  }

  function parseElst(view, elstBox) {
    const v = view.getUint8(elstBox.contentStart);
    if (v !== 0 && v !== 1) return null;
    const count = view.getUint32(elstBox.contentStart + 4);
    const entrySize = v === 0 ? 12 : 20;
    if (elstBox.contentStart + 8 + count * entrySize > elstBox.end) return null;
    const entries = [];
    for (let i = 0; i < count; i++) {
      const off = elstBox.contentStart + 8 + i * entrySize;
      if (v === 0) {
        entries.push({
          version: 0,
          segmentDurationOffset: off,
          mediaTimeOffset: off + 4,
          segmentDuration: view.getUint32(off),
          mediaTime: view.getInt32(off + 4),
          mediaRateInt: view.getInt16(off + 8),
          mediaRateFrac: view.getInt16(off + 10)
        });
      } else {
        entries.push({
          version: 1,
          segmentDurationOffset: off,
          mediaTimeOffset: off + 8,
          segmentDuration: readU64(view, off),
          mediaTime: readI64(view, off + 8),
          mediaRateInt: view.getInt16(off + 16),
          mediaRateFrac: view.getInt16(off + 18)
        });
      }
    }
    return entries;
  }

  function parseStts(view, sttsBox) {
    const v = view.getUint8(sttsBox.contentStart);
    if (v !== 0) return null;
    const count = view.getUint32(sttsBox.contentStart + 4);
    if (sttsBox.contentStart + 8 + count * 8 > sttsBox.end) return null;
    return {
      entryCount: count,
      entriesStart: sttsBox.contentStart + 8
    };
  }

  function parseCtts(view, cttsBox) {
    const v = view.getUint8(cttsBox.contentStart);
    if (v !== 0 && v !== 1) return null;
    const count = view.getUint32(cttsBox.contentStart + 4);
    if (cttsBox.contentStart + 8 + count * 8 > cttsBox.end) return null;
    return {
      version: v,
      entryCount: count,
      entriesStart: cttsBox.contentStart + 8
    };
  }

  function parseTrack(bytes, view, trakBox) {
    const children = findChildBoxes(bytes, view, trakBox.contentStart, trakBox.end);
    const tkhdBox = findBox(children, "tkhd");
    const mdiaBox = findBox(children, "mdia");
    if (!tkhdBox || !mdiaBox) return null;
    const mdiaChildren = findChildBoxes(bytes, view, mdiaBox.contentStart, mdiaBox.end);
    const mdhdBox = findBox(mdiaChildren, "mdhd");
    const hdlrBox = findBox(mdiaChildren, "hdlr");
    const minfBox = findBox(mdiaChildren, "minf");
    if (!mdhdBox || !hdlrBox || !minfBox) return null;
    if (hdlrBox.contentStart + 12 > hdlrBox.end) return null;
    const handlerType = readAscii4(bytes, hdlrBox.contentStart + 8);
    const minfChildren = findChildBoxes(bytes, view, minfBox.contentStart, minfBox.end);
    const stblBox = findBox(minfChildren, "stbl");
    if (!stblBox) return null;
    const stblChildren = findChildBoxes(bytes, view, stblBox.contentStart, stblBox.end);
    const stsdBox = findBox(stblChildren, "stsd");
    const sttsBox = findBox(stblChildren, "stts");
    const cttsBox = findBox(stblChildren, "ctts");
    const edtsBox = findBox(children, "edts");
    const elstBox = edtsBox ? findBox(findChildBoxes(bytes, view, edtsBox.contentStart, edtsBox.end), "elst") : null;

    const sizeBox = findBox(stblChildren, "stsz") || findBox(stblChildren, "stz2");
    let sampleCount = null;
    if (sizeBox) {
      const start = sizeBox.contentStart;
      if (start + 12 > sizeBox.end || view.getUint8(start) !== 0) return null;
      sampleCount = view.getUint32(start + 8);
      const bits = sizeBox.type === "stz2" ? view.getUint8(start + 7) :
        (view.getUint32(start + 4) ? 0 : 32);
      if (sizeBox.type === "stz2" && ![4, 8, 16].includes(bits)) return null;
      if (start + 12 + Math.ceil(sampleCount * bits / 8) > sizeBox.end) return null;
    }
    if (["stts", "ctts", "stsd"].some(type => findBoxes(stblChildren, type).length > 1)) return null;
    return {
      handlerType, sampleCount, hasCtts: !!cttsBox,
      tkhd: parseTkhdDuration(view, tkhdBox),
      mdhd: parseHeaderTimescaleDuration(view, mdhdBox),
      elst: elstBox ? parseElst(view, elstBox) : [],
      stsdBox,
      stts: sttsBox ? parseStts(view, sttsBox) : null,
      ctts: cttsBox ? parseCtts(view, cttsBox) : null
    };
  }

  /**
   * Analyze and optionally rewrite a moov box buffer in-place.
   * Does NOT mutate `moovBytes` unless `options.mutate !== false` AND the file qualifies as affected & supported.
   *
   * Returns:
   *   { status: "affected" | "unaffected" | "unsupported", reason?, rate?, origDuration?, patchedDuration?, maxDeviationMs?, details? }
   */
  function driftFactor(offset, timestamp) {
    if (!Number.isFinite(offset) || !Number.isFinite(timestamp) || timestamp <= 0 ||
        Math.abs(offset) > timestamp * 0.1) return null;
    return 1 + offset / timestamp;
  }

  function analyzeAndPatchMoov(moovBytes, options = {}) {
    try {
      return inspectMoov(moovBytes, options);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { status: "unsupported", reason: "malformed_box_bounds" };
    }
  }

  function inspectMoov(moovBytes, options) {
    const mutate = options.mutate !== false;
    const auto = options.drift?.mode === "auto";
    const factor = options.drift && !auto ? driftFactor(options.drift.offset, options.drift.timestamp) : 1;
    if (!factor) return { status: "unsupported", reason: "invalid_drift" };
    const manual = factor !== 1;
    const stutter = options.stutter !== false;

    const force = stutter && options.force === true;
    const bypassed = [];
    const stats = { bypassed };
    const reject = reason => ({ status: "unsupported", reason, details: stats });
    // Detection and sync quality are optional. Structural checks below always apply.
    function skipHeuristic(reason) {
      if (!force) return true;
      bypassed.push(reason);
      return false;
    }
    const maxSyncDeviationMs = options.maxSyncDeviationMs ?? 350;
    const minGapExcessSeconds = options.minGapExcessSeconds ?? 0.05;

    const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
    const rootHdr = readBoxHeader(moovBytes, view, 0, moovBytes.length);
    if (!rootHdr || rootHdr.type !== "moov" || rootHdr.end > moovBytes.length) {
      return { status: "unsupported", reason: "invalid_moov_box" };
    }

    const moovChildren = findChildBoxes(moovBytes, view, rootHdr.contentStart, rootHdr.end);
    const mvhdBox = findBox(moovChildren, "mvhd");
    if (!mvhdBox) return { status: "unsupported", reason: "missing_mvhd" };
    const mvhd = parseHeaderTimescaleDuration(view, mvhdBox);
    if (!mvhd || !mvhd.timescale || !mvhd.duration) {
      return { status: "unsupported", reason: "invalid_mvhd" };
    }

    const trakBoxes = findBoxes(moovChildren, "trak");
    if (findBox(moovChildren, "mvex") || trakBoxes.length !== 2) return reject("unsupported_track_layout");
    const videoTracks = [];
    const audioTracks = [];
    for (const tb of trakBoxes) {
      const tr = parseTrack(moovBytes, view, tb);
      if (!tr) continue;
      if (tr.handlerType === "vide") videoTracks.push(tr);
      else if (tr.handlerType === "soun") audioTracks.push(tr);
    }

    if (videoTracks.length !== 1 || audioTracks.length !== 1) {
      return {
        status: "unsupported",
        reason: `unexpected_track_counts_v${videoTracks.length}_a${audioTracks.length}`
      };
    }

    const vTrack = videoTracks[0];
    const aTrack = audioTracks[0];
    if (!vTrack.tkhd || !vTrack.mdhd || !vTrack.stts || !aTrack.tkhd || !aTrack.mdhd || !aTrack.stts || !aTrack.stsdBox) {
      return { status: "unsupported", reason: "missing_timing_boxes" };
    }

    for (const track of [vTrack, aTrack]) {
      if (!track.mdhd.timescale || !track.mdhd.duration || !track.tkhd.duration ||
          !Number.isSafeInteger(track.mdhd.duration) || !Number.isSafeInteger(track.tkhd.duration)) {
        return reject("invalid_track_clock_or_duration");
      }
      if (!track.elst || (track.hasCtts && (!track.ctts || track === aTrack))) return reject("unsupported_timing_table");
      if (!track.stts.entryCount || ((force || manual) && track.sampleCount === null)) return reject("missing_sample_table");
    }
    const mp4a = parseMp4a(moovBytes, view, aTrack.stsdBox);
    if (!mp4a || !mp4a.asc) {
      return { status: "unsupported", reason: "not_aac_mp4a" };
    }

    if (![0x40, 0x66, 0x67, 0x68].includes(mp4a.asc.codec) ||
        ![1, 2, 3, 4, 5, 29].includes(mp4a.asc.audioObjectType) || !mp4a.asc.chCfg) {
      return reject("unsupported_aac_config");
    }
    const audioTimescale = aTrack.mdhd.timescale;
    const coreSampleRate = mp4a.asc.sampleRate;
    const baseFrameLen = mp4a.asc.frameLength; // 1024 or 960
    const nominalFloat = baseFrameLen * (audioTimescale / coreSampleRate);
    Object.assign(stats, { coreSampleRate, audioTimescale, frameSamples: baseFrameLen });
    const nominalDelta = Math.round(nominalFloat);
    if (!Number.isFinite(nominalFloat) || Math.abs(nominalFloat - nominalDelta) > 1e-6 || nominalDelta <= 0 || nominalDelta > MAX_U32) {
      return reject("non_integer_nominal_frame_delta");
    }

    stats.nominalDelta = nominalDelta;

    // Validate edit lists on both tracks
    function validateElst(entries) {
      if (entries.length === 0) return { active: null, hasUnsupported: false };
      let active = null;
      for (const e of entries) {
        if (e.mediaTime === -1) {
          // Empty dwell entry: unsupported if non-zero here to keep sync deterministic
          if (e.segmentDuration > 0) return { active: null, hasUnsupported: true };
          continue;
        }
        if (e.mediaTime < 0 || !Number.isSafeInteger(e.mediaTime) || !Number.isSafeInteger(e.segmentDuration) || e.mediaRateInt !== 1 || e.mediaRateFrac !== 0 || active !== null) {
          return { active: null, hasUnsupported: true };
        }
        active = e;
      }
      return { active, hasUnsupported: false };
    }

    const aElstCheck = validateElst(aTrack.elst);
    const vElstCheck = validateElst(vTrack.elst);
    if (aElstCheck.hasUnsupported || vElstCheck.hasUnsupported) {
      return { status: "unsupported", reason: "unsupported_edit_list" };
    }

    const primingTicks = aElstCheck.active ? aElstCheck.active.mediaTime : 0;
    if (primingTicks < 0) {
      return { status: "unsupported", reason: "negative_priming_media_time" };
    }

    // Scan audio stts
    let totalPackets = 0;
    let totalOrigTicks = 0;
    let nominalPackets = 0;
    let longPackets = 0;
    let shortPackets = 0;
    let excessTicks = 0;

    for (let i = 0; i < aTrack.stts.entryCount; i++) {
      const off = aTrack.stts.entriesStart + i * 8;
      const count = view.getUint32(off);
      const delta = view.getUint32(off + 4);
      if (!count || !delta) return reject("invalid_audio_stts");
      totalPackets += count;
      totalOrigTicks += count * delta;
      if (delta === nominalDelta) {
        nominalPackets += count;
      } else if (delta > nominalDelta) {
        longPackets += count;
        excessTicks += count * (delta - nominalDelta);
      } else {
        shortPackets += count;
      }
    }

    if (totalPackets > MAX_U32 || (aTrack.sampleCount !== null && totalPackets !== aTrack.sampleCount)) {
      return reject("audio_sample_count_mismatch");
    }
    const compactTotalTicks = totalPackets * nominalDelta;
    if (!Number.isSafeInteger(totalOrigTicks) || !Number.isSafeInteger(compactTotalTicks)) {
      return reject("audio_duration_overflow");
    }
    Object.assign(stats, {
      coreSampleRate, frameSamples: baseFrameLen, audioTimescale, nominalDelta, totalPackets,
      longPackets, shortPackets, nominalPackets, sttsEntries: aTrack.stts.entryCount,
      originalAudioTicks: aTrack.mdhd.duration, originalSttsTicks: totalOrigTicks,
      compactTotalTicks, gapTicksBefore: excessTicks, shortfallTicks: compactTotalTicks - totalOrigTicks + excessTicks,
      exampleRuns: Array.from({ length: Math.min(6, aTrack.stts.entryCount) }, (_, i) => {
        const pos = aTrack.stts.entriesStart + i * 8;
        return [view.getUint32(pos), view.getUint32(pos + 4)];
      })
    });
    // Choose the largest power-of-2 precision <= 32 that avoids 32-bit overflow in v0 fields
    let videoSamples = 0, cttsSamples = 0, videoTicks = 0;
    let maxVideoDelta = 0;
    for (let i = 0; i < vTrack.stts.entryCount; i++) {
      const d = view.getUint32(vTrack.stts.entriesStart + i * 8 + 4);
      const count = view.getUint32(vTrack.stts.entriesStart + i * 8);
      if (!count || !d) return reject("invalid_video_stts");
      videoSamples += count;
      videoTicks += count * d;
      if (d > maxVideoDelta) maxVideoDelta = d;
    }
    let maxAbsCtts = 0;
    if (vTrack.ctts) {
      for (let i = 0; i < vTrack.ctts.entryCount; i++) {
        const off = vTrack.ctts.entriesStart + i * 8 + 4;
        const count = view.getUint32(off - 4);
        if (!count) return reject("invalid_video_ctts");
        cttsSamples += count;
        const c = vTrack.ctts.version === 1 ? Math.abs(view.getInt32(off)) : view.getUint32(off);
        if (c > maxAbsCtts) maxAbsCtts = c;
      }
    }

    if (videoSamples > MAX_U32 || (vTrack.sampleCount !== null && videoSamples !== vTrack.sampleCount) ||
        (vTrack.ctts && cttsSamples !== videoSamples)) return reject("video_sample_count_mismatch");
    // Only repair a uniform AAC-LC timestamp error corroborated by the
    // independent media and presentation clocks. Never fit a rate to track lengths.
    {
      const table = aTrack.stts;
      const first = table.entriesStart;
      const delta = view.getUint32(first + 4);
      const tail = table.entryCount === 2 && view.getUint32(first + 8) === 1
        ? view.getUint32(first + 12) : 0;
      const corrected = view.getUint32(first) * nominalDelta + tail;
      const seconds = vTrack.tkhd.duration / mvhd.timescale;
      const offset = (totalOrigTicks - corrected) / audioTimescale;
      const consistent = track => track.sampleCount !== null &&
        track.tkhd.duration === mvhd.duration;
      // Finish the clock analysis before any stutter heuristic or override.
      // Later repair decisions must not reinterpret a completed negative result.
      const clockSupported = mp4a.asc.audioObjectType === 2 && mp4a.headerSampleRate === coreSampleRate &&
        audioTimescale === coreSampleRate && baseFrameLen === 1024;
      const missingCount = aTrack.sampleCount === null || vTrack.sampleCount === null;
      stats.driftAnalysis = !clockSupported ? {status:"inconclusive", reason:"unsupported_drift_clock"} :
        missingCount ? {status:"inconclusive", reason:"missing_sample_table"} :
        {status:"not_confirmed"};
      if (clockSupported &&
          (table.entryCount === 1 || (tail > 0 && tail <= nominalDelta && tail < delta)) &&
          Math.abs(delta / nominalDelta - 1) <= 0.05 && Math.abs(offset) >= 0.1 &&
          primingTicks <= nominalDelta * 2 && seconds >= 10 && mvhd.timescale >= 1000 &&
          consistent(aTrack) && consistent(vTrack) &&
          (!aElstCheck.active || aElstCheck.active.segmentDuration === mvhd.duration) &&
          (!vElstCheck.active || vElstCheck.active.segmentDuration === mvhd.duration) &&
          aTrack.mdhd.duration === corrected && videoTicks === vTrack.mdhd.duration &&
          Math.abs(videoTicks / vTrack.mdhd.timescale - seconds) <= 0.001 &&
          Math.abs((corrected - primingTicks) / audioTimescale - seconds) <= 0.001) {
        stats.clockDrift = { factor: delta / nominalDelta, offset };
        stats.driftAnalysis = {status:"detected", ...stats.clockDrift};
        // A finding alone never authorizes a write or a rate change.
        if (!auto && !manual && !force) {
          return { status: "unaffected", reason: "clock_drift_detected", details: stats };
        }
      }
      if (auto && stats.clockDrift) {
        // Only this run is corrupt. Keep the final partial packet, edit lists,
        // video timestamps and native speed intact.
        if (mutate) view.setUint32(first + 4, nominalDelta);
        return { status: "affected", rate: 1, origDuration: seconds, patchedDuration: seconds,
          maxDeviationMs: 0, details: { ...stats, autoClock: true, offset,
            factor: delta / nominalDelta, gapTicksAfter: 0 } };
      }
      if (!stutter && !manual) return { status: "unaffected", reason: "no_confirmed_clock_drift", details: stats };
    }

    if (!manual && !longPackets) return { status: "unaffected", reason: "no_significant_stts_gaps", details: stats };
    if (!manual && totalPackets < 10 && skipHeuristic("too_few_audio_packets")) {
      return { status: "unaffected", reason: "too_few_audio_packets", details: stats };
    }
    if (!manual && (longPackets < 2 || excessTicks / audioTimescale < minGapExcessSeconds) &&
        skipHeuristic("no_significant_stts_gaps")) {
      return { status: "unaffected", reason: "no_significant_stts_gaps", details: stats };
    }
    const hasGaps = longPackets >= 2 && excessTicks / audioTimescale >= minGapExcessSeconds;
    const compact = stutter && longPackets > 0 && (force || (hasGaps && totalPackets >= 10));
    Object.assign(stats, { compact, factor });
    if (longPackets && (nominalPackets / totalPackets < 0.75 || shortPackets > 1) &&
        skipHeuristic("irregular_audio_stts_distribution")) return reject("irregular_audio_stts_distribution");

    if (compactTotalTicks <= primingTicks || totalOrigTicks <= primingTicks) {
      return reject("invalid_priming_vs_duration");
    }

    const originalPlayableTicks = totalOrigTicks - primingTicks;
    const compactPlayableTicks = compactTotalTicks - primingTicks;

    // A matching sound at T + offset must play in T. Only video timestamps
    // stretch by the combined factor, so native speed cancels it for picture.
    const gapRate = compactPlayableTicks / originalPlayableTicks;
    const targetRate = (compact ? gapRate : 1) * factor;
    const approxInvRate = 1 / targetRate;
    const vMdhdLimit = vTrack.mdhd.version === 0 ? MAX_U32 : Number.MAX_SAFE_INTEGER;
    const vElstMediaLimit = vElstCheck.active && vElstCheck.active.version === 0 ? MAX_I32 : Number.MAX_SAFE_INTEGER;
    const cttsLimit = vTrack.ctts ? (vTrack.ctts.version === 1 ? MAX_I32 : MAX_U32) : MAX_U32;

    let precision = 0;
    for (const p of [32, 16, 8, 4, 2, 1]) {
      const scaledTimescale = Math.round(vTrack.mdhd.timescale * p * approxInvRate);
      if (!scaledTimescale || scaledTimescale > MAX_U32) continue;
      if (vTrack.mdhd.duration * p > vMdhdLimit) continue;
      if (maxVideoDelta * p > MAX_U32) continue;
      if (maxAbsCtts * p > cttsLimit) continue;
      if (vElstCheck.active && vElstCheck.active.mediaTime > 0 && vElstCheck.active.mediaTime * p > vElstMediaLimit) continue;
      precision = p;
      break;
    }

    if (!precision) {
      return reject("timescale_overflow_risk");
    }

    const origVideoTimescale = vTrack.mdhd.timescale;
    const newVideoTimescale = Math.round(origVideoTimescale * precision * approxInvRate);
    const rate = (origVideoTimescale * precision) / newVideoTimescale;

    stats.rate = rate;
    // A unit rate can still hide large positive and negative timestamp errors.
    // Gecko mutes audio outside its useful native rate range at normal speed.
    if (!(rate >= 0.25 && rate <= 4)) return reject("unsupported_native_rate");
    if (manual && Math.abs(rate / targetRate - 1) * vTrack.tkhd.duration / mvhd.timescale > 0.025) {
      return reject("insufficient_video_clock_precision");
    }
    // Intentional linear drift must never trigger or mask automatic stutter checks.
    const checkRate = manual ? gapRate : rate;
    if (compact && !(checkRate > 0.80 && checkRate < 0.9995)) {
      const reason = `rate_out_of_bounds_${checkRate.toFixed(4)}`;
      if (skipHeuristic(reason)) return reject(reason);
    }

    // Within each run the error is linear. Check both endpoints including priming.
    let cumOrig = -primingTicks;
    let cumCompact = -primingTicks;
    const deviation = () => Math.abs(cumCompact / checkRate - cumOrig) / audioTimescale;
    let maxDevSec = deviation();
    for (let i = 0; i < aTrack.stts.entryCount; i++) {
      const off = aTrack.stts.entriesStart + i * 8;
      const count = view.getUint32(off);
      cumOrig += count * view.getUint32(off + 4);
      cumCompact += count * nominalDelta;
      maxDevSec = Math.max(maxDevSec, deviation());
    }
    const maxDeviationMs = hasGaps || compact ? maxDevSec * 1000 : 0;
    stats.maxDeviationMs = maxDeviationMs;
    if (maxDeviationMs > maxSyncDeviationMs) {
      const reason = `excessive_sync_deviation_${Math.round(maxDeviationMs)}ms`;
      if (skipHeuristic(reason)) return { ...reject(reason), maxDeviationMs };
    }

    const movieTicks = manual ? vTrack.tkhd.duration : mvhd.duration;
    const origDuration = movieTicks / mvhd.timescale;
    const patchedMovieDuration = Math.round(movieTicks * rate);
    const patchedDuration = patchedMovieDuration / mvhd.timescale;

    const audioTicks = compact ? Math.round(compactPlayableTicks / audioTimescale * mvhd.timescale)
      : aTrack.tkhd.duration;
    const audioEnd = manual ? Math.min(audioTicks, patchedMovieDuration) : audioTicks;
    const fits = (field, n) => Number.isSafeInteger(Math.round(n)) && Math.round(n) > 0 &&
      (field.version !== 0 || Math.round(n) <= MAX_U32);
    if (!Number.isSafeInteger(mvhd.duration) || !fits(mvhd, patchedMovieDuration) ||
        !fits(vTrack.tkhd, vTrack.tkhd.duration * rate) || !fits(aTrack.tkhd, audioEnd) ||
        (compact && !fits(aTrack.mdhd, compactTotalTicks)) ||
        (aElstCheck.active && !fits(aElstCheck.active, audioEnd)) ||
        (vElstCheck.active && !fits(vElstCheck.active, vElstCheck.active.segmentDuration * rate))) {
      return reject("duration_overflow");
    }
    let gapTicksAfter = null;
    if (mutate) {
      const writeDur = (info, val) => {
        if (info.version === 0) view.setUint32(info.durationOffset, Math.round(val));
        else writeU64(view, info.durationOffset, Math.round(val));
      };
      const writeElstSegDur = (entry, val) => {
        if (entry.version === 0) view.setUint32(entry.segmentDurationOffset, Math.round(val));
        else writeU64(view, entry.segmentDurationOffset, Math.round(val));
      };
      const writeElstMediaTime = (entry, val) => {
        if (entry.version === 0) view.setInt32(entry.mediaTimeOffset, Math.round(val));
        else {
          // Safe for non-negative media times within JS safe integer range
          writeU64(view, entry.mediaTimeOffset, Math.round(val));
        }
      };

      // Movie & video header durations
      writeDur(mvhd, patchedMovieDuration);
      writeDur(vTrack.tkhd, vTrack.tkhd.duration * rate);
      if (vElstCheck.active) {
        writeElstSegDur(vElstCheck.active, vElstCheck.active.segmentDuration * rate);
        if (vElstCheck.active.mediaTime > 0) {
          writeElstMediaTime(vElstCheck.active, vElstCheck.active.mediaTime * precision);
        }
      }

      // Video mdhd timescale & duration
      view.setUint32(vTrack.mdhd.timescaleOffset, newVideoTimescale);
      writeDur(vTrack.mdhd, vTrack.mdhd.duration * precision);

      // Video stts deltas
      for (let i = 0; i < vTrack.stts.entryCount; i++) {
        const off = vTrack.stts.entriesStart + i * 8 + 4;
        view.setUint32(off, view.getUint32(off) * precision);
      }

      // Video ctts offsets
      if (vTrack.ctts) {
        for (let i = 0; i < vTrack.ctts.entryCount; i++) {
          const off = vTrack.ctts.entriesStart + i * 8 + 4;
          if (vTrack.ctts.version === 1) view.setInt32(off, view.getInt32(off) * precision);
          else view.setUint32(off, view.getUint32(off) * precision);
        }
      }

      // Drift alone preserves the AAC clock, priming and partial final packet.
      gapTicksAfter = excessTicks;
      if (compact) {
        gapTicksAfter = 0;
        for (let i = 0; i < aTrack.stts.entryCount; i++) {
          const pos = aTrack.stts.entriesStart + i * 8;
          view.setUint32(pos + 4, nominalDelta);
          gapTicksAfter += view.getUint32(pos) * Math.max(0, view.getUint32(pos + 4) - nominalDelta);
        }
        writeDur(aTrack.mdhd, compactTotalTicks);
      }
      if (compact || audioEnd < aTrack.tkhd.duration) {
        writeDur(aTrack.tkhd, audioEnd);
        if (aElstCheck.active) writeElstSegDur(aElstCheck.active,
          compact ? audioEnd : Math.min(audioEnd, aElstCheck.active.segmentDuration));
      }
    }

    return {
      status: "affected",
      rate,
      origDuration,
      patchedDuration,
      maxDeviationMs,
      details: {
        ...stats, gapTicksAfter, originalAudioSeconds: aTrack.tkhd.duration / mvhd.timescale,
        rewrittenAudioSeconds: audioEnd / mvhd.timescale,
        originalVideoSeconds: vTrack.tkhd.duration / mvhd.timescale,
        rewrittenVideoSeconds: Math.round(vTrack.tkhd.duration * rate) / mvhd.timescale,
        precision,
        origVideoTimescale,
        newVideoTimescale,
        audioTimescale,
        coreSampleRate,
        nominalDelta,
        primingTicks,
        totalPackets,
        longPackets,
        originalPlayableTicks,
        compactPlayableTicks
      }
    };
  }

  return {
    driftFactor,
    scanTopLevel,
    analyzeAndPatchMoov,
    parseEsds
  };
});
