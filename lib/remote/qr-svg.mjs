/**
 * Zero-dependency ISO/IEC 18004 QR Code Byte-mode encoder and inline SVG renderer.
 * Supports ECC levels 'L' and 'M' across Versions 1-16 (up to 733 codewords).
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(ecCount) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(dataBytes, ecCount) {
  const gen = buildRsGenerator(ecCount);
  const work = new Uint8Array(dataBytes.length + ecCount);
  work.set(dataBytes, 0);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = work[i];
    if (factor === 0) continue;
    for (let j = 0; j < gen.length; j++) {
      work[i + j] ^= gfMul(gen[j], factor);
    }
  }
  return work.slice(dataBytes.length);
}

// Alignment pattern center coordinates per ISO/IEC 18004 Table E.1 (Versions 1..16)
const ALIGNMENT_CENTERS = [
  [], // placeholder index 0
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
];

// [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data] per ISO/IEC 18004 Table 9
const EC_BLOCKS_TABLE = {
  L: [
    null,
    [7, 1, 19, 0, 0],
    [10, 1, 34, 0, 0],
    [15, 1, 55, 0, 0],
    [20, 1, 80, 0, 0],
    [26, 1, 108, 0, 0],
    [18, 2, 68, 0, 0],
    [20, 2, 78, 0, 0],
    [24, 2, 97, 0, 0],
    [30, 2, 116, 0, 0],
    [18, 2, 68, 2, 69],
    [20, 4, 81, 0, 0],
    [24, 2, 92, 2, 93],
    [26, 4, 107, 0, 0],
    [30, 3, 115, 1, 116],
    [22, 5, 87, 1, 88],
    [24, 5, 98, 1, 99],
  ],
  M: [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
    [30, 1, 50, 4, 51],
    [22, 6, 36, 2, 37],
    [22, 8, 37, 1, 38],
    [24, 4, 40, 5, 41],
    [24, 5, 41, 5, 42],
    [28, 7, 45, 3, 46],
  ],
};

const ECC_INDICATOR_BITS = { L: 0b01, M: 0b00 };
const REMAINDER_BITS_BY_VERSION = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0, 0, 0, 0, 3, 3, 3];

function getTotalDataCodewords(spec) {
  const [, g1, k1, g2, k2] = spec;
  return g1 * k1 + g2 * k2;
}

function selectMinVersion(byteLength, ecc, { needsEci = false } = {}) {
  const table = EC_BLOCKS_TABLE[ecc];
  const eciBits = needsEci ? 12 : 0; // ECI mode (4 bits) + UTF-8 designator 26 (8 bits)
  for (let v = 1; v < table.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const totalBitsNeeded = eciBits + 4 + countBits + byteLength * 8;
    const capBits = getTotalDataCodewords(table[v]) * 8;
    if (totalBitsNeeded <= capBits) {
      return v;
    }
  }
  throw new Error(
    `Payload of ${byteLength} bytes exceeds QR Byte-mode capacity for ECC "${ecc}" (max Version 16).`,
  );
}

function buildDataCodewords(utf8Bytes, version, spec, { needsEci = false } = {}) {
  const totalData = getTotalDataCodewords(spec);
  const countBits = version <= 9 ? 8 : 16;
  const bits = [];

  const pushBits = (val, width) => {
    for (let i = width - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Optional ISO/IEC 18004 ECI 26 (UTF-8) header for non-ASCII payloads; zero overhead for pure ASCII
  if (needsEci) {
    pushBits(0b0111, 4);
    pushBits(26, 8);
  }

  // Byte mode indicator (0100) + length + payload bytes
  pushBits(0b0100, 4);
  pushBits(utf8Bytes.length, countBits);
  for (const b of utf8Bytes) {
    pushBits(b, 8);
  }

  const maxBits = totalData * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const bytes = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byteVal = 0;
    for (let b = 0; b < 8; b++) {
      byteVal = (byteVal << 1) | bits[i + b];
    }
    bytes.push(byteVal);
  }

  let padToggle = 0;
  while (bytes.length < totalData) {
    bytes.push(padToggle === 0 ? 0xec : 0x11);
    padToggle ^= 1;
  }
  return new Uint8Array(bytes);
}

function interleaveBlocksAndEcc(dataBytes, spec, version) {
  const [ecPerBlock, g1, k1, g2, k2] = spec;
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (let i = 0; i < g1; i++) {
    const slice = dataBytes.slice(offset, offset + k1);
    offset += k1;
    dataBlocks.push(slice);
    ecBlocks.push(computeRsRemainder(slice, ecPerBlock));
  }
  for (let i = 0; i < g2; i++) {
    const slice = dataBytes.slice(offset, offset + k2);
    offset += k2;
    dataBlocks.push(slice);
    ecBlocks.push(computeRsRemainder(slice, ecPerBlock));
  }

  const finalBits = [];
  const pushByte = (byteVal) => {
    for (let b = 7; b >= 0; b--) {
      finalBits.push((byteVal >> b) & 1);
    }
  };

  const maxDataLen = Math.max(k1, k2);
  for (let col = 0; col < maxDataLen; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) pushByte(blk[col]);
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (const blk of ecBlocks) {
      pushByte(blk[col]);
    }
  }
  const remBits = REMAINDER_BITS_BY_VERSION[version] || 0;
  for (let i = 0; i < remBits; i++) {
    finalBits.push(0);
  }
  return finalBits;
}

function computeFormatBits(ecc, maskIdx) {
  const data = (ECC_INDICATOR_BITS[ecc] << 3) | (maskIdx & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createBaseMatrix(version) {
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunc[r][c] = 1;
  };

  const placeFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFunc(r, c, dark);
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] || [];
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      const cr = centers[i];
      const cc = centers[j];
      const overlapsFinder =
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info zones + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(4 * version + 9, 8, true);

  // Version info (Versions >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = Boolean((vBits >> i) & 1);
      const a = Math.floor(i / 3);
      const b = (i % 3) + size - 11;
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunc };
}

function writeFormatBits(modules, size, ecc, maskIdx) {
  const fmt = computeFormatBits(ecc, maskIdx);
  for (let i = 0; i < 15; i++) {
    const bit = (fmt >> i) & 1;
    // Copy 1: top-left finder perimeter (bit 0 at (0,8) .. bit 14 at (8,0))
    if (i < 6) {
      modules[i][8] = bit;
    } else if (i < 8) {
      modules[i + 1][8] = bit;
    } else if (i === 8) {
      modules[8][7] = bit;
    } else {
      modules[8][14 - i] = bit;
    }

    // Copy 2: top-right & bottom-left perimeters (bit 0 at (8,size-1) .. bit 14 at (size-1,8))
    if (i < 8) {
      modules[8][size - 1 - i] = bit;
    } else {
      modules[size - 15 + i][8] = bit;
    }
  }
}

function placeDataBits(modules, isFunc, size, dataBits) {
  let bitIdx = 0;
  let goingUp = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = goingUp ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (!isFunc[r][c]) {
          modules[r][c] = bitIdx < dataBits.length ? dataBits[bitIdx] : 0;
          bitIdx += 1;
        }
      }
    }
    goingUp = !goingUp;
  }
}

const MASK_PREDICATES = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function evaluatePenalty(modules, size) {
  let penalty = 0;

  // Rule 1: runs of 5+ same-color modules in rows and columns
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (
        modules[r][c + 1] === v &&
        modules[r + 1][c] === v &&
        modules[r + 1][c + 1] === v
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns with 4 light modules on either side
  const countFinderLike = (getter) => {
    let hits = 0;
    for (let i = 0; i <= size - 11; i++) {
      const matchA =
        getter(i) === 1 &&
        getter(i + 1) === 0 &&
        getter(i + 2) === 1 &&
        getter(i + 3) === 1 &&
        getter(i + 4) === 1 &&
        getter(i + 5) === 0 &&
        getter(i + 6) === 1 &&
        getter(i + 7) === 0 &&
        getter(i + 8) === 0 &&
        getter(i + 9) === 0 &&
        getter(i + 10) === 0;
      const matchB =
        getter(i) === 0 &&
        getter(i + 1) === 0 &&
        getter(i + 2) === 0 &&
        getter(i + 3) === 0 &&
        getter(i + 4) === 1 &&
        getter(i + 5) === 0 &&
        getter(i + 6) === 1 &&
        getter(i + 7) === 1 &&
        getter(i + 8) === 1 &&
        getter(i + 9) === 0 &&
        getter(i + 10) === 1;
      if (matchA || matchB) hits += 40;
    }
    return hits;
  };
  for (let r = 0; r < size; r++) {
    penalty += countFinderLike((c) => modules[r][c]);
  }
  for (let c = 0; c < size; c++) {
    penalty += countFinderLike((r) => modules[r][c]);
  }

  // Rule 4: dark/total module ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs((darkCount * 20) / total - 10));
  penalty += k * 10;

  return penalty;
}

/**
 * Encodes `text` into a QR Code matrix using ISO/IEC 18004 Byte mode.
 * @returns {{ version: number, size: number, ecc: 'L'|'M', mask: number, modules: boolean[][] }}
 */
