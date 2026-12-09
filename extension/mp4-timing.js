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
    const end = esdsBox.end;
    while (p < end) {
      const tag = bytes[p++];
      const { len, nextPos } = readDescriptorLength(bytes, p, end);
      p = nextPos;
      const descEnd = Math.min(end, p + len);
      if (tag === 0x03) {
        // ES_Descriptor: ES_ID (2B) + flags (1B) + optional fields
        if (p + 3 > descEnd) return null;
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
        if (chCfg === null || !sampleRate) return null;

        let frameLength = 1024;
        if (aot === 5 || aot === 29) {
          // SBR / PS: extension sample rate
          const extSrIdx = br.readBits(4);
          if (extSrIdx === 15) br.readBits(24);
          let extAot = br.readBits(5);
          if (extAot === 31) extAot = 32 + (br.readBits(6) || 0);
          if (extAot === 22) frameLength = 960;
          else if (GASPECIFIC_OBJECT_TYPES.has(extAot)) {
            const flf = br.readBits(1);
            if (flf === 1) frameLength = 960;
          }
        } else if (GASPECIFIC_OBJECT_TYPES.has(aot)) {
          const flf = br.readBits(1);
          if (flf === 1) frameLength = 960;
        } else {
          // Unsupported non-GA AAC profile
          return null;
        }
        return { audioObjectType: aot, sampleRate, frameLength };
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

    return {
      handlerType,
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
  function analyzeAndPatchMoov(moovBytes, options = {}) {
    const mutate = options.mutate !== false;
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

    const mp4a = parseMp4a(moovBytes, view, aTrack.stsdBox);
    if (!mp4a || !mp4a.asc) {
      return { status: "unsupported", reason: "not_aac_mp4a" };
    }

    const audioTimescale = aTrack.mdhd.timescale;
    const coreSampleRate = mp4a.asc.sampleRate;
    const baseFrameLen = mp4a.asc.frameLength; // 1024 or 960
    const nominalFloat = baseFrameLen * (audioTimescale / coreSampleRate);
    const nominalDelta = Math.round(nominalFloat);
    if (!Number.isFinite(nominalFloat) || Math.abs(nominalFloat - nominalDelta) > 1e-6 || nominalDelta <= 0) {
      return { status: "unsupported", reason: "non_integer_nominal_frame_delta" };
    }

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
        if (e.mediaRateInt !== 1 || e.mediaRateFrac !== 0 || active !== null) {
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

    if (totalPackets < 10) {
      return { status: "unaffected", reason: "too_few_audio_packets" };
    }

    // Must predominantly consist of nominal AAC frames, with recurring longer packets
    const nominalRatio = nominalPackets / totalPackets;
    const excessSeconds = excessTicks / audioTimescale;
    if (longPackets < 2 || excessSeconds < minGapExcessSeconds) {
      return { status: "unaffected", reason: "no_significant_stts_gaps" };
    }
    if (nominalRatio < 0.75 || shortPackets > 1) {
      return { status: "unsupported", reason: "irregular_audio_stts_distribution" };
    }

    const compactTotalTicks = totalPackets * nominalDelta;
    if (compactTotalTicks <= primingTicks || totalOrigTicks <= primingTicks) {
      return { status: "unsupported", reason: "invalid_priming_vs_duration" };
    }

    const originalPlayableTicks = totalOrigTicks - primingTicks;
    const compactPlayableTicks = compactTotalTicks - primingTicks;

    // Choose the largest power-of-2 precision <= 32 that avoids 32-bit overflow in v0 fields
    let maxVideoDelta = 0;
    for (let i = 0; i < vTrack.stts.entryCount; i++) {
      const d = view.getUint32(vTrack.stts.entriesStart + i * 8 + 4);
      if (d > maxVideoDelta) maxVideoDelta = d;
    }
    let maxAbsCtts = 0;
    if (vTrack.ctts) {
      for (let i = 0; i < vTrack.ctts.entryCount; i++) {
        const off = vTrack.ctts.entriesStart + i * 8 + 4;
        const c = vTrack.ctts.version === 1 ? Math.abs(view.getInt32(off)) : view.getUint32(off);
        if (c > maxAbsCtts) maxAbsCtts = c;
      }
    }

    const approxInvRate = originalPlayableTicks / compactPlayableTicks;
    const vMdhdLimit = vTrack.mdhd.version === 0 ? MAX_U32 : Number.MAX_SAFE_INTEGER;
    const vElstMediaLimit = vElstCheck.active && vElstCheck.active.version === 0 ? MAX_I32 : Number.MAX_SAFE_INTEGER;
    const cttsLimit = vTrack.ctts ? (vTrack.ctts.version === 1 ? MAX_I32 : MAX_U32) : MAX_U32;

    let precision = 0;
    for (const p of [32, 16, 8, 4, 2, 1]) {
      const scaledTimescale = Math.round(vTrack.mdhd.timescale * p * approxInvRate);
      if (scaledTimescale > MAX_U32) continue;
      if (vTrack.mdhd.duration * p > vMdhdLimit) continue;
      if (maxVideoDelta * p > MAX_U32) continue;
      if (maxAbsCtts * p > cttsLimit) continue;
      if (vElstCheck.active && vElstCheck.active.mediaTime > 0 && vElstCheck.active.mediaTime * p > vElstMediaLimit) continue;
      precision = p;
      break;
    }

    if (!precision) {
      return { status: "unsupported", reason: "timescale_overflow_risk" };
    }

    const origVideoTimescale = vTrack.mdhd.timescale;
    const newVideoTimescale = Math.round(origVideoTimescale * precision * originalPlayableTicks / compactPlayableTicks);
    const rate = (origVideoTimescale * precision) / newVideoTimescale;

    if (!(rate > 0.80 && rate < 0.9995)) {
      return { status: "unsupported", reason: `rate_out_of_bounds_${rate.toFixed(4)}` };
    }

    // Second pass over audio stts to compute max predicted A/V sync deviation
    let cumOrig = -primingTicks;
    let cumCompact = -primingTicks;
    let maxDevSec = 0;
    for (let i = 0; i < aTrack.stts.entryCount; i++) {
      const off = aTrack.stts.entriesStart + i * 8;
      const count = view.getUint32(off);
      const delta = view.getUint32(off + 4);
      if (count === 1 || delta === nominalDelta) {
        cumOrig += count * delta;
        cumCompact += count * nominalDelta;
        const dev = Math.abs(cumCompact / (rate * audioTimescale) - cumOrig / audioTimescale);
        if (dev > maxDevSec) maxDevSec = dev;
      } else {
        for (let j = 0; j < count; j++) {
          cumOrig += delta;
          cumCompact += nominalDelta;
          const dev = Math.abs(cumCompact / (rate * audioTimescale) - cumOrig / audioTimescale);
          if (dev > maxDevSec) maxDevSec = dev;
        }
      }
    }

    const maxDeviationMs = maxDevSec * 1000;
    if (maxDeviationMs > maxSyncDeviationMs) {
      return {
        status: "unsupported",
        reason: `excessive_sync_deviation_${Math.round(maxDeviationMs)}ms`,
        maxDeviationMs
      };
    }

    const origDuration = mvhd.duration / mvhd.timescale;
    const patchedMovieDuration = Math.round(mvhd.duration * rate);
    const patchedDuration = patchedMovieDuration / mvhd.timescale;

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
      writeDur(mvhd, mvhd.duration * rate);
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

      // Audio stts -> nominalDelta for all entries
      for (let i = 0; i < aTrack.stts.entryCount; i++) {
        view.setUint32(aTrack.stts.entriesStart + i * 8 + 4, nominalDelta);
      }

      // Audio tkhd, elst, mdhd durations
      const compactAudioMovieTicks = Math.round((compactPlayableTicks * mvhd.timescale) / audioTimescale);
      writeDur(aTrack.tkhd, compactAudioMovieTicks);
      if (aElstCheck.active) {
        writeElstSegDur(aElstCheck.active, compactAudioMovieTicks);
      }
      writeDur(aTrack.mdhd, compactTotalTicks);
    }

    return {
      status: "affected",
      rate,
      origDuration,
      patchedDuration,
      maxDeviationMs,
      details: {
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
    scanTopLevel,
    analyzeAndPatchMoov,
    parseEsds
  };
});