export function encodeQrMatrix(text, { ecc = 'M' } = {}) {
  const normEcc = String(ecc || 'M').trim().toUpperCase();
  if (normEcc !== 'L' && normEcc !== 'M') {
    throw new Error(`Unsupported QR ECC level "${ecc}": expected "L" or "M".`);
  }
  const payloadStr = String(text ?? '');
  if (!payloadStr) {
    throw new Error('Cannot encode empty string into QR matrix.');
  }
  const utf8Bytes = Buffer.from(payloadStr, 'utf8');
  const needsEci = utf8Bytes.some((b) => b >= 0x80);
  const version = selectMinVersion(utf8Bytes.length, normEcc, { needsEci });
  const spec = EC_BLOCKS_TABLE[normEcc][version];
  const dataBytes = buildDataCodewords(utf8Bytes, version, spec, { needsEci });
  const bitStream = interleaveBlocksAndEcc(dataBytes, spec, version);

  const { size, modules: baseModules, isFunc } = createBaseMatrix(version);
  placeDataBits(baseModules, isFunc, size, bitStream);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;

  for (let maskIdx = 0; maskIdx < 8; maskIdx++) {
    const candidate = baseModules.map((row) => new Uint8Array(row));
    const pred = MASK_PREDICATES[maskIdx];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && pred(r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatBits(candidate, size, normEcc, maskIdx);
    const pen = evaluatePenalty(candidate, size);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestMask = maskIdx;
      bestModules = candidate;
    }
  }

  return {
    version,
    size,
    ecc: normEcc,
    mask: bestMask,
    modules: bestModules.map((row) => Array.from(row, (v) => v === 1)),
  };
}

/**
 * Renders `text` into a self-contained inline `<svg>` string with standard 4-module quiet zone.
 */
export function renderQrSvg(text, { ecc = 'M', margin = 4, moduleSize = 6 } = {}) {
  const { size, modules } = encodeQrMatrix(text, { ecc });
  const effMargin = Math.max(4, Math.floor(Number(margin) || 4));
  const effModuleSize = Math.max(1, Math.floor(Number(moduleSize) || 6));
  const gridDim = size + effMargin * 2;
  const pixelDim = gridDim * effModuleSize;

  // Merge adjacent horizontal dark runs to keep SVG path compact
  const segments = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules[r][c]) {
        c += 1;
        continue;
      }
      const start = c;
      while (c < size && modules[r][c]) {
        c += 1;
      }
      const width = c - start;
      segments.push(`M${start + effMargin} ${r + effMargin}h${width}v1h-${width}z`);
    }
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${gridDim} ${gridDim}" ` +
    `width="${pixelDim}" height="${pixelDim}" role="img" aria-label="QR Code" shape-rendering="crispEdges">` +
    `<rect width="100%" height="100%" fill="#ffffff"/>` +
    `<path d="${segments.join('')}" fill="#000000"/>` +
    `</svg>`
  );
}
